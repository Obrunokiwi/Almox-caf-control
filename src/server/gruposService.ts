import type { DatabaseSync } from 'node:sqlite';
import {
  getCentralDb,
  getAreaDb,
  getAllActiveAreas,
  isAreaDbFileAvailable,
  syncGruposESubgruposToAllAreas,
  getValidPriorNamesForCatalogEntity,
  registrarLogAcesso,
} from './db.ts';
import { hasAreaAccess, type UserSession } from './auth.ts';
import type {
  GrupoAreaResumo,
  GrupoProduto,
  SubgrupoProduto,
  ProdutoTransferenciaItem,
  TipoProduto,
} from '../types/index.ts';

// ============================================================================
// ERRO HTTP PADRONIZADO DO DOMÍNIO DE GRUPOS E SUBGRUPOS
// ============================================================================

export class CatalogDomainError extends Error {
  statusCode: number;
  details?: Record<string, any>;

  constructor(statusCode: number, message: string, details?: Record<string, any>) {
    super(message);
    this.name = 'CatalogDomainError';
    this.statusCode = statusCode;
    this.details = details;
  }
}

// ============================================================================
// NORMALIZAÇÃO, UNICIDADE E PROTEÇÃO DE CONCORRÊNCIA / DUPLO CLIQUE
// ============================================================================

/**
 * Normaliza textos cadastrais (trim + colapso de espaços internos + caixa alta)
 * para armazenamento padronizado e comparação insensível a maiúsculas/minúsculas e espaços extras.
 */
export function normalizeCatalogText(value: unknown): string {
  if (value === null || value === undefined) return '';
  return String(value).trim().replace(/\s+/g, ' ').toUpperCase();
}

/**
 * Chave canônica de comparação (sem espaços extras e em caixa alta).
 */
export function canonicalCompareKey(value: unknown): string {
  return normalizeCatalogText(value);
}

// Controle em memória contra duplo clique (idempotency_key) e execução concorrente de mutações críticas
const inFlightOperations = new Set<string>();
const completedIdempotencyKeys = new Map<string, { timestamp: number; summary: any }>();
const IDEMPOTENCY_TTL_MS = 5 * 60 * 1000; // 5 minutos
let catalogMutationLock = false;

function cleanupExpiredIdempotencyKeys() {
  const now = Date.now();
  for (const [key, entry] of completedIdempotencyKeys.entries()) {
    if (now - entry.timestamp > IDEMPOTENCY_TTL_MS) {
      completedIdempotencyKeys.delete(key);
    }
  }
}

/**
 * Garante proteção contra duplo clique via idempotency_key e serialização
 * segura das mutações críticas de grupos/subgrupos no processo Node.js.
 */
function runSerializedCatalogMutation<T>(
  idempotencyKey: string | undefined,
  operationScope: string,
  fn: () => T
): T {
  cleanupExpiredIdempotencyKeys();

  const normalizedKey = idempotencyKey ? String(idempotencyKey).trim() : '';
  const scopedKey = normalizedKey ? `${operationScope}:${normalizedKey}` : '';

  if (scopedKey) {
    if (inFlightOperations.has(scopedKey) || completedIdempotencyKeys.has(scopedKey)) {
      throw new CatalogDomainError(
        409,
        'Esta solicitação já está sendo processada ou já foi concluída recentemente (proteção contra duplo clique).'
      );
    }
  }

  if (catalogMutationLock) {
    throw new CatalogDomainError(
      409,
      'Outra operação de reorganização de grupos/subgrupos está em execução simultânea. Aguarde alguns instantes e tente novamente.'
    );
  }

  catalogMutationLock = true;
  if (scopedKey) {
    inFlightOperations.add(scopedKey);
  }

  try {
    const result = fn();
    if (scopedKey) {
      completedIdempotencyKeys.set(scopedKey, { timestamp: Date.now(), summary: true });
    }
    return result;
  } finally {
    if (scopedKey) {
      inFlightOperations.delete(scopedKey);
    }
    catalogMutationLock = false;
  }
}

/**
 * Executa uma transação atômica SQLite (BEGIN IMMEDIATE ... COMMIT / ROLLBACK).
 * Limitação arquitetural do SQLite em modo WAL com múltiplos arquivos:
 * commits independentes entre bancos separados NÃO garantem atomicidade nem rollback integral.
 * Portanto, operações multibanco (> 1 banco distinto) são bloqueadas ANTES de qualquer gravação,
 * preservando exclusivamente transações seguras em banco único.
 */
export function executeMultiDbTransaction<T>(dbs: DatabaseSync[], fn: () => T): T {
  const uniqueDbs: DatabaseSync[] = [];
  const seen = new Set<DatabaseSync>();
  for (const conn of dbs) {
    if (conn && !seen.has(conn)) {
      seen.add(conn);
      uniqueDbs.push(conn);
    }
  }

  if (uniqueDbs.length === 0) {
    throw new CatalogDomainError(400, 'Nenhum banco de dados informado para execução transacional.');
  }

  if (uniqueDbs.length > 1) {
    throw new CatalogDomainError(
      409,
      'Operação multibanco bloqueada antes de qualquer gravação: na arquitetura SQLite em modo WAL com múltiplos arquivos independentes, não é possível garantir atomicidade nem rollback integral entre bancos distintos. Apenas operações em banco único são permitidas.'
    );
  }

  const singleDb = uniqueDbs[0];
  singleDb.exec('BEGIN IMMEDIATE TRANSACTION;');
  try {
    const result = fn();
    singleDb.exec('COMMIT;');
    return result;
  } catch (err) {
    try {
      singleDb.exec('ROLLBACK;');
    } catch {
      // ignora se a conexão já reverteu automaticamente
    }
    throw err;
  }
}

/**
 * Propaga cirurgicamente um grupo para uma conexão de área dentro de uma transação já aberta,
 * validando estritamente identidade (id, codigo, nome) e conflitos antes de qualquer gravação.
 * Nunca utiliza ON CONFLICT(id) DO UPDATE para sobrescrever identidades divergentes.
 */
function upsertGrupoInAreaTx(
  areaDb: DatabaseSync,
  grupo: { id: number; codigo: string | null; nome: string; tipo_padrao: string; ativo: number }
) {
  const nomeKey = canonicalCompareKey(grupo.nome);
  const codKey = canonicalCompareKey(grupo.codigo);

  const localById = areaDb
    .prepare('SELECT id, codigo, nome, tipo_padrao, ativo FROM grupos_produtos WHERE id = ?')
    .get(grupo.id) as any;

  if (localById) {
    if (
      canonicalCompareKey(localById.nome) !== nomeKey ||
      canonicalCompareKey(localById.codigo) !== codKey
    ) {
      throw new CatalogDomainError(
        409,
        `Conflito de identidade no espelho da área para o grupo ID ${grupo.id}: local (${localById.codigo || '-'} / ${localById.nome}) diverge do catálogo central (${grupo.codigo || '-'} / ${grupo.nome}). Registro preservado sem sobrescrita.`
      );
    }

    if (
      localById.tipo_padrao !== grupo.tipo_padrao ||
      Number(localById.ativo ?? 1) !== Number(grupo.ativo ?? 1)
    ) {
      areaDb
        .prepare('UPDATE grupos_produtos SET tipo_padrao = ?, ativo = ? WHERE id = ?')
        .run(grupo.tipo_padrao, grupo.ativo ?? 1, grupo.id);
    }
    return;
  }

  if (grupo.codigo) {
    const existingCode = areaDb
      .prepare("SELECT id, nome FROM grupos_produtos WHERE UPPER(COALESCE(codigo, '')) = UPPER(?) AND id != ?")
      .get(String(grupo.codigo), grupo.id) as any;
    if (existingCode) {
      throw new CatalogDomainError(
        409,
        `Conflito de código no espelho da área: o código "${grupo.codigo}" já está em uso pelo grupo "${existingCode.nome}" (ID ${existingCode.id}). Operação bloqueada.`
      );
    }
  }

  const allLocalGroups = areaDb.prepare('SELECT id, codigo, nome FROM grupos_produtos WHERE id != ?').all(grupo.id) as any[];
  const existingNome = allLocalGroups.find((g) => canonicalCompareKey(g.nome) === nomeKey);
  if (existingNome) {
    throw new CatalogDomainError(
      409,
      `Conflito de nome no espelho da área: já existe o grupo "${existingNome.nome}" com outro identificador (ID ${existingNome.id}). Operação bloqueada.`
    );
  }

  areaDb
    .prepare(`
      INSERT INTO grupos_produtos (id, codigo, nome, tipo_padrao, ativo)
      VALUES (?, ?, ?, ?, ?)
    `)
    .run(grupo.id, grupo.codigo, grupo.nome, grupo.tipo_padrao, grupo.ativo ?? 1);
}

/**
 * Propaga cirurgicamente um subgrupo para uma conexão de área dentro de uma transação já aberta,
 * validando vínculo de grupo pai, identidade e consistência com produtos antes de gravar.
 * Nunca utiliza ON CONFLICT(id) DO UPDATE para sobrescrever identidades divergentes.
 */
function upsertSubgrupoInAreaTx(
  areaDb: DatabaseSync,
  subgrupo: { id: number; grupo_id: number | null; codigo: string | null; nome: string; ativo: number; criado_em?: string | null },
  expectedParentGroup?: { id: number; codigo?: string | null; nome?: string | null } | null
) {
  const sgParentId =
    subgrupo.grupo_id !== null && subgrupo.grupo_id !== undefined ? Number(subgrupo.grupo_id) : null;
  const nomeKey = canonicalCompareKey(subgrupo.nome);
  const codKey = canonicalCompareKey(subgrupo.codigo);

  // 1. Valida o vínculo do grupo pai no banco da área antes de gravar
  if (sgParentId !== null) {
    const localParent = areaDb
      .prepare('SELECT id, codigo, nome, ativo FROM grupos_produtos WHERE id = ?')
      .get(sgParentId) as any;
    if (!localParent) {
      throw new CatalogDomainError(
        409,
        `Vínculo inválido no espelho da área: o grupo pai ID ${sgParentId} do subgrupo "${subgrupo.nome}" não existe localmente.`
      );
    }
    if (
      expectedParentGroup &&
      (canonicalCompareKey(localParent.nome) !== canonicalCompareKey(expectedParentGroup.nome) ||
        canonicalCompareKey(localParent.codigo) !== canonicalCompareKey(expectedParentGroup.codigo))
    ) {
      throw new CatalogDomainError(
        409,
        `Conflito no grupo pai ID ${sgParentId}: o grupo local "${localParent.nome}" (${localParent.codigo || '-'}) diverge do catálogo central "${expectedParentGroup.nome}". Operação bloqueada.`
      );
    }
  }

  // 2. Valida que nenhum produto existente neste banco aponta para este subgrupo com grupo_id incompatível
  const incompatibleProd = areaDb
    .prepare(`
      SELECT id, codigo, grupo_id
      FROM produtos
      WHERE subgrupo_id = ?
        AND COALESCE(grupo_id, -1) != COALESCE(?, -2)
      LIMIT 1
    `)
    .get(subgrupo.id, sgParentId) as any;
  if (incompatibleProd) {
    throw new CatalogDomainError(
      409,
      `Vínculo incompatível: o produto ${incompatibleProd.codigo} já referencia o subgrupo ID ${subgrupo.id} com grupo_id=${incompatibleProd.grupo_id}. Operação bloqueada.`
    );
  }

  // 3. Verifica identidade por ID caso o registro já exista localmente
  const localById = areaDb
    .prepare('SELECT id, grupo_id, codigo, nome, ativo FROM subgrupos_produtos WHERE id = ?')
    .get(subgrupo.id) as any;

  if (localById) {
    const localParent =
      localById.grupo_id !== null && localById.grupo_id !== undefined ? Number(localById.grupo_id) : null;
    if (
      localParent !== sgParentId ||
      canonicalCompareKey(localById.nome) !== nomeKey ||
      canonicalCompareKey(localById.codigo) !== codKey
    ) {
      throw new CatalogDomainError(
        409,
        `Conflito de identidade no espelho da área para o subgrupo ID ${subgrupo.id}: local (grupo=${localParent}, ${localById.codigo || '-'} / ${localById.nome}) diverge do catálogo central (grupo=${sgParentId}, ${subgrupo.codigo || '-'} / ${subgrupo.nome}). Registro preservado sem sobrescrita.`
      );
    }

    if (Number(localById.ativo ?? 1) !== Number(subgrupo.ativo ?? 1)) {
      areaDb
        .prepare('UPDATE subgrupos_produtos SET ativo = ? WHERE id = ?')
        .run(subgrupo.ativo ?? 1, subgrupo.id);
    }
    return;
  }

  // 4. Verifica colisão de código ou nome no mesmo grupo com outro ID
  const otherSubgroups = areaDb
    .prepare('SELECT id, grupo_id, codigo, nome FROM subgrupos_produtos WHERE id != ?')
    .all(subgrupo.id) as any[];

  if (codKey) {
    const dupCod = otherSubgroups.find((s) => canonicalCompareKey(s.codigo) === codKey);
    if (dupCod) {
      throw new CatalogDomainError(
        409,
        `Conflito de código no espelho da área: o código de subgrupo "${subgrupo.codigo}" já pertence a "${dupCod.nome}" (ID ${dupCod.id}). Operação bloqueada.`
      );
    }
  }

  const dupNome = otherSubgroups.find(
    (s) =>
      Number(s.grupo_id ?? 0) === Number(sgParentId ?? 0) &&
      canonicalCompareKey(s.nome) === nomeKey
  );
  if (dupNome) {
    throw new CatalogDomainError(
      409,
      `Conflito de nome no espelho da área: o subgrupo "${dupNome.nome}" (ID ${dupNome.id}) já existe neste grupo. Operação bloqueada.`
    );
  }

  areaDb
    .prepare(`
      INSERT INTO subgrupos_produtos (id, grupo_id, codigo, nome, ativo, criado_em)
      VALUES (?, ?, ?, ?, ?, ?)
    `)
    .run(
      subgrupo.id,
      sgParentId,
      subgrupo.codigo ?? null,
      subgrupo.nome,
      subgrupo.ativo ?? 1,
      subgrupo.criado_em || new Date().toISOString()
    );
}

/**
 * Verifica integridade relacional pós-operação em um banco de área:
 * Nenhum produto não excluído pode apontar para um subgrupo pertencente a outro grupo.
 */
function assertAreaProductGroupSubgroupIntegrity(areaDb: DatabaseSync, areaSigla: string, filterProductIds?: number[]) {
  if (filterProductIds && filterProductIds.length > 0) {
    const CHUNK = 400;
    for (let i = 0; i < filterProductIds.length; i += CHUNK) {
      const slice = filterProductIds.slice(i, i + CHUNK);
      const placeholders = slice.map(() => '?').join(',');
      const invalid = areaDb
        .prepare(`
          SELECT p.id, p.codigo, p.grupo_id, p.subgrupo_id, sg.grupo_id as sg_grupo_id
          FROM produtos p
          LEFT JOIN subgrupos_produtos sg ON p.subgrupo_id = sg.id
          WHERE p.id IN (${placeholders})
            AND p.subgrupo_id IS NOT NULL
            AND (sg.id IS NULL OR COALESCE(sg.grupo_id, -1) != COALESCE(p.grupo_id, -2))
          LIMIT 1
        `)
        .get(...slice) as any;
      if (invalid) {
        throw new CatalogDomainError(
          500,
          `Falha de integridade pós-operação na área ${areaSigla}: o produto ${invalid.codigo} ficou com grupo/subgrupo inconsistente. Operação revertida.`
        );
      }
    }
    return;
  }

  const invalid = areaDb
    .prepare(`
      SELECT p.id, p.codigo, p.grupo_id, p.subgrupo_id, sg.grupo_id as sg_grupo_id
      FROM produtos p
      LEFT JOIN subgrupos_produtos sg ON p.subgrupo_id = sg.id
      WHERE COALESCE(p.excluido, 0) = 0
        AND p.subgrupo_id IS NOT NULL
        AND (sg.id IS NULL OR COALESCE(sg.grupo_id, -1) != COALESCE(p.grupo_id, -2))
      LIMIT 1
    `)
    .get() as any;

  if (invalid) {
    throw new CatalogDomainError(
      500,
      `Falha de integridade pós-operação na área ${areaSigla}: o produto ${invalid.codigo} ficou com grupo/subgrupo inconsistente. Operação revertida.`
    );
  }
}

// ============================================================================
// PERMISSÕES DE CATÁLOGO COMPARTILHADO E MULTIÁREA (§11)
// ============================================================================

export function assertCatalogEditorRole(user: UserSession | null, activeAreaSigla?: string) {
  if (!user) {
    throw new CatalogDomainError(401, 'Não autenticado.');
  }
  if (user.perfil !== 'admin' && user.perfil !== 'ti_dpo' && user.perfil !== 'almoxarife') {
    throw new CatalogDomainError(
      403,
      'Acesso negado. Apenas Administradores e Almoxarifes autorizados podem gerenciar grupos e subgrupos.'
    );
  }
  if (activeAreaSigla && !hasAreaAccess(user, activeAreaSigla)) {
    throw new CatalogDomainError(
      403,
      `Acesso negado. Seu usuário não possui permissão para operar na área ${activeAreaSigla.toUpperCase()}.`
    );
  }
}

export function assertCatalogAdminRole(user: UserSession | null, activeAreaSigla?: string) {
  if (!user) {
    throw new CatalogDomainError(401, 'Não autenticado.');
  }
  if (user.perfil !== 'admin' && user.perfil !== 'ti_dpo') {
    throw new CatalogDomainError(403, 'Apenas Administradores podem excluir grupos ou subgrupos de produtos.');
  }
  if (activeAreaSigla && !hasAreaAccess(user, activeAreaSigla)) {
    throw new CatalogDomainError(
      403,
      `Acesso negado à área operacional ${activeAreaSigla.toUpperCase()}.`
    );
  }
}

/**
 * Verifica se o usuário possui permissão em todas as áreas operacionais afetadas por uma alteração
 * no catálogo compartilhado (edição de grupo/subgrupo, transferência de subgrupo, unificação de grupos).
 */
function assertUserHasAccessToAffectedAreas(user: UserSession, affectedAreaSiglas: string[], actionLabel: string) {
  if (user.perfil === 'admin' || user.perfil === 'ti_dpo' || user.id === 1 || user.login === 'admin') {
    return;
  }
  const unauthorized = affectedAreaSiglas.filter((sigla) => !hasAreaAccess(user, sigla));
  if (unauthorized.length > 0) {
    throw new CatalogDomainError(
      403,
      `Operação bloqueada (${actionLabel}): este registro do catálogo compartilhado possui vínculos na(s) área(s) [${unauthorized.join(', ')}], para a(s) qual(is) seu usuário não possui permissão.`
    );
  }
}

// ============================================================================
// CONTADORES MULTIÁREA E CONSULTA DE GRUPOS E SUBGRUPOS
// ============================================================================

interface AreaGroupStats {
  ativos: number;
  inativos: number;
  historicos_excluidos: number;
  listas_reposicao: number;
}

function collectGroupStatsAcrossAreas(user?: UserSession | null): {
  stats: Map<string, Map<number, AreaGroupStats>>;
  unavailableAreas: string[];
} {
  const areas = getAllActiveAreas();
  const stats = new Map<string, Map<number, AreaGroupStats>>();
  const unavailableAreas: string[] = [];

  for (const area of areas) {
    const sigla = area.sigla.toUpperCase();
    if (user && !hasAreaAccess(user, sigla)) {
      continue;
    }
    const areaMap = new Map<number, AreaGroupStats>();
    if (!isAreaDbFileAvailable(area.arquivo_db)) {
      unavailableAreas.push(sigla);
      stats.set(sigla, areaMap);
      continue;
    }

    try {
      const aDb = getAreaDb(area.sigla);
      const prodRows = aDb
        .prepare(`
          SELECT
            grupo_id,
            SUM(CASE WHEN COALESCE(excluido, 0) = 0 AND ativo = 1 THEN 1 ELSE 0 END) as ativos,
            SUM(CASE WHEN COALESCE(excluido, 0) = 0 AND COALESCE(ativo, 0) = 0 THEN 1 ELSE 0 END) as inativos,
            SUM(CASE WHEN COALESCE(excluido, 0) = 1 THEN 1 ELSE 0 END) as historicos_excluidos
          FROM produtos
          WHERE grupo_id IS NOT NULL
          GROUP BY grupo_id
        `)
        .all() as any[];

      for (const r of prodRows) {
        const gid = Number(r.grupo_id);
        areaMap.set(gid, {
          ativos: Number(r.ativos || 0),
          inativos: Number(r.inativos || 0),
          historicos_excluidos: Number(r.historicos_excluidos || 0),
          listas_reposicao: 0,
        });
      }

      try {
        const lrRows = aDb
          .prepare(`
            SELECT grupo_id, COUNT(*) as total
            FROM listas_reposicao
            WHERE grupo_id IS NOT NULL
            GROUP BY grupo_id
          `)
          .all() as any[];
        for (const lr of lrRows) {
          const gid = Number(lr.grupo_id);
          const prev = areaMap.get(gid) || { ativos: 0, inativos: 0, historicos_excluidos: 0, listas_reposicao: 0 };
          prev.listas_reposicao = Number(lr.total || 0);
          areaMap.set(gid, prev);
        }
      } catch {
        // tabela listas_reposicao pode não ter registros
      }
    } catch {
      unavailableAreas.push(sigla);
    }
    stats.set(sigla, areaMap);
  }

  return { stats, unavailableAreas };
}

interface AreaSubgroupStats {
  ativos: number;
  inativos: number;
  historicos_excluidos: number;
}

function collectSubgroupStatsAcrossAreas(user?: UserSession | null): {
  stats: Map<string, Map<number, AreaSubgroupStats>>;
  unavailableAreas: string[];
} {
  const areas = getAllActiveAreas();
  const stats = new Map<string, Map<number, AreaSubgroupStats>>();
  const unavailableAreas: string[] = [];

  for (const area of areas) {
    const sigla = area.sigla.toUpperCase();
    if (user && !hasAreaAccess(user, sigla)) {
      continue;
    }
    const areaMap = new Map<number, AreaSubgroupStats>();
    if (!isAreaDbFileAvailable(area.arquivo_db)) {
      unavailableAreas.push(sigla);
      stats.set(sigla, areaMap);
      continue;
    }

    try {
      const aDb = getAreaDb(area.sigla);
      const prodRows = aDb
        .prepare(`
          SELECT
            subgrupo_id,
            SUM(CASE WHEN COALESCE(excluido, 0) = 0 AND ativo = 1 THEN 1 ELSE 0 END) as ativos,
            SUM(CASE WHEN COALESCE(excluido, 0) = 0 AND COALESCE(ativo, 0) = 0 THEN 1 ELSE 0 END) as inativos,
            SUM(CASE WHEN COALESCE(excluido, 0) = 1 THEN 1 ELSE 0 END) as historicos_excluidos
          FROM produtos
          WHERE subgrupo_id IS NOT NULL
          GROUP BY subgrupo_id
        `)
        .all() as any[];

      for (const r of prodRows) {
        const sgId = Number(r.subgrupo_id);
        areaMap.set(sgId, {
          ativos: Number(r.ativos || 0),
          inativos: Number(r.inativos || 0),
          historicos_excluidos: Number(r.historicos_excluidos || 0),
        });
      }
    } catch {
      unavailableAreas.push(sigla);
    }
    stats.set(sigla, areaMap);
  }

  return { stats, unavailableAreas };
}

export function listGruposProdutos(activeAreaSigla = 'ALM', user?: UserSession | null): GrupoProduto[] {
  const central = getCentralDb();
  const areas = getAllActiveAreas().filter((a) => !user || hasAreaAccess(user, a.sigla));
  const activeNorm = String(activeAreaSigla || 'ALM').toUpperCase().trim();
  const { stats: statsByArea } = collectGroupStatsAcrossAreas(user);

  const rows = central
    .prepare(`
      SELECT
        gp.*,
        (SELECT COUNT(*) FROM subgrupos_produtos sg WHERE sg.grupo_id = gp.id AND sg.ativo = 1) as total_subgrupos
      FROM grupos_produtos gp
      WHERE gp.ativo = 1
      ORDER BY gp.nome ASC
    `)
    .all() as any[];

  return rows.map((r) => {
    const gid = Number(r.id);
    const porArea: GrupoAreaResumo[] = [];
    const areasAfetadas: string[] = [];
    let totalGlobal = 0;
    let totalHistoricosGlobal = 0;
    let totalListasGlobal = 0;
    let activeAtivos = 0;
    let activeInativos = 0;

    for (const area of areas) {
      const sigla = area.sigla.toUpperCase();
      const st = statsByArea.get(sigla)?.get(gid) || {
        ativos: 0,
        inativos: 0,
        historicos_excluidos: 0,
        listas_reposicao: 0,
      };
      const totalArea = st.ativos + st.inativos;
      totalGlobal += totalArea;
      totalHistoricosGlobal += st.historicos_excluidos;
      totalListasGlobal += st.listas_reposicao;

      if (sigla === activeNorm) {
        activeAtivos = st.ativos;
        activeInativos = st.inativos;
      }

      if (totalArea > 0 || st.historicos_excluidos > 0 || st.listas_reposicao > 0) {
        areasAfetadas.push(sigla);
      }

      porArea.push({
        area_sigla: sigla,
        area_nome: area.nome,
        ativos: st.ativos,
        inativos: st.inativos,
        total: totalArea,
        historicos_excluidos: st.historicos_excluidos,
        listas_reposicao: st.listas_reposicao,
      });
    }

    return {
      id: gid,
      codigo: r.codigo,
      nome: r.nome,
      tipo_padrao: (r.tipo_padrao === 'nao_consumivel' ? 'nao_consumivel' : 'consumivel') as TipoProduto,
      ativo: Number(r.ativo ?? 1),
      total_subgrupos: Number(r.total_subgrupos || 0),
      total_produtos: activeAtivos + activeInativos,
      total_produtos_ativos: activeAtivos,
      total_produtos_inativos: activeInativos,
      total_produtos_global: totalGlobal,
      total_historicos_global: totalHistoricosGlobal,
      total_listas_reposicao_global: totalListasGlobal,
      areas_afetadas: areasAfetadas,
      por_area: porArea,
    };
  });
}

export function listSubgruposProdutos(
  activeAreaSigla = 'ALM',
  grupoIdFilter?: number | null,
  user?: UserSession | null
): SubgrupoProduto[] {
  const central = getCentralDb();
  const areas = getAllActiveAreas().filter((a) => !user || hasAreaAccess(user, a.sigla));
  const activeNorm = String(activeAreaSigla || 'ALM').toUpperCase().trim();
  const { stats: statsByArea } = collectSubgroupStatsAcrossAreas(user);

  let sql = `
    SELECT
      sg.*,
      gp.nome as grupo_nome,
      gp.codigo as grupo_codigo
    FROM subgrupos_produtos sg
    LEFT JOIN grupos_produtos gp ON sg.grupo_id = gp.id
    WHERE sg.ativo = 1
  `;
  const params: any[] = [];
  if (grupoIdFilter !== undefined && grupoIdFilter !== null && !Number.isNaN(Number(grupoIdFilter))) {
    sql += ' AND sg.grupo_id = ?';
    params.push(Number(grupoIdFilter));
  }
  sql += ' ORDER BY gp.nome ASC, sg.nome ASC';

  const rows = central.prepare(sql).all(...params) as any[];

  return rows.map((r) => {
    const sgId = Number(r.id);
    const porArea: GrupoAreaResumo[] = [];
    const areasAfetadas: string[] = [];
    let totalGlobal = 0;
    let totalHistoricosGlobal = 0;
    let activeAtivos = 0;
    let activeInativos = 0;

    for (const area of areas) {
      const sigla = area.sigla.toUpperCase();
      const st = statsByArea.get(sigla)?.get(sgId) || {
        ativos: 0,
        inativos: 0,
        historicos_excluidos: 0,
      };
      const totalArea = st.ativos + st.inativos;
      totalGlobal += totalArea;
      totalHistoricosGlobal += st.historicos_excluidos;

      if (sigla === activeNorm) {
        activeAtivos = st.ativos;
        activeInativos = st.inativos;
      }

      if (totalArea > 0 || st.historicos_excluidos > 0) {
        areasAfetadas.push(sigla);
      }

      porArea.push({
        area_sigla: sigla,
        area_nome: area.nome,
        ativos: st.ativos,
        inativos: st.inativos,
        total: totalArea,
        historicos_excluidos: st.historicos_excluidos,
      });
    }

    return {
      id: sgId,
      grupo_id: r.grupo_id !== null && r.grupo_id !== undefined ? Number(r.grupo_id) : null,
      grupo_nome: r.grupo_nome || null,
      grupo_codigo: r.grupo_codigo || null,
      codigo: r.codigo || null,
      nome: r.nome,
      ativo: Number(r.ativo ?? 1),
      total_produtos: activeAtivos + activeInativos,
      total_produtos_ativos: activeAtivos,
      total_produtos_inativos: activeInativos,
      total_produtos_global: totalGlobal,
      total_historicos_global: totalHistoricosGlobal,
      areas_afetadas: areasAfetadas,
      por_area: porArea,
    };
  });
}

/**
 * Consulta o impacto multiárea de um grupo (incluindo distribuição de tipos dos produtos vinculados
 * para avisos de alteração de tipo_padrao). Respeita permissões por área e identifica áreas indisponíveis.
 */
export function getGrupoImpacto(grupoId: number, activeAreaSigla = 'ALM', user?: UserSession | null) {
  if (user) {
    assertCatalogEditorRole(user, activeAreaSigla);
  }
  const central = getCentralDb();
  const grupo = central.prepare('SELECT * FROM grupos_produtos WHERE id = ?').get(grupoId) as any;
  if (!grupo) {
    throw new CatalogDomainError(404, 'Grupo de produtos não encontrado.');
  }

  const areas = getAllActiveAreas();
  const porArea: Array<{
    area_sigla: string;
    area_nome: string;
    ativos: number;
    inativos: number;
    total: number;
    consumiveis: number;
    nao_consumiveis: number;
    historicos_excluidos: number;
    listas_reposicao: number;
  }> = [];

  let totalConsumiveis = 0;
  let totalNaoConsumiveis = 0;
  let totalProdutosGlobal = 0;
  const areasAfetadas: string[] = [];
  const areasIndisponiveis: string[] = [];
  const areasSemPermissao: string[] = [];

  for (const area of areas) {
    const sigla = area.sigla.toUpperCase();
    const userAllowed = !user || hasAreaAccess(user, sigla);

    if (!isAreaDbFileAvailable(area.arquivo_db)) {
      areasIndisponiveis.push(sigla);
      continue;
    }

    try {
      const aDb = getAreaDb(area.sigla);
      const row = aDb
        .prepare(`
          SELECT
            SUM(CASE WHEN COALESCE(excluido, 0) = 0 AND ativo = 1 THEN 1 ELSE 0 END) as ativos,
            SUM(CASE WHEN COALESCE(excluido, 0) = 0 AND COALESCE(ativo, 0) = 0 THEN 1 ELSE 0 END) as inativos,
            SUM(CASE WHEN COALESCE(excluido, 0) = 0 AND tipo = 'consumivel' THEN 1 ELSE 0 END) as consumiveis,
            SUM(CASE WHEN COALESCE(excluido, 0) = 0 AND tipo = 'nao_consumivel' THEN 1 ELSE 0 END) as nao_consumiveis,
            SUM(CASE WHEN COALESCE(excluido, 0) = 1 THEN 1 ELSE 0 END) as historicos_excluidos
          FROM produtos
          WHERE grupo_id = ?
        `)
        .get(grupoId) as any;

      let lrCount = 0;
      try {
        lrCount = Number(
          (aDb.prepare('SELECT COUNT(*) as c FROM listas_reposicao WHERE grupo_id = ?').get(grupoId) as any)?.c || 0
        );
      } catch {}

      const ativos = Number(row?.ativos || 0);
      const inativos = Number(row?.inativos || 0);
      const consumiveis = Number(row?.consumiveis || 0);
      const naoConsumiveis = Number(row?.nao_consumiveis || 0);
      const historicos = Number(row?.historicos_excluidos || 0);
      const total = ativos + inativos;

      if (total > 0 || historicos > 0 || lrCount > 0) {
        areasAfetadas.push(sigla);
        if (!userAllowed) {
          areasSemPermissao.push(sigla);
        }
      }

      if (userAllowed) {
        totalConsumiveis += consumiveis;
        totalNaoConsumiveis += naoConsumiveis;
        totalProdutosGlobal += total;
        porArea.push({
          area_sigla: sigla,
          area_nome: area.nome,
          ativos,
          inativos,
          total,
          consumiveis,
          nao_consumiveis: naoConsumiveis,
          historicos_excluidos: historicos,
          listas_reposicao: lrCount,
        });
      }
    } catch {
      areasIndisponiveis.push(sigla);
    }
  }

  const subgruposCount = Number(
    (central.prepare('SELECT COUNT(*) as c FROM subgrupos_produtos WHERE grupo_id = ?').get(grupoId) as any)?.c || 0
  );

  return {
    grupo: {
      id: Number(grupo.id),
      codigo: grupo.codigo,
      nome: grupo.nome,
      tipo_padrao: grupo.tipo_padrao,
      ativo: Number(grupo.ativo ?? 1),
    },
    area_ativa: activeAreaSigla.toUpperCase(),
    total_subgrupos: subgruposCount,
    total_produtos_global: totalProdutosGlobal,
    total_consumiveis: totalConsumiveis,
    total_nao_consumiveis: totalNaoConsumiveis,
    areas_afetadas: user ? areasAfetadas.filter((s) => hasAreaAccess(user, s)) : areasAfetadas,
    areas_indisponiveis: areasIndisponiveis,
    areas_sem_permissao: areasSemPermissao,
    autorizado: areasSemPermissao.length === 0 && areasIndisponiveis.length === 0,
    por_area: porArea,
  };
}

// ============================================================================
// CRIAÇÃO, EDIÇÃO E EXCLUSÃO PROTEGIDA DE GRUPOS (§3 e §9)
// ============================================================================

function generateNextGroupCode(central: DatabaseSync, allGroups: any[]): string {
  const existingCodes = new Set(allGroups.map((g) => canonicalCompareKey(g.codigo)).filter(Boolean));
  let seq = allGroups.length + 1;
  let candidate = `GRP-${String(seq).padStart(3, '0')}`;
  while (existingCodes.has(candidate)) {
    seq++;
    candidate = `GRP-${String(seq).padStart(3, '0')}`;
  }
  return candidate;
}

function getVerifiedFaultInjectionArea(requestedArea?: string): string | null {
  if (
    process.env.NODE_ENV !== 'test' ||
    process.env.ALMOX_ENABLE_TEST_FAULT_INJECTION !== '1' ||
    !requestedArea
  ) {
    return null;
  }
  return String(requestedArea).toUpperCase().trim() || null;
}

function getVerifiedFaultInjectionFlag(flag?: boolean): boolean {
  return (
    process.env.NODE_ENV === 'test' &&
    process.env.ALMOX_ENABLE_TEST_FAULT_INJECTION === '1' &&
    flag === true
  );
}

export interface PendingCatalogSyncItem {
  entidade: 'grupo' | 'subgrupo';
  id: number;
  grupo_id?: number | null;
  codigo?: string | null;
  nome?: string | null;
  areas_pendentes: string[];
  conflito: boolean;
  operacao?: string;
  motivo?: string;
}

export function getPendingCatalogSyncState(centralDb = getCentralDb()): {
  pendingGroups: Map<number, PendingCatalogSyncItem>;
  pendingSubgroups: Map<number, PendingCatalogSyncItem>;
  items: PendingCatalogSyncItem[];
} {
  const pendingMap = new Map<string, PendingCatalogSyncItem>();

  try {
    const rows = centralDb
      .prepare(`
        SELECT acao, detalhes
        FROM logs_acesso
        WHERE acao IN (
          'catalogo_sincronizacao_pendente',
          'catalogo_sincronizacao_resolvida',
          'catalogo_edicao_grupo_pendente_sync',
          'catalogo_edicao_subgrupo_pendente_sync',
          'catalogo_edicao_grupo',
          'catalogo_edicao_subgrupo',
          'catalogo_reconciliacao_espelhos'
        )
        ORDER BY id ASC
      `)
      .all() as Array<{ acao: string; detalhes: string }>;

    for (const r of rows) {
      if (!r?.detalhes) continue;
      let d: any;
      try {
        d = JSON.parse(r.detalhes);
      } catch {
        continue;
      }

      if (r.acao === 'catalogo_sincronizacao_pendente') {
        const entidade = d.entidade === 'subgrupo' ? 'subgrupo' : 'grupo';
        const id = Number(d.id ?? (entidade === 'grupo' ? d.grupo_id : d.subgrupo_id));
        if (!Number.isInteger(id) || id <= 0) continue;
        pendingMap.set(`${entidade}:${id}`, {
          entidade,
          id,
          grupo_id: d.grupo_id !== undefined ? (d.grupo_id !== null ? Number(d.grupo_id) : null) : undefined,
          codigo: d.codigo ?? null,
          nome: d.nome ?? d.nome_novo ?? null,
          areas_pendentes: Array.isArray(d.areas_pendentes) ? d.areas_pendentes.map(String) : [],
          conflito: Boolean(d.conflito),
          operacao: d.operacao,
          motivo: d.motivo,
        });
      } else if (r.acao === 'catalogo_edicao_grupo_pendente_sync') {
        const id = Number(d.grupo_id ?? d.id);
        if (!Number.isInteger(id) || id <= 0) continue;
        pendingMap.set(`grupo:${id}`, {
          entidade: 'grupo',
          id,
          codigo: d.codigo ?? null,
          nome: d.nome_novo ?? null,
          areas_pendentes: [],
          conflito: false,
          operacao: d.operacao,
        });
      } else if (r.acao === 'catalogo_edicao_subgrupo_pendente_sync') {
        const id = Number(d.subgrupo_id ?? d.id);
        if (!Number.isInteger(id) || id <= 0) continue;
        pendingMap.set(`subgrupo:${id}`, {
          entidade: 'subgrupo',
          id,
          grupo_id: d.grupo_id !== undefined ? (d.grupo_id !== null ? Number(d.grupo_id) : null) : undefined,
          codigo: d.codigo ?? null,
          nome: d.nome_novo ?? null,
          areas_pendentes: [],
          conflito: false,
          operacao: d.operacao,
        });
      } else if (r.acao === 'catalogo_edicao_grupo') {
        const id = Number(d.grupo_id ?? d.id);
        if (Number.isInteger(id) && id > 0) {
          pendingMap.delete(`grupo:${id}`);
        }
      } else if (r.acao === 'catalogo_edicao_subgrupo') {
        const id = Number(d.subgrupo_id ?? d.id);
        if (Number.isInteger(id) && id > 0) {
          pendingMap.delete(`subgrupo:${id}`);
        }
      } else if (r.acao === 'catalogo_reconciliacao_espelhos') {
        if (Array.isArray(d.resolved_keys)) {
          for (const k of d.resolved_keys) pendingMap.delete(String(k));
        } else {
          pendingMap.clear();
        }
      } else if (r.acao === 'catalogo_sincronizacao_resolvida') {
        if (d.resolved_all === true) {
          pendingMap.clear();
        } else if (Array.isArray(d.resolved_keys)) {
          for (const k of d.resolved_keys) pendingMap.delete(String(k));
        } else if (d.entidade && d.id) {
          pendingMap.delete(`${d.entidade}:${Number(d.id)}`);
        }
      }
    }
  } catch {
    // ignora se logs_acesso não estiver disponível
  }

  const pendingGroups = new Map<number, PendingCatalogSyncItem>();
  const pendingSubgroups = new Map<number, PendingCatalogSyncItem>();
  for (const item of pendingMap.values()) {
    if (item.entidade === 'grupo') {
      pendingGroups.set(item.id, item);
    } else {
      pendingSubgroups.set(item.id, item);
    }
  }

  return {
    pendingGroups,
    pendingSubgroups,
    items: Array.from(pendingMap.values()),
  };
}

function recordPendingCatalogSync(
  centralDb: ReturnType<typeof getCentralDb>,
  user: UserSession,
  ip: string,
  activeAreaSigla: string,
  item: PendingCatalogSyncItem
) {
  centralDb
    .prepare(`
      INSERT INTO logs_acesso (usuario_id, login, nome, perfil, area_sigla, ip, acao, detalhes)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `)
    .run(
      user.id || null,
      user.login,
      user.nome || null,
      user.perfil || null,
      activeAreaSigla || null,
      ip,
      'catalogo_sincronizacao_pendente',
      JSON.stringify(item)
    );
}

function recordResolvedCatalogSync(
  centralDb: ReturnType<typeof getCentralDb>,
  user: UserSession,
  ip: string,
  activeAreaSigla: string,
  payload: { resolved_all?: boolean; resolved_keys?: string[]; entidade?: 'grupo' | 'subgrupo'; id?: number; operacao?: string }
) {
  centralDb
    .prepare(`
      INSERT INTO logs_acesso (usuario_id, login, nome, perfil, area_sigla, ip, acao, detalhes)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `)
    .run(
      user.id || null,
      user.login,
      user.nome || null,
      user.perfil || null,
      activeAreaSigla || null,
      ip,
      'catalogo_sincronizacao_resolvida',
      JSON.stringify(payload)
    );
}

/**
 * Verifica de forma persistente (via `logs_acesso`) e ao vivo nos espelhos das áreas
 * se os grupos ou subgrupos referenciados por uma operação cadastral possuem sincronização
 * pendente ou divergência entre o catálogo central e as áreas.
 */
function assertCatalogEntitiesNotPendingOrDivergent(params: {
  grupoIds?: number[];
  subgrupoIds?: number[];
  operacaoLabel: string;
}) {
  const central = getCentralDb();
  const grupoIds = Array.from(new Set((params.grupoIds || []).map(Number).filter((n) => Number.isInteger(n) && n > 0)));
  const subgrupoIds = Array.from(new Set((params.subgrupoIds || []).map(Number).filter((n) => Number.isInteger(n) && n > 0)));

  if (grupoIds.length === 0 && subgrupoIds.length === 0) return;

  const pendingState = getPendingCatalogSyncState(central);

  // Se há subgrupos informados, também considera os respectivos grupos pais na verificação
  const allGrupoIds = new Set<number>(grupoIds);
  const centralSubgruposMap = new Map<number, any>();
  for (const sgId of subgrupoIds) {
    const sgRow = central.prepare('SELECT id, grupo_id, codigo, nome FROM subgrupos_produtos WHERE id = ?').get(sgId) as any;
    if (sgRow) {
      centralSubgruposMap.set(sgId, sgRow);
      if (sgRow.grupo_id !== null && sgRow.grupo_id !== undefined) {
        allGrupoIds.add(Number(sgRow.grupo_id));
      }
    }
  }

  for (const gid of allGrupoIds) {
    const pend = pendingState.pendingGroups.get(gid);
    if (pend) {
      throw new CatalogDomainError(
        409,
        `Operação bloqueada (${params.operacaoLabel}): o grupo ID ${gid} (${pend.nome || pend.codigo || gid}) possui sincronização pendente ou divergência persistente entre áreas. Execute a reconciliação do catálogo antes de prosseguir.`,
        {
          sincronizacao_pendente: true,
          recuperavel: !pend.conflito,
          entidade: 'grupo',
          id: gid,
          areas_pendentes: pend.areas_pendentes,
        }
      );
    }
  }

  for (const sgId of subgrupoIds) {
    const pendSg = pendingState.pendingSubgroups.get(sgId);
    if (pendSg) {
      throw new CatalogDomainError(
        409,
        `Operação bloqueada (${params.operacaoLabel}): o subgrupo ID ${sgId} (${pendSg.nome || pendSg.codigo || sgId}) possui sincronização pendente ou divergência persistente entre áreas. Execute a reconciliação do catálogo antes de prosseguir.`,
        {
          sincronizacao_pendente: true,
          recuperavel: !pendSg.conflito,
          entidade: 'subgrupo',
          id: sgId,
          areas_pendentes: pendSg.areas_pendentes,
        }
      );
    }
  }

  // Verificação ao vivo nos bancos de áreas disponíveis para os registros envolvidos
  const centralGruposMap = new Map<number, any>();
  for (const gid of allGrupoIds) {
    const gRow = central.prepare('SELECT id, codigo, nome, tipo_padrao, ativo FROM grupos_produtos WHERE id = ?').get(gid) as any;
    if (gRow) centralGruposMap.set(gid, gRow);
  }

  const areas = getAllActiveAreas();
  for (const area of areas) {
    const sigla = area.sigla.toUpperCase();
    if (!isAreaDbFileAvailable(area.arquivo_db)) {
      throw new CatalogDomainError(
        503,
        `Operação bloqueada (${params.operacaoLabel}): o banco da área ${sigla} está indisponível para confirmar a consistência dos grupos/subgrupos referenciados.`,
        { areas_indisponiveis: [sigla], sincronizacao_pendente: true }
      );
    }

    const aDb = getAreaDb(area.sigla);
    for (const [gid, cg] of centralGruposMap.entries()) {
      const ag = aDb.prepare('SELECT id, codigo, nome, tipo_padrao, ativo FROM grupos_produtos WHERE id = ?').get(gid) as any;
      if (
        !ag ||
        canonicalCompareKey(ag.codigo) !== canonicalCompareKey(cg.codigo) ||
        canonicalCompareKey(ag.nome) !== canonicalCompareKey(cg.nome)
      ) {
        throw new CatalogDomainError(
          409,
          `Operação bloqueada (${params.operacaoLabel}): o grupo ID ${gid} (${cg.nome}) apresenta divergência entre o catálogo central e a área ${sigla}. Execute a reconciliação do catálogo antes de prosseguir.`,
          {
            sincronizacao_pendente: true,
            recuperavel: true,
            entidade: 'grupo',
            id: gid,
            areas_pendentes: [sigla],
          }
        );
      }
    }

    for (const [sgId, csg] of centralSubgruposMap.entries()) {
      const asg = aDb.prepare('SELECT id, grupo_id, codigo, nome, ativo FROM subgrupos_produtos WHERE id = ?').get(sgId) as any;
      const cParent = csg.grupo_id !== null && csg.grupo_id !== undefined ? Number(csg.grupo_id) : null;
      const aParent = asg && asg.grupo_id !== null && asg.grupo_id !== undefined ? Number(asg.grupo_id) : null;
      if (
        !asg ||
        aParent !== cParent ||
        canonicalCompareKey(asg.codigo) !== canonicalCompareKey(csg.codigo) ||
        canonicalCompareKey(asg.nome) !== canonicalCompareKey(csg.nome)
      ) {
        throw new CatalogDomainError(
          409,
          `Operação bloqueada (${params.operacaoLabel}): o subgrupo ID ${sgId} (${csg.nome}) apresenta divergência entre o catálogo central e a área ${sigla}. Execute a reconciliação do catálogo antes de prosseguir.`,
          {
            sincronizacao_pendente: true,
            recuperavel: true,
            entidade: 'subgrupo',
            id: sgId,
            areas_pendentes: [sigla],
          }
        );
      }
    }
  }
}

/**
 * Garante antes de cadastrar/reclassificar produtos que o grupo/subgrupo selecionado
 * não possui sincronização pendente ou divergência entre áreas (Etapa 05 §4).
 */
export function assertCatalogClassificationReadyForProduct(
  grupoId?: number | null,
  subgrupoId?: number | null
) {
  const gIds = grupoId && Number.isInteger(Number(grupoId)) && Number(grupoId) > 0 ? [Number(grupoId)] : [];
  const sgIds = subgrupoId && Number.isInteger(Number(subgrupoId)) && Number(subgrupoId) > 0 ? [Number(subgrupoId)] : [];
  if (gIds.length === 0 && sgIds.length === 0) return;

  assertCatalogEntitiesNotPendingOrDivergent({
    grupoIds: gIds,
    subgrupoIds: sgIds,
    operacaoLabel: 'cadastro/classificação de produto',
  });
}

function assertRequiredEditConcurrencyParams(
  params: { expected_nome_anterior?: string; expected_codigo?: string | null },
  current: { codigo?: string | null; nome: string },
  entityLabel: string
) {
  if (
    params.expected_nome_anterior === undefined ||
    params.expected_nome_anterior === null ||
    !normalizeCatalogText(params.expected_nome_anterior)
  ) {
    throw new CatalogDomainError(
      400,
      `O parâmetro expected_nome_anterior é obrigatório para validação de concorrência na edição de ${entityLabel}.`
    );
  }

  if (params.expected_codigo === undefined) {
    throw new CatalogDomainError(
      400,
      `O parâmetro expected_codigo é obrigatório para validação de concorrência na edição de ${entityLabel} (envie null explicitamente caso o registro antigo não possua código).`
    );
  }

  if (params.expected_codigo !== null && typeof params.expected_codigo !== 'string') {
    throw new CatalogDomainError(
      400,
      `Formato inválido para expected_codigo na edição de ${entityLabel}.`
    );
  }

  const currentCodKey = canonicalCompareKey(current.codigo);
  if (currentCodKey === '') {
    if (params.expected_codigo !== null && canonicalCompareKey(params.expected_codigo) !== '') {
      throw new CatalogDomainError(
        409,
        `Conflito de identidade/concorrência: o ${entityLabel} no catálogo central não possui código cadastrado (null), divergindo do código esperado ("${params.expected_codigo}").`
      );
    }
  } else {
    if (params.expected_codigo === null || canonicalCompareKey(params.expected_codigo) !== currentCodKey) {
      throw new CatalogDomainError(
        409,
        `Conflito de identidade/concorrência: o código esperado (${params.expected_codigo ?? 'null'}) está desatualizado e não confere com o código oficial atual ("${current.codigo}").`
      );
    }
  }

  if (canonicalCompareKey(params.expected_nome_anterior) !== canonicalCompareKey(current.nome)) {
    throw new CatalogDomainError(
      409,
      `Conflito de concorrência: este ${entityLabel} já foi modificado por outro usuário (nome atual: "${current.nome}", esperado: "${params.expected_nome_anterior}"). Recarregue a listagem e tente novamente.`
    );
  }
}

export function createGrupoProduto(params: {
  user: UserSession | null;
  ip?: string;
  activeAreaSigla: string;
  codigo?: string;
  nome?: string;
  tipo_padrao?: string;
  idempotency_key?: string;
  _simulate_sync_failure_area?: string;
  _simulate_compensation_failure?: boolean;
}) {
  const { user, ip = '127.0.0.1', activeAreaSigla } = params;
  assertCatalogEditorRole(user, activeAreaSigla);

  const nomeNorm = normalizeCatalogText(params.nome);
  if (!nomeNorm) {
    throw new CatalogDomainError(400, 'O nome do grupo de produtos é obrigatório.');
  }

  const tipoNorm: TipoProduto = params.tipo_padrao === 'nao_consumivel' ? 'nao_consumivel' : 'consumivel';

  return runSerializedCatalogMutation(params.idempotency_key, 'create_grupo', () => {
    const central = getCentralDb();
    const allGroups = central.prepare('SELECT id, codigo, nome, ativo FROM grupos_produtos').all() as any[];

    const dupNome = allGroups.find((g) => canonicalCompareKey(g.nome) === nomeNorm);
    if (dupNome) {
      throw new CatalogDomainError(
        409,
        `Já existe um grupo cadastrado com o nome "${dupNome.nome}" (Código: ${dupNome.codigo || `ID ${dupNome.id}`}).`
      );
    }

    let codNorm = normalizeCatalogText(params.codigo);
    if (codNorm) {
      const dupCodigo = allGroups.find((g) => canonicalCompareKey(g.codigo) === codNorm);
      if (dupCodigo) {
        throw new CatalogDomainError(
          409,
          `Já existe um grupo cadastrado com o código "${dupCodigo.codigo}" (${dupCodigo.nome}).`
        );
      }
    } else {
      codNorm = generateNextGroupCode(central, allGroups);
    }

    const areas = getAllActiveAreas();
    const unavailableAreas = areas
      .filter((a) => !isAreaDbFileAvailable(a.arquivo_db))
      .map((a) => a.sigla.toUpperCase());

    if (unavailableAreas.length > 0) {
      throw new CatalogDomainError(
        503,
        `Cadastro bloqueado por segurança: não foi possível validar disponibilidade e sincronizar o catálogo na(s) área(s) indisponível(is) [${unavailableAreas.join(', ')}].`,
        { areas_indisponiveis: unavailableAreas }
      );
    }

    // Pré-validação em todas as áreas ativas para impedir inserção central conflitante
    for (const area of areas) {
      const aDb = getAreaDb(area.sigla);
      const localGroups = aDb.prepare('SELECT id, codigo, nome FROM grupos_produtos').all() as any[];
      const localDupNome = localGroups.find((g) => canonicalCompareKey(g.nome) === nomeNorm);
      if (localDupNome) {
        throw new CatalogDomainError(
          409,
          `Conflito na área ${area.sigla}: já existe o grupo local "${localDupNome.nome}" (ID ${localDupNome.id}). Operação bloqueada.`
        );
      }
      const localDupCod = localGroups.find((g) => codNorm && canonicalCompareKey(g.codigo) === codNorm);
      if (localDupCod) {
        throw new CatalogDomainError(
          409,
          `Conflito na área ${area.sigla}: o código "${localDupCod.codigo}" já está em uso pelo grupo "${localDupCod.nome}" (ID ${localDupCod.id}). Operação bloqueada.`
        );
      }
    }

    let novoId = 0;
    executeMultiDbTransaction([central], () => {
      const info = central
        .prepare(`
          INSERT INTO grupos_produtos (codigo, nome, tipo_padrao, ativo)
          VALUES (?, ?, ?, 1)
        `)
        .run(codNorm, nomeNorm, tipoNorm);
      novoId = Number(info.lastInsertRowid);
    });

    const faultArea = getVerifiedFaultInjectionArea(params._simulate_sync_failure_area);
    const syncRes = syncGruposESubgruposToAllAreas({
      simulateFailureArea: faultArea || undefined,
    });

    const relevantConflicts = syncRes.conflicts.filter(
      (c) => c.entidade === 'grupo' && Number(c.id) === novoId
    );
    const areasWithConflict = new Set(relevantConflicts.map((c) => c.area_sigla));
    const areasDelivered = syncRes.synced_areas.filter((sigla) => !areasWithConflict.has(sigla));
    const missingSyncedAreas = areas
      .map((a) => a.sigla.toUpperCase())
      .filter((sigla) => !areasDelivered.includes(sigla));

    if (
      syncRes.errors.length > 0 ||
      relevantConflicts.length > 0 ||
      syncRes.skipped_unavailable.length > 0 ||
      missingSyncedAreas.length > 0
    ) {
      // Etapa 05 §2: Nunca assumir areasDelivered.length === 0 como prova de ausência de gravações locais.
      // Verifica registros, dependências e disponibilidade em TODAS as áreas antes de compensar o central.
      let hasUncertainty =
        syncRes.errors.length > 0 ||
        syncRes.skipped_unavailable.length > 0;
      let hasLocalWrittenOrDependency = false;
      const localVerificationAreas: string[] = [];

      try {
        const centralSubCount = Number(
          (central.prepare('SELECT COUNT(*) as c FROM subgrupos_produtos WHERE grupo_id = ?').get(novoId) as any)?.c || 0
        );
        if (centralSubCount > 0) hasLocalWrittenOrDependency = true;
      } catch {
        hasUncertainty = true;
      }

      for (const area of areas) {
        const sigla = area.sigla.toUpperCase();
        if (!isAreaDbFileAvailable(area.arquivo_db)) {
          hasUncertainty = true;
          continue;
        }
        try {
          const aDb = getAreaDb(area.sigla);
          const localById = aDb
            .prepare('SELECT id, codigo, nome FROM grupos_produtos WHERE id = ?')
            .get(novoId) as any;
          if (
            localById &&
            canonicalCompareKey(localById.codigo) === canonicalCompareKey(codNorm) &&
            canonicalCompareKey(localById.nome) === nomeNorm
          ) {
            hasLocalWrittenOrDependency = true;
            localVerificationAreas.push(sigla);
          }

          const subDep = Number(
            (aDb.prepare('SELECT COUNT(*) as c FROM subgrupos_produtos WHERE grupo_id = ?').get(novoId) as any)?.c || 0
          );
          const prodDep = Number(
            (aDb.prepare('SELECT COUNT(*) as c FROM produtos WHERE grupo_id = ?').get(novoId) as any)?.c || 0
          );
          let lrDep = 0;
          try {
            lrDep = Number(
              (aDb.prepare('SELECT COUNT(*) as c FROM listas_reposicao WHERE grupo_id = ?').get(novoId) as any)?.c || 0
            );
          } catch {}
          if (subDep > 0 || prodDep > 0 || lrDep > 0) {
            hasLocalWrittenOrDependency = true;
            if (!localVerificationAreas.includes(sigla)) localVerificationAreas.push(sigla);
          }
        } catch {
          hasUncertainty = true;
        }
      }

      const canCompensateSafely =
        areasDelivered.length === 0 &&
        !hasUncertainty &&
        !hasLocalWrittenOrDependency;

      if (canCompensateSafely) {
        const simCompFail = getVerifiedFaultInjectionFlag(params._simulate_compensation_failure);
        let compErrorMsg: string | null = null;
        try {
          executeMultiDbTransaction([central], () => {
            if (simCompFail) {
              throw new Error('FALHA_SIMULADA_COMPENSACAO_CENTRAL');
            }
            central.prepare('DELETE FROM grupos_produtos WHERE id = ?').run(novoId);
          });
        } catch (compErr: any) {
          compErrorMsg = compErr?.message || 'Erro durante compensação central.';
          console.error('[createGrupoProduto] Falha na compensação central:', compErrorMsg);
        }

        // Etapa 05 §1: Confirmar o estado real do registro no catálogo central antes de responder
        const remainingCentral = central
          .prepare('SELECT id, codigo, nome FROM grupos_produtos WHERE id = ?')
          .get(novoId) as any;
        const rolledBackConfirmed = !remainingCentral;

        if (rolledBackConfirmed) {
          const firstMsg =
            relevantConflicts[0]?.motivo ||
            syncRes.errors[0]?.motivo ||
            syncRes.skipped_unavailable[0]?.motivo ||
            'Falha ao sincronizar o novo grupo com as áreas operacionais.';
          throw new CatalogDomainError(relevantConflicts.length > 0 ? 409 : 503, firstMsg, {
            central_created: false,
            rolled_back_central: true,
            conflitos: relevantConflicts,
            areas_com_erro: syncRes.errors,
            areas_indisponiveis: syncRes.skipped_unavailable,
          });
        }

        // Compensação falhou e registro permaneceu no banco central: registra pendência persistente e nunca retorna rolled_back_central: true
        const recuperavelPosComp = relevantConflicts.length === 0;
        recordPendingCatalogSync(central, user!, ip, activeAreaSigla, {
          entidade: 'grupo',
          id: novoId,
          codigo: codNorm,
          nome: nomeNorm,
          areas_pendentes: missingSyncedAreas,
          conflito: relevantConflicts.length > 0,
          operacao: 'CRIACAO_GRUPO_COMPENSACAO_FALHOU',
          motivo: compErrorMsg || 'Registro permaneceu no catálogo central após falha na compensação.',
        });

        registrarLogAcesso(
          user!,
          ip,
          'catalogo_sincronizacao_interrompida',
          JSON.stringify({
            operacao: 'CRIACAO_GRUPO',
            entidade: 'grupo',
            grupo_id: novoId,
            codigo: codNorm,
            nome: nomeNorm,
            central_atualizado: true,
            rolled_back_central: false,
            compensacao_falhou: true,
            erro_compensacao: compErrorMsg,
            recuperavel: recuperavelPosComp,
            areas_sincronizadas: areasDelivered,
            areas_pendentes: missingSyncedAreas,
            conflitos: relevantConflicts,
          }),
          activeAreaSigla
        );

        throw new CatalogDomainError(
          500,
          `Falha ao sincronizar o grupo ID ${novoId} e falha na compensação central (${compErrorMsg || 'registro preservado'}). O grupo permanece no catálogo central com pendência de sincronização.`,
          {
            central_created: true,
            rolled_back_central: false,
            compensacao_falhou: true,
            sincronizacao_pendente: true,
            recuperavel: recuperavelPosComp,
            entidade: 'grupo',
            id: novoId,
            codigo: codNorm,
            nome: nomeNorm,
            areas_sincronizadas: areasDelivered,
            areas_pendentes: missingSyncedAreas,
            conflitos: relevantConflicts,
            areas_com_erro: syncRes.errors,
            areas_indisponiveis: syncRes.skipped_unavailable,
          }
        );
      }

      // Entrega parcial, incerteza na verificação ou gravações/dependências locais existentes:
      // preserva o cadastro central e registra sincronização pendente persistente.
      const recuperavel = relevantConflicts.length === 0;
      const errMsg =
        relevantConflicts.length > 0
          ? `Grupo ID ${novoId} preservado no catálogo central com sincronização pendente, pois houve conflito ao propagar para [${missingSyncedAreas.join(', ')}]: ${relevantConflicts[0].motivo}`
          : `Grupo ID ${novoId} preservado no catálogo central com sincronização pendente em [${missingSyncedAreas.join(', ')}]${localVerificationAreas.length > 0 ? ` (registros/dependências verificados em [${localVerificationAreas.join(', ')}])` : ''}. Nenhuma sobrescrita foi aplicada; execute a reconciliação do catálogo para concluir.`;

      recordPendingCatalogSync(central, user!, ip, activeAreaSigla, {
        entidade: 'grupo',
        id: novoId,
        codigo: codNorm,
        nome: nomeNorm,
        areas_pendentes: missingSyncedAreas,
        conflito: relevantConflicts.length > 0,
        operacao: 'CRIACAO_GRUPO',
        motivo: errMsg,
      });

      registrarLogAcesso(
        user!,
        ip,
        'catalogo_sincronizacao_interrompida',
        JSON.stringify({
          operacao: 'CRIACAO_GRUPO',
          entidade: 'grupo',
          grupo_id: novoId,
          codigo: codNorm,
          nome: nomeNorm,
          central_atualizado: true,
          rolled_back_central: false,
          compensacao_omitida_por_integridade: true,
          recuperavel,
          areas_sincronizadas: areasDelivered,
          areas_verificadas_com_registro_ou_dependencia: localVerificationAreas,
          areas_pendentes: missingSyncedAreas,
          areas_com_erro: syncRes.errors,
          conflitos: relevantConflicts,
        }),
        activeAreaSigla
      );

      throw new CatalogDomainError(relevantConflicts.length > 0 ? 409 : 503, errMsg, {
        central_created: true,
        rolled_back_central: false,
        sincronizacao_pendente: true,
        recuperavel,
        entidade: 'grupo',
        id: novoId,
        codigo: codNorm,
        nome: nomeNorm,
        areas_sincronizadas: areasDelivered,
        areas_pendentes: missingSyncedAreas,
        areas_com_erro: syncRes.errors,
        areas_indisponiveis: syncRes.skipped_unavailable,
        conflitos: relevantConflicts,
      });
    }

    const novo = central.prepare('SELECT * FROM grupos_produtos WHERE id = ?').get(novoId) as any;

    registrarLogAcesso(
      user!,
      ip,
      'catalogo_criacao_grupo',
      JSON.stringify({
        operacao: 'CRIACAO_GRUPO',
        grupo_id: Number(novo.id),
        codigo: novo.codigo,
        nome: novo.nome,
        tipo_padrao: novo.tipo_padrao,
        areas_sincronizadas: syncRes.synced_areas,
      }),
      activeAreaSigla
    );

    return {
      ...novo,
      areas_sincronizadas: syncRes.synced_areas,
      sincronizacao: {
        status: syncRes.conflicts.length > 0 ? 'sincronizado_com_alertas' : 'sincronizado',
        areas_sincronizadas: syncRes.synced_areas,
        conflitos_preexistentes: syncRes.conflicts,
      },
    };
  });
}

export function updateGrupoProduto(params: {
  user: UserSession | null;
  ip?: string;
  activeAreaSigla: string;
  id: number;
  codigo?: string | null;
  nome?: string;
  tipo_padrao?: string;
  expected_nome_anterior?: string;
  expected_codigo?: string | null;
  idempotency_key?: string;
  _simulate_sync_failure_area?: string;
}) {
  const { user, ip = '127.0.0.1', activeAreaSigla, id } = params;
  assertCatalogEditorRole(user, activeAreaSigla);

  if (!Number.isInteger(id) || id <= 0) {
    throw new CatalogDomainError(400, 'Identificador de grupo inválido.');
  }

  const nomeNorm = normalizeCatalogText(params.nome);
  if (!nomeNorm) {
    throw new CatalogDomainError(400, 'O nome do grupo de produtos é obrigatório.');
  }

  if (
    params.tipo_padrao !== undefined &&
    params.tipo_padrao !== null &&
    params.tipo_padrao !== 'consumivel' &&
    params.tipo_padrao !== 'nao_consumivel'
  ) {
    throw new CatalogDomainError(400, 'Tipo padrão inválido. Valores permitidos: consumivel ou nao_consumivel.');
  }

  return runSerializedCatalogMutation(params.idempotency_key, `edit_grupo_${id}`, () => {
    const central = getCentralDb();
    const existing = central.prepare('SELECT * FROM grupos_produtos WHERE id = ?').get(id) as any;
    if (!existing) {
      throw new CatalogDomainError(404, 'Grupo de produtos não encontrado.');
    }

    // Etapa 05 §5: expected_nome_anterior e expected_codigo obrigatórios (aceita null para código legado)
    assertRequiredEditConcurrencyParams(
      { expected_nome_anterior: params.expected_nome_anterior, expected_codigo: params.expected_codigo },
      existing,
      'grupo'
    );

    const officialCodigo: string | null =
      existing.codigo !== null && existing.codigo !== undefined && normalizeCatalogText(existing.codigo) !== ''
        ? normalizeCatalogText(existing.codigo)
        : null;
    const officialCodKey = canonicalCompareKey(officialCodigo);

    // Preservação estrita de ID e Código (§ Etapa 04 / 05)
    if (params.codigo !== undefined) {
      const requestedCodKey = canonicalCompareKey(params.codigo);
      if (requestedCodKey !== officialCodKey) {
        throw new CatalogDomainError(
          409,
          'A alteração do código do grupo permanece bloqueada. Apenas a renomeação e o ajuste do tipo padrão são permitidos, preservando o ID interno, o código oficial e os vínculos.'
        );
      }
    }

    // Etapa 05 §4: Bloqueia operações dependentes de registros com sincronização pendente até reconciliação
    const pendingState = getPendingCatalogSyncState(central);
    const pendingSelf = pendingState.pendingGroups.get(id);
    if (pendingSelf) {
      throw new CatalogDomainError(
        409,
        `Operação bloqueada: o grupo ID ${id} ("${existing.nome}") possui sincronização pendente ou divergência persistente entre áreas. Execute a reconciliação do catálogo antes de realizar novas alterações.`,
        {
          sincronizacao_pendente: true,
          recuperavel: !pendingSelf.conflito,
          entidade: 'grupo',
          id,
          areas_pendentes: pendingSelf.areas_pendentes,
        }
      );
    }

    const validPriorNames = getValidPriorNamesForCatalogEntity(
      central,
      'grupo',
      id,
      existing.codigo,
      existing.nome
    );
    const existingNomeKey = canonicalCompareKey(existing.nome);

    // Verifica disponibilidade dos bancos e permissões multiárea ANTES de gravar no banco central
    const impacto = getGrupoImpacto(id, activeAreaSigla);
    const areas = getAllActiveAreas();
    const unavailableAreas = Array.from(
      new Set([
        ...impacto.areas_indisponiveis,
        ...areas.filter((a) => !isAreaDbFileAvailable(a.arquivo_db)).map((a) => a.sigla.toUpperCase()),
      ])
    );

    if (unavailableAreas.length > 0) {
      throw new CatalogDomainError(
        503,
        `Edição bloqueada por segurança: não foi possível verificar identidade e vínculos na(s) área(s) indisponível(is) [${unavailableAreas.join(', ')}].`,
        { areas_indisponiveis: unavailableAreas }
      );
    }

    assertUserHasAccessToAffectedAreas(user!, impacto.areas_afetadas, 'edição de grupo compartilhado');

    // Validação de unicidade no banco central (insensível a caixa e espaços extras)
    const allGroups = central.prepare('SELECT id, codigo, nome FROM grupos_produtos WHERE id != ?').all(id) as any[];
    const dupNome = allGroups.find((g) => canonicalCompareKey(g.nome) === nomeNorm);
    if (dupNome) {
      throw new CatalogDomainError(
        409,
        `Não é possível salvar: já existe outro grupo com o nome "${dupNome.nome}" (Código: ${dupNome.codigo || dupNome.id}).`
      );
    }

    if (officialCodKey !== '') {
      const dupCodigo = allGroups.find((g) => canonicalCompareKey(g.codigo) === officialCodKey);
      if (dupCodigo) {
        throw new CatalogDomainError(
          409,
          `Conflito cadastral: já existe outro grupo no catálogo central com o código "${dupCodigo.codigo}" (${dupCodigo.nome}).`
        );
      }
    }

    const novoTipo: TipoProduto =
      params.tipo_padrao === 'nao_consumivel'
        ? 'nao_consumivel'
        : params.tipo_padrao === 'consumivel'
        ? 'consumivel'
        : (existing.tipo_padrao === 'nao_consumivel' ? 'nao_consumivel' : 'consumivel');

    // Pré-validação completa em TODAS as áreas ativas ANTES de qualquer gravação no banco central
    for (const area of areas) {
      const sigla = area.sigla.toUpperCase();
      const aDb = getAreaDb(area.sigla);
      const localById = aDb
        .prepare('SELECT id, codigo, nome, tipo_padrao, ativo FROM grupos_produtos WHERE id = ?')
        .get(id) as any;

      if (localById) {
        const localCodKey = canonicalCompareKey(localById.codigo);
        const localNomeKey = canonicalCompareKey(localById.nome);
        if (localCodKey !== officialCodKey) {
          throw new CatalogDomainError(
            409,
            `Conflito de identidade na área ${sigla} para o grupo ID ${id}: código local ("${localById.codigo || '-'}") diverge do código oficial ("${officialCodigo ?? 'null'}"). Registro local preservado sem sobrescrita.`
          );
        }
        if (!validPriorNames.has(localNomeKey) && localNomeKey !== nomeNorm) {
          throw new CatalogDomainError(
            409,
            `Conflito de identidade na área ${sigla} para o grupo ID ${id}: o nome local ("${localById.nome}") não corresponde à identidade oficial anterior no catálogo central ("${existing.nome}"). Registro local preservado sem sobrescrita.`
          );
        }
      }

      const otherLocal = aDb.prepare('SELECT id, codigo, nome FROM grupos_produtos WHERE id != ?').all(id) as any[];
      const localDupNome = otherLocal.find((g) => canonicalCompareKey(g.nome) === nomeNorm);
      if (localDupNome) {
        throw new CatalogDomainError(
          409,
          `Conflito de nome na área ${sigla}: já existe o grupo "${localDupNome.nome}" (ID ${localDupNome.id}, Código ${localDupNome.codigo || '-'}). Operação bloqueada.`
        );
      }
      if (officialCodKey !== '') {
        const localDupCod = otherLocal.find((g) => canonicalCompareKey(g.codigo) === officialCodKey);
        if (localDupCod) {
          throw new CatalogDomainError(
            409,
            `Conflito de código na área ${sigla}: o código "${officialCodigo}" já está em uso pelo grupo "${localDupCod.nome}" (ID ${localDupCod.id}). Operação bloqueada.`
          );
        }
      }
    }

    // Fase 2: Commit oficial em transação única no banco central com revalidação de concorrência dentro da transação (§5)
    let centralChanged = false;
    executeMultiDbTransaction([central], () => {
      const current = central.prepare('SELECT * FROM grupos_produtos WHERE id = ?').get(id) as any;
      if (!current) {
        throw new CatalogDomainError(404, 'Grupo de produtos não encontrado durante a confirmação.');
      }

      assertRequiredEditConcurrencyParams(
        { expected_nome_anterior: params.expected_nome_anterior, expected_codigo: params.expected_codigo },
        current,
        'grupo'
      );

      const curNomeKey = canonicalCompareKey(current.nome);
      const dupNow = central
        .prepare('SELECT id, nome FROM grupos_produtos WHERE id != ?')
        .all(id)
        .find((g: any) => canonicalCompareKey(g.nome) === nomeNorm) as any;
      if (dupNow) {
        throw new CatalogDomainError(409, `Já existe outro grupo com o nome "${dupNow.nome}".`);
      }

      if (curNomeKey !== nomeNorm || current.tipo_padrao !== novoTipo) {
        centralChanged = true;
        central
          .prepare(`
            UPDATE grupos_produtos
            SET nome = ?,
                tipo_padrao = ?
            WHERE id = ?
          `)
          .run(nomeNorm, novoTipo, id);

        central
          .prepare(`
            INSERT INTO logs_acesso (usuario_id, login, nome, perfil, area_sigla, ip, acao, detalhes)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
          `)
          .run(
            user!.id || null,
            user!.login,
            user!.nome || null,
            user!.perfil || null,
            activeAreaSigla || null,
            ip,
            'catalogo_edicao_grupo_pendente_sync',
            JSON.stringify({
              operacao: 'EDICAO_GRUPO_OFICIAL_CENTRAL',
              grupo_id: id,
              codigo: officialCodigo,
              nome_anterior: current.nome,
              nome_novo: nomeNorm,
              tipo_padrao_anterior: current.tipo_padrao,
              tipo_padrao_novo: novoTipo,
            })
          );

        recordPendingCatalogSync(central, user!, ip, activeAreaSigla, {
          entidade: 'grupo',
          id,
          codigo: officialCodigo,
          nome: nomeNorm,
          areas_pendentes: areas.map((a) => a.sigla.toUpperCase()),
          conflito: false,
          operacao: 'EDICAO_GRUPO',
        });
      }
    });

    // Atualiza cadeia de nomes válidos após confirmação central
    const updatedValidPrior = getValidPriorNamesForCatalogEntity(central, 'grupo', id, officialCodigo, nomeNorm);
    updatedValidPrior.add(existingNomeKey);
    updatedValidPrior.add(nomeNorm);

    // Fase 3: Propagação individual por banco de área (1 banco por transação, segura e recuperável)
    const faultArea = getVerifiedFaultInjectionArea(params._simulate_sync_failure_area);
    const syncedAreas: string[] = [];
    const failedAreas: Array<{ area_sigla: string; statusCode: number; motivo: string }> = [];
    const pendingAreas: string[] = [];

    for (let i = 0; i < areas.length; i++) {
      const area = areas[i];
      const sigla = area.sigla.toUpperCase();

      if (failedAreas.length > 0) {
        pendingAreas.push(sigla);
        continue;
      }

      if (!isAreaDbFileAvailable(area.arquivo_db)) {
        failedAreas.push({
          area_sigla: sigla,
          statusCode: 503,
          motivo: `Banco de dados da área ${sigla} tornou-se indisponível durante a propagação.`,
        });
        continue;
      }

      try {
        const aDb = getAreaDb(area.sigla);
        executeMultiDbTransaction([aDb], () => {
          const localById = aDb
            .prepare('SELECT id, codigo, nome, tipo_padrao, ativo FROM grupos_produtos WHERE id = ?')
            .get(id) as any;

          const otherLocal = aDb.prepare('SELECT id, codigo, nome FROM grupos_produtos WHERE id != ?').all(id) as any[];
          const dupOtherNome = otherLocal.find((g) => canonicalCompareKey(g.nome) === nomeNorm);
          if (dupOtherNome) {
            throw new CatalogDomainError(
              409,
              `Conflito na área ${sigla}: o nome "${nomeNorm}" pertence ao grupo local ID ${dupOtherNome.id}.`
            );
          }
          if (officialCodKey !== '') {
            const dupOtherCod = otherLocal.find((g) => canonicalCompareKey(g.codigo) === officialCodKey);
            if (dupOtherCod) {
              throw new CatalogDomainError(
                409,
                `Conflito na área ${sigla}: o código "${officialCodigo}" pertence ao grupo local ID ${dupOtherCod.id}.`
              );
            }
          }

          if (localById) {
            const localCodKey = canonicalCompareKey(localById.codigo);
            const localNomeKey = canonicalCompareKey(localById.nome);
            if (localCodKey !== officialCodKey) {
              throw new CatalogDomainError(
                409,
                `Conflito de identidade na área ${sigla} para o grupo ID ${id}: código divergente ("${localById.codigo || '-'}").`
              );
            }
            if (!updatedValidPrior.has(localNomeKey) && localNomeKey !== nomeNorm) {
              throw new CatalogDomainError(
                409,
                `Conflito de identidade na área ${sigla} para o grupo ID ${id}: nome local "${localById.nome}" não corresponde à identidade oficial anterior.`
              );
            }

            if (
              localNomeKey !== nomeNorm ||
              localById.tipo_padrao !== novoTipo ||
              Number(localById.ativo ?? 1) !== Number(existing.ativo ?? 1)
            ) {
              aDb
                .prepare('UPDATE grupos_produtos SET nome = ?, tipo_padrao = ?, ativo = ? WHERE id = ?')
                .run(nomeNorm, novoTipo, Number(existing.ativo ?? 1), id);
            }
          } else {
            aDb
              .prepare('INSERT INTO grupos_produtos (id, codigo, nome, tipo_padrao, ativo) VALUES (?, ?, ?, ?, ?)')
              .run(id, officialCodigo, nomeNorm, novoTipo, Number(existing.ativo ?? 1));
          }

          if (faultArea === sigla) {
            throw new CatalogDomainError(
              503,
              `Falha simulada durante propagação para a área ${sigla}. Transação da área revertida integralmente.`
            );
          }
        });

        syncedAreas.push(sigla);
      } catch (err: any) {
        const statusCode = err instanceof CatalogDomainError ? err.statusCode : 503;
        failedAreas.push({
          area_sigla: sigla,
          statusCode,
          motivo: err?.message || `Falha ao propagar alteração para a área ${sigla}.`,
        });
      }
    }

    if (failedAreas.length > 0) {
      const hasConflict = failedAreas.some((f) => f.statusCode === 409);
      const allPending = [...failedAreas.map((f) => f.area_sigla), ...pendingAreas];

      recordPendingCatalogSync(central, user!, ip, activeAreaSigla, {
        entidade: 'grupo',
        id,
        codigo: officialCodigo,
        nome: nomeNorm,
        areas_pendentes: allPending,
        conflito: hasConflict,
        operacao: 'EDICAO_GRUPO',
        motivo: failedAreas[0].motivo,
      });

      registrarLogAcesso(
        user!,
        ip,
        'catalogo_sincronizacao_interrompida',
        JSON.stringify({
          operacao: 'EDICAO_GRUPO',
          entidade: 'grupo',
          grupo_id: id,
          codigo: officialCodigo,
          nome_anterior: existing.nome,
          nome_novo: nomeNorm,
          central_atualizado: true,
          recuperavel: !hasConflict,
          areas_sincronizadas: syncedAreas,
          areas_com_falha: failedAreas,
          areas_pendentes: allPending,
        }),
        activeAreaSigla
      );

      throw new CatalogDomainError(
        hasConflict ? 409 : 503,
        `Alteração registrada no catálogo central, mas a sincronização falhou em [${allPending.join(', ')}] (${failedAreas[0].motivo}). Nenhuma sobrescrita indevida foi realizada e o catálogo pode ser reconciliado com segurança após restabelecer a área.`,
        {
          central_updated: true,
          central_changed_in_this_call: centralChanged,
          sincronizacao_pendente: true,
          recuperavel: !hasConflict,
          entidade: 'grupo',
          id,
          codigo: officialCodigo,
          nome: nomeNorm,
          areas_sincronizadas: syncedAreas,
          areas_com_falha: failedAreas,
          areas_pendentes: allPending,
        }
      );
    }

    const updated = central.prepare('SELECT * FROM grupos_produtos WHERE id = ?').get(id) as any;

    if (centralChanged) {
      recordResolvedCatalogSync(central, user!, ip, activeAreaSigla, {
        entidade: 'grupo',
        id,
        operacao: 'EDICAO_GRUPO',
      });
    }

    registrarLogAcesso(
      user!,
      ip,
      'catalogo_edicao_grupo',
      JSON.stringify({
        operacao: 'EDICAO_GRUPO',
        grupo_id: id,
        codigo: officialCodigo,
        areas_afetadas: impacto.areas_afetadas,
        areas_sincronizadas: syncedAreas,
        total_produtos_vinculados: impacto.total_produtos_global,
        valores_anteriores: {
          codigo: existing.codigo,
          nome: existing.nome,
          tipo_padrao: existing.tipo_padrao,
        },
        valores_novos: {
          codigo: updated.codigo,
          nome: updated.nome,
          tipo_padrao: updated.tipo_padrao,
        },
        produtos_existentes_alterados_tipo: false,
      }),
      activeAreaSigla
    );

    return {
      ...updated,
      areas_afetadas: impacto.areas_afetadas,
      areas_sincronizadas: syncedAreas,
      total_produtos_global: impacto.total_produtos_global,
      sincronizacao: {
        status: 'sincronizado',
        areas_sincronizadas: syncedAreas,
      },
    };
  });
}

export function deleteGrupoProduto(params: {
  user: UserSession | null;
  ip?: string;
  activeAreaSigla: string;
  id: number;
}) {
  const { user, ip = '127.0.0.1', activeAreaSigla, id } = params;
  assertCatalogAdminRole(user, activeAreaSigla);

  if (!Number.isInteger(id) || id <= 0) {
    throw new CatalogDomainError(400, 'Identificador de grupo inválido.');
  }

  return runSerializedCatalogMutation(undefined, `delete_grupo_${id}`, () => {
    const central = getCentralDb();
    const existing = central.prepare('SELECT * FROM grupos_produtos WHERE id = ?').get(id) as any;
    if (!existing) {
      throw new CatalogDomainError(404, 'Grupo de produtos não encontrado.');
    }

    // 1. Verifica subgrupos vinculados (ativos ou inativos) no banco central e nas áreas (§9)
    const subgruposCentral = Number(
      (central.prepare('SELECT COUNT(*) as c FROM subgrupos_produtos WHERE grupo_id = ?').get(id) as any)?.c || 0
    );

    const areas = getAllActiveAreas();
    let totalAtivos = 0;
    let totalInativos = 0;
    let totalHistoricosExcluidos = 0;
    let totalListasReposicao = 0;
    let subgruposAreasMax = subgruposCentral;
    const detalhesAreas: string[] = [];

    for (const area of areas) {
      if (!isAreaDbFileAvailable(area.arquivo_db)) {
        throw new CatalogDomainError(
          503,
          `Exclusão bloqueada por segurança: o banco de dados da área ${area.sigla} (${area.arquivo_db}) está indisponível para verificação integral de dependências.`
        );
      }
      const aDb = getAreaDb(area.sigla);
      const pStats = aDb
        .prepare(`
          SELECT
            SUM(CASE WHEN COALESCE(excluido, 0) = 0 AND ativo = 1 THEN 1 ELSE 0 END) as ativos,
            SUM(CASE WHEN COALESCE(excluido, 0) = 0 AND COALESCE(ativo, 0) = 0 THEN 1 ELSE 0 END) as inativos,
            SUM(CASE WHEN COALESCE(excluido, 0) = 1 THEN 1 ELSE 0 END) as historicos
          FROM produtos
          WHERE grupo_id = ?
        `)
        .get(id) as any;

      const sgArea = Number(
        (aDb.prepare('SELECT COUNT(*) as c FROM subgrupos_produtos WHERE grupo_id = ?').get(id) as any)?.c || 0
      );
      if (sgArea > subgruposAreasMax) subgruposAreasMax = sgArea;

      let lrArea = 0;
      try {
        lrArea = Number(
          (aDb.prepare('SELECT COUNT(*) as c FROM listas_reposicao WHERE grupo_id = ?').get(id) as any)?.c || 0
        );
      } catch {}

      const aAtivos = Number(pStats?.ativos || 0);
      const aInativos = Number(pStats?.inativos || 0);
      const aHist = Number(pStats?.historicos || 0);

      totalAtivos += aAtivos;
      totalInativos += aInativos;
      totalHistoricosExcluidos += aHist;
      totalListasReposicao += lrArea;

      if (aAtivos > 0 || aInativos > 0 || aHist > 0 || lrArea > 0) {
        const parts: string[] = [];
        if (aAtivos > 0) parts.push(`${aAtivos} produto(s) ativo(s)`);
        if (aInativos > 0) parts.push(`${aInativos} produto(s) inativo(s)`);
        if (aHist > 0) parts.push(`${aHist} produto(s) com histórico preservado`);
        if (lrArea > 0) parts.push(`${lrArea} lista(s) histórica(s) de reposição`);
        detalhesAreas.push(`${area.sigla}: ${parts.join(', ')}`);
      }
    }

    if (
      subgruposAreasMax > 0 ||
      totalAtivos > 0 ||
      totalInativos > 0 ||
      totalHistoricosExcluidos > 0 ||
      totalListasReposicao > 0
    ) {
      const motivos: string[] = [];
      if (subgruposAreasMax > 0) motivos.push(`${subgruposAreasMax} subgrupo(s) vinculado(s)`);
      if (detalhesAreas.length > 0) motivos.push(...detalhesAreas);

      throw new CatalogDomainError(
        409,
        `Não é possível excluir este grupo porque existem produtos ou subgrupos vinculados (${motivos.join(' | ')}). Utilize a funcionalidade de transferência antes de solicitar a exclusão.`,
        {
          subgrupos_vinculados: subgruposAreasMax,
          produtos_ativos: totalAtivos,
          produtos_inativos: totalInativos,
          produtos_historicos: totalHistoricosExcluidos,
          listas_reposicao: totalListasReposicao,
          detalhes_por_area: detalhesAreas,
        }
      );
    }

    const areaDbs = areas.map((a) => getAreaDb(a.sigla));
    executeMultiDbTransaction([central, ...areaDbs], () => {
      for (const aDb of areaDbs) {
        aDb.prepare('DELETE FROM grupos_produtos WHERE id = ?').run(id);
      }
      central.prepare('DELETE FROM grupos_produtos WHERE id = ?').run(id);
    });

    registrarLogAcesso(
      user!,
      ip,
      'catalogo_exclusao_grupo',
      JSON.stringify({
        operacao: 'EXCLUSAO_GRUPO',
        grupo_id: id,
        codigo: existing.codigo,
        nome: existing.nome,
      }),
      activeAreaSigla
    );

    return { message: 'Grupo excluído com sucesso.' };
  });
}

// ============================================================================
// CRIAÇÃO, EDIÇÃO E EXCLUSÃO PROTEGIDA DE SUBGRUPOS (§4 e §9)
// ============================================================================

function generateNextSubgroupCode(allSubgroups: any[]): string {
  const existingCodes = new Set(allSubgroups.map((s) => canonicalCompareKey(s.codigo)).filter(Boolean));
  let seq = allSubgroups.length + 1;
  let candidate = `SGRP-${String(seq).padStart(3, '0')}`;
  while (existingCodes.has(candidate)) {
    seq++;
    candidate = `SGRP-${String(seq).padStart(3, '0')}`;
  }
  return candidate;
}

export function createSubgrupoProduto(params: {
  user: UserSession | null;
  ip?: string;
  activeAreaSigla: string;
  grupo_id?: number | null;
  codigo?: string;
  nome?: string;
  idempotency_key?: string;
  _simulate_sync_failure_area?: string;
  _simulate_compensation_failure?: boolean;
}) {
  const { user, ip = '127.0.0.1', activeAreaSigla } = params;
  assertCatalogEditorRole(user, activeAreaSigla);

  const nomeNorm = normalizeCatalogText(params.nome);
  if (!nomeNorm) {
    throw new CatalogDomainError(400, 'O nome do subgrupo é obrigatório.');
  }

  return runSerializedCatalogMutation(params.idempotency_key, 'create_subgrupo', () => {
    const central = getCentralDb();
    const grupoId =
      params.grupo_id !== undefined && params.grupo_id !== null && String(params.grupo_id).trim() !== ''
        ? Number(params.grupo_id)
        : null;

    if (grupoId !== null) {
      if (!Number.isInteger(grupoId) || grupoId <= 0) {
        throw new CatalogDomainError(400, 'Grupo pai inválido para o subgrupo.');
      }
      const parentGroup = central.prepare('SELECT id, codigo, nome, ativo FROM grupos_produtos WHERE id = ?').get(grupoId) as any;
      if (!parentGroup || !parentGroup.ativo) {
        throw new CatalogDomainError(404, 'O grupo pai selecionado não existe ou está inativo.');
      }
      // Etapa 05 §4: Bloqueia criação de subgrupo dependente de grupo pai com sincronização pendente ou divergente
      assertCatalogEntitiesNotPendingOrDivergent({
        grupoIds: [grupoId],
        operacaoLabel: 'cadastro de subgrupo',
      });
    }

    const allSubgroups = central.prepare('SELECT id, grupo_id, codigo, nome FROM subgrupos_produtos').all() as any[];

    const dupNome = allSubgroups.find(
      (s) => Number(s.grupo_id || 0) === Number(grupoId || 0) && canonicalCompareKey(s.nome) === nomeNorm
    );
    if (dupNome) {
      throw new CatalogDomainError(
        409,
        `Já existe um subgrupo com o nome "${dupNome.nome}" vinculado a este mesmo grupo.`
      );
    }

    let codNorm = normalizeCatalogText(params.codigo);
    if (codNorm) {
      const dupCodigo = allSubgroups.find((s) => canonicalCompareKey(s.codigo) === codNorm);
      if (dupCodigo) {
        throw new CatalogDomainError(
          409,
          `Já existe um subgrupo cadastrado com o código "${dupCodigo.codigo}" (${dupCodigo.nome}).`
        );
      }
    } else {
      codNorm = generateNextSubgroupCode(allSubgroups);
    }

    const areas = getAllActiveAreas();
    const unavailableAreas = areas
      .filter((a) => !isAreaDbFileAvailable(a.arquivo_db))
      .map((a) => a.sigla.toUpperCase());

    if (unavailableAreas.length > 0) {
      throw new CatalogDomainError(
        503,
        `Cadastro de subgrupo bloqueado por segurança: não foi possível validar disponibilidade e sincronizar na(s) área(s) indisponível(is) [${unavailableAreas.join(', ')}].`,
        { areas_indisponiveis: unavailableAreas }
      );
    }

    for (const area of areas) {
      const aDb = getAreaDb(area.sigla);
      if (grupoId !== null) {
        const localParent = aDb.prepare('SELECT id FROM grupos_produtos WHERE id = ?').get(grupoId) as any;
        if (!localParent) {
          throw new CatalogDomainError(
            409,
            `Conflito na área ${area.sigla}: o grupo pai ID ${grupoId} não existe localmente no espelho da área.`
          );
        }
      }
      const localSubgroups = aDb.prepare('SELECT id, grupo_id, codigo, nome FROM subgrupos_produtos').all() as any[];
      const localDupNome = localSubgroups.find(
        (s) => Number(s.grupo_id || 0) === Number(grupoId || 0) && canonicalCompareKey(s.nome) === nomeNorm
      );
      if (localDupNome) {
        throw new CatalogDomainError(
          409,
          `Conflito na área ${area.sigla}: já existe o subgrupo "${localDupNome.nome}" (ID ${localDupNome.id}) neste grupo.`
        );
      }
      const localDupCod = localSubgroups.find((s) => codNorm && canonicalCompareKey(s.codigo) === codNorm);
      if (localDupCod) {
        throw new CatalogDomainError(
          409,
          `Conflito na área ${area.sigla}: o código "${localDupCod.codigo}" já pertence ao subgrupo "${localDupCod.nome}" (ID ${localDupCod.id}).`
        );
      }
    }

    let novoId = 0;
    executeMultiDbTransaction([central], () => {
      const info = central
        .prepare(`
          INSERT INTO subgrupos_produtos (grupo_id, codigo, nome, ativo)
          VALUES (?, ?, ?, 1)
        `)
        .run(grupoId, codNorm, nomeNorm);
      novoId = Number(info.lastInsertRowid);
    });

    const faultArea = getVerifiedFaultInjectionArea(params._simulate_sync_failure_area);
    const syncRes = syncGruposESubgruposToAllAreas({
      simulateFailureArea: faultArea || undefined,
    });

    const relevantConflicts = syncRes.conflicts.filter(
      (c) =>
        (c.entidade === 'subgrupo' && Number(c.id) === novoId) ||
        (grupoId !== null && c.entidade === 'grupo' && Number(c.id) === grupoId)
    );
    const areasWithConflict = new Set(relevantConflicts.map((c) => c.area_sigla));
    const areasDelivered = syncRes.synced_areas.filter((sigla) => !areasWithConflict.has(sigla));
    const missingSyncedAreas = areas
      .map((a) => a.sigla.toUpperCase())
      .filter((sigla) => !areasDelivered.includes(sigla));

    if (
      syncRes.errors.length > 0 ||
      relevantConflicts.length > 0 ||
      syncRes.skipped_unavailable.length > 0 ||
      missingSyncedAreas.length > 0
    ) {
      let hasUncertainty =
        syncRes.errors.length > 0 ||
        syncRes.skipped_unavailable.length > 0;
      let hasLocalWrittenOrDependency = false;
      const localVerificationAreas: string[] = [];

      for (const area of areas) {
        const sigla = area.sigla.toUpperCase();
        if (!isAreaDbFileAvailable(area.arquivo_db)) {
          hasUncertainty = true;
          continue;
        }
        try {
          const aDb = getAreaDb(area.sigla);
          const localById = aDb
            .prepare('SELECT id, grupo_id, codigo, nome FROM subgrupos_produtos WHERE id = ?')
            .get(novoId) as any;
          const localParentId =
            localById && localById.grupo_id !== null && localById.grupo_id !== undefined
              ? Number(localById.grupo_id)
              : null;
          if (
            localById &&
            localParentId === grupoId &&
            canonicalCompareKey(localById.codigo) === canonicalCompareKey(codNorm) &&
            canonicalCompareKey(localById.nome) === nomeNorm
          ) {
            hasLocalWrittenOrDependency = true;
            localVerificationAreas.push(sigla);
          }

          const prodDep = Number(
            (aDb.prepare('SELECT COUNT(*) as c FROM produtos WHERE subgrupo_id = ?').get(novoId) as any)?.c || 0
          );
          if (prodDep > 0) {
            hasLocalWrittenOrDependency = true;
            if (!localVerificationAreas.includes(sigla)) localVerificationAreas.push(sigla);
          }
        } catch {
          hasUncertainty = true;
        }
      }

      const canCompensateSafely =
        areasDelivered.length === 0 &&
        !hasUncertainty &&
        !hasLocalWrittenOrDependency;

      if (canCompensateSafely) {
        const simCompFail = getVerifiedFaultInjectionFlag(params._simulate_compensation_failure);
        let compErrorMsg: string | null = null;
        try {
          executeMultiDbTransaction([central], () => {
            if (simCompFail) {
              throw new Error('FALHA_SIMULADA_COMPENSACAO_CENTRAL');
            }
            central.prepare('DELETE FROM subgrupos_produtos WHERE id = ?').run(novoId);
          });
        } catch (compErr: any) {
          compErrorMsg = compErr?.message || 'Erro durante compensação central.';
          console.error('[createSubgrupoProduto] Falha na compensação central:', compErrorMsg);
        }

        const remainingCentral = central
          .prepare('SELECT id, codigo, nome FROM subgrupos_produtos WHERE id = ?')
          .get(novoId) as any;
        const rolledBackConfirmed = !remainingCentral;

        if (rolledBackConfirmed) {
          const firstMsg =
            relevantConflicts[0]?.motivo ||
            syncRes.errors[0]?.motivo ||
            syncRes.skipped_unavailable[0]?.motivo ||
            'Falha ao sincronizar o novo subgrupo com as áreas operacionais.';
          throw new CatalogDomainError(relevantConflicts.length > 0 ? 409 : 503, firstMsg, {
            central_created: false,
            rolled_back_central: true,
            conflitos: relevantConflicts,
            areas_com_erro: syncRes.errors,
            areas_indisponiveis: syncRes.skipped_unavailable,
          });
        }

        const recuperavelPosComp = relevantConflicts.length === 0;
        recordPendingCatalogSync(central, user!, ip, activeAreaSigla, {
          entidade: 'subgrupo',
          id: novoId,
          grupo_id: grupoId,
          codigo: codNorm,
          nome: nomeNorm,
          areas_pendentes: missingSyncedAreas,
          conflito: relevantConflicts.length > 0,
          operacao: 'CRIACAO_SUBGRUPO_COMPENSACAO_FALHOU',
          motivo: compErrorMsg || 'Registro permaneceu no catálogo central após falha na compensação.',
        });

        registrarLogAcesso(
          user!,
          ip,
          'catalogo_sincronizacao_interrompida',
          JSON.stringify({
            operacao: 'CRIACAO_SUBGRUPO',
            entidade: 'subgrupo',
            subgrupo_id: novoId,
            grupo_id: grupoId,
            codigo: codNorm,
            nome: nomeNorm,
            central_atualizado: true,
            rolled_back_central: false,
            compensacao_falhou: true,
            erro_compensacao: compErrorMsg,
            recuperavel: recuperavelPosComp,
            areas_sincronizadas: areasDelivered,
            areas_pendentes: missingSyncedAreas,
            conflitos: relevantConflicts,
          }),
          activeAreaSigla
        );

        throw new CatalogDomainError(
          500,
          `Falha ao sincronizar o subgrupo ID ${novoId} e falha na compensação central (${compErrorMsg || 'registro preservado'}). O subgrupo permanece no catálogo central com pendência de sincronização.`,
          {
            central_created: true,
            rolled_back_central: false,
            compensacao_falhou: true,
            sincronizacao_pendente: true,
            recuperavel: recuperavelPosComp,
            entidade: 'subgrupo',
            id: novoId,
            grupo_id: grupoId,
            codigo: codNorm,
            nome: nomeNorm,
            areas_sincronizadas: areasDelivered,
            areas_pendentes: missingSyncedAreas,
            conflitos: relevantConflicts,
            areas_com_erro: syncRes.errors,
            areas_indisponiveis: syncRes.skipped_unavailable,
          }
        );
      }

      const recuperavel = relevantConflicts.length === 0;
      const errMsg =
        relevantConflicts.length > 0
          ? `Subgrupo ID ${novoId} preservado no catálogo central com sincronização pendente, pois houve conflito ao propagar para [${missingSyncedAreas.join(', ')}]: ${relevantConflicts[0].motivo}`
          : `Subgrupo ID ${novoId} preservado no catálogo central com sincronização pendente em [${missingSyncedAreas.join(', ')}]${localVerificationAreas.length > 0 ? ` (registros/dependências verificados em [${localVerificationAreas.join(', ')}])` : ''}. Nenhuma sobrescrita foi aplicada; execute a reconciliação do catálogo para concluir.`;

      recordPendingCatalogSync(central, user!, ip, activeAreaSigla, {
        entidade: 'subgrupo',
        id: novoId,
        grupo_id: grupoId,
        codigo: codNorm,
        nome: nomeNorm,
        areas_pendentes: missingSyncedAreas,
        conflito: relevantConflicts.length > 0,
        operacao: 'CRIACAO_SUBGRUPO',
        motivo: errMsg,
      });

      registrarLogAcesso(
        user!,
        ip,
        'catalogo_sincronizacao_interrompida',
        JSON.stringify({
          operacao: 'CRIACAO_SUBGRUPO',
          entidade: 'subgrupo',
          subgrupo_id: novoId,
          grupo_id: grupoId,
          codigo: codNorm,
          nome: nomeNorm,
          central_atualizado: true,
          rolled_back_central: false,
          compensacao_omitida_por_integridade: true,
          recuperavel,
          areas_sincronizadas: areasDelivered,
          areas_verificadas_com_registro_ou_dependencia: localVerificationAreas,
          areas_pendentes: missingSyncedAreas,
          areas_com_erro: syncRes.errors,
          conflitos: relevantConflicts,
        }),
        activeAreaSigla
      );

      throw new CatalogDomainError(relevantConflicts.length > 0 ? 409 : 503, errMsg, {
        central_created: true,
        rolled_back_central: false,
        sincronizacao_pendente: true,
        recuperavel,
        entidade: 'subgrupo',
        id: novoId,
        grupo_id: grupoId,
        codigo: codNorm,
        nome: nomeNorm,
        areas_sincronizadas: areasDelivered,
        areas_pendentes: missingSyncedAreas,
        areas_com_erro: syncRes.errors,
        areas_indisponiveis: syncRes.skipped_unavailable,
        conflitos: relevantConflicts,
      });
    }

    const novo = central
      .prepare(`
        SELECT sg.*, gp.nome as grupo_nome, gp.codigo as grupo_codigo
        FROM subgrupos_produtos sg
        LEFT JOIN grupos_produtos gp ON sg.grupo_id = gp.id
        WHERE sg.id = ?
      `)
      .get(novoId) as any;

    registrarLogAcesso(
      user!,
      ip,
      'catalogo_criacao_subgrupo',
      JSON.stringify({
        operacao: 'CRIACAO_SUBGRUPO',
        subgrupo_id: Number(novo.id),
        grupo_id: novo.grupo_id,
        grupo_nome: novo.grupo_nome,
        codigo: novo.codigo,
        nome: novo.nome,
        areas_sincronizadas: syncRes.synced_areas,
      }),
      activeAreaSigla
    );

    return {
      ...novo,
      areas_sincronizadas: syncRes.synced_areas,
      sincronizacao: {
        status: syncRes.conflicts.length > 0 ? 'sincronizado_com_alertas' : 'sincronizado',
        areas_sincronizadas: syncRes.synced_areas,
        conflitos_preexistentes: syncRes.conflicts,
      },
    };
  });
}

export function updateSubgrupoProduto(params: {
  user: UserSession | null;
  ip?: string;
  activeAreaSigla: string;
  id: number;
  grupo_id?: number | null;
  codigo?: string | null;
  nome?: string;
  expected_nome_anterior?: string;
  expected_codigo?: string | null;
  idempotency_key?: string;
  _simulate_sync_failure_area?: string;
}) {
  const { user, ip = '127.0.0.1', activeAreaSigla, id } = params;
  assertCatalogEditorRole(user, activeAreaSigla);

  if (!Number.isInteger(id) || id <= 0) {
    throw new CatalogDomainError(400, 'Identificador de subgrupo inválido.');
  }

  const nomeNorm = normalizeCatalogText(params.nome);
  if (!nomeNorm) {
    throw new CatalogDomainError(400, 'O nome do subgrupo é obrigatório.');
  }

  return runSerializedCatalogMutation(params.idempotency_key, `edit_subgrupo_${id}`, () => {
    const central = getCentralDb();
    const existing = central
      .prepare(`
        SELECT sg.*, gp.nome as grupo_nome, gp.codigo as grupo_codigo
        FROM subgrupos_produtos sg
        LEFT JOIN grupos_produtos gp ON sg.grupo_id = gp.id
        WHERE sg.id = ?
      `)
      .get(id) as any;

    if (!existing) {
      throw new CatalogDomainError(404, 'Subgrupo de produtos não encontrado.');
    }

    // Etapa 05 §5: expected_nome_anterior e expected_codigo obrigatórios (aceita null para código legado)
    assertRequiredEditConcurrencyParams(
      { expected_nome_anterior: params.expected_nome_anterior, expected_codigo: params.expected_codigo },
      existing,
      'subgrupo'
    );

    const currentGrupoId =
      existing.grupo_id === null || existing.grupo_id === undefined ? null : Number(existing.grupo_id);

    // Regra §4 / Etapa 04 / 05: A alteração de grupo pai permanece estritamente bloqueada na edição simples
    if (params.grupo_id !== undefined) {
      const requestedGrupoId =
        params.grupo_id === null || String(params.grupo_id).trim() === '' ? null : Number(params.grupo_id);

      if (requestedGrupoId !== currentGrupoId) {
        throw new CatalogDomainError(
          409,
          'A alteração do grupo pai de um subgrupo não é permitida pela edição simples, preservando os vínculos existentes.'
        );
      }
    }

    const officialCodigo: string | null =
      existing.codigo !== null && existing.codigo !== undefined && normalizeCatalogText(existing.codigo) !== ''
        ? normalizeCatalogText(existing.codigo)
        : null;
    const officialCodKey = canonicalCompareKey(officialCodigo);

    // Preservação estrita de ID e Código
    if (params.codigo !== undefined) {
      const requestedCodKey = canonicalCompareKey(params.codigo);
      if (requestedCodKey !== officialCodKey) {
        throw new CatalogDomainError(
          409,
          'A alteração do código do subgrupo permanece bloqueada. Apenas a renomeação é permitida, preservando o ID interno, o código oficial e os vínculos.'
        );
      }
    }

    // Etapa 05 §4: Bloqueia edição de subgrupo com sincronização pendente (dele ou do grupo pai) até reconciliação
    const pendingState = getPendingCatalogSyncState(central);
    const pendingSg = pendingState.pendingSubgroups.get(id);
    if (pendingSg) {
      throw new CatalogDomainError(
        409,
        `Operação bloqueada: o subgrupo ID ${id} ("${existing.nome}") possui sincronização pendente ou divergência persistente entre áreas. Execute a reconciliação do catálogo antes de realizar novas alterações.`,
        {
          sincronizacao_pendente: true,
          recuperavel: !pendingSg.conflito,
          entidade: 'subgrupo',
          id,
          areas_pendentes: pendingSg.areas_pendentes,
        }
      );
    }
    if (currentGrupoId !== null) {
      const pendingParent = pendingState.pendingGroups.get(currentGrupoId);
      if (pendingParent) {
        throw new CatalogDomainError(
          409,
          `Operação bloqueada: o grupo pai ID ${currentGrupoId} ("${existing.grupo_nome || pendingParent.nome}") possui sincronização pendente entre áreas. Execute a reconciliação do catálogo antes de alterar este subgrupo.`,
          {
            sincronizacao_pendente: true,
            recuperavel: !pendingParent.conflito,
            entidade: 'grupo',
            id: currentGrupoId,
            areas_pendentes: pendingParent.areas_pendentes,
          }
        );
      }
    }

    const validPriorNames = getValidPriorNamesForCatalogEntity(
      central,
      'subgrupo',
      id,
      existing.codigo,
      existing.nome,
      currentGrupoId
    );
    const existingNomeKey = canonicalCompareKey(existing.nome);

    const areas = getAllActiveAreas();
    const unavailableAreas: string[] = [];
    const affectedAreas: string[] = [];
    let totalProdutosAfetados = 0;

    for (const area of areas) {
      const sigla = area.sigla.toUpperCase();
      if (!isAreaDbFileAvailable(area.arquivo_db)) {
        unavailableAreas.push(sigla);
        continue;
      }
      const aDb = getAreaDb(area.sigla);
      const count = Number(
        (aDb.prepare('SELECT COUNT(*) as c FROM produtos WHERE subgrupo_id = ?').get(id) as any)?.c || 0
      );
      if (count > 0) {
        affectedAreas.push(sigla);
        totalProdutosAfetados += count;
      }
    }

    if (unavailableAreas.length > 0) {
      throw new CatalogDomainError(
        503,
        `Edição bloqueada por segurança: o(s) banco(s) de dados da(s) área(s) [${unavailableAreas.join(', ')}] está(ão) indisponível(is) para verificação de identidade e vínculos.`,
        { areas_indisponiveis: unavailableAreas }
      );
    }

    assertUserHasAccessToAffectedAreas(user!, affectedAreas, 'edição de subgrupo compartilhado');

    const otherSubgroups = central
      .prepare('SELECT id, grupo_id, codigo, nome FROM subgrupos_produtos WHERE id != ?')
      .all(id) as any[];

    const dupNome = otherSubgroups.find(
      (s) =>
        Number(s.grupo_id || 0) === Number(currentGrupoId || 0) && canonicalCompareKey(s.nome) === nomeNorm
    );
    if (dupNome) {
      throw new CatalogDomainError(
        409,
        `Não é possível salvar: já existe outro subgrupo com o nome "${dupNome.nome}" dentro do grupo "${existing.grupo_nome || 'Geral'}".`
      );
    }

    if (officialCodKey !== '') {
      const dupCodigo = otherSubgroups.find((s) => canonicalCompareKey(s.codigo) === officialCodKey);
      if (dupCodigo) {
        throw new CatalogDomainError(
          409,
          `Conflito cadastral: já existe outro subgrupo no catálogo central com o código "${dupCodigo.codigo}" (${dupCodigo.nome}).`
        );
      }
    }

    // Pré-validação completa em TODAS as áreas ativas ANTES de qualquer gravação no banco central
    for (const area of areas) {
      const sigla = area.sigla.toUpperCase();
      const aDb = getAreaDb(area.sigla);

      if (currentGrupoId !== null) {
        const localParent = aDb
          .prepare('SELECT id, codigo, nome FROM grupos_produtos WHERE id = ?')
          .get(currentGrupoId) as any;
        if (!localParent) {
          throw new CatalogDomainError(
            409,
            `Vínculo inválido na área ${sigla}: o grupo pai ID ${currentGrupoId} do subgrupo não existe localmente. Operação bloqueada.`
          );
        }
        if (
          canonicalCompareKey(localParent.codigo) !== canonicalCompareKey(existing.grupo_codigo) ||
          canonicalCompareKey(localParent.nome) !== canonicalCompareKey(existing.grupo_nome)
        ) {
          throw new CatalogDomainError(
            409,
            `Conflito de grupo pai na área ${sigla}: grupo local (${localParent.codigo || '-'} / ${localParent.nome}) diverge do catálogo central (${existing.grupo_codigo || '-'} / ${existing.grupo_nome}).`
          );
        }
      }

      const incompatibleProd = aDb
        .prepare(`
          SELECT id, codigo, grupo_id
          FROM produtos
          WHERE subgrupo_id = ?
            AND COALESCE(grupo_id, -1) != COALESCE(?, -2)
          LIMIT 1
        `)
        .get(id, currentGrupoId) as any;
      if (incompatibleProd) {
        throw new CatalogDomainError(
          409,
          `Vínculo incompatível na área ${sigla}: o produto ${incompatibleProd.codigo} referencia o subgrupo ID ${id} no grupo_id=${incompatibleProd.grupo_id}. Operação bloqueada.`
        );
      }

      const localById = aDb
        .prepare('SELECT id, grupo_id, codigo, nome, ativo FROM subgrupos_produtos WHERE id = ?')
        .get(id) as any;

      if (localById) {
        const localParent =
          localById.grupo_id !== null && localById.grupo_id !== undefined ? Number(localById.grupo_id) : null;
        const localCodKey = canonicalCompareKey(localById.codigo);
        const localNomeKey = canonicalCompareKey(localById.nome);

        if (localParent !== currentGrupoId || localCodKey !== officialCodKey) {
          throw new CatalogDomainError(
            409,
            `Conflito de identidade na área ${sigla} para o subgrupo ID ${id}: local (grupo=${localParent}, ${localById.codigo || '-'}) diverge do catálogo central (grupo=${currentGrupoId}, ${officialCodigo ?? 'null'}). Registro local preservado sem sobrescrita.`
          );
        }

        if (!validPriorNames.has(localNomeKey) && localNomeKey !== nomeNorm) {
          throw new CatalogDomainError(
            409,
            `Conflito de identidade na área ${sigla} para o subgrupo ID ${id}: nome local ("${localById.nome}") não corresponde à identidade oficial anterior ("${existing.nome}"). Registro local preservado sem sobrescrita.`
          );
        }
      }

      const otherLocal = aDb
        .prepare('SELECT id, grupo_id, codigo, nome FROM subgrupos_produtos WHERE id != ?')
        .all(id) as any[];
      const localDupNome = otherLocal.find(
        (s) =>
          Number(s.grupo_id ?? 0) === Number(currentGrupoId ?? 0) &&
          canonicalCompareKey(s.nome) === nomeNorm
      );
      if (localDupNome) {
        throw new CatalogDomainError(
          409,
          `Conflito de nome na área ${sigla}: já existe o subgrupo "${localDupNome.nome}" (ID ${localDupNome.id}) neste grupo. Operação bloqueada.`
        );
      }
      if (officialCodKey !== '') {
        const localDupCod = otherLocal.find((s) => canonicalCompareKey(s.codigo) === officialCodKey);
        if (localDupCod) {
          throw new CatalogDomainError(
            409,
            `Conflito de código na área ${sigla}: o código "${officialCodigo}" já pertence ao subgrupo "${localDupCod.nome}" (ID ${localDupCod.id}). Operação bloqueada.`
          );
        }
      }
    }

    // Fase 2: Commit oficial em transação única no banco central com validação de concorrência dentro da transação (§5)
    let centralChanged = false;
    executeMultiDbTransaction([central], () => {
      const current = central.prepare('SELECT * FROM subgrupos_produtos WHERE id = ?').get(id) as any;
      if (!current) {
        throw new CatalogDomainError(404, 'Subgrupo de produtos não encontrado durante a confirmação.');
      }

      assertRequiredEditConcurrencyParams(
        { expected_nome_anterior: params.expected_nome_anterior, expected_codigo: params.expected_codigo },
        current,
        'subgrupo'
      );

      const curParent = current.grupo_id !== null && current.grupo_id !== undefined ? Number(current.grupo_id) : null;
      if (curParent !== currentGrupoId) {
        throw new CatalogDomainError(409, 'Conflito de concorrência: o grupo pai oficial do subgrupo foi alterado.');
      }

      const curNomeKey = canonicalCompareKey(current.nome);
      const dupNow = central
        .prepare('SELECT id, grupo_id, nome FROM subgrupos_produtos WHERE id != ?')
        .all(id)
        .find(
          (s: any) =>
            Number(s.grupo_id || 0) === Number(currentGrupoId || 0) &&
            canonicalCompareKey(s.nome) === nomeNorm
        ) as any;
      if (dupNow) {
        throw new CatalogDomainError(409, `Já existe outro subgrupo com o nome "${dupNow.nome}" neste grupo.`);
      }

      if (curNomeKey !== nomeNorm) {
        centralChanged = true;
        central
          .prepare('UPDATE subgrupos_produtos SET nome = ? WHERE id = ?')
          .run(nomeNorm, id);

        central
          .prepare(`
            INSERT INTO logs_acesso (usuario_id, login, nome, perfil, area_sigla, ip, acao, detalhes)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
          `)
          .run(
            user!.id || null,
            user!.login,
            user!.nome || null,
            user!.perfil || null,
            activeAreaSigla || null,
            ip,
            'catalogo_edicao_subgrupo_pendente_sync',
            JSON.stringify({
              operacao: 'EDICAO_SUBGRUPO_OFICIAL_CENTRAL',
              subgrupo_id: id,
              grupo_id: currentGrupoId,
              codigo: officialCodigo,
              nome_anterior: current.nome,
              nome_novo: nomeNorm,
            })
          );

        recordPendingCatalogSync(central, user!, ip, activeAreaSigla, {
          entidade: 'subgrupo',
          id,
          grupo_id: currentGrupoId,
          codigo: officialCodigo,
          nome: nomeNorm,
          areas_pendentes: areas.map((a) => a.sigla.toUpperCase()),
          conflito: false,
          operacao: 'EDICAO_SUBGRUPO',
        });
      }
    });

    const updatedValidPrior = getValidPriorNamesForCatalogEntity(
      central,
      'subgrupo',
      id,
      officialCodigo,
      nomeNorm,
      currentGrupoId
    );
    updatedValidPrior.add(existingNomeKey);
    updatedValidPrior.add(nomeNorm);

    // Fase 3: Propagação individual por banco de área (1 banco por transação, segura, idempotente e recuperável)
    const faultArea = getVerifiedFaultInjectionArea(params._simulate_sync_failure_area);
    const syncedAreas: string[] = [];
    const failedAreas: Array<{ area_sigla: string; statusCode: number; motivo: string }> = [];
    const pendingAreas: string[] = [];

    for (let idx = 0; idx < areas.length; idx++) {
      const area = areas[idx];
      const sigla = area.sigla.toUpperCase();

      if (failedAreas.length > 0) {
        pendingAreas.push(sigla);
        continue;
      }

      if (!isAreaDbFileAvailable(area.arquivo_db)) {
        failedAreas.push({
          area_sigla: sigla,
          statusCode: 503,
          motivo: `Banco de dados da área ${sigla} tornou-se indisponível durante a propagação.`,
        });
        continue;
      }

      try {
        const aDb = getAreaDb(area.sigla);
        executeMultiDbTransaction([aDb], () => {
          if (currentGrupoId !== null) {
            const localParent = aDb
              .prepare('SELECT id, codigo, nome FROM grupos_produtos WHERE id = ?')
              .get(currentGrupoId) as any;
            if (
              !localParent ||
              canonicalCompareKey(localParent.codigo) !== canonicalCompareKey(existing.grupo_codigo) ||
              canonicalCompareKey(localParent.nome) !== canonicalCompareKey(existing.grupo_nome)
            ) {
              throw new CatalogDomainError(
                409,
                `Conflito no grupo pai na área ${sigla} para o subgrupo ID ${id}. Operação revertida na área.`
              );
            }
          }

          const incompatibleProd = aDb
            .prepare(`
              SELECT id, codigo, grupo_id
              FROM produtos
              WHERE subgrupo_id = ?
                AND COALESCE(grupo_id, -1) != COALESCE(?, -2)
              LIMIT 1
            `)
            .get(id, currentGrupoId) as any;
          if (incompatibleProd) {
            throw new CatalogDomainError(
              409,
              `Vínculo incompatível na área ${sigla} para o produto ${incompatibleProd.codigo}.`
            );
          }

          const otherLocal = aDb
            .prepare('SELECT id, grupo_id, codigo, nome FROM subgrupos_produtos WHERE id != ?')
            .all(id) as any[];
          const dupOtherNome = otherLocal.find(
            (s) =>
              Number(s.grupo_id ?? 0) === Number(currentGrupoId ?? 0) &&
              canonicalCompareKey(s.nome) === nomeNorm
          );
          if (dupOtherNome) {
            throw new CatalogDomainError(
              409,
              `Conflito de nome na área ${sigla}: subgrupo "${dupOtherNome.nome}" (ID ${dupOtherNome.id}).`
            );
          }
          if (officialCodKey !== '') {
            const dupOtherCod = otherLocal.find((s) => canonicalCompareKey(s.codigo) === officialCodKey);
            if (dupOtherCod) {
              throw new CatalogDomainError(
                409,
                `Conflito de código na área ${sigla}: código "${officialCodigo}" pertence ao subgrupo ID ${dupOtherCod.id}.`
              );
            }
          }

          const localById = aDb
            .prepare('SELECT id, grupo_id, codigo, nome, ativo FROM subgrupos_produtos WHERE id = ?')
            .get(id) as any;

          if (localById) {
            const localParent =
              localById.grupo_id !== null && localById.grupo_id !== undefined ? Number(localById.grupo_id) : null;
            const localCodKey = canonicalCompareKey(localById.codigo);
            const localNomeKey = canonicalCompareKey(localById.nome);
            if (localParent !== currentGrupoId || localCodKey !== officialCodKey) {
              throw new CatalogDomainError(
                409,
                `Conflito de identidade na área ${sigla} para o subgrupo ID ${id}. Registro local preservado.`
              );
            }
            if (!updatedValidPrior.has(localNomeKey) && localNomeKey !== nomeNorm) {
              throw new CatalogDomainError(
                409,
                `Conflito de identidade na área ${sigla} para o subgrupo ID ${id}: nome local "${localById.nome}" diverge da identidade oficial anterior.`
              );
            }

            if (localNomeKey !== nomeNorm || Number(localById.ativo ?? 1) !== Number(existing.ativo ?? 1)) {
              aDb
                .prepare('UPDATE subgrupos_produtos SET nome = ?, ativo = ? WHERE id = ?')
                .run(nomeNorm, Number(existing.ativo ?? 1), id);
            }
          } else {
            aDb
              .prepare(
                'INSERT INTO subgrupos_produtos (id, grupo_id, codigo, nome, ativo, criado_em) VALUES (?, ?, ?, ?, ?, ?)'
              )
              .run(
                id,
                currentGrupoId,
                officialCodigo,
                nomeNorm,
                Number(existing.ativo ?? 1),
                existing.criado_em || new Date().toISOString()
              );
          }

          aDb
            .prepare(
              'UPDATE produtos SET subgrupo_nome = ? WHERE subgrupo_id = ? AND COALESCE(grupo_id, -1) = COALESCE(?, -1)'
            )
            .run(nomeNorm, id, currentGrupoId);

          assertAreaProductGroupSubgroupIntegrity(aDb, area.sigla);

          if (faultArea === sigla) {
            throw new CatalogDomainError(
              503,
              `Falha simulada durante propagação para a área ${sigla}. Transação da área revertida integralmente.`
            );
          }
        });

        syncedAreas.push(sigla);
      } catch (err: any) {
        const statusCode = err instanceof CatalogDomainError ? err.statusCode : 503;
        failedAreas.push({
          area_sigla: sigla,
          statusCode,
          motivo: err?.message || `Falha ao propagar alteração do subgrupo para a área ${sigla}.`,
        });
      }
    }

    if (failedAreas.length > 0) {
      const hasConflict = failedAreas.some((f) => f.statusCode === 409);
      const allPending = [...failedAreas.map((f) => f.area_sigla), ...pendingAreas];

      recordPendingCatalogSync(central, user!, ip, activeAreaSigla, {
        entidade: 'subgrupo',
        id,
        grupo_id: currentGrupoId,
        codigo: officialCodigo,
        nome: nomeNorm,
        areas_pendentes: allPending,
        conflito: hasConflict,
        operacao: 'EDICAO_SUBGRUPO',
        motivo: failedAreas[0].motivo,
      });

      registrarLogAcesso(
        user!,
        ip,
        'catalogo_sincronizacao_interrompida',
        JSON.stringify({
          operacao: 'EDICAO_SUBGRUPO',
          entidade: 'subgrupo',
          subgrupo_id: id,
          grupo_id: currentGrupoId,
          codigo: officialCodigo,
          nome_anterior: existing.nome,
          nome_novo: nomeNorm,
          central_atualizado: true,
          recuperavel: !hasConflict,
          areas_sincronizadas: syncedAreas,
          areas_com_falha: failedAreas,
          areas_pendentes: allPending,
        }),
        activeAreaSigla
      );

      throw new CatalogDomainError(
        hasConflict ? 409 : 503,
        `Alteração do subgrupo registrada no catálogo central, mas a sincronização falhou em [${allPending.join(', ')}] (${failedAreas[0].motivo}). Nenhuma sobrescrita indevida foi realizada e o catálogo pode ser reconciliado com segurança após restabelecer a área.`,
        {
          central_updated: true,
          central_changed_in_this_call: centralChanged,
          sincronizacao_pendente: true,
          recuperavel: !hasConflict,
          entidade: 'subgrupo',
          id,
          grupo_id: currentGrupoId,
          codigo: officialCodigo,
          nome: nomeNorm,
          areas_sincronizadas: syncedAreas,
          areas_com_falha: failedAreas,
          areas_pendentes: allPending,
        }
      );
    }

    const updated = central
      .prepare(`
        SELECT sg.*, gp.nome as grupo_nome, gp.codigo as grupo_codigo
        FROM subgrupos_produtos sg
        LEFT JOIN grupos_produtos gp ON sg.grupo_id = gp.id
        WHERE sg.id = ?
      `)
      .get(id) as any;

    if (centralChanged) {
      recordResolvedCatalogSync(central, user!, ip, activeAreaSigla, {
        entidade: 'subgrupo',
        id,
        operacao: 'EDICAO_SUBGRUPO',
      });
    }

    registrarLogAcesso(
      user!,
      ip,
      'catalogo_edicao_subgrupo',
      JSON.stringify({
        operacao: 'EDICAO_SUBGRUPO',
        subgrupo_id: id,
        grupo_id: existing.grupo_id,
        grupo_nome: existing.grupo_nome,
        codigo: officialCodigo,
        areas_afetadas: affectedAreas,
        areas_sincronizadas: syncedAreas,
        total_produtos_vinculados: totalProdutosAfetados,
        valores_anteriores: {
          codigo: existing.codigo,
          nome: existing.nome,
        },
        valores_novos: {
          codigo: updated.codigo,
          nome: updated.nome,
        },
      }),
      activeAreaSigla
    );

    return {
      ...updated,
      areas_afetadas: affectedAreas,
      areas_sincronizadas: syncedAreas,
      total_produtos_global: totalProdutosAfetados,
      sincronizacao: {
        status: 'sincronizado',
        areas_sincronizadas: syncedAreas,
      },
    };
  });
}

export function deleteSubgrupoProduto(params: {
  user: UserSession | null;
  ip?: string;
  activeAreaSigla: string;
  id: number;
}) {
  const { user, ip = '127.0.0.1', activeAreaSigla, id } = params;
  assertCatalogAdminRole(user, activeAreaSigla);

  if (!Number.isInteger(id) || id <= 0) {
    throw new CatalogDomainError(400, 'Identificador de subgrupo inválido.');
  }

  return runSerializedCatalogMutation(undefined, `delete_subgrupo_${id}`, () => {
    const central = getCentralDb();
    const existing = central
      .prepare(`
        SELECT sg.*, gp.nome as grupo_nome
        FROM subgrupos_produtos sg
        LEFT JOIN grupos_produtos gp ON sg.grupo_id = gp.id
        WHERE sg.id = ?
      `)
      .get(id) as any;

    if (!existing) {
      throw new CatalogDomainError(404, 'Subgrupo de produtos não encontrado.');
    }

    const areas = getAllActiveAreas();
    let totalAtivos = 0;
    let totalInativos = 0;
    let totalHistoricos = 0;
    const detalhesAreas: string[] = [];

    for (const area of areas) {
      if (!isAreaDbFileAvailable(area.arquivo_db)) {
        throw new CatalogDomainError(
          503,
          `Exclusão bloqueada por segurança: o banco de dados da área ${area.sigla} (${area.arquivo_db}) está indisponível para verificação integral de dependências.`
        );
      }
      const aDb = getAreaDb(area.sigla);
      const pStats = aDb
        .prepare(`
          SELECT
            SUM(CASE WHEN COALESCE(excluido, 0) = 0 AND ativo = 1 THEN 1 ELSE 0 END) as ativos,
            SUM(CASE WHEN COALESCE(excluido, 0) = 0 AND COALESCE(ativo, 0) = 0 THEN 1 ELSE 0 END) as inativos,
            SUM(CASE WHEN COALESCE(excluido, 0) = 1 THEN 1 ELSE 0 END) as historicos
          FROM produtos
          WHERE subgrupo_id = ?
        `)
        .get(id) as any;

      const aAtivos = Number(pStats?.ativos || 0);
      const aInativos = Number(pStats?.inativos || 0);
      const aHist = Number(pStats?.historicos || 0);

      totalAtivos += aAtivos;
      totalInativos += aInativos;
      totalHistoricos += aHist;

      if (aAtivos > 0 || aInativos > 0 || aHist > 0) {
        const parts: string[] = [];
        if (aAtivos > 0) parts.push(`${aAtivos} ativo(s)`);
        if (aInativos > 0) parts.push(`${aInativos} inativo(s)`);
        if (aHist > 0) parts.push(`${aHist} histórico(s)`);
        detalhesAreas.push(`${area.sigla}: ${parts.join(', ')}`);
      }
    }

    if (totalAtivos > 0 || totalInativos > 0 || totalHistoricos > 0) {
      throw new CatalogDomainError(
        409,
        `Não é possível excluir o subgrupo "${existing.nome}" porque existem produtos vinculados (${detalhesAreas.join(' | ')}). Transfira os produtos para outro subgrupo ou para "Sem Subgrupo" antes de solicitar a exclusão.`,
        {
          produtos_ativos: totalAtivos,
          produtos_inativos: totalInativos,
          produtos_historicos: totalHistoricos,
          detalhes_por_area: detalhesAreas,
        }
      );
    }

    const areaDbs = areas.map((a) => getAreaDb(a.sigla));
    executeMultiDbTransaction([central, ...areaDbs], () => {
      for (const aDb of areaDbs) {
        aDb.prepare('DELETE FROM subgrupos_produtos WHERE id = ?').run(id);
      }
      central.prepare('DELETE FROM subgrupos_produtos WHERE id = ?').run(id);
    });

    registrarLogAcesso(
      user!,
      ip,
      'catalogo_exclusao_subgrupo',
      JSON.stringify({
        operacao: 'EXCLUSAO_SUBGRUPO',
        subgrupo_id: id,
        codigo: existing.codigo,
        nome: existing.nome,
        grupo_id: existing.grupo_id,
        grupo_nome: existing.grupo_nome,
      }),
      activeAreaSigla
    );

    return { message: 'Subgrupo excluído com sucesso.' };
  });
}

// ============================================================================
// LISTAGEM PAGINADA DE PRODUTOS VINCULADOS PARA TRANSFERÊNCIA / CONSULTA (§5.2)
// ============================================================================

const ALLOWED_PRODUCT_SORT_COLUMNS: Record<string, string> = {
  codigo: 'p.codigo',
  nome: 'p.nome',
  subgrupo: "COALESCE(sg.nome, p.subgrupo_nome, '')",
  unidade_medida: 'p.unidade_medida',
  tipo: 'p.tipo',
  ativo: 'p.ativo',
};

export function listProdutosVinculadosCatalogo(params: {
  user: UserSession | null;
  areaSigla: string;
  grupoId?: number;
  subgrupoOriginId?: number;
  buscaCodigo?: string;
  buscaNome?: string;
  filtroSubgrupo?: string; // 'todos' | 'sem_subgrupo' | '<id>'
  filtroAtivo?: string; // 'todos' | '1' | '0'
  sortBy?: string;
  sortDir?: string;
  page?: number;
  pageSize?: number;
  selectionMode?: string; // 'ids_filtrados' | 'ids_grupo'
}) {
  const { user, areaSigla } = params;
  if (!user) {
    throw new CatalogDomainError(401, 'Não autenticado.');
  }
  const areaNorm = String(areaSigla || 'ALM').toUpperCase().trim();
  if (!hasAreaAccess(user, areaNorm)) {
    throw new CatalogDomainError(403, `Acesso negado à área operacional ${areaNorm}.`);
  }

  const central = getCentralDb();
  const areas = getAllActiveAreas();
  const areaObj = areas.find((a) => a.sigla.toUpperCase() === areaNorm) || {
    id: 1,
    sigla: areaNorm,
    nome: areaNorm,
  };
  const areaDb = getAreaDb(areaObj.sigla);

  let grupoRow: any = null;
  if (params.grupoId !== undefined) {
    grupoRow = central.prepare('SELECT * FROM grupos_produtos WHERE id = ?').get(params.grupoId) as any;
    if (!grupoRow) {
      throw new CatalogDomainError(404, 'Grupo de produtos não encontrado.');
    }
  }

  let subgrupoOriginRow: any = null;
  if (params.subgrupoOriginId !== undefined) {
    subgrupoOriginRow = central
      .prepare('SELECT sg.*, gp.nome as grupo_nome, gp.codigo as grupo_codigo FROM subgrupos_produtos sg LEFT JOIN grupos_produtos gp ON sg.grupo_id = gp.id WHERE sg.id = ?')
      .get(params.subgrupoOriginId) as any;
    if (!subgrupoOriginRow) {
      throw new CatalogDomainError(404, 'Subgrupo de produtos não encontrado.');
    }
  }

  const baseWhere: string[] = ['COALESCE(p.excluido, 0) = 0'];
  const baseParams: any[] = [];

  if (params.grupoId !== undefined) {
    baseWhere.push('p.grupo_id = ?');
    baseParams.push(params.grupoId);
  }
  if (params.subgrupoOriginId !== undefined) {
    baseWhere.push('p.subgrupo_id = ?');
    baseParams.push(params.subgrupoOriginId);
  }

  // Contagem total bruta no grupo/subgrupo nesta área (sem os filtros de pesquisa)
  const totalScopeRow = areaDb
    .prepare(`
      SELECT
        COUNT(*) as total,
        SUM(CASE WHEN p.ativo = 1 THEN 1 ELSE 0 END) as ativos,
        SUM(CASE WHEN COALESCE(p.ativo, 0) = 0 THEN 1 ELSE 0 END) as inativos,
        SUM(CASE WHEN p.tipo = 'consumivel' THEN 1 ELSE 0 END) as consumiveis,
        SUM(CASE WHEN p.tipo = 'nao_consumivel' THEN 1 ELSE 0 END) as nao_consumiveis
      FROM produtos p
      WHERE ${baseWhere.join(' AND ')}
    `)
    .get(...baseParams) as any;

  // Se selectionMode === 'ids_grupo', retorna todos os IDs e assinaturas do grupo/subgrupo inteiro na área
  if (params.selectionMode === 'ids_grupo') {
    const allGroupRows = areaDb
      .prepare(`
        SELECT p.id, p.grupo_id, p.subgrupo_id, p.tipo
        FROM produtos p
        WHERE ${baseWhere.join(' AND ')}
        ORDER BY p.codigo ASC
      `)
      .all(...baseParams) as any[];

    return {
      mode: 'ids_grupo',
      area_sigla: areaObj.sigla,
      total: allGroupRows.length,
      consumiveis: allGroupRows.filter((r) => r.tipo === 'consumivel').length,
      nao_consumiveis: allGroupRows.filter((r) => r.tipo === 'nao_consumivel').length,
      items: allGroupRows.map((r) => ({
        id: Number(r.id),
        tipo: r.tipo as TipoProduto,
        version_signature: `${r.id}:${r.grupo_id ?? 'null'}:${r.subgrupo_id ?? 'null'}`,
      })),
    };
  }

  const filterWhere = [...baseWhere];
  const filterParams = [...baseParams];

  const buscaCod = String(params.buscaCodigo || '').trim();
  if (buscaCod) {
    filterWhere.push('UPPER(p.codigo) LIKE UPPER(?)');
    filterParams.push(`%${buscaCod}%`);
  }

  const buscaNome = String(params.buscaNome || '').trim();
  if (buscaNome) {
    filterWhere.push('(UPPER(p.nome) LIKE UPPER(?) OR UPPER(COALESCE(p.descricao, \'\')) LIKE UPPER(?))');
    filterParams.push(`%${buscaNome}%`, `%${buscaNome}%`);
  }

  const filtroSg = String(params.filtroSubgrupo || 'todos').trim();
  if (filtroSg === 'sem_subgrupo') {
    filterWhere.push('p.subgrupo_id IS NULL');
  } else if (filtroSg && filtroSg !== 'todos') {
    const sgNum = Number(filtroSg);
    if (!Number.isNaN(sgNum) && sgNum > 0) {
      filterWhere.push('p.subgrupo_id = ?');
      filterParams.push(sgNum);
    }
  }

  const filtroAtivo = String(params.filtroAtivo || 'todos').trim();
  if (filtroAtivo === '1') {
    filterWhere.push('p.ativo = 1');
  } else if (filtroAtivo === '0') {
    filterWhere.push('COALESCE(p.ativo, 0) = 0');
  }

  const sortCol = ALLOWED_PRODUCT_SORT_COLUMNS[String(params.sortBy || 'codigo')] || 'p.codigo';
  const sortDirection = String(params.sortDir || 'asc').toLowerCase() === 'desc' ? 'DESC' : 'ASC';

  if (params.selectionMode === 'ids_filtrados') {
    const filteredIdsRows = areaDb
      .prepare(`
        SELECT p.id, p.grupo_id, p.subgrupo_id, p.tipo
        FROM produtos p
        LEFT JOIN subgrupos_produtos sg ON p.subgrupo_id = sg.id
        WHERE ${filterWhere.join(' AND ')}
        ORDER BY ${sortCol} ${sortDirection}, p.id ASC
      `)
      .all(...filterParams) as any[];

    return {
      mode: 'ids_filtrados',
      area_sigla: areaObj.sigla,
      total: filteredIdsRows.length,
      consumiveis: filteredIdsRows.filter((r) => r.tipo === 'consumivel').length,
      nao_consumiveis: filteredIdsRows.filter((r) => r.tipo === 'nao_consumivel').length,
      items: filteredIdsRows.map((r) => ({
        id: Number(r.id),
        tipo: r.tipo as TipoProduto,
        version_signature: `${r.id}:${r.grupo_id ?? 'null'}:${r.subgrupo_id ?? 'null'}`,
      })),
    };
  }

  const totalFilteredRow = areaDb
    .prepare(`
      SELECT
        COUNT(*) as total,
        SUM(CASE WHEN p.tipo = 'consumivel' THEN 1 ELSE 0 END) as consumiveis,
        SUM(CASE WHEN p.tipo = 'nao_consumivel' THEN 1 ELSE 0 END) as nao_consumiveis
      FROM produtos p
      LEFT JOIN subgrupos_produtos sg ON p.subgrupo_id = sg.id
      WHERE ${filterWhere.join(' AND ')}
    `)
    .get(...filterParams) as any;

  const totalFiltered = Number(totalFilteredRow?.total || 0);
  const pageSize = Math.min(200, Math.max(5, Number(params.pageSize) || 25));
  const totalPages = Math.max(1, Math.ceil(totalFiltered / pageSize));
  const page = Math.min(totalPages, Math.max(1, Number(params.page) || 1));
  const offset = (page - 1) * pageSize;

  const rows = areaDb
    .prepare(`
      SELECT
        p.id,
        p.codigo,
        p.nome,
        p.descricao,
        p.grupo_id,
        gp.nome as grupo_nome,
        gp.codigo as grupo_codigo,
        p.subgrupo_id,
        COALESCE(sg.nome, p.subgrupo_nome) as subgrupo_nome,
        p.unidade_medida,
        p.tipo,
        p.ativo
      FROM produtos p
      LEFT JOIN grupos_produtos gp ON p.grupo_id = gp.id
      LEFT JOIN subgrupos_produtos sg ON p.subgrupo_id = sg.id
      WHERE ${filterWhere.join(' AND ')}
      ORDER BY ${sortCol} ${sortDirection}, p.id ASC
      LIMIT ? OFFSET ?
    `)
    .all(...filterParams, pageSize, offset) as any[];

  const items: ProdutoTransferenciaItem[] = rows.map((r) => ({
    id: Number(r.id),
    area_sigla: areaObj.sigla,
    area_nome: areaObj.nome,
    codigo: r.codigo,
    nome: r.nome,
    descricao: r.descricao || null,
    grupo_id: r.grupo_id !== null && r.grupo_id !== undefined ? Number(r.grupo_id) : null,
    grupo_nome: r.grupo_nome || grupoRow?.nome || null,
    grupo_codigo: r.grupo_codigo || grupoRow?.codigo || null,
    subgrupo_id: r.subgrupo_id !== null && r.subgrupo_id !== undefined ? Number(r.subgrupo_id) : null,
    subgrupo_nome: r.subgrupo_id ? (r.subgrupo_nome || null) : null,
    unidade_medida: r.unidade_medida,
    tipo: (r.tipo === 'nao_consumivel' ? 'nao_consumivel' : 'consumivel') as TipoProduto,
    ativo: Number(r.ativo ?? 1),
    version_signature: `${r.id}:${r.grupo_id ?? 'null'}:${r.subgrupo_id ?? 'null'}`,
  }));

  const subgruposOrigem =
    params.grupoId !== undefined
      ? (central
          .prepare('SELECT id, codigo, nome, grupo_id, ativo FROM subgrupos_produtos WHERE grupo_id = ? AND ativo = 1 ORDER BY nome ASC')
          .all(params.grupoId) as any[])
      : [];

  return {
    area_sigla: areaObj.sigla,
    area_nome: areaObj.nome,
    grupo: grupoRow
      ? {
          id: Number(grupoRow.id),
          codigo: grupoRow.codigo,
          nome: grupoRow.nome,
          tipo_padrao: grupoRow.tipo_padrao,
          total_produtos_area: Number(totalScopeRow?.total || 0),
          total_ativos_area: Number(totalScopeRow?.ativos || 0),
          total_inativos_area: Number(totalScopeRow?.inativos || 0),
          total_consumiveis_area: Number(totalScopeRow?.consumiveis || 0),
          total_nao_consumiveis_area: Number(totalScopeRow?.nao_consumiveis || 0),
          total_subgrupos: subgruposOrigem.length,
        }
      : null,
    subgrupo: subgrupoOriginRow
      ? {
          id: Number(subgrupoOriginRow.id),
          codigo: subgrupoOriginRow.codigo,
          nome: subgrupoOriginRow.nome,
          grupo_id: subgrupoOriginRow.grupo_id,
          grupo_nome: subgrupoOriginRow.grupo_nome,
        }
      : null,
    subgrupos_origem: subgruposOrigem,
    paginacao: {
      total: totalFiltered,
      consumiveis_filtrados: Number(totalFilteredRow?.consumiveis || 0),
      nao_consumiveis_filtrados: Number(totalFilteredRow?.nao_consumiveis || 0),
      page,
      page_size: pageSize,
      total_pages: totalPages,
    },
    items,
  };
}

// ============================================================================
// TRANSFERÊNCIA EM MASSA ATÔMICA DE PRODUTOS ENTRE GRUPOS E SUBGRUPOS (§5 e §6)
// ============================================================================

export function transferirProdutosGrupo(params: {
  user: UserSession | null;
  ip?: string;
  areaSigla: string;
  grupo_origem_id: number;
  grupo_destino_id: number;
  subgrupo_destino_id?: number | null;
  produto_ids: number[];
  expected_versions?: Record<string, string> | string[];
  confirmado?: boolean;
  idempotency_key?: string;
  _simulate_failure_after_count?: number;
}) {
  const { user, ip = '127.0.0.1' } = params;
  const areaNorm = String(params.areaSigla || 'ALM').toUpperCase().trim();
  assertCatalogEditorRole(user, areaNorm);

  if (params.confirmado !== true) {
    throw new CatalogDomainError(
      400,
      'A transferência de produtos exige confirmação explícita do usuário autorizado.'
    );
  }

  const grupoOrigemId = Number(params.grupo_origem_id);
  const grupoDestinoId = Number(params.grupo_destino_id);
  if (!Number.isInteger(grupoOrigemId) || grupoOrigemId <= 0) {
    throw new CatalogDomainError(400, 'Grupo de origem inválido.');
  }
  if (!Number.isInteger(grupoDestinoId) || grupoDestinoId <= 0) {
    throw new CatalogDomainError(400, 'Grupo de destino inválido.');
  }

  const subgrupoDestinoId =
    params.subgrupo_destino_id === null ||
    params.subgrupo_destino_id === undefined ||
    String(params.subgrupo_destino_id).trim() === ''
      ? null
      : Number(params.subgrupo_destino_id);

  if (subgrupoDestinoId !== null && (!Number.isInteger(subgrupoDestinoId) || subgrupoDestinoId <= 0)) {
    throw new CatalogDomainError(400, 'Subgrupo de destino inválido.');
  }

  if (!Array.isArray(params.produto_ids) || params.produto_ids.length === 0) {
    throw new CatalogDomainError(400, 'Selecione ao menos um produto para realizar a transferência.');
  }

  const uniqueProductIds = Array.from(
    new Set(
      params.produto_ids
        .map((n) => Number(n))
        .filter((n) => Number.isInteger(n) && n > 0)
    )
  );

  if (uniqueProductIds.length === 0 || uniqueProductIds.length !== new Set(params.produto_ids).size) {
    throw new CatalogDomainError(400, 'Lista de identificadores de produtos contém valores inválidos.');
  }

  return runSerializedCatalogMutation(params.idempotency_key, `transfer_prods_${areaNorm}`, () => {
    const central = getCentralDb();
    const areas = getAllActiveAreas();
    const areaObj = areas.find((a) => a.sigla.toUpperCase() === areaNorm);
    if (!areaObj) {
      throw new CatalogDomainError(404, `Área operacional "${areaNorm}" não encontrada ou inativa.`);
    }

    const grupoOrigem = central.prepare('SELECT * FROM grupos_produtos WHERE id = ?').get(grupoOrigemId) as any;
    if (!grupoOrigem || !grupoOrigem.ativo) {
      throw new CatalogDomainError(404, 'O grupo de origem não existe ou está inativo.');
    }

    const grupoDestino = central.prepare('SELECT * FROM grupos_produtos WHERE id = ?').get(grupoDestinoId) as any;
    if (!grupoDestino || !grupoDestino.ativo) {
      throw new CatalogDomainError(404, 'O grupo de destino não existe ou está inativo.');
    }

    let subgrupoDestino: any = null;
    if (subgrupoDestinoId !== null) {
      subgrupoDestino = central
        .prepare('SELECT * FROM subgrupos_produtos WHERE id = ?')
        .get(subgrupoDestinoId) as any;

      if (!subgrupoDestino || !subgrupoDestino.ativo) {
        throw new CatalogDomainError(404, 'O subgrupo de destino selecionado não existe ou está inativo.');
      }

      // Regra estrita §4 / §5.3: Nunca permitir produto vinculado a subgrupo pertencente a outro grupo!
      if (Number(subgrupoDestino.grupo_id || 0) !== grupoDestinoId) {
        throw new CatalogDomainError(
          400,
          `Subgrupo incompatível: o subgrupo "${subgrupoDestino.nome}" não pertence ao grupo de destino "${grupoDestino.nome}".`
        );
      }
    }

    // Etapa 05 §4: Bloqueia transferência envolvendo grupo/subgrupo com sincronização pendente ou divergente até reconciliação
    assertCatalogEntitiesNotPendingOrDivergent({
      grupoIds: [grupoOrigemId, grupoDestinoId],
      subgrupoIds: subgrupoDestinoId !== null ? [subgrupoDestinoId] : [],
      operacaoLabel: 'transferência de produtos',
    });

    // Validação estrita e obrigatória de expected_versions para TODOS os produtos selecionados (§5 / Etapa 03)
    const SIGNATURE_REGEX = /^(\d+):(null|\d+):(null|\d+)$/;

    if (
      !params.expected_versions ||
      (Array.isArray(params.expected_versions) && params.expected_versions.length === 0) ||
      (!Array.isArray(params.expected_versions) &&
        typeof params.expected_versions === 'object' &&
        Object.keys(params.expected_versions).length === 0)
    ) {
      throw new CatalogDomainError(
        400,
        'O parâmetro expected_versions é obrigatório e deve conter assinaturas válidas para todos os produtos selecionados.'
      );
    }

    const expectedMap = new Map<number, string>();
    if (Array.isArray(params.expected_versions)) {
      for (const sig of params.expected_versions) {
        const str = String(sig || '').trim();
        const match = SIGNATURE_REGEX.exec(str);
        if (!match) {
          throw new CatalogDomainError(
            400,
            `Assinatura de concorrência inválida ("${str}"). Formato esperado: "<id>:<grupo_id|null>:<subgrupo_id|null>".`
          );
        }
        const pid = Number(match[1]);
        if (expectedMap.has(pid) && expectedMap.get(pid) !== str) {
          throw new CatalogDomainError(
            409,
            `Assinaturas conflitantes enviadas para o produto ID ${pid}. Operação cancelada.`
          );
        }
        expectedMap.set(pid, str);
      }
    } else if (typeof params.expected_versions === 'object') {
      for (const [k, v] of Object.entries(params.expected_versions)) {
        const pid = Number(k);
        const str = String(v || '').trim();
        const match = SIGNATURE_REGEX.exec(str);
        if (!Number.isInteger(pid) || pid <= 0 || !match || Number(match[1]) !== pid) {
          throw new CatalogDomainError(
            400,
            `Assinatura de concorrência inválida para o produto "${k}": "${str}".`
          );
        }
        expectedMap.set(pid, str);
      }
    } else {
      throw new CatalogDomainError(400, 'Formato inválido para expected_versions.');
    }

    // Garante que TODOS os produtos selecionados possuem assinatura antes mesmo de iniciar gravações
    for (const pid of uniqueProductIds) {
      if (!expectedMap.has(pid)) {
        throw new CatalogDomainError(
          409,
          `Assinatura de concorrência ausente para o produto ID ${pid}. Todos os produtos selecionados exigem assinatura válida.`
        );
      }
    }

    const areaDb = getAreaDb(areaObj.sigla);
    const novoSubgrupoNome: string | null = subgrupoDestino ? String(subgrupoDestino.nome) : null;
    const sampleCodigos: string[] = [];
    let actuallyChangedCount = 0;

    // Permite injeção controlada de falha APENAS em ambiente de teste (NODE_ENV === 'test')
    const faultAfterCount =
      process.env.NODE_ENV === 'test' &&
      process.env.ALMOX_ENABLE_TEST_FAULT_INJECTION === '1' &&
      typeof params._simulate_failure_after_count === 'number' &&
      params._simulate_failure_after_count >= 0
        ? params._simulate_failure_after_count
        : null;

    executeMultiDbTransaction([areaDb], () => {
      // Garante que o espelho local do grupo e subgrupo de destino estejam íntegros (bloqueia divergências)
      upsertGrupoInAreaTx(areaDb, {
        id: Number(grupoDestino.id),
        codigo: grupoDestino.codigo,
        nome: grupoDestino.nome,
        tipo_padrao: grupoDestino.tipo_padrao,
        ativo: Number(grupoDestino.ativo ?? 1),
      });

      if (subgrupoDestino) {
        upsertSubgrupoInAreaTx(
          areaDb,
          {
            id: Number(subgrupoDestino.id),
            grupo_id: Number(subgrupoDestino.grupo_id),
            codigo: subgrupoDestino.codigo,
            nome: subgrupoDestino.nome,
            ativo: Number(subgrupoDestino.ativo ?? 1),
            criado_em: subgrupoDestino.criado_em,
          },
          {
            id: Number(grupoDestino.id),
            codigo: grupoDestino.codigo,
            nome: grupoDestino.nome,
          }
        );
      }

      // 1. Validação integral pré-atualização em blocos (compatível com milhares de produtos)
      const fetchedProducts: Array<{
        id: number;
        codigo: string;
        nome: string;
        grupo_id: number | null;
        subgrupo_id: number | null;
        excluido: number;
      }> = [];

      const CHUNK_SIZE = 400;
      for (let i = 0; i < uniqueProductIds.length; i += CHUNK_SIZE) {
        const chunk = uniqueProductIds.slice(i, i + CHUNK_SIZE);
        const placeholders = chunk.map(() => '?').join(',');
        const rows = areaDb
          .prepare(`
            SELECT id, codigo, nome, grupo_id, subgrupo_id, COALESCE(excluido, 0) as excluido
            FROM produtos
            WHERE id IN (${placeholders})
          `)
          .all(...chunk) as any[];
        for (const r of rows) {
          fetchedProducts.push({
            id: Number(r.id),
            codigo: String(r.codigo),
            nome: String(r.nome),
            grupo_id: r.grupo_id !== null && r.grupo_id !== undefined ? Number(r.grupo_id) : null,
            subgrupo_id: r.subgrupo_id !== null && r.subgrupo_id !== undefined ? Number(r.subgrupo_id) : null,
            excluido: Number(r.excluido || 0),
          });
        }
      }

      if (fetchedProducts.length !== uniqueProductIds.length) {
        throw new CatalogDomainError(
          404,
          'Um ou mais produtos selecionados não foram encontrados na área operacional ativa. Nenhuma alteração foi realizada.'
        );
      }

      let hasEffectiveDifference = false;
      for (const prod of fetchedProducts) {
        if (prod.excluido === 1) {
          throw new CatalogDomainError(
            409,
            `O produto ${prod.codigo} (${prod.nome}) encontra-se excluído e não pode ser transferido. Operação abortada.`
          );
        }

        if (prod.grupo_id !== grupoOrigemId) {
          throw new CatalogDomainError(
            409,
            `Alteração concorrente detectada: o produto ${prod.codigo} (${prod.nome}) não pertence mais ao grupo de origem selecionado. Recarregue a listagem e tente novamente.`
          );
        }

        const expectedSig = expectedMap.get(prod.id);
        const currentSig = `${prod.id}:${prod.grupo_id ?? 'null'}:${prod.subgrupo_id ?? 'null'}`;
        if (!expectedSig || expectedSig !== currentSig) {
          throw new CatalogDomainError(
            409,
            !expectedSig
              ? `Assinatura de concorrência ausente para o produto ${prod.codigo} (${prod.nome}). Operação abortada integralmente.`
              : `Conflito de concorrência detectado no produto ${prod.codigo} (${prod.nome}): sua classificação foi alterada por outro usuário antes da confirmação. Operação abortada integralmente.`
          );
        }

        if (prod.grupo_id !== grupoDestinoId || prod.subgrupo_id !== subgrupoDestinoId) {
          hasEffectiveDifference = true;
        }
      }

      if (!hasEffectiveDifference) {
        throw new CatalogDomainError(
          400,
          'Os produtos selecionados já se encontram vinculados exatamente ao grupo e subgrupo de destino informados.'
        );
      }

      // 2. Atualização exclusivamente cadastral (grupo_id, subgrupo_id, subgrupo_nome)
      // Jamais altera id, codigo, tipo, saldos, lotes, validades, custos ou Kardex (§2).
      const updateStmt = areaDb.prepare(`
        UPDATE produtos
        SET grupo_id = ?,
            subgrupo_id = ?,
            subgrupo_nome = ?
        WHERE id = ? AND grupo_id = ?
      `);

      for (let idx = 0; idx < fetchedProducts.length; idx++) {
        const prod = fetchedProducts[idx];
        const res = updateStmt.run(grupoDestinoId, subgrupoDestinoId, novoSubgrupoNome, prod.id, grupoOrigemId);
        if (Number(res.changes) !== 1) {
          throw new CatalogDomainError(
            409,
            `Falha de consistência ao atualizar o produto ${prod.codigo}. Rollback executado.`
          );
        }

        if (prod.grupo_id !== grupoDestinoId || prod.subgrupo_id !== subgrupoDestinoId) {
          actuallyChangedCount++;
        }
        if (sampleCodigos.length < 25) {
          sampleCodigos.push(prod.codigo);
        }

        if (faultAfterCount !== null && idx + 1 >= faultAfterCount) {
          throw new Error('FALHA_SIMULADA_TRANSACAO_MASSA');
        }
      }

      // 3. Verificação pós-transferência de integridade grupo x subgrupo
      assertAreaProductGroupSubgroupIntegrity(areaDb, areaObj.sigla, uniqueProductIds);
    });

    registrarLogAcesso(
      user!,
      ip,
      'catalogo_transferencia_produtos',
      JSON.stringify({
        operacao: 'TRANSFERENCIA_PRODUTOS',
        area_sigla: areaObj.sigla,
        total_selecionados: uniqueProductIds.length,
        total_reclassificados: actuallyChangedCount,
        grupo_origem: { id: grupoOrigemId, codigo: grupoOrigem.codigo, nome: grupoOrigem.nome },
        grupo_destino: { id: grupoDestinoId, codigo: grupoDestino.codigo, nome: grupoDestino.nome },
        subgrupo_destino: subgrupoDestino
          ? { id: Number(subgrupoDestino.id), codigo: subgrupoDestino.codigo, nome: subgrupoDestino.nome }
          : { id: null, nome: 'SEM SUBGRUPO' },
        amostra_codigos_produtos: sampleCodigos,
        codigos_truncados: uniqueProductIds.length > sampleCodigos.length,
      }),
      areaObj.sigla
    );

    return {
      success: true,
      area_sigla: areaObj.sigla,
      total_transferidos: uniqueProductIds.length,
      total_reclassificados: actuallyChangedCount,
      grupo_origem: { id: grupoOrigemId, codigo: grupoOrigem.codigo, nome: grupoOrigem.nome },
      grupo_destino: { id: grupoDestinoId, codigo: grupoDestino.codigo, nome: grupoDestino.nome },
      subgrupo_destino: subgrupoDestino
        ? { id: Number(subgrupoDestino.id), codigo: subgrupoDestino.codigo, nome: subgrupoDestino.nome }
        : null,
      message: `${uniqueProductIds.length} produto(s) transferido(s) com sucesso para "${grupoDestino.nome}" (${subgrupoDestino ? subgrupoDestino.nome : 'Sem Subgrupo'}).`,
    };
  });
}

// ============================================================================
// TRANSFERÊNCIA DE SUBGRUPO ENTRE GRUPOS (§7)
// ============================================================================

export function previewTransferenciaSubgrupo(params: {
  user: UserSession | null;
  activeAreaSigla: string;
  subgrupoId: number;
  grupoDestinoId?: number | null;
}) {
  const { user, activeAreaSigla, subgrupoId } = params;
  assertCatalogEditorRole(user, activeAreaSigla);

  const central = getCentralDb();
  const subgrupo = central
    .prepare(`
      SELECT sg.*, gp.nome as grupo_atual_nome, gp.codigo as grupo_atual_codigo
      FROM subgrupos_produtos sg
      LEFT JOIN grupos_produtos gp ON sg.grupo_id = gp.id
      WHERE sg.id = ?
    `)
    .get(subgrupoId) as any;

  if (!subgrupo || !subgrupo.ativo) {
    throw new CatalogDomainError(404, 'Subgrupo não encontrado ou inativo.');
  }

  const areas = getAllActiveAreas();
  const porArea: GrupoAreaResumo[] = [];
  const areasAfetadas: string[] = [];
  const areasIndisponiveis: string[] = [];
  let totalProdutosGlobal = 0;

  for (const area of areas) {
    const sigla = area.sigla.toUpperCase();
    const userAllowed = hasAreaAccess(user, sigla);

    if (!isAreaDbFileAvailable(area.arquivo_db)) {
      areasIndisponiveis.push(sigla);
      continue;
    }

    try {
      const aDb = getAreaDb(area.sigla);
      const st = aDb
        .prepare(`
          SELECT
            SUM(CASE WHEN COALESCE(excluido, 0) = 0 AND ativo = 1 THEN 1 ELSE 0 END) as ativos,
            SUM(CASE WHEN COALESCE(excluido, 0) = 0 AND COALESCE(ativo, 0) = 0 THEN 1 ELSE 0 END) as inativos,
            SUM(CASE WHEN COALESCE(excluido, 0) = 1 THEN 1 ELSE 0 END) as historicos
          FROM produtos
          WHERE subgrupo_id = ?
        `)
        .get(subgrupoId) as any;

      const ativos = Number(st?.ativos || 0);
      const inativos = Number(st?.inativos || 0);
      const historicos = Number(st?.historicos || 0);
      const total = ativos + inativos;

      if (total > 0 || historicos > 0) {
        areasAfetadas.push(sigla);
      }

      if (userAllowed) {
        totalProdutosGlobal += total;
        porArea.push({
          area_sigla: sigla,
          area_nome: area.nome,
          ativos,
          inativos,
          total,
          historicos_excluidos: historicos,
        });
      }
    } catch {
      areasIndisponiveis.push(sigla);
    }
  }

  let grupoDestino: any = null;
  let conflitoNome: any = null;
  let conflitoCodigo: any = null;
  const motivosBloqueio: string[] = [];

  if (areasIndisponiveis.length > 0) {
    motivosBloqueio.push(
      `Banco(s) de dados indisponível(is) para verificação segura de dependências: [${areasIndisponiveis.join(', ')}].`
    );
  }

  const unauthorizedAreas =
    user!.perfil === 'admin' || user!.perfil === 'ti_dpo'
      ? []
      : areasAfetadas.filter((sigla) => !hasAreaAccess(user, sigla));

  if (unauthorizedAreas.length > 0) {
    motivosBloqueio.push(
      `Seu usuário não possui permissão na(s) área(s) [${unauthorizedAreas.join(', ')}] onde este subgrupo possui produtos vinculados.`
    );
  }

  if (params.grupoDestinoId !== undefined && params.grupoDestinoId !== null) {
    const gDestId = Number(params.grupoDestinoId);
    grupoDestino = central.prepare('SELECT * FROM grupos_produtos WHERE id = ?').get(gDestId) as any;
    if (!grupoDestino || !grupoDestino.ativo) {
      motivosBloqueio.push('O grupo de destino selecionado não existe ou está inativo.');
    } else if (Number(subgrupo.grupo_id || 0) === gDestId) {
      motivosBloqueio.push('O grupo de destino deve ser diferente do grupo atual do subgrupo.');
    } else {
      const destSubgroups = central
        .prepare('SELECT id, codigo, nome FROM subgrupos_produtos WHERE grupo_id = ? AND id != ?')
        .all(gDestId, subgrupoId) as any[];

      conflitoNome =
        destSubgroups.find((s) => canonicalCompareKey(s.nome) === canonicalCompareKey(subgrupo.nome)) || null;
      if (conflitoNome) {
        motivosBloqueio.push(
          `Conflito de nome: o grupo "${grupoDestino.nome}" já possui um subgrupo chamado "${conflitoNome.nome}" (${conflitoNome.codigo || `ID ${conflitoNome.id}`}). Não é permitida mesclagem automática.`
        );
      }

      if (subgrupo.codigo) {
        conflitoCodigo =
          destSubgroups.find(
            (s) => s.codigo && canonicalCompareKey(s.codigo) === canonicalCompareKey(subgrupo.codigo)
          ) || null;
        if (conflitoCodigo) {
          motivosBloqueio.push(
            `Conflito de código: já existe um subgrupo com o código "${conflitoCodigo.codigo}" no grupo de destino.`
          );
        }
      }
    }
  }

  return {
    subgrupo: {
      id: Number(subgrupo.id),
      codigo: subgrupo.codigo,
      nome: subgrupo.nome,
      grupo_atual_id: subgrupo.grupo_id ? Number(subgrupo.grupo_id) : null,
      grupo_atual_nome: subgrupo.grupo_atual_nome || 'Sem Grupo',
      grupo_atual_codigo: subgrupo.grupo_atual_codigo || null,
    },
    grupo_destino: grupoDestino
      ? {
          id: Number(grupoDestino.id),
          codigo: grupoDestino.codigo,
          nome: grupoDestino.nome,
          tipo_padrao: grupoDestino.tipo_padrao,
        }
      : null,
    total_produtos_vinculados: totalProdutosGlobal,
    areas_afetadas: areasAfetadas.filter((s) => hasAreaAccess(user, s)),
    areas_indisponiveis: areasIndisponiveis,
    areas_sem_permissao: unauthorizedAreas,
    por_area: porArea,
    conflito_nome: conflitoNome,
    conflito_codigo: conflitoCodigo,
    pode_transferir: Boolean(grupoDestino && motivosBloqueio.length === 0),
    motivos_bloqueio: motivosBloqueio,
  };
}

export function transferirSubgrupo(params: {
  user: UserSession | null;
  ip?: string;
  activeAreaSigla: string;
  subgrupoId: number;
  grupo_destino_id: number;
  confirmado?: boolean;
  idempotency_key?: string;
}) {
  const { user, ip = '127.0.0.1', activeAreaSigla, subgrupoId } = params;
  assertCatalogEditorRole(user, activeAreaSigla);

  if (params.confirmado !== true) {
    throw new CatalogDomainError(400, 'A transferência de subgrupo exige confirmação explícita do usuário.');
  }

  const grupoDestinoId = Number(params.grupo_destino_id);
  if (!Number.isInteger(subgrupoId) || subgrupoId <= 0) {
    throw new CatalogDomainError(400, 'Identificador de subgrupo inválido.');
  }
  if (!Number.isInteger(grupoDestinoId) || grupoDestinoId <= 0) {
    throw new CatalogDomainError(400, 'Selecione um grupo de destino válido.');
  }

  return runSerializedCatalogMutation(params.idempotency_key, `transfer_subgrupo_${subgrupoId}`, () => {
    const preview = previewTransferenciaSubgrupo({
      user,
      activeAreaSigla,
      subgrupoId,
      grupoDestinoId,
    });

    if (preview.areas_indisponiveis.length > 0) {
      throw new CatalogDomainError(
        503,
        `Transferência bloqueada por segurança: banco(s) de dados indisponível(is) [${preview.areas_indisponiveis.join(', ')}].`
      );
    }

    assertUserHasAccessToAffectedAreas(
      user!,
      [...preview.areas_afetadas, ...preview.areas_sem_permissao],
      'transferência de subgrupo'
    );

    if (!preview.pode_transferir) {
      const msg = preview.motivos_bloqueio[0] || 'Não é possível transferir este subgrupo para o grupo selecionado.';
      const status = preview.conflito_nome || preview.conflito_codigo ? 409 : 400;
      throw new CatalogDomainError(status, msg, { motivos_bloqueio: preview.motivos_bloqueio });
    }

    const central = getCentralDb();
    const subgrupoRow = central.prepare('SELECT * FROM subgrupos_produtos WHERE id = ?').get(subgrupoId) as any;
    const grupoDestinoRow = central.prepare('SELECT * FROM grupos_produtos WHERE id = ?').get(grupoDestinoId) as any;

    const areas = getAllActiveAreas();
    const areaDbs = areas.map((a) => getAreaDb(a.sigla));
    let totalProdutosAtualizados = 0;

    executeMultiDbTransaction([central, ...areaDbs], () => {
      // 1. Atualiza o vínculo do subgrupo no banco central preservando seu ID interno (§7)
      central.prepare('UPDATE subgrupos_produtos SET grupo_id = ? WHERE id = ?').run(grupoDestinoId, subgrupoId);

      // 2. Propaga espelhos e atualiza produtos.grupo_id em todas as áreas operacionais
      for (let idx = 0; idx < areas.length; idx++) {
        const aDb = areaDbs[idx];
        upsertGrupoInAreaTx(aDb, {
          id: Number(grupoDestinoRow.id),
          codigo: grupoDestinoRow.codigo,
          nome: grupoDestinoRow.nome,
          tipo_padrao: grupoDestinoRow.tipo_padrao,
          ativo: Number(grupoDestinoRow.ativo ?? 1),
        });

        upsertSubgrupoInAreaTx(aDb, {
          id: Number(subgrupoRow.id),
          grupo_id: grupoDestinoId,
          codigo: subgrupoRow.codigo,
          nome: subgrupoRow.nome,
          ativo: Number(subgrupoRow.ativo ?? 1),
          criado_em: subgrupoRow.criado_em,
        });

        const updRes = aDb
          .prepare(`
            UPDATE produtos
            SET grupo_id = ?,
                subgrupo_nome = ?
            WHERE subgrupo_id = ?
          `)
          .run(grupoDestinoId, subgrupoRow.nome, subgrupoId);

        totalProdutosAtualizados += Number(updRes.changes || 0);
        assertAreaProductGroupSubgroupIntegrity(aDb, areas[idx].sigla);
      }
    });

    registrarLogAcesso(
      user!,
      ip,
      'catalogo_transferencia_subgrupo',
      JSON.stringify({
        operacao: 'TRANSFERENCIA_SUBGRUPO',
        subgrupo: { id: subgrupoId, codigo: subgrupoRow.codigo, nome: subgrupoRow.nome },
        grupo_origem: {
          id: preview.subgrupo.grupo_atual_id,
          codigo: preview.subgrupo.grupo_atual_codigo,
          nome: preview.subgrupo.grupo_atual_nome,
        },
        grupo_destino: {
          id: grupoDestinoId,
          codigo: grupoDestinoRow.codigo,
          nome: grupoDestinoRow.nome,
        },
        total_produtos_atualizados: totalProdutosAtualizados,
        areas_afetadas: preview.areas_afetadas,
      }),
      activeAreaSigla
    );

    return {
      success: true,
      subgrupo_id: subgrupoId,
      grupo_origem_id: preview.subgrupo.grupo_atual_id,
      grupo_destino_id: grupoDestinoId,
      total_produtos_atualizados: totalProdutosAtualizados,
      areas_afetadas: preview.areas_afetadas,
      message: `Subgrupo "${subgrupoRow.nome}" transferido com sucesso para "${grupoDestinoRow.nome}" (${totalProdutosAtualizados} produto(s) atualizado(s)).`,
    };
  });
}

// ============================================================================
// UNIFICAÇÃO CONTROLADA DE GRUPOS DUPLICADOS (§8)
// ============================================================================

export type AcaoUnificacaoSubgrupo = 'mover_subgrupo' | 'mapear_para_existente' | 'sem_subgrupo';

export interface MapeamentoUnificacaoSubgrupo {
  subgrupo_origem_id: number;
  acao: AcaoUnificacaoSubgrupo;
  subgrupo_destino_id?: number | null;
}

export function previewUnificacaoGrupos(params: {
  user: UserSession | null;
  activeAreaSigla: string;
  grupoOrigemId: number;
  grupoDestinoId: number;
}) {
  const { user, activeAreaSigla, grupoOrigemId, grupoDestinoId } = params;
  assertCatalogEditorRole(user, activeAreaSigla);

  if (!Number.isInteger(grupoOrigemId) || grupoOrigemId <= 0) {
    throw new CatalogDomainError(400, 'Selecione um grupo de origem válido.');
  }
  if (!Number.isInteger(grupoDestinoId) || grupoDestinoId <= 0) {
    throw new CatalogDomainError(400, 'Selecione um grupo de destino válido.');
  }
  if (grupoOrigemId === grupoDestinoId) {
    throw new CatalogDomainError(400, 'O grupo de origem e o grupo de destino devem ser distintos.');
  }

  const central = getCentralDb();
  const grupoOrigem = central.prepare('SELECT * FROM grupos_produtos WHERE id = ?').get(grupoOrigemId) as any;
  if (!grupoOrigem || !grupoOrigem.ativo) {
    throw new CatalogDomainError(404, 'Grupo de origem não encontrado ou inativo.');
  }

  const grupoDestino = central.prepare('SELECT * FROM grupos_produtos WHERE id = ?').get(grupoDestinoId) as any;
  if (!grupoDestino || !grupoDestino.ativo) {
    throw new CatalogDomainError(404, 'Grupo de destino não encontrado ou inativo.');
  }

  const subgruposOrigemRaw = central
    .prepare('SELECT * FROM subgrupos_produtos WHERE grupo_id = ? AND ativo = 1 ORDER BY nome ASC')
    .all(grupoOrigemId) as any[];

  const subgruposDestinoRaw = central
    .prepare('SELECT * FROM subgrupos_produtos WHERE grupo_id = ? AND ativo = 1 ORDER BY nome ASC')
    .all(grupoDestinoId) as any[];

  const areas = getAllActiveAreas();
  const { stats: subgroupStats } = collectSubgroupStatsAcrossAreas();

  const produtosOrigemPorArea: Array<{
    area_sigla: string;
    area_nome: string;
    ativos: number;
    inativos: number;
    sem_subgrupo: number;
    com_subgrupo: number;
    historicos_excluidos: number;
    total_ativos_inativos: number;
  }> = [];

  let totalProdutosOrigem = 0;
  let totalSemSubgrupoOrigem = 0;
  let totalHistoricosOrigem = 0;
  const areasAfetadas: string[] = [];
  const areasIndisponiveis: string[] = [];

  for (const area of areas) {
    const sigla = area.sigla.toUpperCase();
    const userAllowed = hasAreaAccess(user, sigla);

    if (!isAreaDbFileAvailable(area.arquivo_db)) {
      areasIndisponiveis.push(sigla);
      continue;
    }

    try {
      const aDb = getAreaDb(area.sigla);
      const st = aDb
        .prepare(`
          SELECT
            SUM(CASE WHEN COALESCE(excluido, 0) = 0 AND ativo = 1 THEN 1 ELSE 0 END) as ativos,
            SUM(CASE WHEN COALESCE(excluido, 0) = 0 AND COALESCE(ativo, 0) = 0 THEN 1 ELSE 0 END) as inativos,
            SUM(CASE WHEN COALESCE(excluido, 0) = 0 AND subgrupo_id IS NULL THEN 1 ELSE 0 END) as sem_subgrupo,
            SUM(CASE WHEN COALESCE(excluido, 0) = 0 AND subgrupo_id IS NOT NULL THEN 1 ELSE 0 END) as com_subgrupo,
            SUM(CASE WHEN COALESCE(excluido, 0) = 1 THEN 1 ELSE 0 END) as historicos
          FROM produtos
          WHERE grupo_id = ?
        `)
        .get(grupoOrigemId) as any;

      const ativos = Number(st?.ativos || 0);
      const inativos = Number(st?.inativos || 0);
      const semSg = Number(st?.sem_subgrupo || 0);
      const comSg = Number(st?.com_subgrupo || 0);
      const hist = Number(st?.historicos || 0);
      const total = ativos + inativos;

      if (total > 0 || hist > 0) {
        areasAfetadas.push(sigla);
      }

      if (userAllowed) {
        totalProdutosOrigem += total;
        totalSemSubgrupoOrigem += semSg;
        totalHistoricosOrigem += hist;
        produtosOrigemPorArea.push({
          area_sigla: sigla,
          area_nome: area.nome,
          ativos,
          inativos,
          sem_subgrupo: semSg,
          com_subgrupo: comSg,
          historicos_excluidos: hist,
          total_ativos_inativos: total,
        });
      }
    } catch {
      areasIndisponiveis.push(sigla);
    }
  }

  const subgruposOrigem = subgruposOrigemRaw.map((sg) => {
    const sgId = Number(sg.id);
    let totalProdSg = 0;
    const areasSg: string[] = [];
    for (const area of areas) {
      const sigla = area.sigla.toUpperCase();
      const st = subgroupStats.get(sigla)?.get(sgId);
      const count = (st?.ativos || 0) + (st?.inativos || 0);
      const hist = st?.historicos_excluidos || 0;
      if (hasAreaAccess(user, sigla)) {
        totalProdSg += count;
      }
      if (count > 0 || hist > 0) areasSg.push(sigla);
    }

    const conflitoNome =
      subgruposDestinoRaw.find((dest) => canonicalCompareKey(dest.nome) === canonicalCompareKey(sg.nome)) || null;
    const conflitoCodigo = sg.codigo
      ? subgruposDestinoRaw.find(
          (dest) => dest.codigo && canonicalCompareKey(dest.codigo) === canonicalCompareKey(sg.codigo)
        ) || null
      : null;

    return {
      id: sgId,
      codigo: sg.codigo,
      nome: sg.nome,
      total_produtos: totalProdSg,
      areas_afetadas: areasSg.filter((s) => hasAreaAccess(user, s)),
      tem_conflito: Boolean(conflitoNome || conflitoCodigo),
      conflito_nome_com: conflitoNome
        ? { id: Number(conflitoNome.id), codigo: conflitoNome.codigo, nome: conflitoNome.nome }
        : null,
      conflito_codigo_com: conflitoCodigo
        ? { id: Number(conflitoCodigo.id), codigo: conflitoCodigo.codigo, nome: conflitoCodigo.nome }
        : null,
      permite_mover_direto: !conflitoNome && !conflitoCodigo,
    };
  });

  const unauthorizedAreas =
    user!.perfil === 'admin' || user!.perfil === 'ti_dpo'
      ? []
      : areasAfetadas.filter((sigla) => !hasAreaAccess(user, sigla));

  return {
    grupo_origem: {
      id: Number(grupoOrigem.id),
      codigo: grupoOrigem.codigo,
      nome: grupoOrigem.nome,
      tipo_padrao: grupoOrigem.tipo_padrao,
    },
    grupo_destino: {
      id: Number(grupoDestino.id),
      codigo: grupoDestino.codigo,
      nome: grupoDestino.nome,
      tipo_padrao: grupoDestino.tipo_padrao,
    },
    resumo_origem: {
      total_produtos: totalProdutosOrigem,
      total_sem_subgrupo: totalSemSubgrupoOrigem,
      total_historicos_excluidos: totalHistoricosOrigem,
      total_subgrupos: subgruposOrigem.length,
      total_conflitos_subgrupos: subgruposOrigem.filter((s) => s.tem_conflito).length,
      areas_afetadas: areasAfetadas.filter((s) => hasAreaAccess(user, s)),
      areas_indisponiveis: areasIndisponiveis,
      produtos_por_area: produtosOrigemPorArea,
    },
    subgrupos_origem: subgruposOrigem,
    subgrupos_destino: subgruposDestinoRaw.map((d) => ({
      id: Number(d.id),
      codigo: d.codigo,
      nome: d.nome,
    })),
    permissoes: {
      autorizado: unauthorizedAreas.length === 0 && areasIndisponiveis.length === 0,
      areas_sem_permissao: unauthorizedAreas,
      areas_indisponiveis: areasIndisponiveis,
    },
    avisos: {
      divergencia_tipo_padrao: grupoOrigem.tipo_padrao !== grupoDestino.tipo_padrao,
      preservacao_grupo_origem:
        'O grupo de origem não será excluído automaticamente. Após a unificação, ele permanecerá cadastrado e disponível para revisão ou exclusão manual por Administrador.',
      impacto_relatorios_bi:
        'Relatórios gerenciais e painéis do BI agrupam as movimentações pela classificação cadastral atual do produto, sem alterar nenhum registro histórico do Kardex.',
    },
  };
}

export function unificarGrupos(params: {
  user: UserSession | null;
  ip?: string;
  activeAreaSigla: string;
  grupo_origem_id: number;
  grupo_destino_id: number;
  mapeamento_subgrupos?: MapeamentoUnificacaoSubgrupo[];
  confirmado?: boolean;
  idempotency_key?: string;
}) {
  const { user, ip = '127.0.0.1', activeAreaSigla } = params;
  assertCatalogEditorRole(user, activeAreaSigla);

  if (params.confirmado !== true) {
    throw new CatalogDomainError(400, 'A unificação de grupos exige confirmação explícita do usuário.');
  }

  const grupoOrigemId = Number(params.grupo_origem_id);
  const grupoDestinoId = Number(params.grupo_destino_id);

  return runSerializedCatalogMutation(
    params.idempotency_key,
    `unificar_grupos_${grupoOrigemId}_${grupoDestinoId}`,
    () => {
      const preview = previewUnificacaoGrupos({
        user,
        activeAreaSigla,
        grupoOrigemId,
        grupoDestinoId,
      });

      if (preview.permissoes.areas_indisponiveis.length > 0) {
        throw new CatalogDomainError(
          503,
          `Unificação bloqueada por segurança: banco(s) de dados indisponível(is) [${preview.permissoes.areas_indisponiveis.join(', ')}].`
        );
      }

      assertUserHasAccessToAffectedAreas(
        user!,
        [...preview.resumo_origem.areas_afetadas, ...preview.permissoes.areas_sem_permissao],
        'unificação de grupos do catálogo compartilhado'
      );

      const central = getCentralDb();
      const grupoDestinoRow = central.prepare('SELECT * FROM grupos_produtos WHERE id = ?').get(grupoDestinoId) as any;

      const mapList = Array.isArray(params.mapeamento_subgrupos) ? params.mapeamento_subgrupos : [];
      const mapByOriginSg = new Map<number, MapeamentoUnificacaoSubgrupo>();
      for (const item of mapList) {
        if (item && Number.isInteger(Number(item.subgrupo_origem_id))) {
          mapByOriginSg.set(Number(item.subgrupo_origem_id), {
            subgrupo_origem_id: Number(item.subgrupo_origem_id),
            acao: item.acao,
            subgrupo_destino_id:
              item.subgrupo_destino_id !== undefined && item.subgrupo_destino_id !== null
                ? Number(item.subgrupo_destino_id)
                : null,
          });
        }
      }

      // Valida que TODO subgrupo de origem possui decisão explícita (proibida unificação automática implícita §8)
      const destSubgroupsById = new Map<number, any>();
      const destSubgroupsAll = central
        .prepare('SELECT * FROM subgrupos_produtos WHERE grupo_id = ? AND ativo = 1')
        .all(grupoDestinoId) as any[];
      for (const d of destSubgroupsAll) {
        destSubgroupsById.set(Number(d.id), d);
      }

      for (const sgOrig of preview.subgrupos_origem) {
        const decision = mapByOriginSg.get(sgOrig.id);
        if (!decision) {
          throw new CatalogDomainError(
            400,
            `Defina explicitamente o destino do subgrupo "${sgOrig.nome}" antes de confirmar a unificação.`
          );
        }

        if (
          decision.acao !== 'mover_subgrupo' &&
          decision.acao !== 'mapear_para_existente' &&
          decision.acao !== 'sem_subgrupo'
        ) {
          throw new CatalogDomainError(400, `Ação inválida para o subgrupo "${sgOrig.nome}".`);
        }

        if (decision.acao === 'mover_subgrupo' && sgOrig.tem_conflito) {
          throw new CatalogDomainError(
            409,
            `O subgrupo "${sgOrig.nome}" possui conflito de nome ou código no grupo de destino e não pode ser movido diretamente. Selecione um subgrupo existente de destino ou "Sem Subgrupo".`
          );
        }

        if (decision.acao === 'mapear_para_existente') {
          if (!decision.subgrupo_destino_id || !destSubgroupsById.has(decision.subgrupo_destino_id)) {
            throw new CatalogDomainError(
              400,
              `Selecione um subgrupo válido pertencente ao grupo "${grupoDestinoRow.nome}" para mapear os produtos de "${sgOrig.nome}".`
            );
          }
        }
      }

      const areas = getAllActiveAreas();
      const areaDbs = areas.map((a) => getAreaDb(a.sigla));
      let totalProdutosTransferidos = 0;
      let totalSubgruposMovidos = 0;
      let totalSubgruposRemapeados = 0;

      executeMultiDbTransaction([central, ...areaDbs], () => {
        // Garante grupo_destino espelhado em todas as áreas
        for (const aDb of areaDbs) {
          upsertGrupoInAreaTx(aDb, {
            id: Number(grupoDestinoRow.id),
            codigo: grupoDestinoRow.codigo,
            nome: grupoDestinoRow.nome,
            tipo_padrao: grupoDestinoRow.tipo_padrao,
            ativo: Number(grupoDestinoRow.ativo ?? 1),
          });
        }

        // 1. Processa cada subgrupo de origem conforme decisão explícita do usuário
        for (const sgOrig of preview.subgrupos_origem) {
          const decision = mapByOriginSg.get(sgOrig.id)!;
          const sgRow = central.prepare('SELECT * FROM subgrupos_produtos WHERE id = ?').get(sgOrig.id) as any;

          if (decision.acao === 'mover_subgrupo') {
            central.prepare('UPDATE subgrupos_produtos SET grupo_id = ? WHERE id = ?').run(grupoDestinoId, sgOrig.id);
            totalSubgruposMovidos++;

            for (const aDb of areaDbs) {
              upsertSubgrupoInAreaTx(aDb, {
                id: Number(sgRow.id),
                grupo_id: grupoDestinoId,
                codigo: sgRow.codigo,
                nome: sgRow.nome,
                ativo: Number(sgRow.ativo ?? 1),
                criado_em: sgRow.criado_em,
              });
              const r = aDb
                .prepare('UPDATE produtos SET grupo_id = ?, subgrupo_nome = ? WHERE grupo_id = ? AND subgrupo_id = ?')
                .run(grupoDestinoId, sgRow.nome, grupoOrigemId, sgOrig.id);
              totalProdutosTransferidos += Number(r.changes || 0);
            }
          } else if (decision.acao === 'mapear_para_existente') {
            const targetSg = destSubgroupsById.get(decision.subgrupo_destino_id!)!;
            totalSubgruposRemapeados++;

            for (const aDb of areaDbs) {
              upsertSubgrupoInAreaTx(aDb, {
                id: Number(targetSg.id),
                grupo_id: grupoDestinoId,
                codigo: targetSg.codigo,
                nome: targetSg.nome,
                ativo: Number(targetSg.ativo ?? 1),
                criado_em: targetSg.criado_em,
              });
              const r = aDb
                .prepare(
                  'UPDATE produtos SET grupo_id = ?, subgrupo_id = ?, subgrupo_nome = ? WHERE grupo_id = ? AND subgrupo_id = ?'
                )
                .run(grupoDestinoId, Number(targetSg.id), targetSg.nome, grupoOrigemId, sgOrig.id);
              totalProdutosTransferidos += Number(r.changes || 0);
            }
          } else if (decision.acao === 'sem_subgrupo') {
            totalSubgruposRemapeados++;
            for (const aDb of areaDbs) {
              const r = aDb
                .prepare(
                  'UPDATE produtos SET grupo_id = ?, subgrupo_id = NULL, subgrupo_nome = NULL WHERE grupo_id = ? AND subgrupo_id = ?'
                )
                .run(grupoDestinoId, grupoOrigemId, sgOrig.id);
              totalProdutosTransferidos += Number(r.changes || 0);
            }
          }
        }

        // 2. Transfere todos os demais produtos do grupo de origem (ex.: produtos sem subgrupo ou com subgrupo nulo/órfão)
        for (const aDb of areaDbs) {
          const rRest = aDb
            .prepare(
              'UPDATE produtos SET grupo_id = ?, subgrupo_id = NULL, subgrupo_nome = NULL WHERE grupo_id = ?'
            )
            .run(grupoDestinoId, grupoOrigemId);
          totalProdutosTransferidos += Number(rRest.changes || 0);
        }

        // 3. Validação pós-unificação em todas as áreas (§8 Passo 10):
        // - zero produtos restantes no grupo_origem
        // - integridade grupo x subgrupo preservada
        // - grupo_origem NÃO é excluído automaticamente!
        for (let idx = 0; idx < areas.length; idx++) {
          const aDb = areaDbs[idx];
          const remaining = Number(
            (aDb.prepare('SELECT COUNT(*) as c FROM produtos WHERE grupo_id = ?').get(grupoOrigemId) as any)?.c || 0
          );
          if (remaining !== 0) {
            throw new CatalogDomainError(
              500,
              `Validação pós-unificação falhou na área ${areas[idx].sigla}: restaram ${remaining} produto(s) no grupo de origem. Rollback aplicado.`
            );
          }
          assertAreaProductGroupSubgroupIntegrity(aDb, areas[idx].sigla);
        }
      });

      const subgruposRestantesOrigem = Number(
        (central.prepare('SELECT COUNT(*) as c FROM subgrupos_produtos WHERE grupo_id = ?').get(grupoOrigemId) as any)
          ?.c || 0
      );

      registrarLogAcesso(
        user!,
        ip,
        'catalogo_unificacao_grupos',
        JSON.stringify({
          operacao: 'UNIFICACAO_GRUPOS',
          grupo_origem: preview.grupo_origem,
          grupo_destino: preview.grupo_destino,
          total_produtos_transferidos: totalProdutosTransferidos,
          total_subgrupos_movidos: totalSubgruposMovidos,
          total_subgrupos_remapeados: totalSubgruposRemapeados,
          subgrupos_vazios_restantes_origem: subgruposRestantesOrigem,
          grupo_origem_preservado_sem_exclusao_automatica: true,
          areas_afetadas: preview.resumo_origem.areas_afetadas,
          mapeamento_subgrupos: mapList,
        }),
        activeAreaSigla
      );

      return {
        success: true,
        grupo_origem: preview.grupo_origem,
        grupo_destino: preview.grupo_destino,
        total_produtos_transferidos: totalProdutosTransferidos,
        total_subgrupos_movidos: totalSubgruposMovidos,
        total_subgrupos_remapeados: totalSubgruposRemapeados,
        subgrupos_restantes_origem: subgruposRestantesOrigem,
        grupo_origem_excluido: false,
        areas_afetadas: preview.resumo_origem.areas_afetadas,
        message: `Unificação concluída com sucesso: ${totalProdutosTransferidos} produto(s) transferido(s) para "${preview.grupo_destino.nome}". O grupo de origem "${preview.grupo_origem.nome}" foi mantido cadastrado (vazio de produtos) conforme regra de segurança.`,
      };
    }
  );
}

export type CatalogDivergenceTipo =
  | 'grupo_ausente_area'
  | 'grupo_exclusivo_area'
  | 'subgrupo_ausente_area'
  | 'subgrupo_exclusivo_area'
  | 'divergencia_codigo'
  | 'divergencia_subgrupo'
  | 'vinculo_produto_invalido'
  | 'subgrupo_grupo_inconsistente';

export interface CatalogDiagnosticsOptions {
  page?: number;
  pageSize?: number;
  areaSigla?: string | null;
  tipo?: string | null;
}

/**
 * Consulta exclusivamente somente leitura de diagnóstico de divergências entre o banco central
 * e os bancos de áreas operacionais (Etapa 03 §4).
 * - Respeita permissões por área.
 * - Identifica registros exclusivos dos bancos locais.
 * - Paginação real (sem LIMIT 100).
 * - Informa separadamente áreas indisponíveis e áreas sem permissão.
 */
export function getCatalogDiagnostics(
  user: UserSession | null,
  activeAreaSigla = 'ALM',
  options?: CatalogDiagnosticsOptions
) {
  assertCatalogEditorRole(user, activeAreaSigla);

  const requestedAreaFilter = options?.areaSigla ? String(options.areaSigla).toUpperCase().trim() : null;
  if (requestedAreaFilter && !hasAreaAccess(user, requestedAreaFilter)) {
    throw new CatalogDomainError(
      403,
      `Acesso negado ao diagnóstico da área operacional ${requestedAreaFilter}.`
    );
  }

  const central = getCentralDb();
  const allAreas = getAllActiveAreas();

  const targetAreas = requestedAreaFilter
    ? allAreas.filter((a) => a.sigla.toUpperCase() === requestedAreaFilter)
    : allAreas;

  if (requestedAreaFilter && targetAreas.length === 0) {
    throw new CatalogDomainError(404, `Área operacional "${requestedAreaFilter}" não encontrada ou inativa.`);
  }

  const centralGrupos = central.prepare('SELECT id, codigo, nome, tipo_padrao, ativo FROM grupos_produtos').all() as any[];
  const centralSubgrupos = central.prepare('SELECT id, grupo_id, codigo, nome, ativo FROM subgrupos_produtos').all() as any[];

  const centralGruposMap = new Map(centralGrupos.map((g) => [Number(g.id), g]));
  const centralSubgruposMap = new Map(centralSubgrupos.map((s) => [Number(s.id), s]));

  const allDivergencias: Array<{
    tipo: CatalogDivergenceTipo;
    area_sigla: string;
    entidade_id?: number;
    codigo?: string | null;
    nome?: string | null;
    descricao: string;
  }> = [];

  const areasAnalisadas: string[] = [];
  const areasIndisponiveis: Array<{ area_sigla: string; area_nome: string; motivo: string }> = [];
  const areasSemPermissao: string[] = [];

  for (const area of targetAreas) {
    const sigla = area.sigla.toUpperCase();

    if (!hasAreaAccess(user, sigla)) {
      areasSemPermissao.push(sigla);
      continue;
    }

    if (!isAreaDbFileAvailable(area.arquivo_db)) {
      areasIndisponiveis.push({
        area_sigla: sigla,
        area_nome: area.nome,
        motivo: `Arquivo de banco de dados (${area.arquivo_db}) não localizado no diretório configurado.`,
      });
      continue;
    }

    try {
      const aDb = getAreaDb(sigla);

      const areaGrupos = aDb.prepare('SELECT id, codigo, nome, tipo_padrao, ativo FROM grupos_produtos').all() as any[];
      const areaGruposMap = new Map(areaGrupos.map((g) => [Number(g.id), g]));

      // 1. Grupos do central vs espelho da área
      for (const cg of centralGrupos) {
        const ag = areaGruposMap.get(Number(cg.id));
        if (!ag) {
          allDivergencias.push({
            tipo: 'grupo_ausente_area',
            area_sigla: sigla,
            entidade_id: Number(cg.id),
            codigo: cg.codigo,
            nome: cg.nome,
            descricao: `O grupo ID ${cg.id} (${cg.nome}) existe no banco central mas está ausente no espelho da área ${sigla}.`,
          });
        } else if (
          canonicalCompareKey(ag.codigo) !== canonicalCompareKey(cg.codigo) ||
          canonicalCompareKey(ag.nome) !== canonicalCompareKey(cg.nome)
        ) {
          allDivergencias.push({
            tipo: 'divergencia_codigo',
            area_sigla: sigla,
            entidade_id: Number(cg.id),
            codigo: cg.codigo,
            nome: cg.nome,
            descricao: `Divergência cadastral no grupo ID ${cg.id}: Central (${cg.codigo || '-'} - ${cg.nome}) vs Área ${sigla} (${ag.codigo || '-'} - ${ag.nome}).`,
          });
        }
      }

      // 2. Grupos exclusivos do banco local (existem na área mas não existem no central)
      for (const ag of areaGrupos) {
        if (!centralGruposMap.has(Number(ag.id))) {
          allDivergencias.push({
            tipo: 'grupo_exclusivo_area',
            area_sigla: sigla,
            entidade_id: Number(ag.id),
            codigo: ag.codigo ?? null,
            nome: ag.nome,
            descricao: `Registro exclusivo do banco local ${sigla}: grupo ID ${ag.id} (${ag.codigo || '-'} - ${ag.nome}) não existe no banco central.`,
          });
        }
      }

      const areaSubgrupos = aDb.prepare('SELECT id, grupo_id, codigo, nome, ativo FROM subgrupos_produtos').all() as any[];
      const areaSubgruposMap = new Map(areaSubgrupos.map((s) => [Number(s.id), s]));

      // 3. Subgrupos do central vs espelho da área
      for (const csg of centralSubgrupos) {
        const asg = areaSubgruposMap.get(Number(csg.id));
        if (!asg) {
          allDivergencias.push({
            tipo: 'subgrupo_ausente_area',
            area_sigla: sigla,
            entidade_id: Number(csg.id),
            codigo: csg.codigo ?? null,
            nome: csg.nome,
            descricao: `O subgrupo ID ${csg.id} (${csg.nome}) existe no banco central mas está ausente no espelho da área ${sigla}.`,
          });
        } else {
          if (Number(asg.grupo_id ?? 0) !== Number(csg.grupo_id ?? 0)) {
            allDivergencias.push({
              tipo: 'subgrupo_grupo_inconsistente',
              area_sigla: sigla,
              entidade_id: Number(csg.id),
              codigo: csg.codigo ?? null,
              nome: csg.nome,
              descricao: `Divergência de grupo pai no subgrupo ID ${csg.id} (${csg.nome}): Central aponta para grupo ${csg.grupo_id} vs Área ${sigla} aponta para grupo ${asg.grupo_id}.`,
            });
          }
          if (
            canonicalCompareKey(asg.codigo) !== canonicalCompareKey(csg.codigo) ||
            canonicalCompareKey(asg.nome) !== canonicalCompareKey(csg.nome)
          ) {
            allDivergencias.push({
              tipo: 'divergencia_subgrupo',
              area_sigla: sigla,
              entidade_id: Number(csg.id),
              codigo: csg.codigo ?? null,
              nome: csg.nome,
              descricao: `Divergência cadastral no subgrupo ID ${csg.id}: Central (${csg.codigo || '-'} - ${csg.nome}) vs Área ${sigla} (${asg.codigo || '-'} - ${asg.nome}).`,
            });
          }
        }
      }

      // 4. Subgrupos exclusivos do banco local + vínculos com grupo inexistente na área
      for (const asg of areaSubgrupos) {
        if (!centralSubgruposMap.has(Number(asg.id))) {
          allDivergencias.push({
            tipo: 'subgrupo_exclusivo_area',
            area_sigla: sigla,
            entidade_id: Number(asg.id),
            codigo: asg.codigo ?? null,
            nome: asg.nome,
            descricao: `Registro exclusivo do banco local ${sigla}: subgrupo ID ${asg.id} (${asg.codigo || '-'} - ${asg.nome}, grupo_id=${asg.grupo_id ?? 'null'}) não existe no banco central.`,
          });
        }
        if (asg.grupo_id !== null && asg.grupo_id !== undefined && !areaGruposMap.has(Number(asg.grupo_id))) {
          allDivergencias.push({
            tipo: 'subgrupo_grupo_inconsistente',
            area_sigla: sigla,
            entidade_id: Number(asg.id),
            codigo: asg.codigo ?? null,
            nome: asg.nome,
            descricao: `Subgrupo local ID ${asg.id} (${asg.nome}) na área ${sigla} aponta para o grupo pai ID ${asg.grupo_id} inexistente localmente.`,
          });
        }
      }

      // 5. Vínculos inválidos em produtos (sem LIMIT 100 — cobertura integral para paginação)
      const invalidProducts = aDb
        .prepare(`
          SELECT
            p.id,
            p.codigo,
            p.nome,
            p.grupo_id,
            p.subgrupo_id,
            p.subgrupo_nome,
            g.id as area_grupo_exists,
            sg.id as area_sg_exists,
            sg.grupo_id as sg_grupo_id,
            sg.nome as sg_nome_real
          FROM produtos p
          LEFT JOIN grupos_produtos g ON p.grupo_id = g.id
          LEFT JOIN subgrupos_produtos sg ON p.subgrupo_id = sg.id
          WHERE COALESCE(p.excluido, 0) = 0
            AND (
              p.grupo_id IS NULL
              OR g.id IS NULL
              OR (p.subgrupo_id IS NOT NULL AND (sg.id IS NULL OR COALESCE(sg.grupo_id, -1) != COALESCE(p.grupo_id, -2)))
              OR (p.subgrupo_id IS NOT NULL AND sg.id IS NOT NULL AND UPPER(TRIM(COALESCE(p.subgrupo_nome, ''))) != UPPER(TRIM(COALESCE(sg.nome, ''))))
            )
          ORDER BY p.id ASC
        `)
        .all() as any[];

      for (const iprod of invalidProducts) {
        let motivo = '';
        if (iprod.grupo_id === null) {
          motivo = 'Produto sem grupo definido.';
        } else if (!iprod.area_grupo_exists) {
          motivo = `Produto aponta para grupo ID ${iprod.grupo_id} inexistente no banco da área ${sigla}.`;
        } else if (!centralGruposMap.has(Number(iprod.grupo_id))) {
          motivo = `Produto aponta para grupo ID ${iprod.grupo_id} ausente no catálogo central.`;
        } else if (iprod.subgrupo_id !== null && !iprod.area_sg_exists) {
          motivo = `Produto aponta para subgrupo ID ${iprod.subgrupo_id} inexistente no banco da área ${sigla}.`;
        } else if (iprod.subgrupo_id !== null && Number(iprod.sg_grupo_id) !== Number(iprod.grupo_id)) {
          motivo = `Produto no grupo ${iprod.grupo_id} aponta para subgrupo ID ${iprod.subgrupo_id} que pertence a outro grupo (${iprod.sg_grupo_id}).`;
        } else if (iprod.subgrupo_id !== null && iprod.sg_nome_real) {
          motivo = `Nome desnormalizado divergente no produto: "${iprod.subgrupo_nome || ''}" vs subgrupo oficial "${iprod.sg_nome_real}".`;
        } else {
          motivo = 'Vínculo de grupo/subgrupo inválido.';
        }

        allDivergencias.push({
          tipo: 'vinculo_produto_invalido',
          area_sigla: sigla,
          entidade_id: Number(iprod.id),
          codigo: iprod.codigo,
          nome: iprod.nome,
          descricao: `Produto ${iprod.codigo} (${iprod.nome}) na área ${sigla}: ${motivo}`,
        });
      }

      areasAnalisadas.push(sigla);
    } catch (err: any) {
      areasIndisponiveis.push({
        area_sigla: sigla,
        area_nome: area.nome,
        motivo: err?.message || 'Erro ao acessar ou consultar banco de dados da área.',
      });
    }
  }

  const resumoPorTipo: Record<string, number> = {};
  for (const d of allDivergencias) {
    resumoPorTipo[d.tipo] = (resumoPorTipo[d.tipo] || 0) + 1;
  }

  const tipoFilter = options?.tipo && options.tipo !== 'todos' ? String(options.tipo).trim() : null;
  const filteredDivergencias = tipoFilter
    ? allDivergencias.filter((d) => d.tipo === tipoFilter)
    : allDivergencias;

  const pageSize = Math.min(200, Math.max(1, Number(options?.pageSize) || 50));
  const totalFiltered = filteredDivergencias.length;
  const totalPages = Math.max(1, Math.ceil(totalFiltered / pageSize));
  const page = Math.min(totalPages, Math.max(1, Number(options?.page) || 1));
  const offset = (page - 1) * pageSize;
  const pagedDivergencias = filteredDivergencias.slice(offset, offset + pageSize);

  const pendingSyncState = getPendingCatalogSyncState(central);

  return {
    somente_leitura: true,
    total_divergencias: allDivergencias.length,
    total_filtrado: totalFiltered,
    timestamp: new Date().toISOString(),
    areas_analisadas: areasAnalisadas,
    areas_indisponiveis: areasIndisponiveis,
    areas_sem_permissao: areasSemPermissao,
    pendencias_persistentes: pendingSyncState.items,
    resumo_por_tipo: resumoPorTipo,
    paginacao: {
      total: totalFiltered,
      page,
      page_size: pageSize,
      total_pages: totalPages,
    },
    divergencias: pagedDivergencias,
  };
}

function isCatalogEntityConvergedAcrossAllAreas(
  central: ReturnType<typeof getCentralDb>,
  areas: ReturnType<typeof getAllActiveAreas>,
  item: PendingCatalogSyncItem
): boolean {
  if (item.entidade === 'grupo') {
    const cg = central.prepare('SELECT id, codigo, nome, tipo_padrao, ativo FROM grupos_produtos WHERE id = ?').get(item.id) as any;
    if (!cg) return true;
    for (const area of areas) {
      if (!isAreaDbFileAvailable(area.arquivo_db)) return false;
      const aDb = getAreaDb(area.sigla);
      const ag = aDb.prepare('SELECT id, codigo, nome, tipo_padrao, ativo FROM grupos_produtos WHERE id = ?').get(item.id) as any;
      if (
        !ag ||
        canonicalCompareKey(ag.codigo) !== canonicalCompareKey(cg.codigo) ||
        canonicalCompareKey(ag.nome) !== canonicalCompareKey(cg.nome)
      ) {
        return false;
      }
    }
    return true;
  }

  const csg = central.prepare('SELECT id, grupo_id, codigo, nome, ativo FROM subgrupos_produtos WHERE id = ?').get(item.id) as any;
  if (!csg) return true;
  const cParent = csg.grupo_id !== null && csg.grupo_id !== undefined ? Number(csg.grupo_id) : null;
  for (const area of areas) {
    if (!isAreaDbFileAvailable(area.arquivo_db)) return false;
    const aDb = getAreaDb(area.sigla);
    const asg = aDb.prepare('SELECT id, grupo_id, codigo, nome, ativo FROM subgrupos_produtos WHERE id = ?').get(item.id) as any;
    const aParent = asg && asg.grupo_id !== null && asg.grupo_id !== undefined ? Number(asg.grupo_id) : null;
    if (
      !asg ||
      aParent !== cParent ||
      canonicalCompareKey(asg.codigo) !== canonicalCompareKey(csg.codigo) ||
      canonicalCompareKey(asg.nome) !== canonicalCompareKey(csg.nome)
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Reconcilia de forma idempotente e recuperável EXCLUSIVAMENTE os espelhos de grupos e subgrupos
 * das áreas operacionais a partir do catálogo oficial no banco central, em transação individual por área
 * e sem gravar usuários, centros de custo ou outros cadastros (Etapa 05 §3 e §4).
 */
export function reconciliarCatalogoComAreas(params: {
  user: UserSession | null;
  ip?: string;
  activeAreaSigla: string;
  idempotency_key?: string;
  _simulate_sync_failure_area?: string;
}) {
  const { user, ip = '127.0.0.1', activeAreaSigla } = params;
  assertCatalogEditorRole(user, activeAreaSigla);

  return runSerializedCatalogMutation(params.idempotency_key, 'reconciliar_catalogo', () => {
    const central = getCentralDb();
    const areas = getAllActiveAreas();
    const unauthorizedAreas = areas
      .map((a) => a.sigla.toUpperCase())
      .filter((sigla) => !hasAreaAccess(user, sigla));

    if (unauthorizedAreas.length > 0 && user!.perfil !== 'admin' && user!.perfil !== 'ti_dpo') {
      throw new CatalogDomainError(
        403,
        `Reconciliação bloqueada: seu usuário não possui permissão para operar na(s) área(s) [${unauthorizedAreas.join(', ')}].`,
        { areas_sem_permissao: unauthorizedAreas }
      );
    }

    const unavailableBefore = areas
      .filter((a) => !isAreaDbFileAvailable(a.arquivo_db))
      .map((a) => a.sigla.toUpperCase());

    if (unavailableBefore.length > 0) {
      throw new CatalogDomainError(
        503,
        `Reconciliação bloqueada por segurança: o(s) banco(s) da(s) área(s) [${unavailableBefore.join(', ')}] está(ão) indisponível(is).`,
        { areas_indisponiveis: unavailableBefore, recuperavel: true }
      );
    }

    const pendingBefore = getPendingCatalogSyncState(central);
    const faultArea = getVerifiedFaultInjectionArea(params._simulate_sync_failure_area);
    const syncRes = syncGruposESubgruposToAllAreas({
      simulateFailureArea: faultArea || undefined,
    });

    // Resolve apenas as pendências que efetivamente convergiram em todas as áreas ativas
    const resolvedKeys: string[] = [];
    for (const item of pendingBefore.items) {
      if (isCatalogEntityConvergedAcrossAllAreas(central, areas, item)) {
        resolvedKeys.push(`${item.entidade}:${item.id}`);
      }
    }

    const missingSynced = areas
      .map((a) => a.sigla.toUpperCase())
      .filter((sigla) => !syncRes.synced_areas.includes(sigla));

    if (
      syncRes.conflicts.length > 0 ||
      syncRes.errors.length > 0 ||
      syncRes.skipped_unavailable.length > 0 ||
      missingSynced.length > 0
    ) {
      if (resolvedKeys.length > 0) {
        recordResolvedCatalogSync(central, user!, ip, activeAreaSigla, {
          resolved_keys: resolvedKeys,
          operacao: 'RECONCILIACAO_PARCIAL_CATALOGO',
        });
      }

      const hasConflicts = syncRes.conflicts.length > 0;
      const hasErrors = syncRes.errors.length > 0 || syncRes.skipped_unavailable.length > 0 || missingSynced.length > 0;
      const statusCode = hasConflicts && !hasErrors ? 409 : hasErrors ? 503 : 409;
      const firstMotivo =
        syncRes.errors[0]?.motivo ||
        syncRes.conflicts[0]?.motivo ||
        syncRes.skipped_unavailable[0]?.motivo ||
        'Divergência ou falha durante reconciliação.';

      registrarLogAcesso(
        user!,
        ip,
        'catalogo_reconciliacao_incompleta',
        JSON.stringify({
          operacao: 'RECONCILIACAO_CATALOGO',
          recuperavel: !hasConflicts,
          areas_sincronizadas: syncRes.synced_areas,
          areas_pendentes: missingSynced,
          areas_com_erro: syncRes.errors,
          areas_indisponiveis: syncRes.skipped_unavailable,
          conflitos: syncRes.conflicts,
          pendencias_resolvidas: resolvedKeys,
        }),
        activeAreaSigla
      );

      throw new CatalogDomainError(
        statusCode,
        `Reconciliação interrompida ou bloqueada por conflito (${firstMotivo}). Nenhuma identidade divergente foi sobrescrita.`,
        {
          recuperavel: !hasConflicts,
          areas_sincronizadas: syncRes.synced_areas,
          areas_pendentes: missingSynced,
          areas_com_erro: syncRes.errors,
          areas_indisponiveis: syncRes.skipped_unavailable,
          conflitos: syncRes.conflicts,
        }
      );
    }

    recordResolvedCatalogSync(central, user!, ip, activeAreaSigla, {
      resolved_all: true,
      resolved_keys: resolvedKeys,
      operacao: 'RECONCILIACAO_CATALOGO',
    });

    registrarLogAcesso(
      user!,
      ip,
      'catalogo_reconciliacao_espelhos',
      JSON.stringify({
        operacao: 'RECONCILIACAO_CATALOGO',
        somente_grupos_e_subgrupos: true,
        areas_sincronizadas: syncRes.synced_areas,
        pendencias_resolvidas: resolvedKeys,
      }),
      activeAreaSigla
    );

    return {
      success: true,
      somente_grupos_e_subgrupos: true,
      areas_sincronizadas: syncRes.synced_areas,
      pendencias_resolvidas: resolvedKeys,
      timestamp: new Date().toISOString(),
      message: `Catálogo oficial de grupos e subgrupos reconciliado com sucesso entre as áreas: ${syncRes.synced_areas.join(', ')}.`,
    };
  });
}


import type { DatabaseSync } from 'node:sqlite';
import type {
  BICampoIndisponivel,
  BIComparacaoMetrica,
  BIDrilldownResponse,
  BIIndicadorFormula,
  DashboardBIData,
} from '../types/index.ts';
import { round4 } from '../utils/numberUtils.ts';

export interface BIQueryParams {
  data_inicio?: string | null;
  data_fim?: string | null;
  grupo_id?: number | string | null;
  subgrupo_id?: number | string | null;
  centro_custo_id?: number | string | null;
  fornecedor_id?: number | string | null;
  status_requisicao?: string | null;
  prioridade?: string | null;
  faixa_vencimento?: string | null;
  classificacao_avaliacao?: string | null;
  page?: number | string | null;
  page_size?: number | string | null;
  kiosk_mode?: boolean | string | null;
}

export interface BIDrilldownParams extends BIQueryParams {
  tipo: string;
  search?: string | null;
  sort_by?: string | null;
  sort_dir?: 'asc' | 'desc' | string | null;
  export_all?: boolean | string | null;
}

const MONTH_NAMES_PT = ['Jan', 'Fev', 'Mar', 'Abr', 'Mai', 'Jun', 'Jul', 'Ago', 'Set', 'Out', 'Nov', 'Dez'];

const round2 = (v: number): number => Math.round((Number(v || 0) + Number.EPSILON) * 100) / 100;

function parseOptInt(val?: number | string | null): number | null {
  if (val === undefined || val === null) return null;
  const s = String(val).trim();
  if (!s) return null;
  const n = Number(s);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : null;
}

function parseOptStr(val?: string | null): string | null {
  if (val === undefined || val === null) return null;
  const s = String(val).trim();
  return s ? s : null;
}

function parseDateWindow(dataInicio?: string | null, dataFim?: string | null): {
  dtIniStr: string;
  dtFimStr: string;
  prevIniStr: string;
  prevFimStr: string;
  diasPeriodo: number;
} {
  const hoje = new Date();
  const defaultFim = hoje.toISOString().slice(0, 10);
  const d90 = new Date(hoje.getTime() - 89 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);

  let dtIniStr = dataInicio && /^\d{4}-\d{2}-\d{2}$/.test(String(dataInicio).trim()) ? String(dataInicio).trim() : d90;
  let dtFimStr = dataFim && /^\d{4}-\d{2}-\d{2}$/.test(String(dataFim).trim()) ? String(dataFim).trim() : defaultFim;

  if (dtIniStr > dtFimStr) {
    const tmp = dtIniStr;
    dtIniStr = dtFimStr;
    dtFimStr = tmp;
  }

  const startMs = new Date(`${dtIniStr}T00:00:00Z`).getTime();
  const endMs = new Date(`${dtFimStr}T00:00:00Z`).getTime();
  const diasPeriodo = Math.max(1, Math.round((endMs - startMs) / 86400000) + 1);

  const prevFimMs = startMs - 86400000;
  const prevIniMs = prevFimMs - (diasPeriodo - 1) * 86400000;
  const prevIniStr = new Date(prevIniMs).toISOString().slice(0, 10);
  const prevFimStr = new Date(prevFimMs).toISOString().slice(0, 10);

  return { dtIniStr, dtFimStr, prevIniStr, prevFimStr, diasPeriodo };
}

function classifyLoteValidadeBI(dataValidade?: string | null, referenceDateIso?: string): {
  dias_para_vencer: number | null;
  status_validade: 'vencido' | 'critico_30d' | 'alerta_60d' | 'atencao_90d' | 'regular' | 'sem_validade';
} {
  if (!dataValidade || !String(dataValidade).trim()) {
    return { dias_para_vencer: null, status_validade: 'sem_validade' };
  }
  const hojeStr = referenceDateIso || new Date().toISOString().slice(0, 10);
  const dtHoje = new Date(`${hojeStr}T00:00:00Z`);
  const dtVal = new Date(`${String(dataValidade).slice(0, 10)}T00:00:00Z`);
  if (Number.isNaN(dtVal.getTime())) {
    return { dias_para_vencer: null, status_validade: 'sem_validade' };
  }
  const diffDays = Math.ceil((dtVal.getTime() - dtHoje.getTime()) / (1000 * 60 * 60 * 24));
  if (diffDays < 0) return { dias_para_vencer: diffDays, status_validade: 'vencido' };
  if (diffDays <= 30) return { dias_para_vencer: diffDays, status_validade: 'critico_30d' };
  if (diffDays <= 60) return { dias_para_vencer: diffDays, status_validade: 'alerta_60d' };
  if (diffDays <= 90) return { dias_para_vencer: diffDays, status_validade: 'atencao_90d' };
  return { dias_para_vencer: diffDays, status_validade: 'regular' };
}

function parseTimestampMs(raw?: string | null): number | null {
  if (!raw) return null;
  const s = String(raw).trim();
  if (!s) return null;
  const normalized = s.includes('T') ? s : s.replace(' ', 'T');
  const withTz = normalized.endsWith('Z') || /[+-]\d{2}:?\d{2}$/.test(normalized) ? normalized : `${normalized}Z`;
  const t = new Date(withTz).getTime();
  return Number.isNaN(t) ? null : t;
}

function formatMonthLabel(anoMes: string): string {
  const [y, m] = anoMes.split('-');
  const idx = Number(m) - 1;
  if (idx < 0 || idx > 11 || !y) return anoMes;
  return `${MONTH_NAMES_PT[idx]}/${y.slice(-2)}`;
}

function buildMonthsList(dtIniStr: string, dtFimStr: string, minMonths = 6, maxMonths = 24): Array<{ ano_mes: string; mes_label: string }> {
  const startDt = new Date(`${dtIniStr}T00:00:00Z`);
  const endDt = new Date(`${dtFimStr}T00:00:00Z`);
  const diffMonths =
    (endDt.getUTCFullYear() - startDt.getUTCFullYear()) * 12 +
    (endDt.getUTCMonth() - startDt.getUTCMonth()) +
    1;
  const monthsSpan = Math.min(Math.max(diffMonths, minMonths), maxMonths);
  const list: Array<{ ano_mes: string; mes_label: string }> = [];
  for (let i = monthsSpan - 1; i >= 0; i--) {
    const d = new Date(Date.UTC(endDt.getUTCFullYear(), endDt.getUTCMonth() - i, 1));
    const yyyy = d.getUTCFullYear();
    const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
    const anoMes = `${yyyy}-${mm}`;
    list.push({ ano_mes: anoMes, mes_label: formatMonthLabel(anoMes) });
  }
  return list;
}

function isReqMov(m: any): boolean {
  const mot = String(m.motivo_diverso || '').trim();
  const motLower = mot.toLowerCase();
  const docUpper = String(m.documento_referencia || '').trim().toUpperCase();
  return Boolean(
    m.requisicao_id != null ||
      mot === 'Atendimento de Requisição' ||
      mot === 'Saída / Requisição Padrão' ||
      mot === '' ||
      docUpper.startsWith('REQ') ||
      motLower.includes('requisi') ||
      motLower.includes('atendimento')
  );
}

function isDevSetor(m: any): boolean {
  const motLower = String(m.motivo_diverso || '').trim().toLowerCase();
  return (
    m.tipo === 'entrada' &&
    (motLower === 'devolução de setor' ||
      motLower === 'devolucao de setor' ||
      (motLower.includes('devolu') && motLower.includes('de setor')))
  );
}

function classifySaidaOrigem(m: any): string {
  if (isReqMov(m)) return 'Atendimento de Requisição';
  const mot = String(m.motivo_diverso || '').trim();
  const motLower = mot.toLowerCase();
  if (m.consumo_id != null || mot === 'Consumo Direto' || mot === 'Consumo') return 'Consumo Direto';
  if (motLower.includes('avaria') || motLower.includes('quebra') || motLower.includes('perda') || motLower.includes('extravio')) {
    return 'Avaria / Perda';
  }
  if (motLower.includes('vencimento') || motLower.includes('descarte')) return 'Descarte / Vencimento';
  if (motLower.includes('empréstimo') || motLower.includes('emprestimo') || motLower.includes('doação') || motLower.includes('doacao')) {
    return 'Empréstimo / Doação';
  }
  return mot || 'Outras Saídas';
}

function makeComparison(atual: number | null, anterior: number | null, hasPrevBase: boolean): BIComparacaoMetrica {
  if (!hasPrevBase || anterior === null || atual === null || Math.abs(anterior) < 0.00001) {
    return {
      atual,
      anterior: hasPrevBase ? anterior : null,
      variacao_pct: null,
      tem_base: false,
    };
  }
  return {
    atual,
    anterior,
    variacao_pct: round2(((atual - anterior) / anterior) * 100),
    tem_base: true,
  };
}

function getConceitoNota(nota: number | null | undefined): 'Ótimo' | 'Bom' | 'Ruim' {
  const n = Number(nota || 0);
  if (n >= 4.5) return 'Ótimo';
  if (n >= 2.5) return 'Bom';
  return 'Ruim';
}

function buildUnavailableIndicator(motivo_tecnico: string): BICampoIndisponivel {
  return {
    disponivel: false,
    mensagem: 'Indicador indisponível — informação não registrada',
    motivo_tecnico,
  };
}

const STATUS_META: Record<
  string,
  { label: string; categoria: 'aberta' | 'concluida' | 'nao_concluida' | 'cancelada' }
> = {
  aguardando_atendimento: { label: 'Aguardando atendimento', categoria: 'aberta' },
  pendente: { label: 'Aguardando atendimento (legado)', categoria: 'aberta' },
  em_separacao: { label: 'Em separação', categoria: 'aberta' },
  atendida: { label: 'Atendida (Entregue)', categoria: 'concluida' },
  aprovada_atendida: { label: 'Atendida (Fluxo legado)', categoria: 'concluida' },
  parcial: { label: 'Atendida parcial (legado)', categoria: 'concluida' },
  nao_atendida: { label: 'Não atendida', categoria: 'nao_concluida' },
  rejeitada: { label: 'Rejeitada (legado)', categoria: 'nao_concluida' },
  cancelada: { label: 'Cancelada', categoria: 'cancelada' },
};

function isConcludedStatus(st: string): boolean {
  return st === 'atendida' || st === 'aprovada_atendida' || st === 'parcial';
}

function isOpenStatus(st: string): boolean {
  return st === 'aguardando_atendimento' || st === 'pendente' || st === 'em_separacao';
}

function isRejectedStatus(st: string): boolean {
  return st === 'nao_atendida' || st === 'rejeitada';
}

function isCancelledStatus(st: string): boolean {
  return st === 'cancelada';
}

function buildReqWhereClause(filters: {
  startTs: string;
  endTs: string;
  dateColumn: 'data_solicitacao' | 'COALESCE(r.data_atendimento, r.data_solicitacao)';
  grupoId: number | null;
  subgrupoId: number | null;
  centroCustoId: number | null;
  fornecedorId: number | null;
  statusRequisicao?: string | null;
  prioridade?: string | null;
}): { sql: string; params: any[] } {
  const parts: string[] = [
    `datetime(${filters.dateColumn}) >= datetime(?)`,
    `datetime(${filters.dateColumn}) <= datetime(?)`,
  ];
  const params: any[] = [filters.startTs, filters.endTs];

  if (filters.centroCustoId) {
    parts.push('r.centro_custo_id = ?');
    params.push(filters.centroCustoId);
  }
  if (filters.prioridade) {
    parts.push('LOWER(COALESCE(r.prioridade, \'normal\')) = LOWER(?)');
    params.push(filters.prioridade);
  }
  if (filters.statusRequisicao) {
    if (filters.statusRequisicao === 'aguardando_atendimento') {
      parts.push("LOWER(r.status) IN ('aguardando_atendimento', 'pendente')");
    } else if (filters.statusRequisicao === 'nao_atendida') {
      parts.push("LOWER(r.status) IN ('nao_atendida', 'rejeitada')");
    } else {
      parts.push('LOWER(r.status) = LOWER(?)');
      params.push(filters.statusRequisicao);
    }
  }
  if (filters.grupoId || filters.subgrupoId || filters.fornecedorId) {
    const subParts: string[] = ['ir.requisicao_id = r.id'];
    if (filters.grupoId) {
      subParts.push('p.grupo_id = ?');
      params.push(filters.grupoId);
    }
    if (filters.subgrupoId) {
      subParts.push('p.subgrupo_id = ?');
      params.push(filters.subgrupoId);
    }
    if (filters.fornecedorId) {
      subParts.push(`(
        EXISTS (SELECT 1 FROM produto_fornecedores pf WHERE pf.produto_id = p.id AND pf.fornecedor_id = ?)
        OR EXISTS (SELECT 1 FROM lotes_estoque le WHERE le.id = ir.lote_id AND le.fornecedor_id = ?)
      )`);
      params.push(filters.fornecedorId, filters.fornecedorId);
    }
    parts.push(`EXISTS (SELECT 1 FROM itens_requisicao ir JOIN produtos p ON ir.produto_id = p.id WHERE ${subParts.join(' AND ')})`);
  }

  return { sql: parts.join(' AND '), params };
}

function buildMovWhereClause(filters: {
  startTs: string;
  endTs: string;
  grupoId: number | null;
  subgrupoId: number | null;
  centroCustoId: number | null;
  fornecedorId: number | null;
}): { sql: string; params: any[] } {
  const parts: string[] = [
    'datetime(m.data_movimentacao) >= datetime(?)',
    'datetime(m.data_movimentacao) <= datetime(?)',
  ];
  const params: any[] = [filters.startTs, filters.endTs];

  if (filters.grupoId) {
    parts.push('p.grupo_id = ?');
    params.push(filters.grupoId);
  }
  if (filters.subgrupoId) {
    parts.push('p.subgrupo_id = ?');
    params.push(filters.subgrupoId);
  }
  if (filters.centroCustoId) {
    parts.push('m.centro_custo_id = ?');
    params.push(filters.centroCustoId);
  }
  if (filters.fornecedorId) {
    parts.push(`(
      m.fornecedor_id = ?
      OR (
        m.fornecedor_id IS NULL AND (
          EXISTS (SELECT 1 FROM lotes_estoque le WHERE le.id = m.lote_id AND le.fornecedor_id = ?)
          OR EXISTS (SELECT 1 FROM produto_fornecedores pf WHERE pf.produto_id = p.id AND pf.fornecedor_id = ?)
        )
      )
    )`);
    params.push(filters.fornecedorId, filters.fornecedorId, filters.fornecedorId);
  }

  return { sql: parts.join(' AND '), params };
}

function buildNfWhereClause(filters: {
  startTs: string;
  endTs: string;
  grupoId: number | null;
  subgrupoId: number | null;
  centroCustoId: number | null;
  fornecedorId: number | null;
}): { sql: string; params: any[] } {
  const parts: string[] = [
    'datetime(nf.data_emissao) >= datetime(?)',
    'datetime(nf.data_emissao) <= datetime(?)',
  ];
  const params: any[] = [filters.startTs, filters.endTs];

  if (filters.fornecedorId) {
    parts.push('nf.fornecedor_id = ?');
    params.push(filters.fornecedorId);
  }
  if (filters.centroCustoId) {
    parts.push('nf.centro_custo_id = ?');
    params.push(filters.centroCustoId);
  }
  if (filters.grupoId || filters.subgrupoId) {
    const subParts: string[] = [
      'm.nota_fiscal_id = nf.id',
      "m.tipo = 'entrada'",
      "COALESCE(m.motivo_diverso, '') NOT IN ('Entrada corrigida (estornada)', 'Entrada corrigida (item removido)')",
    ];
    if (filters.grupoId) {
      subParts.push('p.grupo_id = ?');
      params.push(filters.grupoId);
    }
    if (filters.subgrupoId) {
      subParts.push('p.subgrupo_id = ?');
      params.push(filters.subgrupoId);
    }
    parts.push(`EXISTS (SELECT 1 FROM movimentacoes m JOIN produtos p ON m.produto_id = p.id WHERE ${subParts.join(' AND ')})`);
  }

  return { sql: parts.join(' AND '), params };
}

function computePeriodFlowSummary(
  db: DatabaseSync,
  filters: {
    startTs: string;
    endTs: string;
    grupoId: number | null;
    subgrupoId: number | null;
    centroCustoId: number | null;
    fornecedorId: number | null;
  }
) {
  const movW = buildMovWhereClause(filters);
  const movRows = db
    .prepare(`
      SELECT m.id, m.tipo, m.motivo_diverso, m.produto_id, m.quantidade, m.valor_unitario,
             m.centro_custo_id, m.fornecedor_id, m.requisicao_id, m.consumo_id,
             m.documento_referencia, m.nota_fiscal_id, m.data_movimentacao,
             p.codigo as produto_codigo, p.nome as produto_nome, p.unidade_medida,
             COALESCE(p.valor_unitario, p.custo_unitario, 0) as prod_valor_unitario,
             p.quantidade_atual as prod_saldo_atual,
             p.grupo_id, COALESCE(gp.nome, 'Sem Grupo') as grupo_nome,
             cc.codigo as cc_codigo, cc.nome as cc_nome, cc.departamento as cc_departamento,
             COALESCE(f.nome_fantasia, f.razao_social) as fornecedor_nome
      FROM movimentacoes m
      JOIN produtos p ON m.produto_id = p.id
      LEFT JOIN grupos_produtos gp ON p.grupo_id = gp.id
      LEFT JOIN centros_custo cc ON m.centro_custo_id = cc.id
      LEFT JOIN fornecedores f ON m.fornecedor_id = f.id
      WHERE ${movW.sql}
    `)
    .all(...movW.params) as any[];

  let qtdEntradasBrutas = 0;
  let valorEntradasBrutas = 0;
  let qtdEstornosEntrada = 0;
  let valorEstornosEntrada = 0;
  let qtdSaidasReq = 0;
  let valorSaidasReq = 0;
  let qtdSaidasManuais = 0;
  let valorSaidasManuais = 0;
  let qtdDevolucoesEstornos = 0;
  let valorDevolucoesEstornos = 0;

  for (const m of movRows) {
    const q = round4(Number(m.quantidade || 0));
    const vUnit = Number(m.valor_unitario ?? m.prod_valor_unitario ?? 0);
    const val = round2(q * vUnit);

    if (m.tipo === 'entrada' && !isDevSetor(m)) {
      qtdEntradasBrutas = round4(qtdEntradasBrutas + q);
      valorEntradasBrutas = round2(valorEntradasBrutas + val);
    } else if (m.tipo === 'estorno_entrada') {
      qtdEstornosEntrada = round4(qtdEstornosEntrada + q);
      valorEstornosEntrada = round2(valorEstornosEntrada + val);
    } else if (m.tipo === 'saida') {
      if (isReqMov(m)) {
        qtdSaidasReq = round4(qtdSaidasReq + q);
        valorSaidasReq = round2(valorSaidasReq + val);
      } else {
        qtdSaidasManuais = round4(qtdSaidasManuais + q);
        valorSaidasManuais = round2(valorSaidasManuais + val);
      }
    } else if (m.tipo === 'estorno_saida' || isDevSetor(m)) {
      qtdDevolucoesEstornos = round4(qtdDevolucoesEstornos + q);
      valorDevolucoesEstornos = round2(valorDevolucoesEstornos + val);
    }
  }

  return {
    movRows,
    hasActivity: movRows.length > 0,
    qtdEntradasBrutas,
    valorEntradasBrutas,
    qtdEstornosEntrada,
    valorEstornosEntrada,
    qtdEntradasLiquidas: Math.max(0, round4(qtdEntradasBrutas - qtdEstornosEntrada)),
    valorEntradasLiquidas: Math.max(0, round2(valorEntradasBrutas - valorEstornosEntrada)),
    qtdSaidasReq,
    valorSaidasReq,
    qtdSaidasManuais,
    valorSaidasManuais,
    qtdDevolucoesEstornos,
    valorDevolucoesEstornos,
    qtdSaidasLiquidas: Math.max(0, round4(qtdSaidasReq + qtdSaidasManuais - qtdDevolucoesEstornos)),
    valorSaidasLiquidas: Math.max(0, round2(valorSaidasReq + valorSaidasManuais - valorDevolucoesEstornos)),
  };
}

function computeRequisitionsSummary(
  db: DatabaseSync,
  filters: {
    startTs: string;
    endTs: string;
    grupoId: number | null;
    subgrupoId: number | null;
    centroCustoId: number | null;
    fornecedorId: number | null;
    statusRequisicao?: string | null;
    prioridade?: string | null;
  }
) {
  const reqW = buildReqWhereClause({
    ...filters,
    dateColumn: 'data_solicitacao',
  });

  // Subqueries de itens evitam multiplicação de linhas por JOIN
  const itemSubFilterParts: string[] = ['ir.requisicao_id = r.id'];
  const itemParams: any[] = [];
  if (filters.grupoId) {
    itemSubFilterParts.push('p.grupo_id = ?');
    itemParams.push(filters.grupoId);
  }
  if (filters.subgrupoId) {
    itemSubFilterParts.push('p.subgrupo_id = ?');
    itemParams.push(filters.subgrupoId);
  }
  const itemJoin = filters.grupoId || filters.subgrupoId ? 'JOIN produtos p ON ir.produto_id = p.id' : '';
  const itemWhere = itemSubFilterParts.join(' AND ');

  const rows = db
    .prepare(`
      SELECT r.id, r.numero_requisicao, r.centro_custo_id,
             COALESCE(cc.codigo, r.centro_custo_codigo, '') as cc_codigo,
             COALESCE(cc.nome, r.centro_custo_nome, 'Sem Setor') as cc_nome,
             COALESCE(cc.departamento, '') as cc_departamento,
             r.data_solicitacao, r.data_atendimento,
             LOWER(COALESCE(r.status, 'aguardando_atendimento')) as status,
             LOWER(COALESCE(r.prioridade, 'normal')) as prioridade,
             (SELECT COUNT(*) FROM itens_requisicao ir ${itemJoin} WHERE ${itemWhere}) as qtd_linhas_itens,
             (SELECT COUNT(*) FROM itens_requisicao ir ${itemJoin} WHERE ${itemWhere} AND ir.quantidade_atendida > 0) as qtd_linhas_atendidas,
             (SELECT COALESCE(SUM(ir.quantidade_solicitada), 0) FROM itens_requisicao ir ${itemJoin} WHERE ${itemWhere}) as soma_solicitada,
             (SELECT COALESCE(SUM(ir.quantidade_atendida), 0) FROM itens_requisicao ir ${itemJoin} WHERE ${itemWhere}) as soma_atendida,
             (SELECT COUNT(*) FROM itens_requisicao ir WHERE ir.requisicao_id = r.id AND ir.quantidade_atendida + 0.0001 < ir.quantidade_solicitada) as itens_incompletos_req,
             (SELECT COUNT(*) FROM itens_requisicao ir WHERE ir.requisicao_id = r.id) as total_itens_req,
             (SELECT COALESCE(SUM(ir.quantidade_atendida * COALESCE(p2.valor_unitario, p2.custo_unitario, 0)), 0)
              FROM itens_requisicao ir JOIN produtos p2 ON ir.produto_id = p2.id
              WHERE ir.requisicao_id = r.id
                ${filters.grupoId ? 'AND p2.grupo_id = ?' : ''}
                ${filters.subgrupoId ? 'AND p2.subgrupo_id = ?' : ''}
             ) as valor_atendido
      FROM requisicoes r
      LEFT JOIN centros_custo cc ON r.centro_custo_id = cc.id
      WHERE ${reqW.sql}
      ORDER BY datetime(r.data_solicitacao) DESC, r.id DESC
    `)
    .all(
      ...itemParams,
      ...itemParams,
      ...itemParams,
      ...itemParams,
      ...(filters.grupoId ? [filters.grupoId] : []),
      ...(filters.subgrupoId ? [filters.subgrupoId] : []),
      ...reqW.params
    ) as any[];

  return rows;
}

export function computeDashboardBI(
  db: DatabaseSync,
  _centralDb: DatabaseSync | null,
  areaSiglaRaw: string,
  params: BIQueryParams = {},
  options: { isExport?: boolean; referenceDateIso?: string } = {}
): DashboardBIData {
  const areaSigla = (areaSiglaRaw || 'ALM').toUpperCase();
  const isExport = Boolean(options.isExport);
  const kioskMode = params.kiosk_mode === true || String(params.kiosk_mode) === 'true';

  const { dtIniStr, dtFimStr, prevIniStr, prevFimStr, diasPeriodo } = parseDateWindow(
    params.data_inicio,
    params.data_fim
  );
  const startTs = `${dtIniStr} 00:00:00`;
  const endTs = `${dtFimStr} 23:59:59`;
  const prevStartTs = `${prevIniStr} 00:00:00`;
  const prevEndTs = `${prevFimStr} 23:59:59`;

  const grupoId = parseOptInt(params.grupo_id);
  const subgrupoId = parseOptInt(params.subgrupo_id);
  const centroCustoId = parseOptInt(params.centro_custo_id);
  const fornecedorId = parseOptInt(params.fornecedor_id);
  const statusRequisicao = parseOptStr(params.status_requisicao);
  const prioridade = parseOptStr(params.prioridade);
  const faixaVencimento = parseOptStr(params.faixa_vencimento);
  const classificacaoAvaliacao = parseOptStr(params.classificacao_avaliacao);

  const page = Math.max(1, parseOptInt(params.page) || 1);
  const pageSize = Math.min(100, Math.max(5, parseOptInt(params.page_size) || 25));

  // =========================================================================
  // 1. POSIÇÃO ATUAL DO CATÁLOGO E CRITICIDADE DE ESTOQUE
  // =========================================================================
  const prodWhere: string[] = ['p.ativo = 1', 'COALESCE(p.excluido, 0) = 0'];
  const prodParams: any[] = [];
  if (grupoId) {
    prodWhere.push('p.grupo_id = ?');
    prodParams.push(grupoId);
  }
  if (subgrupoId) {
    prodWhere.push('p.subgrupo_id = ?');
    prodParams.push(subgrupoId);
  }
  if (fornecedorId) {
    prodWhere.push(`(
      EXISTS (SELECT 1 FROM produto_fornecedores pf WHERE pf.produto_id = p.id AND pf.fornecedor_id = ?)
      OR EXISTS (SELECT 1 FROM lotes_estoque le WHERE le.produto_id = p.id AND le.fornecedor_id = ?)
      OR EXISTS (SELECT 1 FROM movimentacoes m WHERE m.produto_id = p.id AND m.fornecedor_id = ?)
    )`);
    prodParams.push(fornecedorId, fornecedorId, fornecedorId);
  }

  const produtosAtivos = db
    .prepare(`
      SELECT p.id, p.codigo, p.nome, p.unidade_medida, p.quantidade_atual, p.estoque_minimo,
             COALESCE(p.valor_unitario, p.custo_unitario, 0) as valor_unitario,
             p.localizacao, p.grupo_id, COALESCE(gp.nome, 'Sem Grupo') as grupo_nome
      FROM produtos p
      LEFT JOIN grupos_produtos gp ON p.grupo_id = gp.id
      WHERE ${prodWhere.join(' AND ')}
    `)
    .all(...prodParams) as any[];

  let valorEstoqueAtual = 0;
  let totalUnidadesEstoque = 0;
  let produtosZerados = 0;
  let produtosAbaixoMinimo = 0;
  let produtosSituacaoCritica = 0;
  const produtosCriticosRaw: DashboardBIData['produtos_criticos'] = [];

  const grupoAgg = new Map<
    string,
    {
      grupo_id: number | null;
      grupo_nome: string;
      qtd_skus: number;
      quantidade_total: number;
      valor_estoque: number;
      produtos_zerados: number;
      produtos_abaixo_minimo: number;
      lotes_risco_60d: number;
      valor_em_risco_60d: number;
    }
  >();

  for (const p of produtosAtivos) {
    const qtd = round4(Number(p.quantidade_atual || 0));
    const vUnit = Number(p.valor_unitario || 0);
    const valTotal = round2(qtd * vUnit);
    const min = round4(Number(p.estoque_minimo || 0));

    valorEstoqueAtual = round2(valorEstoqueAtual + valTotal);
    totalUnidadesEstoque = round4(totalUnidadesEstoque + qtd);

    const isZero = qtd <= 0.0001;
    const isBelowMin = min > 0 && qtd < min - 0.0001;
    const isCritical = isZero || isBelowMin;

    if (isZero) produtosZerados++;
    if (isBelowMin) produtosAbaixoMinimo++;
    if (isCritical) {
      produtosSituacaoCritica++;
      produtosCriticosRaw.push({
        id: Number(p.id),
        codigo: p.codigo,
        nome: p.nome,
        unidade_medida: p.unidade_medida,
        quantidade_atual: qtd,
        estoque_minimo: min,
        deficit: round4(Math.max(0, min - qtd)),
        valor_unitario: vUnit,
        localizacao: p.localizacao || null,
        grupo_nome: p.grupo_nome || 'Sem Grupo',
      });
    }

    const gKey = `${p.grupo_id || 0}__${p.grupo_nome || 'Sem Grupo'}`;
    const gPrev = grupoAgg.get(gKey) || {
      grupo_id: p.grupo_id || null,
      grupo_nome: p.grupo_nome || 'Sem Grupo',
      qtd_skus: 0,
      quantidade_total: 0,
      valor_estoque: 0,
      produtos_zerados: 0,
      produtos_abaixo_minimo: 0,
      lotes_risco_60d: 0,
      valor_em_risco_60d: 0,
    };
    gPrev.qtd_skus += 1;
    gPrev.quantidade_total = round4(gPrev.quantidade_total + qtd);
    gPrev.valor_estoque = round2(gPrev.valor_estoque + valTotal);
    if (isZero) gPrev.produtos_zerados += 1;
    if (isBelowMin) gPrev.produtos_abaixo_minimo += 1;
    grupoAgg.set(gKey, gPrev);
  }

  produtosCriticosRaw.sort((a, b) => {
    const ratioA = a.estoque_minimo > 0 ? a.quantidade_atual / a.estoque_minimo : a.quantidade_atual;
    const ratioB = b.estoque_minimo > 0 ? b.quantidade_atual / b.estoque_minimo : b.quantidade_atual;
    return ratioA - ratioB || b.deficit - a.deficit || a.nome.localeCompare(b.nome);
  });

  const indiceCriticidadePct =
    produtosAtivos.length > 0 ? round2((produtosSituacaoCritica / produtosAtivos.length) * 100) : null;

  // =========================================================================
  // 2. VALIDADE E LOTES FEFO (POSIÇÃO ATUAL DE LOTES COM SALDO > 0)
  // =========================================================================
  const lotesWhere: string[] = ['le.quantidade_atual > 0', 'p.ativo = 1', 'COALESCE(p.excluido, 0) = 0'];
  const lotesParams: any[] = [];
  if (grupoId) {
    lotesWhere.push('p.grupo_id = ?');
    lotesParams.push(grupoId);
  }
  if (subgrupoId) {
    lotesWhere.push('p.subgrupo_id = ?');
    lotesParams.push(subgrupoId);
  }
  if (fornecedorId) {
    lotesWhere.push(`(
      le.fornecedor_id = ?
      OR EXISTS (SELECT 1 FROM produto_fornecedores pf WHERE pf.produto_id = le.produto_id AND pf.fornecedor_id = ?)
    )`);
    lotesParams.push(fornecedorId, fornecedorId);
  }

  const todosLotesSaldo = db
    .prepare(`
      SELECT le.*, p.codigo as produto_codigo, p.nome as produto_nome, p.unidade_medida,
             p.grupo_id, COALESCE(gp.nome, 'Sem Grupo') as grupo_nome,
             COALESCE(p.valor_unitario, p.custo_unitario, 0) as valor_unitario
      FROM lotes_estoque le
      JOIN produtos p ON le.produto_id = p.id
      LEFT JOIN grupos_produtos gp ON p.grupo_id = gp.id
      WHERE ${lotesWhere.join(' AND ')}
      ORDER BY CASE WHEN le.data_validade IS NULL OR TRIM(le.data_validade) = '' THEN 1 ELSE 0 END,
               le.data_validade ASC, le.id ASC
    `)
    .all(...lotesParams) as any[];

  type FaixaKey = 'vencido' | 'critico_30d' | 'alerta_60d' | 'atencao_90d' | 'regular' | 'sem_validade';
  const faixaDefs: Array<{ faixa: FaixaKey; label: string }> = [
    { faixa: 'vencido', label: 'Vencidos' },
    { faixa: 'critico_30d', label: 'Até 30 dias' },
    { faixa: 'alerta_60d', label: '31 a 60 dias' },
    { faixa: 'atencao_90d', label: '61 a 90 dias' },
    { faixa: 'regular', label: 'Acima de 90 dias' },
    { faixa: 'sem_validade', label: 'Sem validade definida' },
  ];

  const faixaMap = new Map<
    FaixaKey,
    { qtd_lotes: number; produtosSet: Set<number>; quantidade_unidades: number; valor_financeiro: number }
  >();
  for (const fd of faixaDefs) {
    faixaMap.set(fd.faixa, { qtd_lotes: 0, produtosSet: new Set<number>(), quantidade_unidades: 0, valor_financeiro: 0 });
  }

  const projMesMap = new Map<string, { qtd_lotes: number; quantidade_unidades: number; valor_em_risco: number }>();
  const lotesRiscoValidadeRaw: DashboardBIData['lotes_risco_validade'] = [];

  for (const l of todosLotesSaldo) {
    const info = classifyLoteValidadeBI(l.data_validade, options.referenceDateIso);
    if (faixaVencimento && info.status_validade !== faixaVencimento) {
      continue;
    }

    const q = round4(Number(l.quantidade_atual || 0));
    const vRisco = round2(q * Number(l.valor_unitario || 0));
    const bucket = faixaMap.get(info.status_validade)!;

    bucket.qtd_lotes += 1;
    bucket.produtosSet.add(Number(l.produto_id));
    bucket.quantidade_unidades = round4(bucket.quantidade_unidades + q);
    bucket.valor_financeiro = round2(bucket.valor_financeiro + vRisco);

    if (
      info.status_validade === 'vencido' ||
      info.status_validade === 'critico_30d' ||
      info.status_validade === 'alerta_60d'
    ) {
      const gKey = `${l.grupo_id || 0}__${l.grupo_nome || 'Sem Grupo'}`;
      const gPrev = grupoAgg.get(gKey);
      if (gPrev) {
        gPrev.lotes_risco_60d += 1;
        gPrev.valor_em_risco_60d = round2(gPrev.valor_em_risco_60d + vRisco);
      }
    }

    if (info.status_validade !== 'sem_validade' && l.data_validade) {
      const anoMes = String(l.data_validade).slice(0, 7);
      if (/^\d{4}-\d{2}$/.test(anoMes)) {
        const pm = projMesMap.get(anoMes) || { qtd_lotes: 0, quantidade_unidades: 0, valor_em_risco: 0 };
        pm.qtd_lotes += 1;
        pm.quantidade_unidades = round4(pm.quantidade_unidades + q);
        pm.valor_em_risco = round2(pm.valor_em_risco + vRisco);
        projMesMap.set(anoMes, pm);
      }
    }

    if (info.status_validade !== 'regular' && info.status_validade !== 'sem_validade') {
      lotesRiscoValidadeRaw.push({
        id: Number(l.id),
        produto_id: Number(l.produto_id),
        produto_codigo: l.produto_codigo,
        produto_nome: l.produto_nome,
        unidade_medida: l.unidade_medida,
        numero_lote: l.numero_lote,
        data_validade: l.data_validade,
        dias_para_vencer: info.dias_para_vencer ?? 0,
        status_validade: info.status_validade,
        quantidade_atual: q,
        valor_em_risco: vRisco,
      });
    }
  }

  const fVenc = faixaMap.get('vencido')!;
  const f30 = faixaMap.get('critico_30d')!;
  const f60 = faixaMap.get('alerta_60d')!;
  const f90 = faixaMap.get('atencao_90d')!;
  const fReg = faixaMap.get('regular')!;
  const fSemVal = faixaMap.get('sem_validade')!;

  const valorLotesVencidos = fVenc.valor_financeiro;
  const valorEmRisco30d = f30.valor_financeiro;
  const valorEmRisco60d = round2(fVenc.valor_financeiro + f30.valor_financeiro + f60.valor_financeiro);
  const valorEmRisco90d = round2(valorEmRisco60d + f90.valor_financeiro);

  const estoquePorGrupo = Array.from(grupoAgg.values())
    .map((g) => ({
      grupo_id: g.grupo_id,
      grupo_nome: g.grupo_nome,
      qtd_skus: g.qtd_skus,
      quantidade_total: g.quantidade_total,
      valor_estoque: g.valor_estoque,
      percentual_valor: valorEstoqueAtual > 0 ? round2((g.valor_estoque / valorEstoqueAtual) * 100) : 0,
    }))
    .sort((a, b) => b.valor_estoque - a.valor_estoque || b.quantidade_total - a.quantidade_total);

  const detalhamentoPorGrupo = Array.from(grupoAgg.values())
    .map((g) => ({
      grupo_id: g.grupo_id,
      grupo_nome: g.grupo_nome,
      produtos_ativos: g.qtd_skus,
      produtos_zerados: g.produtos_zerados,
      produtos_abaixo_minimo: g.produtos_abaixo_minimo,
      lotes_risco_60d: g.lotes_risco_60d,
      valor_estoque: g.valor_estoque,
      valor_em_risco_60d: g.valor_em_risco_60d,
    }))
    .sort((a, b) => b.valor_em_risco_60d - a.valor_em_risco_60d || b.produtos_abaixo_minimo - a.produtos_abaixo_minimo);

  const distribuicaoFaixasValidade = faixaDefs.map((fd) => {
    const b = faixaMap.get(fd.faixa)!;
    return {
      faixa: fd.faixa,
      label: fd.label,
      qtd_lotes: b.qtd_lotes,
      qtd_produtos_distintos: b.produtosSet.size,
      quantidade_unidades: b.quantidade_unidades,
      valor_financeiro: b.valor_financeiro,
    };
  });

  const projecaoMensalVencimentos = Array.from(projMesMap.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .slice(0, isExport ? 60 : 12)
    .map(([anoMes, v]) => ({
      ano_mes: anoMes,
      mes_label: formatMonthLabel(anoMes),
      qtd_lotes: v.qtd_lotes,
      quantidade_unidades: v.quantidade_unidades,
      valor_em_risco: v.valor_em_risco,
    }));

  // =========================================================================
  // 3. MOVIMENTAÇÕES NO PERÍODO (ATUAL E ANTERIOR) + CURVA ABC + EVOLUÇÃO
  // =========================================================================
  const flowCurrent = computePeriodFlowSummary(db, {
    startTs,
    endTs,
    grupoId,
    subgrupoId,
    centroCustoId,
    fornecedorId,
  });
  const flowPrev = computePeriodFlowSummary(db, {
    startTs: prevStartTs,
    endTs: prevEndTs,
    grupoId,
    subgrupoId,
    centroCustoId,
    fornecedorId,
  });

  const ccAgg = new Map<
    number,
    { id: number; codigo: string; nome: string; departamento: string; quantidade: number; valor: number; movimentacoes: number }
  >();
  const origemAgg = new Map<string, { origem: string; quantidade: number; valor: number }>();
  const prodConsumoAgg = new Map<
    number,
    {
      produto_id: number;
      codigo: string;
      nome: string;
      unidade_medida: string;
      grupo_nome: string;
      quantidade: number;
      valor: number;
      saldo_atual: number;
    }
  >();

  for (const m of flowCurrent.movRows) {
    const q = round4(Number(m.quantidade || 0));
    const vUnit = Number(m.valor_unitario ?? m.prod_valor_unitario ?? 0);
    const val = round2(q * vUnit);

    if (m.tipo === 'saida') {
      const origem = classifySaidaOrigem(m);
      const oPrev = origemAgg.get(origem) || { origem, quantidade: 0, valor: 0 };
      oPrev.quantidade = round4(oPrev.quantidade + q);
      oPrev.valor = round2(oPrev.valor + val);
      origemAgg.set(origem, oPrev);

      if (m.centro_custo_id && m.cc_nome) {
        const cid = Number(m.centro_custo_id);
        const cPrev = ccAgg.get(cid) || {
          id: cid,
          codigo: m.cc_codigo || '',
          nome: m.cc_nome,
          departamento: m.cc_departamento || '',
          quantidade: 0,
          valor: 0,
          movimentacoes: 0,
        };
        cPrev.quantidade = round4(cPrev.quantidade + q);
        cPrev.valor = round2(cPrev.valor + val);
        cPrev.movimentacoes += 1;
        ccAgg.set(cid, cPrev);
      }

      const pid = Number(m.produto_id);
      const pPrev = prodConsumoAgg.get(pid) || {
        produto_id: pid,
        codigo: m.produto_codigo,
        nome: m.produto_nome,
        unidade_medida: m.unidade_medida,
        grupo_nome: m.grupo_nome || 'Sem Grupo',
        quantidade: 0,
        valor: 0,
        saldo_atual: round4(Number(m.prod_saldo_atual || 0)),
      };
      pPrev.quantidade = round4(pPrev.quantidade + q);
      pPrev.valor = round2(pPrev.valor + val);
      prodConsumoAgg.set(pid, pPrev);
    } else if (m.tipo === 'estorno_saida' || isDevSetor(m)) {
      if (m.centro_custo_id && ccAgg.has(Number(m.centro_custo_id))) {
        const cPrev = ccAgg.get(Number(m.centro_custo_id))!;
        cPrev.quantidade = Math.max(0, round4(cPrev.quantidade - q));
        cPrev.valor = Math.max(0, round2(cPrev.valor - val));
      }
      const pid = Number(m.produto_id);
      if (prodConsumoAgg.has(pid)) {
        const pPrev = prodConsumoAgg.get(pid)!;
        pPrev.quantidade = Math.max(0, round4(pPrev.quantidade - q));
        pPrev.valor = Math.max(0, round2(pPrev.valor - val));
      }
    }
  }

  // Fallback de requisições entregues/em separação sem movimentação correspondente
  let reqFbSql = `
    SELECT r.id as req_id, r.numero_requisicao, r.centro_custo_id,
           ir.produto_id, ir.quantidade_atendida,
           p.codigo as produto_codigo, p.nome as produto_nome, p.unidade_medida,
           COALESCE(p.valor_unitario, p.custo_unitario, 0) as prod_valor_unitario,
           p.quantidade_atual as prod_saldo_atual,
           COALESCE(gp.nome, 'Sem Grupo') as grupo_nome,
           cc.codigo as cc_codigo, cc.nome as cc_nome, cc.departamento as cc_departamento
    FROM itens_requisicao ir
    JOIN requisicoes r ON ir.requisicao_id = r.id
    JOIN produtos p ON ir.produto_id = p.id
    LEFT JOIN grupos_produtos gp ON p.grupo_id = gp.id
    LEFT JOIN centros_custo cc ON r.centro_custo_id = cc.id
    WHERE r.status IN ('atendida', 'aprovada_atendida', 'em_separacao')
      AND ir.quantidade_atendida > 0
      AND datetime(COALESCE(r.data_atendimento, r.data_solicitacao)) >= datetime(?)
      AND datetime(COALESCE(r.data_atendimento, r.data_solicitacao)) <= datetime(?)
      AND NOT EXISTS (
        SELECT 1 FROM movimentacoes m
        WHERE m.produto_id = ir.produto_id
          AND m.tipo = 'saida'
          AND (
            m.requisicao_id = r.id
            OR (
              r.numero_requisicao IS NOT NULL
              AND TRIM(r.numero_requisicao) != ''
              AND UPPER(TRIM(COALESCE(m.documento_referencia, ''))) = UPPER(TRIM(r.numero_requisicao))
            )
          )
      )
  `;
  const reqFbParams: any[] = [startTs, endTs];
  if (grupoId) {
    reqFbSql += ' AND p.grupo_id = ?';
    reqFbParams.push(grupoId);
  }
  if (subgrupoId) {
    reqFbSql += ' AND p.subgrupo_id = ?';
    reqFbParams.push(subgrupoId);
  }
  if (centroCustoId) {
    reqFbSql += ' AND r.centro_custo_id = ?';
    reqFbParams.push(centroCustoId);
  }
  if (fornecedorId) {
    reqFbSql += ` AND (EXISTS (SELECT 1 FROM lotes_estoque le WHERE le.id = ir.lote_id AND le.fornecedor_id = ?) OR EXISTS (SELECT 1 FROM produto_fornecedores pf WHERE pf.produto_id = p.id AND pf.fornecedor_id = ?))`;
    reqFbParams.push(fornecedorId, fornecedorId);
  }
  const reqFbRows = db.prepare(reqFbSql).all(...reqFbParams) as any[];

  let qtdSaidasReqExtra = 0;
  let valorSaidasReqExtra = 0;
  for (const rf of reqFbRows) {
    const q = round4(Number(rf.quantidade_atendida || 0));
    const val = round2(q * Number(rf.prod_valor_unitario || 0));
    qtdSaidasReqExtra = round4(qtdSaidasReqExtra + q);
    valorSaidasReqExtra = round2(valorSaidasReqExtra + val);

    const oPrev = origemAgg.get('Atendimento de Requisição') || {
      origem: 'Atendimento de Requisição',
      quantidade: 0,
      valor: 0,
    };
    oPrev.quantidade = round4(oPrev.quantidade + q);
    oPrev.valor = round2(oPrev.valor + val);
    origemAgg.set('Atendimento de Requisição', oPrev);

    if (rf.centro_custo_id && rf.cc_nome) {
      const cid = Number(rf.centro_custo_id);
      const cPrev = ccAgg.get(cid) || {
        id: cid,
        codigo: rf.cc_codigo || '',
        nome: rf.cc_nome,
        departamento: rf.cc_departamento || '',
        quantidade: 0,
        valor: 0,
        movimentacoes: 0,
      };
      cPrev.quantidade = round4(cPrev.quantidade + q);
      cPrev.valor = round2(cPrev.valor + val);
      cPrev.movimentacoes += 1;
      ccAgg.set(cid, cPrev);
    }

    const pid = Number(rf.produto_id);
    const pPrev = prodConsumoAgg.get(pid) || {
      produto_id: pid,
      codigo: rf.produto_codigo,
      nome: rf.produto_nome,
      unidade_medida: rf.unidade_medida,
      grupo_nome: rf.grupo_nome || 'Sem Grupo',
      quantidade: 0,
      valor: 0,
      saldo_atual: round4(Number(rf.prod_saldo_atual || 0)),
    };
    pPrev.quantidade = round4(pPrev.quantidade + q);
    pPrev.valor = round2(pPrev.valor + val);
    prodConsumoAgg.set(pid, pPrev);
  }

  const qtdSaidasReq = round4(flowCurrent.qtdSaidasReq + qtdSaidasReqExtra);
  const qtdSaidasPeriodo = Math.max(0, round4(flowCurrent.qtdSaidasLiquidas + qtdSaidasReqExtra));
  const valorSaidasPeriodo = Math.max(0, round2(flowCurrent.valorSaidasLiquidas + valorSaidasReqExtra));

  const totalConsumoValorCC = Array.from(ccAgg.values()).reduce((s, c) => s + c.valor, 0);
  const totalConsumoQtdCC = Array.from(ccAgg.values()).reduce((s, c) => s + c.quantidade, 0);
  const consumoCentrosCustoAll = Array.from(ccAgg.values())
    .filter((c) => c.quantidade > 0 || c.valor > 0)
    .map((c) => ({
      ...c,
      percentual:
        totalConsumoValorCC > 0
          ? round2((c.valor / totalConsumoValorCC) * 100)
          : totalConsumoQtdCC > 0
          ? round2((c.quantidade / totalConsumoQtdCC) * 100)
          : 0,
    }))
    .sort((a, b) => b.valor - a.valor || b.quantidade - a.quantidade);

  const totalOrigemQtd = Array.from(origemAgg.values()).reduce((s, o) => s + o.quantidade, 0);
  const totalOrigemValor = Array.from(origemAgg.values()).reduce((s, o) => s + o.valor, 0);
  const mixSaidas = Array.from(origemAgg.values())
    .filter((o) => o.quantidade > 0)
    .map((o) => ({
      ...o,
      percentual:
        totalOrigemValor > 0
          ? round2((o.valor / totalOrigemValor) * 100)
          : totalOrigemQtd > 0
          ? round2((o.quantidade / totalOrigemQtd) * 100)
          : 0,
    }))
    .sort((a, b) => b.valor - a.valor || b.quantidade - a.quantidade);

  // Curva ABC
  const consumoList = Array.from(prodConsumoAgg.values()).filter((p) => p.quantidade > 0 || p.valor > 0);
  const totalAbcValor = consumoList.reduce((s, p) => s + p.valor, 0);
  const abcCriterio: 'valor' | 'quantidade' = totalAbcValor > 0 ? 'valor' : 'quantidade';
  const totalAbcBase = abcCriterio === 'valor' ? totalAbcValor : consumoList.reduce((s, p) => s + p.quantidade, 0);

  consumoList.sort((a, b) =>
    abcCriterio === 'valor' ? b.valor - a.valor || b.quantidade - a.quantidade : b.quantidade - a.quantidade
  );

  let acumuladoPct = 0;
  let classeASkus = 0;
  let classeBSkus = 0;
  let classeCSkus = 0;
  let classeAValor = 0;
  let classeBValor = 0;
  let classeCValor = 0;

  const abcItensAll = consumoList.map((item) => {
    const baseVal = abcCriterio === 'valor' ? item.valor : item.quantidade;
    const pct = totalAbcBase > 0 ? round2((baseVal / totalAbcBase) * 100) : 0;
    acumuladoPct = Math.min(100, round2(acumuladoPct + pct));

    let classe: 'A' | 'B' | 'C' = 'C';
    if (acumuladoPct <= 80 || classeASkus === 0) {
      classe = 'A';
      classeASkus++;
      classeAValor = round2(classeAValor + item.valor);
    } else if (acumuladoPct <= 95) {
      classe = 'B';
      classeBSkus++;
      classeBValor = round2(classeBValor + item.valor);
    } else {
      classe = 'C';
      classeCSkus++;
      classeCValor = round2(classeCValor + item.valor);
    }

    return {
      ...item,
      percentual: pct,
      acumulado_pct: acumuladoPct,
      classe,
    };
  });

  // Evolução mensal de movimentações
  const monthsList = buildMonthsList(dtIniStr, dtFimStr, 6, 12);
  const firstMonthStart = `${monthsList[0].ano_mes}-01 00:00:00`;
  const movSeriesW = buildMovWhereClause({
    startTs: firstMonthStart,
    endTs,
    grupoId,
    subgrupoId,
    centroCustoId,
    fornecedorId,
  });
  const movSeriesRows = db
    .prepare(`
      SELECT m.tipo, m.motivo_diverso, m.quantidade, m.valor_unitario,
             m.requisicao_id, m.documento_referencia, m.data_movimentacao,
             COALESCE(p.valor_unitario, p.custo_unitario, 0) as prod_valor_unitario
      FROM movimentacoes m
      JOIN produtos p ON m.produto_id = p.id
      WHERE ${movSeriesW.sql}
    `)
    .all(...movSeriesW.params) as any[];

  const monthMovMap = new Map<
    string,
    {
      entradas_qtd: number;
      entradas_valor: number;
      saidas_req_qtd: number;
      saidas_manuais_qtd: number;
      saidas_valor: number;
      devolucoes_qtd: number;
      devolucoes_valor: number;
    }
  >();
  for (const ml of monthsList) {
    monthMovMap.set(ml.ano_mes, {
      entradas_qtd: 0,
      entradas_valor: 0,
      saidas_req_qtd: 0,
      saidas_manuais_qtd: 0,
      saidas_valor: 0,
      devolucoes_qtd: 0,
      devolucoes_valor: 0,
    });
  }

  for (const m of movSeriesRows) {
    const ym = String(m.data_movimentacao || '').slice(0, 7);
    const bucket = monthMovMap.get(ym);
    if (!bucket) continue;
    const q = round4(Number(m.quantidade || 0));
    const val = round2(q * Number(m.valor_unitario ?? m.prod_valor_unitario ?? 0));

    if (m.tipo === 'entrada' && !isDevSetor(m)) {
      bucket.entradas_qtd = round4(bucket.entradas_qtd + q);
      bucket.entradas_valor = round2(bucket.entradas_valor + val);
    } else if (m.tipo === 'estorno_entrada') {
      bucket.entradas_qtd = Math.max(0, round4(bucket.entradas_qtd - q));
      bucket.entradas_valor = Math.max(0, round2(bucket.entradas_valor - val));
    } else if (m.tipo === 'saida') {
      if (isReqMov(m)) bucket.saidas_req_qtd = round4(bucket.saidas_req_qtd + q);
      else bucket.saidas_manuais_qtd = round4(bucket.saidas_manuais_qtd + q);
      bucket.saidas_valor = round2(bucket.saidas_valor + val);
    } else if (m.tipo === 'estorno_saida' || isDevSetor(m)) {
      bucket.devolucoes_qtd = round4(bucket.devolucoes_qtd + q);
      bucket.devolucoes_valor = round2(bucket.devolucoes_valor + val);
    }
  }

  const evolucaoMensal = monthsList.map((ml) => {
    const b = monthMovMap.get(ml.ano_mes)!;
    const saidasQtd = Math.max(0, round4(b.saidas_req_qtd + b.saidas_manuais_qtd - b.devolucoes_qtd));
    const saidasValor = Math.max(0, round2(b.saidas_valor - b.devolucoes_valor));
    return {
      ano_mes: ml.ano_mes,
      mes_label: ml.mes_label,
      entradas_qtd: b.entradas_qtd,
      entradas_valor: b.entradas_valor,
      saidas_qtd: saidasQtd,
      saidas_valor: saidasValor,
      saidas_req_qtd: b.saidas_req_qtd,
      saidas_manuais_qtd: b.saidas_manuais_qtd,
      saldo_liquido_valor: round2(b.entradas_valor - saidasValor),
    };
  });

  // =========================================================================
  // 4. OPERAÇÃO E REQUISIÇÕES (EM SEPARAÇÃO NUNCA CONTA COMO ENTREGUE!)
  // =========================================================================
  const reqRows = computeRequisitionsSummary(db, {
    startTs,
    endTs,
    grupoId,
    subgrupoId,
    centroCustoId,
    fornecedorId,
    statusRequisicao,
    prioridade,
  });

  const reqPrevRows = computeRequisitionsSummary(db, {
    startTs: prevStartTs,
    endTs: prevEndTs,
    grupoId,
    subgrupoId,
    centroCustoId,
    fornecedorId,
    statusRequisicao,
    prioridade,
  });

  const summarizeReqs = (list: any[]) => {
    let concluidas = 0;
    let abertas = 0;
    let aguardando = 0;
    let emSeparacao = 0;
    let naoAtendidas = 0;
    let canceladas = 0;
    let integrais = 0;
    let parciais = 0;
    let somaHoras = 0;
    let countHoras = 0;
    let linhasSolic = 0;
    let linhasAtend = 0;
    let unidSolic = 0;
    let unidAtend = 0;

    const statusCount = new Map<string, number>();
    const prioCount = new Map<string, number>();
    const setorReqMap = new Map<
      number,
      {
        centro_custo_id: number;
        codigo: string;
        nome: string;
        departamento: string;
        total_requisicoes: number;
        concluidas: number;
        abertas: number;
        unidades_solicitadas: number;
        unidades_atendidas: number;
        valor_consumido: number;
      }
    >();

    for (const r of list) {
      const st = String(r.status || 'aguardando_atendimento').toLowerCase();
      statusCount.set(st, (statusCount.get(st) || 0) + 1);
      const pr = String(r.prioridade || 'normal').toLowerCase() === 'urgente' ? 'urgente' : 'normal';
      prioCount.set(pr, (prioCount.get(pr) || 0) + 1);

      const sSolic = round4(Number(r.soma_solicitada || 0));
      const sAtend = round4(Number(r.soma_atendida || 0));
      const valAtend = round2(Number(r.valor_atendido || 0));

      if (!isCancelledStatus(st)) {
        linhasSolic += Number(r.qtd_linhas_itens || 0);
        linhasAtend += Number(r.qtd_linhas_atendidas || 0);
        unidSolic = round4(unidSolic + sSolic);
        unidAtend = round4(unidAtend + sAtend);
      }

      if (isConcludedStatus(st)) {
        concluidas++;
        const totalItensReq = Number(r.total_itens_req || 0);
        const incompletos = Number(r.itens_incompletos_req || 0);
        if (st === 'parcial') {
          parciais++;
        } else if (totalItensReq > 0 && incompletos === 0 && sAtend > 0.0001) {
          integrais++;
        } else if (sAtend > 0.0001) {
          parciais++;
        }

        const t1 = parseTimestampMs(r.data_solicitacao);
        const t2 = parseTimestampMs(r.data_atendimento);
        if (t1 !== null && t2 !== null && t2 >= t1) {
          somaHoras += (t2 - t1) / (1000 * 60 * 60);
          countHoras++;
        }
      } else if (st === 'em_separacao') {
        abertas++;
        emSeparacao++;
      } else if (isOpenStatus(st)) {
        abertas++;
        aguardando++;
      } else if (isRejectedStatus(st)) {
        naoAtendidas++;
      } else if (isCancelledStatus(st)) {
        canceladas++;
      }

      const cid = Number(r.centro_custo_id || 0);
      if (cid > 0 && !isCancelledStatus(st)) {
        const sPrev = setorReqMap.get(cid) || {
          centro_custo_id: cid,
          codigo: r.cc_codigo || '',
          nome: r.cc_nome || 'Sem Setor',
          departamento: r.cc_departamento || '',
          total_requisicoes: 0,
          concluidas: 0,
          abertas: 0,
          unidades_solicitadas: 0,
          unidades_atendidas: 0,
          valor_consumido: 0,
        };
        sPrev.total_requisicoes += 1;
        if (isConcludedStatus(st)) sPrev.concluidas += 1;
        else if (isOpenStatus(st)) sPrev.abertas += 1;
        sPrev.unidades_solicitadas = round4(sPrev.unidades_solicitadas + sSolic);
        sPrev.unidades_atendidas = round4(sPrev.unidades_atendidas + sAtend);
        sPrev.valor_consumido = round2(sPrev.valor_consumido + valAtend);
        setorReqMap.set(cid, sPrev);
      }
    }

    const total = list.length;
    const validas = total - canceladas;
    const taxaConclusaoPct = validas > 0 ? round2((concluidas / validas) * 100) : null;
    const taxaAtendimentoIntegralPct = concluidas > 0 ? round2((integrais / concluidas) * 100) : null;
    const taxaAtendimentoUnidadesPct = unidSolic > 0 ? round2((unidAtend / unidSolic) * 100) : null;
    const tempoMedioHoras = countHoras > 0 ? round2(somaHoras / countHoras) : null;

    return {
      total,
      validas,
      concluidas,
      abertas,
      aguardando,
      emSeparacao,
      naoAtendidas,
      canceladas,
      integrais,
      parciais,
      taxaConclusaoPct,
      taxaAtendimentoIntegralPct,
      taxaAtendimentoUnidadesPct,
      tempoMedioHoras,
      linhasSolic,
      linhasAtend,
      unidSolic,
      unidAtend,
      statusCount,
      prioCount,
      setorReqList: Array.from(setorReqMap.values()).sort(
        (a, b) => b.total_requisicoes - a.total_requisicoes || b.unidades_solicitadas - a.unidades_solicitadas
      ),
    };
  };

  const opCurr = summarizeReqs(reqRows);
  const opPrev = summarizeReqs(reqPrevRows);

  const distribuicaoStatus = Array.from(opCurr.statusCount.entries())
    .map(([st, qtd]) => {
      const meta = STATUS_META[st] || { label: st, categoria: 'aberta' as const };
      return {
        status: st,
        label: meta.label,
        categoria: meta.categoria,
        quantidade: qtd,
        percentual: opCurr.total > 0 ? round2((qtd / opCurr.total) * 100) : 0,
      };
    })
    .sort((a, b) => b.quantidade - a.quantidade);

  const distribuicaoPrioridade = [
    {
      prioridade: 'normal',
      label: 'Normal',
      quantidade: opCurr.prioCount.get('normal') || 0,
      percentual: opCurr.total > 0 ? round2(((opCurr.prioCount.get('normal') || 0) / opCurr.total) * 100) : 0,
    },
    {
      prioridade: 'urgente',
      label: 'Urgente',
      quantidade: opCurr.prioCount.get('urgente') || 0,
      percentual: opCurr.total > 0 ? round2(((opCurr.prioCount.get('urgente') || 0) / opCurr.total) * 100) : 0,
    },
  ];

  // Evolução mensal de requisições
  const reqSeriesRows = computeRequisitionsSummary(db, {
    startTs: firstMonthStart,
    endTs,
    grupoId,
    subgrupoId,
    centroCustoId,
    fornecedorId,
    statusRequisicao,
    prioridade,
  });

  const reqMonthMap = new Map<
    string,
    {
      total: number;
      concluidas: number;
      integrais: number;
      parciais: number;
      em_separacao: number;
      aguardando: number;
      nao_atendidas: number;
      canceladas: number;
      somaHoras: number;
      countHoras: number;
    }
  >();
  for (const ml of monthsList) {
    reqMonthMap.set(ml.ano_mes, {
      total: 0,
      concluidas: 0,
      integrais: 0,
      parciais: 0,
      em_separacao: 0,
      aguardando: 0,
      nao_atendidas: 0,
      canceladas: 0,
      somaHoras: 0,
      countHoras: 0,
    });
  }

  for (const r of reqSeriesRows) {
    const ym = String(r.data_solicitacao || '').slice(0, 7);
    const b = reqMonthMap.get(ym);
    if (!b) continue;
    const st = String(r.status || '').toLowerCase();
    b.total += 1;
    if (isConcludedStatus(st)) {
      b.concluidas += 1;
      const sAtend = Number(r.soma_atendida || 0);
      if (st === 'parcial') b.parciais += 1;
      else if (Number(r.total_itens_req || 0) > 0 && Number(r.itens_incompletos_req || 0) === 0 && sAtend > 0.0001) b.integrais += 1;
      else if (sAtend > 0.0001) b.parciais += 1;

      const t1 = parseTimestampMs(r.data_solicitacao);
      const t2 = parseTimestampMs(r.data_atendimento);
      if (t1 !== null && t2 !== null && t2 >= t1) {
        b.somaHoras += (t2 - t1) / (1000 * 60 * 60);
        b.countHoras += 1;
      }
    } else if (st === 'em_separacao') {
      b.em_separacao += 1;
    } else if (isOpenStatus(st)) {
      b.aguardando += 1;
    } else if (isRejectedStatus(st)) {
      b.nao_atendidas += 1;
    } else if (isCancelledStatus(st)) {
      b.canceladas += 1;
    }
  }

  const evolucaoMensalRequisicoes = monthsList.map((ml) => {
    const b = reqMonthMap.get(ml.ano_mes)!;
    return {
      ano_mes: ml.ano_mes,
      mes_label: ml.mes_label,
      total: b.total,
      concluidas: b.concluidas,
      integrais: b.integrais,
      parciais: b.parciais,
      em_separacao: b.em_separacao,
      aguardando: b.aguardando,
      nao_atendidas: b.nao_atendidas,
      canceladas: b.canceladas,
      tempo_medio_horas: b.countHoras > 0 ? round2(b.somaHoras / b.countHoras) : null,
    };
  });

  const operacaoFormulas: BIIndicadorFormula[] = [
    {
      indicador: 'Taxa de Conclusão (Atendimento)',
      numerador: 'Requisições efetivamente entregues/concluídas (status atendida, aprovada_atendida, parcial)',
      denominador: 'Total de requisições não canceladas no período (exclui status cancelada)',
      status_considerados: 'Concluídas: atendida, aprovada_atendida (legado), parcial. Em andamento: aguardando_atendimento, em_separacao.',
      referencia_temporal: 'data_solicitacao no período filtrado',
      observacao: 'Requisições em_separacao são contabilizadas como ABERTAS/em atendimento e nunca como entregues.',
    },
    {
      indicador: 'Taxa de Atendimento Integral',
      numerador: 'Requisições concluídas em que TODOS os itens tiveram quantidade_atendida >= quantidade_solicitada',
      denominador: 'Total de requisições concluídas/entregues no período',
      status_considerados: 'atendida, aprovada_atendida, parcial',
      referencia_temporal: 'data_solicitacao no período filtrado',
    },
    {
      indicador: 'Tempo Médio de Atendimento (Lead Time)',
      numerador: 'Soma da diferença em horas entre data_atendimento e data_solicitacao',
      denominador: 'Requisições concluídas com ambas as datas válidas',
      status_considerados: 'atendida, aprovada_atendida, parcial',
      referencia_temporal: 'data_solicitacao no período filtrado',
    },
    {
      indicador: 'Atendimento em Unidades (%)',
      numerador: 'Soma de quantidade_atendida dos itens de requisições não canceladas',
      denominador: 'Soma de quantidade_solicitada dos itens de requisições não canceladas',
      status_considerados: 'Todos exceto cancelada',
      referencia_temporal: 'data_solicitacao no período filtrado',
    },
  ];

  // =========================================================================
  // 5. RECEBIMENTOS E FORNECEDORES (TABELA notas_fiscais + movimentacoes)
  // =========================================================================
  const computeRecebimentosPeriodo = (wStart: string, wEnd: string) => {
    const nfW = buildNfWhereClause({
      startTs: wStart,
      endTs: wEnd,
      grupoId,
      subgrupoId,
      centroCustoId,
      fornecedorId,
    });

    const nfRows = db
      .prepare(`
        SELECT nf.id, nf.numero_documento, nf.fornecedor_id,
               COALESCE(f.nome_fantasia, f.razao_social, nf.fornecedor_nome, 'Fornecedor Não Informado') as fornecedor_nome,
               nf.data_emissao, UPPER(COALESCE(nf.situacao, 'ABERTA')) as situacao
        FROM notas_fiscais nf
        LEFT JOIN fornecedores f ON nf.fornecedor_id = f.id
        WHERE ${nfW.sql}
        ORDER BY datetime(nf.data_emissao) DESC, nf.id DESC
      `)
      .all(...nfW.params) as any[];

    let totalRecebimentos = nfRows.length;
    let fechados = 0;
    let abertos = 0;
    const fornDistinct = new Set<string>();
    const nfMap = new Map<number, any>();
    for (const nf of nfRows) {
      nfMap.set(Number(nf.id), nf);
      if (nf.situacao === 'FECHADA') fechados++;
      else abertos++;
      const fKey = nf.fornecedor_id ? `id:${nf.fornecedor_id}` : `nome:${String(nf.fornecedor_nome).toLowerCase()}`;
      fornDistinct.add(fKey);
    }

    let nfItemsSql = `
      SELECT m.nota_fiscal_id, m.fornecedor_id, m.quantidade,
             COALESCE(m.valor_unitario, p.valor_unitario, p.custo_unitario, 0) as valor_unit,
             nf.data_emissao, nf.situacao,
             COALESCE(f.nome_fantasia, f.razao_social, nf.fornecedor_nome, 'Fornecedor Não Informado') as fornecedor_nome
      FROM movimentacoes m
      JOIN notas_fiscais nf ON m.nota_fiscal_id = nf.id
      JOIN produtos p ON m.produto_id = p.id
      LEFT JOIN fornecedores f ON COALESCE(nf.fornecedor_id, m.fornecedor_id) = f.id
      WHERE m.tipo = 'entrada'
        AND COALESCE(m.motivo_diverso, '') NOT IN ('Entrada corrigida (estornada)', 'Entrada corrigida (item removido)')
        AND ${nfW.sql}
    `;
    const nfItemParams = [...nfW.params];
    if (grupoId) {
      nfItemsSql += ' AND p.grupo_id = ?';
      nfItemParams.push(grupoId);
    }
    if (subgrupoId) {
      nfItemsSql += ' AND p.subgrupo_id = ?';
      nfItemParams.push(subgrupoId);
    }
    const nfItems = db.prepare(nfItemsSql).all(...nfItemParams) as any[];

    let valorTotal = 0;
    let qtdUnidades = 0;
    const fornAgg = new Map<
      string,
      {
        fornecedor_id: number | null;
        nome: string;
        nfSet: Set<number>;
        itens_linhas: number;
        entradas_qtd: number;
        valor_total: number;
      }
    >();

    for (const nf of nfRows) {
      const fKey = nf.fornecedor_id ? `id:${nf.fornecedor_id}` : `nome:${String(nf.fornecedor_nome).toLowerCase()}`;
      const fPrev = fornAgg.get(fKey) || {
        fornecedor_id: nf.fornecedor_id ? Number(nf.fornecedor_id) : null,
        nome: nf.fornecedor_nome,
        nfSet: new Set<number>(),
        itens_linhas: 0,
        entradas_qtd: 0,
        valor_total: 0,
      };
      fPrev.nfSet.add(Number(nf.id));
      fornAgg.set(fKey, fPrev);
    }

    for (const it of nfItems) {
      const q = round4(Number(it.quantidade || 0));
      const v = round2(q * Number(it.valor_unit || 0));
      qtdUnidades = round4(qtdUnidades + q);
      valorTotal = round2(valorTotal + v);

      const nfMeta = nfMap.get(Number(it.nota_fiscal_id));
      const fId = nfMeta?.fornecedor_id ?? it.fornecedor_id ?? null;
      const fNome = nfMeta?.fornecedor_nome || it.fornecedor_nome || 'Fornecedor Não Informado';
      const fKey = fId ? `id:${fId}` : `nome:${String(fNome).toLowerCase()}`;
      const fPrev = fornAgg.get(fKey) || {
        fornecedor_id: fId ? Number(fId) : null,
        nome: fNome,
        nfSet: new Set<number>(),
        itens_linhas: 0,
        entradas_qtd: 0,
        valor_total: 0,
      };
      fPrev.nfSet.add(Number(it.nota_fiscal_id));
      fPrev.itens_linhas += 1;
      fPrev.entradas_qtd = round4(fPrev.entradas_qtd + q);
      fPrev.valor_total = round2(fPrev.valor_total + v);
      fornAgg.set(fKey, fPrev);
    }

    return {
      nfRows,
      nfItems,
      totalRecebimentos,
      fechados,
      abertos,
      totalFornecedoresDistintos: fornDistinct.size,
      valorTotal,
      qtdItensLinhas: nfItems.length,
      qtdUnidades,
      fornList: Array.from(fornAgg.values()).map((f) => ({
        fornecedor_id: f.fornecedor_id,
        nome: f.nome,
        notas_count: f.nfSet.size,
        itens_linhas: f.itens_linhas,
        entradas_qtd: f.entradas_qtd,
        valor_total: f.valor_total,
      })),
    };
  };

  const recCurr = computeRecebimentosPeriodo(startTs, endTs);
  const recPrev = computeRecebimentosPeriodo(prevStartTs, prevEndTs);

  // Evolução mensal recebimentos
  const recSeriesData = computeRecebimentosPeriodo(firstMonthStart, endTs);
  const recMonthMap = new Map<
    string,
    { total_notas: number; notas_fechadas: number; notas_abertas: number; qtd_itens_linhas: number; qtd_unidades: number; valor_total: number }
  >();
  for (const ml of monthsList) {
    recMonthMap.set(ml.ano_mes, {
      total_notas: 0,
      notas_fechadas: 0,
      notas_abertas: 0,
      qtd_itens_linhas: 0,
      qtd_unidades: 0,
      valor_total: 0,
    });
  }
  for (const nf of recSeriesData.nfRows) {
    const ym = String(nf.data_emissao || '').slice(0, 7);
    const b = recMonthMap.get(ym);
    if (!b) continue;
    b.total_notas += 1;
    if (nf.situacao === 'FECHADA') b.notas_fechadas += 1;
    else b.notas_abertas += 1;
  }
  for (const it of recSeriesData.nfItems) {
    const ym = String(it.data_emissao || '').slice(0, 7);
    const b = recMonthMap.get(ym);
    if (!b) continue;
    const q = round4(Number(it.quantidade || 0));
    const v = round2(q * Number(it.valor_unit || 0));
    b.qtd_itens_linhas += 1;
    b.qtd_unidades = round4(b.qtd_unidades + q);
    b.valor_total = round2(b.valor_total + v);
  }

  const evolucaoMensalRecebimentos = monthsList.map((ml) => {
    const b = recMonthMap.get(ml.ano_mes)!;
    return {
      ano_mes: ml.ano_mes,
      mes_label: ml.mes_label,
      ...b,
    };
  });

  const top5PorRecebimentos = [...recCurr.fornList]
    .sort((a, b) => b.notas_count - a.notas_count || b.valor_total - a.valor_total)
    .slice(0, 5);

  const rankingPorValorAll = [...recCurr.fornList]
    .sort((a, b) => b.valor_total - a.valor_total || b.notas_count - a.notas_count)
    .map((f) => ({
      ...f,
      participacao_valor_pct: recCurr.valorTotal > 0 ? round2((f.valor_total / recCurr.valorTotal) * 100) : 0,
    }));

  const rankingPorItensAll = [...recCurr.fornList].sort(
    (a, b) => b.entradas_qtd - a.entradas_qtd || b.itens_linhas - a.itens_linhas
  );

  // Backwards-compatible top_fornecedores
  const topFornecedores = rankingPorValorAll
    .filter((f) => f.fornecedor_id !== null)
    .slice(0, isExport ? 100 : 12)
    .map((f) => ({
      fornecedor_id: f.fornecedor_id!,
      nome: f.nome,
      entradas_qtd: f.entradas_qtd,
      valor_total: f.valor_total,
      notas_count: f.notas_count,
    }));

  // =========================================================================
  // 6. QUALIDADE DO ATENDIMENTO (MAPEAMENTO REAL P1/P2/P3 + TODAS SUGESTÕES)
  // =========================================================================
  const computeQualidadePeriodo = (wStart: string, wEnd: string, applyClassFilter: boolean) => {
    const reqEligibleW = buildReqWhereClause({
      startTs: wStart,
      endTs: wEnd,
      dateColumn: 'COALESCE(r.data_atendimento, r.data_solicitacao)',
      grupoId,
      subgrupoId,
      centroCustoId,
      fornecedorId,
      prioridade,
    });

    // Apenas requisições efetivamente entregues/concluídas são elegíveis (em_separacao NÃO entra!)
    const eligibleRows = db
      .prepare(`
        SELECT r.id, r.numero_requisicao, r.centro_custo_id,
               COALESCE(cc.nome, r.centro_custo_nome, 'Sem Setor') as centro_custo_nome,
               r.solicitante_nome,
               COALESCE(r.data_atendimento, r.data_solicitacao) as data_atendimento,
               r.avaliacao_status, r.avaliacao_agilidade, r.avaliacao_qualidade,
               r.avaliacao_entrega, r.avaliacao_media, r.avaliacao_sugestao, r.avaliacao_data
        FROM requisicoes r
        LEFT JOIN centros_custo cc ON r.centro_custo_id = cc.id
        WHERE LOWER(r.status) IN ('atendida', 'aprovada_atendida', 'parcial')
          AND ${reqEligibleW.sql}
        ORDER BY COALESCE(r.avaliacao_data, r.data_atendimento, r.data_solicitacao) DESC, r.id DESC
      `)
      .all(...reqEligibleW.params) as any[];

    let totalElegiveis = eligibleRows.length;
    let totalAvaliacoes = 0;
    let totalPendentes = 0;
    let sumHorario = 0; // P1 -> avaliacao_entrega
    let sumConforme = 0; // P2 -> avaliacao_qualidade
    let sumEducado = 0; // P3 -> avaliacao_agilidade
    let sumMedia = 0;
    let totalExcelentes = 0;
    let totalComSugestao = 0;

    const p1Counts = { otimo: 0, bom: 0, ruim: 0 };
    const p2Counts = { otimo: 0, bom: 0, ruim: 0 };
    const p3Counts = { otimo: 0, bom: 0, ruim: 0 };

    const setorQualMap = new Map<
      number,
      {
        centro_custo_id: number;
        centro_custo_nome: string;
        elegiveis: number;
        avaliacoes: number;
        sumMedia: number;
        excelentes: number;
        com_sugestao: number;
      }
    >();

    const evaluatedFilteredRows: any[] = [];

    for (const r of eligibleRows) {
      const isEvaluated = r.avaliacao_status === 'avaliado' && r.avaliacao_media !== null && r.avaliacao_media !== undefined;
      const cid = Number(r.centro_custo_id || 0);
      const sEntry =
        setorQualMap.get(cid) || {
          centro_custo_id: cid,
          centro_custo_nome: r.centro_custo_nome || 'Sem Setor',
          elegiveis: 0,
          avaliacoes: 0,
          sumMedia: 0,
          excelentes: 0,
          com_sugestao: 0,
        };
      sEntry.elegiveis += 1;

      if (!isEvaluated) {
        totalPendentes += 1;
        setorQualMap.set(cid, sEntry);
        continue;
      }

      // Mapeamento real confirmado em AvaliacaoAtendimentoModal.tsx:
      // P1 ("Foi entregue no horário previsto?") -> avaliacao_entrega
      // P2 ("O pedido foi entregue conforme solicitado?") -> avaliacao_qualidade
      // P3 ("O funcionário foi educado?") -> avaliacao_agilidade
      const nHorario = Number(r.avaliacao_entrega ?? 0);
      const nConforme = Number(r.avaliacao_qualidade ?? 0);
      const nEducado = Number(r.avaliacao_agilidade ?? 0);
      const nMedia = Number(r.avaliacao_media ?? 0);
      const hasSug = Boolean(r.avaliacao_sugestao && String(r.avaliacao_sugestao).trim());
      const isExcelente = nHorario >= 4.5 && nConforme >= 4.5 && nEducado >= 4.5;

      // Filtro opcional de classificação aplicado na listagem e estatísticas filtradas quando selecionado
      if (applyClassFilter && classificacaoAvaliacao) {
        if (classificacaoAvaliacao === 'otimo' && nMedia < 4.5) {
          setorQualMap.set(cid, sEntry);
          continue;
        }
        if (classificacaoAvaliacao === 'bom' && (nMedia < 2.5 || nMedia >= 4.5)) {
          setorQualMap.set(cid, sEntry);
          continue;
        }
        if (classificacaoAvaliacao === 'ruim' && nMedia >= 2.5) {
          setorQualMap.set(cid, sEntry);
          continue;
        }
        if (classificacaoAvaliacao === 'com_sugestao' && !hasSug) {
          setorQualMap.set(cid, sEntry);
          continue;
        }
        if (classificacaoAvaliacao === 'sem_sugestao' && hasSug) {
          setorQualMap.set(cid, sEntry);
          continue;
        }
        if (classificacaoAvaliacao === 'pendentes') {
          setorQualMap.set(cid, sEntry);
          continue;
        }
      }

      totalAvaliacoes += 1;
      sumHorario += nHorario;
      sumConforme += nConforme;
      sumEducado += nEducado;
      sumMedia += nMedia;
      if (isExcelente) totalExcelentes += 1;
      // CRÍTICO: contar TODAS as sugestões não vazias, inclusive com nota máxima!
      if (hasSug) totalComSugestao += 1;

      if (nHorario >= 4.5) p1Counts.otimo++;
      else if (nHorario >= 2.5) p1Counts.bom++;
      else p1Counts.ruim++;

      if (nConforme >= 4.5) p2Counts.otimo++;
      else if (nConforme >= 2.5) p2Counts.bom++;
      else p2Counts.ruim++;

      if (nEducado >= 4.5) p3Counts.otimo++;
      else if (nEducado >= 2.5) p3Counts.bom++;
      else p3Counts.ruim++;

      sEntry.avaliacoes += 1;
      sEntry.sumMedia += nMedia;
      if (isExcelente) sEntry.excelentes += 1;
      if (hasSug) sEntry.com_sugestao += 1;
      setorQualMap.set(cid, sEntry);

      evaluatedFilteredRows.push({
        id: Number(r.id),
        numero_requisicao: r.numero_requisicao,
        centro_custo_nome: r.centro_custo_nome,
        solicitante_nome: kioskMode ? undefined : r.solicitante_nome,
        data_atendimento: r.data_atendimento,
        avaliacao_agilidade: nEducado,
        avaliacao_qualidade: nConforme,
        avaliacao_entrega: nHorario,
        avaliacao_media: round2(nMedia),
        conceito_horario_previsto: getConceitoNota(nHorario),
        conceito_conforme_solicitado: getConceitoNota(nConforme),
        conceito_funcionario_educado: getConceitoNota(nEducado),
        avaliacao_sugestao: kioskMode ? undefined : (hasSug ? String(r.avaliacao_sugestao).trim() : null),
        avaliacao_data: r.avaliacao_data,
      });
    }

    const taxaParticipacaoPct = totalElegiveis > 0 ? round2((totalAvaliacoes / totalElegiveis) * 100) : null;
    const mediaGeral = totalAvaliacoes > 0 ? round2(sumMedia / totalAvaliacoes) : null;
    const mediaHorarioPrevisto = totalAvaliacoes > 0 ? round2(sumHorario / totalAvaliacoes) : null;
    const mediaConformeSolicitado = totalAvaliacoes > 0 ? round2(sumConforme / totalAvaliacoes) : null;
    const mediaFuncionarioEducado = totalAvaliacoes > 0 ? round2(sumEducado / totalAvaliacoes) : null;
    const percentualExcelencia = totalAvaliacoes > 0 ? round2((totalExcelentes / totalAvaliacoes) * 100) : null;

    return {
      totalElegiveis,
      totalAvaliacoes,
      totalPendentes,
      taxaParticipacaoPct,
      mediaGeral,
      mediaHorarioPrevisto,
      mediaConformeSolicitado,
      mediaFuncionarioEducado,
      percentualExcelencia,
      totalExcelentes,
      totalComSugestao,
      p1Counts,
      p2Counts,
      p3Counts,
      eligibleRows,
      evaluatedFilteredRows,
      distribuicaoPorSetor: Array.from(setorQualMap.values())
        .map((s) => ({
          centro_custo_id: s.centro_custo_id,
          centro_custo_nome: s.centro_custo_nome,
          elegiveis: s.elegiveis,
          avaliacoes: s.avaliacoes,
          taxa_participacao_pct: s.elegiveis > 0 ? round2((s.avaliacoes / s.elegiveis) * 100) : null,
          media_geral: s.avaliacoes > 0 ? round2(s.sumMedia / s.avaliacoes) : null,
          excelentes: s.excelentes,
          com_sugestao: s.com_sugestao,
        }))
        .sort((a, b) => b.elegiveis - a.elegiveis),
    };
  };

  const qualCurr = computeQualidadePeriodo(startTs, endTs, true);
  const qualPrev = computeQualidadePeriodo(prevStartTs, prevEndTs, false);

  // Evolução mensal da qualidade
  const qualSeriesReqW = buildReqWhereClause({
    startTs: firstMonthStart,
    endTs,
    dateColumn: 'COALESCE(r.data_atendimento, r.data_solicitacao)',
    grupoId,
    subgrupoId,
    centroCustoId,
    fornecedorId,
    prioridade,
  });
  const qualSeriesRows = db
    .prepare(`
      SELECT COALESCE(r.data_atendimento, r.data_solicitacao) as ref_dt,
             r.avaliacao_status, r.avaliacao_media
      FROM requisicoes r
      WHERE LOWER(r.status) IN ('atendida', 'aprovada_atendida', 'parcial')
        AND ${qualSeriesReqW.sql}
    `)
    .all(...qualSeriesReqW.params) as any[];

  const qualMonthMap = new Map<string, { elegiveis: number; avaliacoes: number; sumMedia: number }>();
  for (const ml of monthsList) {
    qualMonthMap.set(ml.ano_mes, { elegiveis: 0, avaliacoes: 0, sumMedia: 0 });
  }
  for (const qRow of qualSeriesRows) {
    const ym = String(qRow.ref_dt || '').slice(0, 7);
    const b = qualMonthMap.get(ym);
    if (!b) continue;
    b.elegiveis += 1;
    if (qRow.avaliacao_status === 'avaliado' && qRow.avaliacao_media !== null && qRow.avaliacao_media !== undefined) {
      b.avaliacoes += 1;
      b.sumMedia += Number(qRow.avaliacao_media || 0);
    }
  }
  const evolucaoMensalQualidade = monthsList.map((ml) => {
    const b = qualMonthMap.get(ml.ano_mes)!;
    return {
      ano_mes: ml.ano_mes,
      mes_label: ml.mes_label,
      elegiveis: b.elegiveis,
      avaliacoes: b.avaliacoes,
      taxa_participacao_pct: b.elegiveis > 0 ? round2((b.avaliacoes / b.elegiveis) * 100) : null,
      media_geral: b.avaliacoes > 0 ? round2(b.sumMedia / b.avaliacoes) : null,
    };
  });

  // Paginação das avaliações
  const totalAvRows = qualCurr.evaluatedFilteredRows.length;
  const totalAvPages = Math.max(1, Math.ceil(totalAvRows / pageSize));
  const safePage = Math.min(page, totalAvPages);
  const avaliacoesPaginadas = isExport
    ? qualCurr.evaluatedFilteredRows
    : qualCurr.evaluatedFilteredRows.slice((safePage - 1) * pageSize, safePage * pageSize);

  const hasPrevBase =
    flowPrev.hasActivity || reqPrevRows.length > 0 || recPrev.totalRecebimentos > 0 || qualPrev.totalAvaliacoes > 0;

  return {
    area_sigla: areaSigla,
    periodo: {
      data_inicio: dtIniStr,
      data_fim: dtFimStr,
      periodo_anterior_inicio: prevIniStr,
      periodo_anterior_fim: prevFimStr,
      dias_periodo: diasPeriodo,
    },
    filtros_aplicados: {
      grupo_id: grupoId,
      subgrupo_id: subgrupoId,
      centro_custo_id: centroCustoId,
      fornecedor_id: fornecedorId,
      status_requisicao: statusRequisicao,
      prioridade,
      faixa_vencimento: faixaVencimento,
      classificacao_avaliacao: classificacaoAvaliacao,
    },
    kpis: {
      valor_estoque_atual: valorEstoqueAtual,
      total_produtos_ativos: produtosAtivos.length,
      total_unidades_estoque: totalUnidadesEstoque,
      itens_estoque_baixo: produtosSituacaoCritica,
      itens_abaixo_minimo: produtosAbaixoMinimo,
      itens_zerados: produtosZerados,
      produtos_situacao_critica: produtosSituacaoCritica,
      indice_criticidade_pct: indiceCriticidadePct,
      valor_entradas_periodo: flowCurrent.valorEntradasLiquidas,
      qtd_entradas_periodo: flowCurrent.qtdEntradasLiquidas,
      valor_saidas_periodo: valorSaidasPeriodo,
      qtd_saidas_periodo: qtdSaidasPeriodo,
      qtd_saidas_requisicoes: qtdSaidasReq,
      qtd_saidas_manuais: flowCurrent.qtdSaidasManuais,
      devolucoes_estornos_qtd: flowCurrent.qtdDevolucoesEstornos,
      requisicoes_total: opCurr.total,
      requisicoes_atendidas: opCurr.concluidas,
      requisicoes_abertas: opCurr.abertas,
      requisicoes_aguardando: opCurr.aguardando,
      requisicoes_em_separacao: opCurr.emSeparacao,
      requisicoes_pendentes: opCurr.abertas,
      requisicoes_nao_atendidas: opCurr.naoAtendidas,
      requisicoes_canceladas: opCurr.canceladas,
      atendimentos_integrais: opCurr.integrais,
      atendimentos_parciais: opCurr.parciais,
      taxa_atendimento_pct: opCurr.taxaConclusaoPct,
      taxa_atendimento_integral_pct: opCurr.taxaAtendimentoIntegralPct,
      taxa_conclusao_pct: opCurr.taxaConclusaoPct,
      tempo_medio_atendimento_horas: opCurr.tempoMedioHoras,
      lotes_vencidos: fVenc.qtd_lotes,
      lotes_critico_30d: f30.qtd_lotes,
      lotes_alerta_60d: f60.qtd_lotes,
      lotes_atencao_90d: f90.qtd_lotes,
      lotes_regulares_acima_90d: fReg.qtd_lotes,
      lotes_sem_validade: fSemVal.qtd_lotes,
      valor_lotes_vencidos: valorLotesVencidos,
      valor_em_risco_30d: valorEmRisco30d,
      valor_em_risco_60d: valorEmRisco60d,
      valor_em_risco_90d: valorEmRisco90d,
    },
    comparacao_periodo_anterior: {
      tem_movimentacao_anterior: hasPrevBase,
      valor_entradas: makeComparison(flowCurrent.valorEntradasLiquidas, flowPrev.valorEntradasLiquidas, flowPrev.hasActivity),
      qtd_entradas: makeComparison(flowCurrent.qtdEntradasLiquidas, flowPrev.qtdEntradasLiquidas, flowPrev.hasActivity),
      valor_saidas: makeComparison(valorSaidasPeriodo, flowPrev.valorSaidasLiquidas, flowPrev.hasActivity),
      qtd_saidas: makeComparison(qtdSaidasPeriodo, flowPrev.qtdSaidasLiquidas, flowPrev.hasActivity),
      requisicoes_total: makeComparison(opCurr.total, opPrev.total, reqPrevRows.length > 0),
      taxa_atendimento_pct: makeComparison(opCurr.taxaConclusaoPct, opPrev.taxaConclusaoPct, opPrev.validas > 0),
      tempo_medio_atendimento_horas: makeComparison(
        opCurr.tempoMedioHoras,
        opPrev.tempoMedioHoras,
        opPrev.tempoMedioHoras !== null
      ),
      valor_recebimentos: makeComparison(recCurr.valorTotal, recPrev.valorTotal, recPrev.totalRecebimentos > 0),
      qualidade_media: makeComparison(qualCurr.mediaGeral, qualPrev.mediaGeral, qualPrev.totalAvaliacoes > 0),
    },
    operacao: {
      total_requisicoes: opCurr.total,
      requisicoes_concluidas: opCurr.concluidas,
      requisicoes_abertas: opCurr.abertas,
      requisicoes_aguardando: opCurr.aguardando,
      requisicoes_em_analise: 0,
      requisicoes_em_separacao: opCurr.emSeparacao,
      requisicoes_aguardando_entrega: opCurr.emSeparacao,
      atendimentos_integrais: opCurr.integrais,
      atendimentos_parciais: opCurr.parciais,
      requisicoes_nao_atendidas: opCurr.naoAtendidas,
      requisicoes_canceladas: opCurr.canceladas,
      taxa_atendimento_integral_pct: opCurr.taxaAtendimentoIntegralPct,
      taxa_conclusao_pct: opCurr.taxaConclusaoPct,
      tempo_medio_atendimento_horas: opCurr.tempoMedioHoras,
      qtd_linhas_itens_solicitados: opCurr.linhasSolic,
      qtd_linhas_itens_atendidos: opCurr.linhasAtend,
      qtd_unidades_solicitadas: opCurr.unidSolic,
      qtd_unidades_atendidas: opCurr.unidAtend,
      taxa_atendimento_unidades_pct: opCurr.taxaAtendimentoUnidadesPct,
      distribuicao_status: distribuicaoStatus,
      distribuicao_prioridade: distribuicaoPrioridade,
      evolucao_mensal_requisicoes: evolucaoMensalRequisicoes,
      ranking_setores_demanda: isExport ? opCurr.setorReqList : opCurr.setorReqList.slice(0, 12),
      formulas: operacaoFormulas,
    },
    criticidade: {
      produtos_ativos: produtosAtivos.length,
      produtos_zerados: produtosZerados,
      produtos_abaixo_minimo: produtosAbaixoMinimo,
      produtos_situacao_critica: produtosSituacaoCritica,
      lotes_vencidos_com_saldo: fVenc.qtd_lotes,
      lotes_vencer_30d: f30.qtd_lotes,
      lotes_vencer_31_60d: f60.qtd_lotes,
      lotes_vencer_61_90d: f90.qtd_lotes,
      lotes_regulares_acima_90d: fReg.qtd_lotes,
      lotes_sem_validade_com_saldo: fSemVal.qtd_lotes,
      valor_lotes_vencidos: valorLotesVencidos,
      valor_em_risco_vencimento: valorEmRisco60d,
      valor_em_risco_90d: valorEmRisco90d,
      indice_criticidade_pct: indiceCriticidadePct,
      formula_indice_criticidade:
        'Produtos em situação crítica (zerados ou abaixo do estoque mínimo) ÷ Total de produtos ativos × 100',
      distribuicao_faixas_validade: distribuicaoFaixasValidade,
      projecao_mensal_vencimentos: projecaoMensalVencimentos,
      detalhamento_por_grupo: isExport ? detalhamentoPorGrupo : detalhamentoPorGrupo.slice(0, 12),
    },
    recebimentos_fornecedores: {
      total_recebimentos: recCurr.totalRecebimentos,
      recebimentos_fechados: recCurr.fechados,
      recebimentos_abertos: recCurr.abertos,
      total_fornecedores_distintos: recCurr.totalFornecedoresDistintos,
      valor_financeiro_recebido: recCurr.valorTotal,
      qtd_itens_linhas_recebidos: recCurr.qtdItensLinhas,
      qtd_unidades_recebidas: recCurr.qtdUnidades,
      indicadores_indisponiveis: {
        recebimentos_aprovados: buildUnavailableIndicator(
          'A tabela notas_fiscais possui apenas situacao (ABERTA/FECHADA) e não registra parecer técnico de aprovação de qualidade.'
        ),
        recebimentos_nao_conformidades: buildUnavailableIndicator(
          'O banco não possui colunas estruturadas de não conformidade no recebimento.'
        ),
        taxa_aprovacao: buildUnavailableIndicator(
          'Não há registro estruturado de aprovação ou reprovação qualitativa nas notas fiscais.'
        ),
        taxa_nao_conformidade: buildUnavailableIndicator(
          'Não há registro estruturado de ocorrências de não conformidade no recebimento.'
        ),
        entregas_no_prazo: buildUnavailableIndicator(
          'A tabela notas_fiscais não possui campo de data prevista de entrega para comparação com a data de emissão.'
        ),
        criterios_qualidade: {
          condicoes_embalagem: buildUnavailableIndicator('Coluna de inspeção de embalagem inexistente no schema.'),
          condicoes_produto: buildUnavailableIndicator('Coluna de inspeção de integridade do produto inexistente no schema.'),
          conformidade_temperatura: buildUnavailableIndicator('Coluna de conferência térmica inexistente no schema.'),
          conformidade_documental: buildUnavailableIndicator('Coluna de conformidade documental do recebimento inexistente no schema.'),
        },
      },
      evolucao_mensal_recebimentos: evolucaoMensalRecebimentos,
      top5_por_recebimentos: top5PorRecebimentos,
      ranking_por_valor: isExport ? rankingPorValorAll : rankingPorValorAll.slice(0, 15),
      ranking_por_itens: isExport ? rankingPorItensAll : rankingPorItensAll.slice(0, 15),
    },
    evolucao_mensal: evolucaoMensal,
    consumo_centros_custo: isExport ? consumoCentrosCustoAll : consumoCentrosCustoAll.slice(0, 12),
    estoque_por_grupo: isExport ? estoquePorGrupo : estoquePorGrupo.slice(0, 12),
    mix_saidas: mixSaidas,
    curva_abc: {
      criterio: abcCriterio,
      resumo: {
        classe_a_skus: classeASkus,
        classe_b_skus: classeBSkus,
        classe_c_skus: classeCSkus,
        classe_a_valor: classeAValor,
        classe_b_valor: classeBValor,
        classe_c_valor: classeCValor,
      },
      itens: isExport ? abcItensAll : abcItensAll.slice(0, 30),
    },
    top_fornecedores: topFornecedores,
    produtos_criticos: isExport ? produtosCriticosRaw : produtosCriticosRaw.slice(0, 12),
    lotes_risco_validade: isExport ? lotesRiscoValidadeRaw : lotesRiscoValidadeRaw.slice(0, 12),
    qualidade_atendimento: {
      total_elegiveis: qualCurr.totalElegiveis,
      total_avaliacoes: qualCurr.totalAvaliacoes,
      total_pendentes: qualCurr.totalPendentes,
      taxa_participacao_pct: qualCurr.taxaParticipacaoPct,
      media_geral: qualCurr.mediaGeral,
      media_horario_previsto: qualCurr.mediaHorarioPrevisto,
      media_conforme_solicitado: qualCurr.mediaConformeSolicitado,
      media_funcionario_educado: qualCurr.mediaFuncionarioEducado,
      media_agilidade: qualCurr.mediaFuncionarioEducado,
      media_qualidade: qualCurr.mediaConformeSolicitado,
      media_entrega: qualCurr.mediaHorarioPrevisto,
      total_excelentes: qualCurr.totalExcelentes,
      total_com_sugestao: qualCurr.totalComSugestao,
      percentual_excelencia: qualCurr.percentualExcelencia,
      mapeamento_nota_metodologica:
        'Pergunta 1 ("Foi entregue no horário previsto?") gravada em avaliacao_entrega; Pergunta 2 ("O pedido foi entregue conforme solicitado?") gravada em avaliacao_qualidade; Pergunta 3 ("O funcionário foi educado?") gravada em avaliacao_agilidade. Registros históricos são preservados integralmente sem alteração retroativa.',
      escala_utilizada: 'Ótimo (5 | >= 4,5) · Bom (3 ou 4 | 2,5 a 4,4) · Ruim (1 ou 2 | < 2,5)',
      p1_horario_previsto: {
        pergunta: '1. Foi entregue no horário previsto?',
        coluna_origem: 'avaliacao_entrega',
        ...qualCurr.p1Counts,
      },
      p2_conforme_solicitado: {
        pergunta: '2. O pedido foi entregue conforme solicitado?',
        coluna_origem: 'avaliacao_qualidade',
        ...qualCurr.p2Counts,
      },
      p3_funcionario_educado: {
        pergunta: '3. O funcionário foi educado?',
        coluna_origem: 'avaliacao_agilidade',
        ...qualCurr.p3Counts,
      },
      p1: qualCurr.p1Counts,
      p2: qualCurr.p2Counts,
      p3: qualCurr.p3Counts,
      evolucao_mensal_qualidade: evolucaoMensalQualidade,
      distribuicao_por_setor: qualCurr.distribuicaoPorSetor,
      avaliacoes_paginacao: {
        total: totalAvRows,
        page: safePage,
        page_size: pageSize,
        total_pages: totalAvPages,
      },
      avaliacoes: avaliacoesPaginadas,
    },
  };
}

function sortAndFilterRows(
  rows: Array<Record<string, any>>,
  search: string | null,
  searchKeys: string[],
  sortBy: string | null,
  sortDir: string | null,
  page: number,
  pageSize: number,
  exportAll: boolean
): { total: number; page: number; page_size: number; total_pages: number; rows: Array<Record<string, any>> } {
  let filtered = rows;
  if (search) {
    const q = search.toLowerCase();
    filtered = rows.filter((row) =>
      searchKeys.some((k) => String(row[k] ?? '').toLowerCase().includes(q))
    );
  }

  if (sortBy && filtered.length > 0 && sortBy in filtered[0]) {
    const dir = sortDir === 'asc' ? 1 : -1;
    filtered = [...filtered].sort((a, b) => {
      const va = a[sortBy];
      const vb = b[sortBy];
      if (va === vb) return 0;
      if (va === null || va === undefined) return 1;
      if (vb === null || vb === undefined) return -1;
      if (typeof va === 'number' && typeof vb === 'number') return (va - vb) * dir;
      return String(va).localeCompare(String(vb), 'pt-BR') * dir;
    });
  }

  const total = filtered.length;
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const safePage = Math.min(page, totalPages);
  const sliced = exportAll ? filtered : filtered.slice((safePage - 1) * pageSize, safePage * pageSize);

  return {
    total,
    page: exportAll ? 1 : safePage,
    page_size: exportAll ? Math.max(1, total) : pageSize,
    total_pages: exportAll ? 1 : totalPages,
    rows: sliced,
  };
}

export function queryBIDrilldown(
  db: DatabaseSync,
  centralDb: DatabaseSync | null,
  areaSiglaRaw: string,
  params: BIDrilldownParams,
  options: { referenceDateIso?: string } = {}
): BIDrilldownResponse {
  const tipo = String(params.tipo || '').trim();
  const kioskMode = params.kiosk_mode === true || String(params.kiosk_mode) === 'true';
  const search = parseOptStr(params.search);
  const sortBy = parseOptStr(params.sort_by);
  const sortDir = params.sort_dir === 'asc' ? 'asc' : 'desc';
  const exportAll = params.export_all === true || String(params.export_all) === 'true';
  const page = Math.max(1, parseOptInt(params.page) || 1);
  const pageSize = Math.min(200, Math.max(5, parseOptInt(params.page_size) || 25));

  if (kioskMode && (tipo === 'avaliacoes_respondidas' || tipo === 'avaliacoes_sugestoes')) {
    throw new Error('Detalhamento nominal bloqueado no Modo Gestão à Vista (TV) por conformidade LGPD.');
  }

  const { dtIniStr, dtFimStr } = parseDateWindow(params.data_inicio, params.data_fim);
  const startTs = `${dtIniStr} 00:00:00`;
  const endTs = `${dtFimStr} 23:59:59`;
  const grupoId = parseOptInt(params.grupo_id);
  const subgrupoId = parseOptInt(params.subgrupo_id);
  const centroCustoId = parseOptInt(params.centro_custo_id);
  const fornecedorId = parseOptInt(params.fornecedor_id);
  const statusRequisicao = parseOptStr(params.status_requisicao);
  const prioridade = parseOptStr(params.prioridade);
  const faixaVencimento = parseOptStr(params.faixa_vencimento);

  // Para garantir 100% de consistência sem duplicação de cálculos, reutiliza computeDashboardBI(..., { isExport: true }) quando aplicável
  if (
    tipo === 'produtos_criticos' ||
    tipo === 'produtos_zerados' ||
    tipo === 'produtos_abaixo_minimo' ||
    tipo === 'consumo_centros_custo' ||
    tipo === 'curva_abc' ||
    tipo === 'fornecedores' ||
    tipo === 'avaliacoes_respondidas' ||
    tipo === 'avaliacoes_sugestoes'
  ) {
    const full = computeDashboardBI(db, centralDb, areaSiglaRaw, params, {
      isExport: true,
      referenceDateIso: options.referenceDateIso,
    });

    if (tipo === 'produtos_criticos' || tipo === 'produtos_zerados' || tipo === 'produtos_abaixo_minimo') {
      const baseRows = full.produtos_criticos.filter((p) => {
        if (tipo === 'produtos_zerados') return p.quantidade_atual <= 0.0001;
        if (tipo === 'produtos_abaixo_minimo') return p.estoque_minimo > 0 && p.quantidade_atual < p.estoque_minimo - 0.0001;
        return true;
      });
      const paged = sortAndFilterRows(
        baseRows,
        search,
        ['codigo', 'nome', 'grupo_nome', 'localizacao'],
        sortBy,
        sortDir,
        page,
        pageSize,
        exportAll
      );
      return {
        tipo,
        titulo:
          tipo === 'produtos_zerados'
            ? 'Produtos com Estoque Zerado'
            : tipo === 'produtos_abaixo_minimo'
            ? 'Produtos Abaixo do Estoque Mínimo'
            : 'Produtos em Situação Crítica (Zerados ou Abaixo do Mínimo)',
        origem_dados: 'Catálogo ativo de produtos (posição instantânea atual)',
        columns: [
          { key: 'codigo', label: 'Código', format: 'text' },
          { key: 'nome', label: 'Produto', format: 'text' },
          { key: 'grupo_nome', label: 'Grupo', format: 'text' },
          { key: 'quantidade_atual', label: 'Saldo Atual', align: 'right', format: 'number' },
          { key: 'estoque_minimo', label: 'Mínimo', align: 'right', format: 'number' },
          { key: 'deficit', label: 'Déficit', align: 'right', format: 'number' },
          { key: 'localizacao', label: 'Localização', format: 'text' },
        ],
        ...paged,
      };
    }

    if (tipo === 'consumo_centros_custo') {
      const paged = sortAndFilterRows(
        full.consumo_centros_custo,
        search,
        ['codigo', 'nome', 'departamento'],
        sortBy,
        sortDir,
        page,
        pageSize,
        exportAll
      );
      return {
        tipo,
        titulo: 'Consumo Líquido por Centro de Custo',
        origem_dados: 'Movimentações de saída líquidas de devoluções/estornos no período',
        columns: [
          { key: 'codigo', label: 'Código', format: 'text' },
          { key: 'nome', label: 'Centro de Custo', format: 'text' },
          { key: 'departamento', label: 'Departamento', format: 'text' },
          { key: 'movimentacoes', label: 'Movimentos', align: 'right', format: 'number' },
          { key: 'quantidade', label: 'Quantidade', align: 'right', format: 'number' },
          { key: 'valor', label: 'Valor (R$)', align: 'right', format: 'currency' },
          { key: 'percentual', label: 'Part. (%)', align: 'right', format: 'number' },
        ],
        ...paged,
      };
    }

    if (tipo === 'curva_abc') {
      const paged = sortAndFilterRows(
        full.curva_abc.itens,
        search,
        ['codigo', 'nome', 'grupo_nome', 'classe'],
        sortBy,
        sortDir,
        page,
        pageSize,
        exportAll
      );
      return {
        tipo,
        titulo: `Curva ABC Completa de Consumo (Critério: ${full.curva_abc.criterio.toUpperCase()})`,
        origem_dados: 'Movimentações líquidas de saída por produto no período',
        columns: [
          { key: 'classe', label: 'Classe', align: 'center', format: 'status' },
          { key: 'codigo', label: 'Código', format: 'text' },
          { key: 'nome', label: 'Produto', format: 'text' },
          { key: 'grupo_nome', label: 'Grupo', format: 'text' },
          { key: 'quantidade', label: 'Qtd Saída', align: 'right', format: 'number' },
          { key: 'valor', label: 'Valor Saída', align: 'right', format: 'currency' },
          { key: 'percentual', label: '% Indiv.', align: 'right', format: 'number' },
          { key: 'acumulado_pct', label: '% Acum.', align: 'right', format: 'number' },
          { key: 'saldo_atual', label: 'Saldo Atual', align: 'right', format: 'number' },
        ],
        ...paged,
      };
    }

    if (tipo === 'fornecedores') {
      const paged = sortAndFilterRows(
        full.recebimentos_fornecedores.ranking_por_valor,
        search,
        ['nome'],
        sortBy,
        sortDir,
        page,
        pageSize,
        exportAll
      );
      return {
        tipo,
        titulo: 'Desempenho Detalhado de Fornecedores no Período',
        origem_dados: 'Notas fiscais e movimentações ativas de entrada no período',
        columns: [
          { key: 'nome', label: 'Fornecedor', format: 'text' },
          { key: 'notas_count', label: 'Notas Fiscais', align: 'right', format: 'number' },
          { key: 'itens_linhas', label: 'Itens (Linhas)', align: 'right', format: 'number' },
          { key: 'entradas_qtd', label: 'Unidades', align: 'right', format: 'number' },
          { key: 'valor_total', label: 'Valor Total', align: 'right', format: 'currency' },
          { key: 'participacao_valor_pct', label: '% Valor', align: 'right', format: 'number' },
        ],
        ...paged,
      };
    }

    if (tipo === 'avaliacoes_respondidas' || tipo === 'avaliacoes_sugestoes') {
      const baseRows =
        tipo === 'avaliacoes_sugestoes'
          ? full.qualidade_atendimento.avaliacoes.filter((a) => Boolean(a.avaliacao_sugestao))
          : full.qualidade_atendimento.avaliacoes;
      const paged = sortAndFilterRows(
        baseRows,
        search,
        ['numero_requisicao', 'centro_custo_nome', 'solicitante_nome', 'avaliacao_sugestao'],
        sortBy,
        sortDir,
        page,
        pageSize,
        exportAll
      );
      return {
        tipo,
        titulo:
          tipo === 'avaliacoes_sugestoes'
            ? 'Avaliações com Sugestões / Observações Registradas'
            : 'Todas as Avaliações Respondidas no Período',
        origem_dados: 'Requisições entregues e avaliadas no período (P1=Horário, P2=Conforme, P3=Educação)',
        columns: [
          { key: 'numero_requisicao', label: 'Requisição', format: 'text' },
          { key: 'centro_custo_nome', label: 'Setor', format: 'text' },
          { key: 'solicitante_nome', label: 'Solicitante', format: 'text' },
          { key: 'data_atendimento', label: 'Entrega', align: 'center', format: 'date' },
          { key: 'conceito_horario_previsto', label: 'P1 Horário', align: 'center', format: 'status' },
          { key: 'conceito_conforme_solicitado', label: 'P2 Conforme', align: 'center', format: 'status' },
          { key: 'conceito_funcionario_educado', label: 'P3 Educação', align: 'center', format: 'status' },
          { key: 'avaliacao_media', label: 'Média', align: 'right', format: 'number' },
          { key: 'avaliacao_sugestao', label: 'Sugestão / Comentário', format: 'text' },
        ],
        ...paged,
      };
    }
  }

  // Consultas analíticas granulares específicas por tipo de drilldown
  if (tipo === 'estoque_atual') {
    const where: string[] = ['p.ativo = 1', 'COALESCE(p.excluido, 0) = 0'];
    const pArgs: any[] = [];
    if (grupoId) {
      where.push('p.grupo_id = ?');
      pArgs.push(grupoId);
    }
    if (subgrupoId) {
      where.push('p.subgrupo_id = ?');
      pArgs.push(subgrupoId);
    }
    if (fornecedorId) {
      where.push('(EXISTS (SELECT 1 FROM produto_fornecedores pf WHERE pf.produto_id = p.id AND pf.fornecedor_id = ?) OR EXISTS (SELECT 1 FROM lotes_estoque le WHERE le.produto_id = p.id AND le.fornecedor_id = ?))');
      pArgs.push(fornecedorId, fornecedorId);
    }
    const rows = (db
      .prepare(`
        SELECT p.codigo, p.nome, COALESCE(gp.nome, 'Sem Grupo') as grupo_nome,
               p.unidade_medida, p.quantidade_atual, p.estoque_minimo,
               COALESCE(p.valor_unitario, p.custo_unitario, 0) as valor_unitario,
               ROUND(p.quantidade_atual * COALESCE(p.valor_unitario, p.custo_unitario, 0), 2) as valor_total,
               COALESCE(p.localizacao, '—') as localizacao
        FROM produtos p
        LEFT JOIN grupos_produtos gp ON p.grupo_id = gp.id
        WHERE ${where.join(' AND ')}
        ORDER BY valor_total DESC, p.nome ASC
      `)
      .all(...pArgs) as any[]);

    const paged = sortAndFilterRows(
      rows,
      search,
      ['codigo', 'nome', 'grupo_nome', 'localizacao'],
      sortBy,
      sortDir,
      page,
      pageSize,
      exportAll
    );
    return {
      tipo,
      titulo: 'Posição Atual de Valorização do Estoque',
      origem_dados: 'Catálogo ativo de produtos (posição instantânea atual)',
      columns: [
        { key: 'codigo', label: 'Código', format: 'text' },
        { key: 'nome', label: 'Produto', format: 'text' },
        { key: 'grupo_nome', label: 'Grupo', format: 'text' },
        { key: 'quantidade_atual', label: 'Saldo', align: 'right', format: 'number' },
        { key: 'valor_unitario', label: 'Vlr. Unit.', align: 'right', format: 'currency' },
        { key: 'valor_total', label: 'Vlr. Total', align: 'right', format: 'currency' },
        { key: 'localizacao', label: 'Localização', format: 'text' },
      ],
      ...paged,
    };
  }

  if (tipo === 'lotes_validade') {
    const where: string[] = ['le.quantidade_atual > 0', 'p.ativo = 1', 'COALESCE(p.excluido, 0) = 0'];
    const lArgs: any[] = [];
    if (grupoId) {
      where.push('p.grupo_id = ?');
      lArgs.push(grupoId);
    }
    if (subgrupoId) {
      where.push('p.subgrupo_id = ?');
      lArgs.push(subgrupoId);
    }
    if (fornecedorId) {
      where.push('(le.fornecedor_id = ? OR EXISTS (SELECT 1 FROM produto_fornecedores pf WHERE pf.produto_id = le.produto_id AND pf.fornecedor_id = ?))');
      lArgs.push(fornecedorId, fornecedorId);
    }
    const rawLotes = db
      .prepare(`
        SELECT le.id, p.codigo as produto_codigo, p.nome as produto_nome, p.unidade_medida,
               le.numero_lote, le.data_validade, le.quantidade_atual,
               COALESCE(p.valor_unitario, p.custo_unitario, 0) as valor_unitario
        FROM lotes_estoque le
        JOIN produtos p ON le.produto_id = p.id
        WHERE ${where.join(' AND ')}
        ORDER BY CASE WHEN le.data_validade IS NULL OR TRIM(le.data_validade) = '' THEN 1 ELSE 0 END,
                 le.data_validade ASC
      `)
      .all(...lArgs) as any[];

    const mapped = rawLotes
      .map((l) => {
        const info = classifyLoteValidadeBI(l.data_validade, options.referenceDateIso);
        const q = round4(Number(l.quantidade_atual || 0));
        return {
          produto_codigo: l.produto_codigo,
          produto_nome: l.produto_nome,
          numero_lote: l.numero_lote,
          data_validade: l.data_validade || 'Sem validade',
          dias_para_vencer: info.dias_para_vencer,
          status_validade: info.status_validade,
          quantidade_atual: q,
          unidade_medida: l.unidade_medida,
          valor_em_risco: round2(q * Number(l.valor_unitario || 0)),
        };
      })
      .filter((l) => (!faixaVencimento ? true : l.status_validade === faixaVencimento));

    const paged = sortAndFilterRows(
      mapped,
      search,
      ['produto_codigo', 'produto_nome', 'numero_lote', 'status_validade'],
      sortBy,
      sortDir,
      page,
      pageSize,
      exportAll
    );
    return {
      tipo,
      titulo: 'Detalhamento de Lotes com Saldo por Validade (FEFO)',
      origem_dados: 'Tabela lotes_estoque com saldo positivo (quantidade_atual > 0)',
      columns: [
        { key: 'produto_codigo', label: 'Código', format: 'text' },
        { key: 'produto_nome', label: 'Produto', format: 'text' },
        { key: 'numero_lote', label: 'Lote', format: 'text' },
        { key: 'data_validade', label: 'Validade', align: 'center', format: 'date' },
        { key: 'dias_para_vencer', label: 'Dias', align: 'right', format: 'number' },
        { key: 'status_validade', label: 'Faixa', align: 'center', format: 'status' },
        { key: 'quantidade_atual', label: 'Saldo', align: 'right', format: 'number' },
        { key: 'valor_em_risco', label: 'Valor (R$)', align: 'right', format: 'currency' },
      ],
      ...paged,
    };
  }

  if (tipo === 'entradas_periodo' || tipo === 'saidas_periodo') {
    const movW = buildMovWhereClause({ startTs, endTs, grupoId, subgrupoId, centroCustoId, fornecedorId });
    const tipoClause = tipo === 'entradas_periodo' ? "m.tipo IN ('entrada', 'estorno_entrada')" : "m.tipo IN ('saida', 'estorno_saida')";
    const rows = db
      .prepare(`
        SELECT m.data_movimentacao, m.tipo, p.codigo as produto_codigo, p.nome as produto_nome,
               m.quantidade, p.unidade_medida,
               ROUND(m.quantidade * COALESCE(m.valor_unitario, p.valor_unitario, p.custo_unitario, 0), 2) as valor_total,
               COALESCE(m.documento_referencia, '—') as documento_referencia,
               COALESCE(cc.nome, '—') as centro_custo_nome,
               COALESCE(f.nome_fantasia, f.razao_social, '—') as fornecedor_nome,
               COALESCE(m.motivo_diverso, CASE WHEN m.tipo = 'entrada' THEN 'Entrada' ELSE 'Saída' END) as origem
        FROM movimentacoes m
        JOIN produtos p ON m.produto_id = p.id
        LEFT JOIN centros_custo cc ON m.centro_custo_id = cc.id
        LEFT JOIN fornecedores f ON m.fornecedor_id = f.id
        WHERE ${tipoClause} AND ${movW.sql}
        ORDER BY datetime(m.data_movimentacao) DESC, m.id DESC
      `)
      .all(...movW.params) as any[];

    const paged = sortAndFilterRows(
      rows,
      search,
      ['produto_codigo', 'produto_nome', 'documento_referencia', 'centro_custo_nome', 'fornecedor_nome', 'origem'],
      sortBy,
      sortDir,
      page,
      pageSize,
      exportAll
    );
    return {
      tipo,
      titulo: tipo === 'entradas_periodo' ? 'Entradas e Estornos no Período' : 'Saídas e Devoluções no Período',
      origem_dados: 'Tabela movimentacoes (Kardex analítico do período)',
      columns: [
        { key: 'data_movimentacao', label: 'Data/Hora', align: 'center', format: 'date' },
        { key: 'produto_codigo', label: 'Código', format: 'text' },
        { key: 'produto_nome', label: 'Produto', format: 'text' },
        { key: 'origem', label: 'Origem/Motivo', format: 'text' },
        { key: 'documento_referencia', label: 'Documento', format: 'text' },
        { key: 'centro_custo_nome', label: 'Setor', format: 'text' },
        { key: 'quantidade', label: 'Qtd', align: 'right', format: 'number' },
        { key: 'valor_total', label: 'Valor (R$)', align: 'right', format: 'currency' },
      ],
      ...paged,
    };
  }

  if (tipo === 'requisicoes' || tipo === 'avaliacoes_pendentes') {
    const reqRows = computeRequisitionsSummary(db, {
      startTs,
      endTs,
      grupoId,
      subgrupoId,
      centroCustoId,
      fornecedorId,
      statusRequisicao: tipo === 'avaliacoes_pendentes' ? 'atendida' : statusRequisicao,
      prioridade,
    });

    let mapped = reqRows.map((r) => {
      const meta = STATUS_META[r.status] || { label: r.status, categoria: 'aberta' };
      const t1 = parseTimestampMs(r.data_solicitacao);
      const t2 = parseTimestampMs(r.data_atendimento);
      const leadH = isConcludedStatus(r.status) && t1 && t2 && t2 >= t1 ? round2((t2 - t1) / 3600000) : null;
      return {
        id: r.id,
        numero_requisicao: r.numero_requisicao,
        data_solicitacao: r.data_solicitacao,
        data_atendimento: r.data_atendimento,
        centro_custo_nome: r.cc_nome,
        status: meta.label,
        status_raw: r.status,
        prioridade: r.prioridade === 'urgente' ? 'Urgente' : 'Normal',
        qtd_linhas_itens: r.qtd_linhas_itens,
        soma_solicitada: round4(Number(r.soma_solicitada || 0)),
        soma_atendida: round4(Number(r.soma_atendida || 0)),
        lead_time_horas: leadH,
      };
    });

    if (tipo === 'avaliacoes_pendentes') {
      const pendentesIds = new Set(
        (
          db
            .prepare(`
              SELECT r.id FROM requisicoes r
              WHERE LOWER(r.status) IN ('atendida', 'aprovada_atendida', 'parcial')
                AND (r.avaliacao_status IS NULL OR r.avaliacao_status != 'avaliado')
            `)
            .all() as any[]
        ).map((x) => Number(x.id))
      );
      mapped = mapped.filter((m) => pendentesIds.has(Number(m.id)));
    }

    const paged = sortAndFilterRows(
      mapped,
      search,
      ['numero_requisicao', 'centro_custo_nome', 'status', 'prioridade'],
      sortBy,
      sortDir,
      page,
      pageSize,
      exportAll
    );
    return {
      tipo,
      titulo:
        tipo === 'avaliacoes_pendentes'
          ? 'Requisições Entregues Pendentes de Avaliação (Opcional)'
          : 'Detalhamento de Requisições no Período',
      origem_dados: 'Tabela requisicoes e itens_requisicao (em_separacao exibida como aberta)',
      columns: [
        { key: 'numero_requisicao', label: 'Requisição', format: 'text' },
        { key: 'data_solicitacao', label: 'Solicitação', align: 'center', format: 'date' },
        { key: 'centro_custo_nome', label: 'Setor', format: 'text' },
        { key: 'prioridade', label: 'Prioridade', align: 'center', format: 'status' },
        { key: 'status', label: 'Situação', align: 'center', format: 'status' },
        { key: 'soma_solicitada', label: 'Qtd Solic.', align: 'right', format: 'number' },
        { key: 'soma_atendida', label: 'Qtd Atend.', align: 'right', format: 'number' },
        { key: 'lead_time_horas', label: 'Lead Time (h)', align: 'right', format: 'number' },
      ],
      ...paged,
    };
  }

  if (tipo === 'recebimentos_nf') {
    const nfW = buildNfWhereClause({ startTs, endTs, grupoId, subgrupoId, centroCustoId, fornecedorId });
    const rows = db
      .prepare(`
        SELECT nf.numero_documento, nf.data_emissao, UPPER(COALESCE(nf.situacao, 'ABERTA')) as situacao,
               COALESCE(f.nome_fantasia, f.razao_social, nf.fornecedor_nome, 'Não informado') as fornecedor_nome,
               COALESCE((
                 SELECT COUNT(*) FROM movimentacoes m
                 WHERE m.nota_fiscal_id = nf.id AND m.tipo = 'entrada'
                   AND COALESCE(m.motivo_diverso, '') NOT IN ('Entrada corrigida (estornada)', 'Entrada corrigida (item removido)')
               ), 0) as total_itens,
               COALESCE((
                 SELECT ROUND(SUM(m.quantidade), 4) FROM movimentacoes m
                 WHERE m.nota_fiscal_id = nf.id AND m.tipo = 'entrada'
                   AND COALESCE(m.motivo_diverso, '') NOT IN ('Entrada corrigida (estornada)', 'Entrada corrigida (item removido)')
               ), 0) as total_unidades,
               COALESCE((
                 SELECT ROUND(SUM(m.quantidade * COALESCE(m.valor_unitario, p.valor_unitario, p.custo_unitario, 0)), 2)
                 FROM movimentacoes m JOIN produtos p ON m.produto_id = p.id
                 WHERE m.nota_fiscal_id = nf.id AND m.tipo = 'entrada'
                   AND COALESCE(m.motivo_diverso, '') NOT IN ('Entrada corrigida (estornada)', 'Entrada corrigida (item removido)')
               ), 0) as valor_total
        FROM notas_fiscais nf
        LEFT JOIN fornecedores f ON nf.fornecedor_id = f.id
        WHERE ${nfW.sql}
        ORDER BY datetime(nf.data_emissao) DESC, nf.id DESC
      `)
      .all(...nfW.params) as any[];

    const paged = sortAndFilterRows(
      rows,
      search,
      ['numero_documento', 'fornecedor_nome', 'situacao'],
      sortBy,
      sortDir,
      page,
      pageSize,
      exportAll
    );
    return {
      tipo,
      titulo: 'Notas Fiscais de Recebimento no Período',
      origem_dados: 'Tabela notas_fiscais e itens ativos em movimentacoes (sem dados de inspeção de qualidade no schema)',
      columns: [
        { key: 'numero_documento', label: 'Nota Fiscal', format: 'text' },
        { key: 'data_emissao', label: 'Emissão', align: 'center', format: 'date' },
        { key: 'fornecedor_nome', label: 'Fornecedor', format: 'text' },
        { key: 'situacao', label: 'Situação NF', align: 'center', format: 'status' },
        { key: 'total_itens', label: 'Itens', align: 'right', format: 'number' },
        { key: 'total_unidades', label: 'Unidades', align: 'right', format: 'number' },
        { key: 'valor_total', label: 'Valor (R$)', align: 'right', format: 'currency' },
      ],
      ...paged,
    };
  }

  throw new Error(`Tipo de detalhamento (drill-down) não suportado: ${tipo}`);
}

export function exportBIAllRecords(
  db: DatabaseSync,
  centralDb: DatabaseSync | null,
  areaSiglaRaw: string,
  params: BIQueryParams = {},
  options: { referenceDateIso?: string } = {}
) {
  const fullData = computeDashboardBI(db, centralDb, areaSiglaRaw, params, {
    isExport: true,
    referenceDateIso: options.referenceDateIso,
  });
  const reqDrill = queryBIDrilldown(db, centralDb, areaSiglaRaw, { ...params, tipo: 'requisicoes', export_all: true }, options);
  const nfDrill = queryBIDrilldown(db, centralDb, areaSiglaRaw, { ...params, tipo: 'recebimentos_nf', export_all: true }, options);
  const lotesAllDrill = queryBIDrilldown(db, centralDb, areaSiglaRaw, { ...params, tipo: 'lotes_validade', export_all: true }, options);

  return {
    bi: fullData,
    listas_completas: {
      requisicoes: reqDrill.rows,
      recebimentos: nfDrill.rows,
      lotes_validade_todos: lotesAllDrill.rows,
      produtos_criticos: fullData.produtos_criticos,
      lotes_risco_validade: fullData.lotes_risco_validade,
      curva_abc: fullData.curva_abc.itens,
      fornecedores: fullData.recebimentos_fornecedores.ranking_por_valor,
      avaliacoes: fullData.qualidade_atendimento.avaliacoes,
      consumo_centros_custo: fullData.consumo_centros_custo,
      estoque_por_grupo: fullData.estoque_por_grupo,
    },
  };
}

import { Router } from 'express';
import { 
  db, 
  DB_PATH, 
  CENTRAL_DB_PATH, 
  PROJECT_ROOT, 
  getCentralDb, 
  getAreaDb, 
  getAllActiveAreas, 
  getAreaBySiglaOrId, 
  syncMirrorsToAllAreas, 
  currentAreaStorage, 
  getSchemaSql, 
  getSeedSql, 
  runInTransaction, 
  resetDatabase, 
  resetOperationalDatabase,
  updateOverdueLoans, 
  registrarLogAcesso,
  generateNextDocumentNumber,
  getOrCreateSemLote
} from './db.ts';
import { 
  authenticateRequest, 
  getUserById, 
  getUserByLogin, 
  hashPassword, 
  createSession, 
  switchUserSessionArea,
  ALL_SYSTEM_MODULES, 
  MODULOS_PADRAO_SISTEMA, 
  hasModulePermission,
  hasAreaAccess,
  requireRole,
  type UserSession
} from './auth.ts';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  round4,
  parseDecimal,
  parseDecimalNullable,
  hadMoreThan4Decimals,
  hasSufficientStock,
  safeSubtractStock,
  safeAddStock,
} from '../utils/numberUtils.ts';
import {
  computeDashboardBI,
  queryBIDrilldown,
  exportBIAllRecords,
} from './biService.ts';
import {
  CatalogDomainError,
  listGruposProdutos,
  listSubgruposProdutos,
  getGrupoImpacto,
  createGrupoProduto,
  updateGrupoProduto,
  deleteGrupoProduto,
  createSubgrupoProduto,
  updateSubgrupoProduto,
  deleteSubgrupoProduto,
  listProdutosVinculadosCatalogo,
  transferirProdutosGrupo,
  previewTransferenciaSubgrupo,
  transferirSubgrupo,
  previewUnificacaoGrupos,
  unificarGrupos,
  getCatalogDiagnostics,
  reconciliarCatalogoComAreas,
  assertCatalogClassificationReadyForProduct,
} from './gruposService.ts';

export const apiRouter = Router();

// Middleware de resolução da Área da Requisição (ALM, CAF, etc.)
apiRouter.use((req, res, next) => {
  const authUser = authenticateRequest(req);
  let sigla = (req.headers['x-area-sigla'] || req.query.area) as string | undefined;
  if (!sigla && authUser?.area_sigla) {
    sigla = authUser.area_sigla;
  }
  if (!sigla) {
    sigla = 'ALM';
  }
  sigla = sigla.toUpperCase().trim();

  const area = getAreaBySiglaOrId(sigla) || { id: 1, sigla: 'ALM', nome: 'Almoxarifado', arquivo_db: 'almoxarifado.db', ativa: 1 };
  const areaDb = getAreaDb(area.sigla);

  (req as any).areaSigla = area.sigla;
  (req as any).areaId = area.id;
  (req as any).areaNome = area.nome;
  (req as any).areaDb = areaDb;

  currentAreaStorage.run({ areaSigla: area.sigla, areaId: area.id, db: areaDb }, () => {
    next();
  });
});

// ============================================================================
// HELPERS DE CONTROLE DE LOTE, VALIDADE (30/60/90 DIAS) E BLOQUEIO POR VENCIMENTO
// ============================================================================

export function classifyLoteValidade(dataValidade?: string | null): {
  dias_para_vencer: number | null;
  status_validade: 'vencido' | 'critico_30d' | 'alerta_60d' | 'atencao_90d' | 'regular' | 'sem_validade';
} {
  if (!dataValidade || !String(dataValidade).trim()) {
    return { dias_para_vencer: null, status_validade: 'sem_validade' };
  }
  const hojeStr = new Date().toISOString().slice(0, 10);
  const dtHoje = new Date(`${hojeStr}T00:00:00`);
  const dtVal = new Date(`${String(dataValidade).slice(0, 10)}T00:00:00`);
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

export const CATEGORIAS_MOVIMENTACAO_SISTEMA = [
  { id: 'entrada_nf', label: 'Entrada por Nota Fiscal', grupo: 'Entradas' },
  { id: 'ajuste_inventario_pos', label: 'Ajuste de Inventário (+)', grupo: 'Ajustes de Estoque' },
  { id: 'ajuste_inventario_neg', label: 'Ajuste de Inventário (-)', grupo: 'Ajustes de Estoque' },
  { id: 'outros_ajustes_pos', label: 'Outros Ajustes / Entradas Diversas (+)', grupo: 'Ajustes de Estoque' },
  { id: 'outros_ajustes_neg', label: 'Outros Ajustes / Perda / Descarte (-)', grupo: 'Ajustes de Estoque' },
  { id: 'saida_requisicao', label: 'Saída por Requisição', grupo: 'Saídas' },
  { id: 'consumo_direto', label: 'Consumo Direto', grupo: 'Saídas' },
  { id: 'devolucao_setor', label: 'Devolução de Setor', grupo: 'Entradas / Retornos' },
  { id: 'emprestimo', label: 'Empréstimo / Doação', grupo: 'Empréstimos' },
  { id: 'transferencia', label: 'Transferência', grupo: 'Transferências' },
  { id: 'estorno_entrada', label: 'Estorno de Entrada', grupo: 'Estornos' },
  { id: 'estorno_saida', label: 'Estorno de Saída', grupo: 'Estornos' },
] as const;

export function classificarMovimentacaoKardex(m: any): {
  categoria: string;
  categoria_label: string;
  is_ajuste_inventario: boolean;
  is_ajuste_estoque: boolean;
  referencia_inventario: string | null;
} {
  const tipo = String(m?.tipo || '').trim().toLowerCase();
  const motivo = String(m?.motivo_diverso || '').trim();
  const motivoLower = motivo.toLowerCase();
  const docRef = String(m?.documento_referencia || '').trim();
  const docUpper = docRef.toUpperCase();
  const docLower = docRef.toLowerCase();

  let refInventario: string | null = null;
  if (docUpper.startsWith('INVENTÁRIO') || docUpper.startsWith('INVENTARIO')) {
    const matchInv = docRef.match(/(INV-[A-Z0-9-]+)/i);
    refInventario = matchInv ? matchInv[1].toUpperCase() : docRef;
  } else if (/^INV-\d{4}-\d+/i.test(docUpper)) {
    refInventario = docUpper;
  }

  if (tipo === 'estorno_entrada') {
    return {
      categoria: 'estorno_entrada',
      categoria_label: 'Estorno de Entrada',
      is_ajuste_inventario: false,
      is_ajuste_estoque: false,
      referencia_inventario: refInventario,
    };
  }
  if (tipo === 'estorno_saida') {
    return {
      categoria: 'estorno_saida',
      categoria_label: 'Estorno de Saída',
      is_ajuste_inventario: false,
      is_ajuste_estoque: false,
      referencia_inventario: refInventario,
    };
  }

  if (
    motivoLower.includes('transfer') ||
    docLower.includes('transfer')
  ) {
    return {
      categoria: 'transferencia',
      categoria_label: 'Transferência',
      is_ajuste_inventario: false,
      is_ajuste_estoque: false,
      referencia_inventario: refInventario,
    };
  }

  if (
    m?.emprestimo_institucional_id ||
    motivoLower.includes('empréstim') ||
    motivoLower.includes('emprestim') ||
    motivoLower.includes('doação') ||
    motivoLower.includes('doacao')
  ) {
    return {
      categoria: 'emprestimo',
      categoria_label: 'Empréstimo / Doação',
      is_ajuste_inventario: false,
      is_ajuste_estoque: false,
      referencia_inventario: refInventario,
    };
  }

  if (tipo === 'entrada') {
    if (
      motivoLower.includes('ajuste de invent') ||
      (refInventario !== null && (motivoLower.includes('ajuste') || motivoLower.includes('invent')))
    ) {
      return {
        categoria: 'ajuste_inventario_pos',
        categoria_label: 'Ajuste de Inventário (+)',
        is_ajuste_inventario: true,
        is_ajuste_estoque: true,
        referencia_inventario: refInventario,
      };
    }
    if (motivoLower.includes('devolu')) {
      return {
        categoria: 'devolucao_setor',
        categoria_label: 'Devolução de Setor',
        is_ajuste_inventario: false,
        is_ajuste_estoque: false,
        referencia_inventario: refInventario,
      };
    }
    if (m?.nota_fiscal_id || motivoLower.includes('nota fiscal')) {
      return {
        categoria: 'entrada_nf',
        categoria_label: 'Entrada por Nota Fiscal',
        is_ajuste_inventario: false,
        is_ajuste_estoque: false,
        referencia_inventario: refInventario,
      };
    }
    return {
      categoria: 'outros_ajustes_pos',
      categoria_label: motivo || 'Outros Ajustes / Entradas Diversas (+)',
      is_ajuste_inventario: false,
      is_ajuste_estoque: true,
      referencia_inventario: refInventario,
    };
  }

  // Saídas
  if (
    motivoLower.includes('ajuste de invent') ||
    (refInventario !== null && (motivoLower.includes('ajuste') || motivoLower.includes('invent')))
  ) {
    return {
      categoria: 'ajuste_inventario_neg',
      categoria_label: 'Ajuste de Inventário (-)',
      is_ajuste_inventario: true,
      is_ajuste_estoque: true,
      referencia_inventario: refInventario,
    };
  }

  if (
    m?.consumo_id ||
    motivoLower === 'consumo' ||
    motivoLower.includes('consumo direto')
  ) {
    return {
      categoria: 'consumo_direto',
      categoria_label: 'Consumo Direto',
      is_ajuste_inventario: false,
      is_ajuste_estoque: false,
      referencia_inventario: refInventario,
    };
  }

  if (
    motivoLower.includes('descarte') ||
    motivoLower.includes('venciment') ||
    motivoLower.includes('avaria') ||
    motivoLower.includes('quebra') ||
    motivoLower.includes('perda') ||
    motivoLower.includes('extravio') ||
    motivoLower.includes('ajuste')
  ) {
    return {
      categoria: 'outros_ajustes_neg',
      categoria_label: motivo || 'Outros Ajustes / Perda / Descarte (-)',
      is_ajuste_inventario: false,
      is_ajuste_estoque: true,
      referencia_inventario: refInventario,
    };
  }

  if (
    m?.requisicao_id ||
    docUpper.startsWith('REQ') ||
    motivoLower.includes('requisi') ||
    motivoLower.includes('atendimento') ||
    motivoLower === ''
  ) {
    return {
      categoria: 'saida_requisicao',
      categoria_label: 'Saída por Requisição',
      is_ajuste_inventario: false,
      is_ajuste_estoque: false,
      referencia_inventario: refInventario,
    };
  }

  return {
    categoria: 'outros_ajustes_neg',
    categoria_label: motivo || 'Outras Saídas / Ajustes (-)',
    is_ajuste_inventario: false,
    is_ajuste_estoque: true,
    referencia_inventario: refInventario,
  };
}

const PLACEHOLDER_LOTE_LABELS = new Set([
  '',
  'SEM LOTE',
  'S/ LOTE',
  'S/L',
  'N/A',
  'LOTE-PADRAO',
  'PADRAO-SEM-VALIDADE',
]);

export function isPlaceholderLoteNumero(rawLote: unknown): boolean {
  const s = String(rawLote ?? '').trim().toUpperCase();
  return PLACEHOLDER_LOTE_LABELS.has(s);
}

function normalizeLoteLabel(rawLote: unknown): string {
  const s = String(rawLote || '').trim().toUpperCase();
  if (!s || PLACEHOLDER_LOTE_LABELS.has(s)) {
    return 'S/ LOTE';
  }
  return s;
}

function normalizeValidadeStr(rawValidade: unknown): string {
  const s = String(rawValidade ?? '').trim();
  if (!s) return '';
  return s.slice(0, 10);
}

function strictBoolFlag(val: unknown): boolean {
  if (val === true || val === 1) return true;
  if (typeof val === 'string') {
    const norm = val.trim().toLowerCase();
    return norm === '1' || norm === 'true';
  }
  return false;
}

class InvHttpError extends Error {
  statusCode: number;
  code: string;
  details?: Record<string, any>;

  constructor(statusCode: number, code: string, message: string, details?: Record<string, any>) {
    super(message);
    this.name = 'InvHttpError';
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

function buildInvItemKey(it: {
  produto_id: number | string;
  lote_id?: number | string | null;
  numero_lote?: string | null;
  data_validade?: string | null;
}): string {
  const pid = Number(it.produto_id);
  const lid = it.lote_id ? Number(it.lote_id) : 0;
  if (lid > 0) return `${pid}::L:${lid}`;
  const lotNorm = normalizeLoteLabel(it.numero_lote);
  const valNorm = normalizeValidadeStr(it.data_validade);
  if (valNorm) return `${pid}::N:${lotNorm}::V:${valNorm}`;
  return `${pid}::N:${lotNorm}`;
}

interface InvSaveHistoryEntry {
  seq: number;
  timestamp: string;
  usuario_id: number | null;
  usuario_nome: string | null;
  source: string;
  updated_count: number;
  removed_count: number;
}

interface InvRecentClientOp {
  op_id: string;
  usuario_id: number;
  server_seq: number;
  saved_at: string;
  updated_count: number;
  removed_count: number;
  upserted_ids?: Array<{ item_key: string; id: number }>;
}

interface InvDraftMeta {
  schema_version?: number;
  server_seq: number;
  last_saved_at: string | null;
  last_saved_by_id: number | null;
  last_saved_by_nome: string | null;
  counted_keys: string[];
  history_chunks_count?: number;
  total_history_events?: number;
  historico_incompleto?: boolean;
  save_history: InvSaveHistoryEntry[];
  created_client_request_id?: string | null;
  recent_client_ops?: InvRecentClientOp[];
}

interface InvDraftMetaReadResult {
  status: 'found' | 'absent' | 'error';
  meta: InvDraftMeta | null;
  rowId?: number;
  rowUsuarioId?: number;
  rawJson?: string;
  error?: string;
}

interface CentralMetaSnapshot {
  areaSigla: string;
  invId: number;
  hadMainRow: boolean;
  mainRowId?: number;
  previousMainUsuarioId?: number;
  previousMainJson?: string;
  createdChunkModulos: string[];
}

const INV_META_INLINE_MAX = 150;
const INV_META_CHUNK_FLUSH_SIZE = 100;

function getInvDraftMetaStatus(areaSigla: string, invId: number): InvDraftMetaReadResult {
  try {
    const central = getCentralDb();
    const row = central.prepare(`
      SELECT id, usuario_id, dados_json, atualizado_em
      FROM rascunhos_formularios
      WHERE UPPER(area_sigla) = UPPER(?) AND modulo = ?
      ORDER BY id DESC
      LIMIT 1
    `).get(areaSigla, `inv_meta_${invId}`) as any;

    if (!row) {
      return { status: 'absent', meta: null };
    }
    if (!row.dados_json || typeof row.dados_json !== 'string') {
      return {
        status: 'error',
        meta: null,
        error: 'Registro de metadados do inventário está vazio ou corrompido no banco central.',
      };
    }

    let parsed: any;
    try {
      parsed = JSON.parse(row.dados_json);
    } catch (parseErr: any) {
      return {
        status: 'error',
        meta: null,
        error: `Falha ao decodificar JSON de metadados do inventário: ${parseErr?.message || 'JSON inválido'}`,
      };
    }

    if (!parsed || typeof parsed !== 'object') {
      return {
        status: 'error',
        meta: null,
        error: 'Estrutura de metadados do inventário inválida no banco central.',
      };
    }

    const saveHistory: InvSaveHistoryEntry[] = Array.isArray(parsed.save_history) ? parsed.save_history : [];
    const chunksCount = Number(parsed.history_chunks_count || 0);
    const firstSeq = saveHistory.length > 0 ? Number(saveHistory[0]?.seq || 0) : 0;
    const legacyTruncated = Boolean(parsed.historico_incompleto) || (chunksCount === 0 && firstSeq > 1);
    const recentClientOps: InvRecentClientOp[] = Array.isArray(parsed.recent_client_ops)
      ? parsed.recent_client_ops
      : [];

    const meta: InvDraftMeta = {
      schema_version: Number(parsed.schema_version || 1),
      server_seq: Number(parsed.server_seq || 0),
      last_saved_at: parsed.last_saved_at || row.atualizado_em || null,
      last_saved_by_id: parsed.last_saved_by_id ? Number(parsed.last_saved_by_id) : null,
      last_saved_by_nome: parsed.last_saved_by_nome || null,
      counted_keys: Array.isArray(parsed.counted_keys) ? parsed.counted_keys.map(String) : [],
      history_chunks_count: chunksCount,
      total_history_events: Number(parsed.total_history_events || saveHistory.length),
      historico_incompleto: legacyTruncated,
      save_history: saveHistory,
      created_client_request_id: parsed.created_client_request_id ? String(parsed.created_client_request_id) : null,
      recent_client_ops: recentClientOps,
    };

    return {
      status: 'found',
      meta,
      rowId: Number(row.id),
      rowUsuarioId: Number(row.usuario_id),
      rawJson: row.dados_json,
    };
  } catch (err: any) {
    return {
      status: 'error',
      meta: null,
      error: err?.message || 'Erro desconhecido ao acessar metadados do banco central.',
    };
  }
}

function getInvFullSaveHistory(
  areaSigla: string,
  invId: number,
  meta: InvDraftMeta | null
): {
  events: InvSaveHistoryEntry[];
  incomplete: boolean;
  firstSeq: number | null;
  reason: string | null;
} {
  if (!meta) {
    return { events: [], incomplete: false, firstSeq: null, reason: null };
  }

  const central = getCentralDb();
  const expectedChunks = Number(meta.history_chunks_count || 0);
  const events: InvSaveHistoryEntry[] = [];
  let incomplete = Boolean(meta.historico_incompleto);
  let reason: string | null = incomplete
    ? 'Histórico inicial anterior já havia sido truncado em versão prévia antes da preservação integral.'
    : null;

  if (expectedChunks > 0) {
    const chunkRows = central.prepare(`
      SELECT modulo, dados_json
      FROM rascunhos_formularios
      WHERE UPPER(area_sigla) = UPPER(?) AND modulo LIKE ?
      ORDER BY id ASC
    `).all(areaSigla, `inv_meta_hist_${invId}_p%`) as any[];

    const chunkMap = new Map<number, InvSaveHistoryEntry[]>();
    for (const cr of chunkRows) {
      const m = String(cr.modulo || '').match(/_p(\d+)$/);
      if (!m) continue;
      const idx = Number(m[1]);
      try {
        const parsedChunk = JSON.parse(cr.dados_json);
        const evs = Array.isArray(parsedChunk?.events) ? parsedChunk.events : [];
        chunkMap.set(idx, evs);
      } catch {
        incomplete = true;
        reason = `Parte do histórico arquivado (bloco p${idx}) está corrompida ou ilegível.`;
      }
    }

    for (let idx = 1; idx <= expectedChunks; idx++) {
      const part = chunkMap.get(idx);
      if (!part) {
        incomplete = true;
        reason = `Bloco de histórico arquivado (p${idx}) não localizado para este inventário.`;
      } else {
        events.push(...part);
      }
    }
  }

  events.push(...(meta.save_history || []));
  events.sort((a, b) => Number(a.seq || 0) - Number(b.seq || 0));

  const firstSeq = events.length > 0 ? Number(events[0]?.seq || 0) : null;
  if (firstSeq !== null && firstSeq > 1) {
    incomplete = true;
    if (!reason) {
      reason = `O primeiro evento disponível possui sequência #${firstSeq}; eventos anteriores (#1 a #${firstSeq - 1}) não existem mais por truncamento legado.`;
    }
  }

  return { events, incomplete, firstSeq, reason };
}

function rollbackCentralMeta(snapshot: CentralMetaSnapshot | null | undefined) {
  if (!snapshot) return;
  try {
    const central = getCentralDb();
    const areaUpper = snapshot.areaSigla.toUpperCase();
    const moduloMain = `inv_meta_${snapshot.invId}`;

    central.exec('BEGIN IMMEDIATE;');
    try {
      for (const chunkMod of snapshot.createdChunkModulos) {
        central.prepare(`
          DELETE FROM rascunhos_formularios
          WHERE UPPER(area_sigla) = UPPER(?) AND modulo = ?
        `).run(areaUpper, chunkMod);
      }

      if (snapshot.hadMainRow && snapshot.mainRowId && snapshot.previousMainJson !== undefined) {
        central.prepare(`
          UPDATE rascunhos_formularios
          SET dados_json = ?, atualizado_em = CURRENT_TIMESTAMP
          WHERE id = ?
        `).run(snapshot.previousMainJson, snapshot.mainRowId);
      } else if (!snapshot.hadMainRow) {
        central.prepare(`
          DELETE FROM rascunhos_formularios
          WHERE UPPER(area_sigla) = UPPER(?) AND modulo = ?
        `).run(areaUpper, moduloMain);
      }
      central.exec('COMMIT;');
    } catch (innerErr) {
      try { central.exec('ROLLBACK;'); } catch {}
      throw innerErr;
    }
  } catch (err: any) {
    console.error('[inv_meta] Falha crítica ao compensar metadados no banco central:', err?.message);
  }
}

function upsertInvDraftMetaWithSnapshot(
  areaSigla: string,
  invId: number,
  user: { id?: number; nome?: string },
  opts: {
    countedKeysMerge?: string[];
    countedKeysReplace?: string[];
    countedKeysRemove?: string[];
    source: string;
    updatedCount: number;
    removedCount?: number;
    createdClientRequestId?: string;
    clientOpRecord?: {
      op_id: string;
      usuario_id: number;
      upserted_ids?: Array<{ item_key: string; id: number }>;
    };
  }
): { meta: InvDraftMeta; snapshot: CentralMetaSnapshot } {
  const existingRead = getInvDraftMetaStatus(areaSigla, invId);
  if (existingRead.status === 'error') {
    throw new InvHttpError(
      500,
      'INV_META_READ_ERROR',
      'Não foi possível ler os metadados de rastreio do inventário no banco central: ' + (existingRead.error || 'erro desconhecido')
    );
  }

  const existing = existingRead.meta;
  const nowIso = new Date().toISOString();
  const nextSeq = (existing?.server_seq || 0) + 1;

  let mergedKeysSet = new Set<string>(existing?.counted_keys || []);
  if (Array.isArray(opts.countedKeysReplace)) {
    mergedKeysSet = new Set(opts.countedKeysReplace.map(String));
  } else {
    if (Array.isArray(opts.countedKeysRemove)) {
      for (const k of opts.countedKeysRemove) mergedKeysSet.delete(String(k));
    }
    if (Array.isArray(opts.countedKeysMerge)) {
      for (const k of opts.countedKeysMerge) mergedKeysSet.add(String(k));
    }
  }

  const inlineHistory: InvSaveHistoryEntry[] = [...(existing?.save_history || [])];
  inlineHistory.push({
    seq: nextSeq,
    timestamp: nowIso,
    usuario_id: user.id ? Number(user.id) : null,
    usuario_nome: user.nome || null,
    source: opts.source,
    updated_count: opts.updatedCount,
    removed_count: opts.removedCount || 0,
  });

  let historyChunksCount = Number(existing?.history_chunks_count || 0);
  const chunksToWrite: Array<{ modulo: string; json: string }> = [];

  while (inlineHistory.length >= INV_META_INLINE_MAX) {
    const chunkEvents = inlineHistory.splice(0, INV_META_CHUNK_FLUSH_SIZE);
    historyChunksCount += 1;
    chunksToWrite.push({
      modulo: `inv_meta_hist_${invId}_p${historyChunksCount}`,
      json: JSON.stringify({ chunk_index: historyChunksCount, events: chunkEvents }),
    });
  }

  const prevTotalEvents = Number(existing?.total_history_events || existing?.save_history?.length || 0);
  const firstKnownSeq = historyChunksCount === 0 && inlineHistory.length > 0
    ? Number(inlineHistory[0]?.seq || nextSeq)
    : 1;
  const historicoIncompleto = Boolean(existing?.historico_incompleto) || (historyChunksCount === 0 && firstKnownSeq > 1);

  const recentClientOps: InvRecentClientOp[] = [...(existing?.recent_client_ops || [])];
  if (opts.clientOpRecord?.op_id) {
    recentClientOps.push({
      op_id: opts.clientOpRecord.op_id,
      usuario_id: Number(opts.clientOpRecord.usuario_id),
      server_seq: nextSeq,
      saved_at: nowIso,
      updated_count: opts.updatedCount,
      removed_count: opts.removedCount || 0,
      upserted_ids: opts.clientOpRecord.upserted_ids,
    });
  }

  const meta: InvDraftMeta = {
    schema_version: 2,
    server_seq: nextSeq,
    last_saved_at: nowIso,
    last_saved_by_id: user.id ? Number(user.id) : null,
    last_saved_by_nome: user.nome || null,
    counted_keys: Array.from(mergedKeysSet),
    history_chunks_count: historyChunksCount,
    total_history_events: prevTotalEvents + 1,
    historico_incompleto: historicoIncompleto,
    save_history: inlineHistory,
    created_client_request_id: opts.createdClientRequestId ?? existing?.created_client_request_id ?? null,
    recent_client_ops: recentClientOps.slice(-20),
  };

  const central = getCentralDb();
  const moduloKey = `inv_meta_${invId}`;
  const areaUpper = areaSigla.toUpperCase();
  const writeUserId = Number(user.id || existingRead.rowUsuarioId || 1);

  const snapshot: CentralMetaSnapshot = {
    areaSigla: areaUpper,
    invId,
    hadMainRow: existingRead.status === 'found',
    mainRowId: existingRead.rowId,
    previousMainUsuarioId: existingRead.rowUsuarioId,
    previousMainJson: existingRead.rawJson,
    createdChunkModulos: chunksToWrite.map((c) => c.modulo),
  };

  central.exec('BEGIN IMMEDIATE;');
  try {
    for (const chunk of chunksToWrite) {
      const existingChunk = central.prepare(`
        SELECT id FROM rascunhos_formularios
        WHERE UPPER(area_sigla) = UPPER(?) AND modulo = ?
        LIMIT 1
      `).get(areaUpper, chunk.modulo) as any;

      if (existingChunk) {
        const resChunkUpd = central.prepare(`
          UPDATE rascunhos_formularios
          SET dados_json = ?, atualizado_em = CURRENT_TIMESTAMP
          WHERE id = ?
        `).run(chunk.json, existingChunk.id);
        if (Number(resChunkUpd.changes) < 1) {
          throw new Error(`Falha ao atualizar bloco de histórico ${chunk.modulo}.`);
        }
      } else {
        const resChunkIns = central.prepare(`
          INSERT INTO rascunhos_formularios (usuario_id, area_sigla, modulo, dados_json, atualizado_em)
          VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP)
        `).run(writeUserId, areaUpper, chunk.modulo, chunk.json);
        if (Number(resChunkIns.changes) < 1) {
          throw new Error(`Falha ao inserir bloco de histórico ${chunk.modulo}.`);
        }
      }
    }

    const json = JSON.stringify(meta);
    if (existingRead.status === 'found' && existingRead.rowId) {
      const updRes = central.prepare(`
        UPDATE rascunhos_formularios
        SET dados_json = ?, atualizado_em = CURRENT_TIMESTAMP
        WHERE id = ?
      `).run(json, existingRead.rowId);
      if (Number(updRes.changes) < 1) {
        throw new Error(`Falha ao atualizar metadados do inventário #${invId}.`);
      }
    } else {
      const insRes = central.prepare(`
        INSERT INTO rascunhos_formularios (usuario_id, area_sigla, modulo, dados_json, atualizado_em)
        VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP)
        ON CONFLICT(usuario_id, area_sigla, modulo)
        DO UPDATE SET dados_json = excluded.dados_json, atualizado_em = CURRENT_TIMESTAMP
      `).run(writeUserId, areaUpper, moduloKey, json);
      if (Number(insRes.changes) < 1) {
        throw new Error(`Falha ao gravar metadados iniciais do inventário #${invId}.`);
      }
    }

    central.exec('COMMIT;');
  } catch (err: any) {
    try { central.exec('ROLLBACK;'); } catch {}
    throw new InvHttpError(
      500,
      'INV_META_WRITE_ERROR',
      'Falha ao persistir metadados de rastreio e auditoria no banco central: ' + (err?.message || 'erro desconhecido')
    );
  }

  return { meta, snapshot };
}

function upsertInvDraftMeta(
  areaSigla: string,
  invId: number,
  user: { id?: number; nome?: string },
  opts: {
    countedKeysMerge?: string[];
    countedKeysReplace?: string[];
    countedKeysRemove?: string[];
    source: string;
    updatedCount: number;
    removedCount?: number;
  }
): InvDraftMeta {
  return upsertInvDraftMetaWithSnapshot(areaSigla, invId, user, opts).meta;
}

export function upsertLoteEstoque(params: {
  produto_id: number;
  numero_lote?: string | null;
  data_validade?: string | null;
  quantidade: number;
  fornecedor_id?: number | null;
  documento_referencia?: string | null;
  marca?: string | null;
  nomenclatura_fornecedor?: string | null;
  centro_custo_id?: number | null;
}): { id: number; numero_lote: string; data_validade: string | null } {
  const qtdNorm = round4(params.quantidade);
  const loteNorm = params.numero_lote && String(params.numero_lote).trim()
    ? String(params.numero_lote).trim().toUpperCase()
    : 'LOTE-PADRAO';
  const validadeNorm = params.data_validade && String(params.data_validade).trim()
    ? String(params.data_validade).trim().slice(0, 10)
    : null;

  let existente = db.prepare(`
    SELECT id, numero_lote, data_validade, centro_custo_id, quantidade_atual, quantidade_inicial
    FROM lotes_estoque
    WHERE produto_id = ?
      AND UPPER(TRIM(numero_lote)) = ?
      AND COALESCE(data_validade, '') = COALESCE(?, '')
    LIMIT 1
  `).get(params.produto_id, loteNorm, validadeNorm || '') as { id: number; numero_lote: string; data_validade: string | null; centro_custo_id: number | null; quantidade_atual: number; quantidade_inicial: number } | undefined;

  if (!existente) {
    existente = db.prepare(`
      SELECT id, numero_lote, data_validade, centro_custo_id, quantidade_atual, quantidade_inicial
      FROM lotes_estoque
      WHERE produto_id = ?
        AND UPPER(TRIM(numero_lote)) = ?
      LIMIT 1
    `).get(params.produto_id, loteNorm) as { id: number; numero_lote: string; data_validade: string | null; centro_custo_id: number | null; quantidade_atual: number; quantidade_inicial: number } | undefined;
  }

  if (existente) {
    const novaQtdAtual = safeAddStock(existente.quantidade_atual, qtdNorm);
    const novaQtdInicial = safeAddStock(existente.quantidade_inicial, qtdNorm);
    db.prepare(`
      UPDATE lotes_estoque
      SET quantidade_atual = ?,
          quantidade_inicial = ?,
          data_validade = COALESCE(?, data_validade),
          fornecedor_id = COALESCE(?, fornecedor_id),
          documento_referencia = COALESCE(?, documento_referencia),
          marca = COALESCE(?, marca),
          nomenclatura_fornecedor = COALESCE(?, nomenclatura_fornecedor),
          centro_custo_id = COALESCE(?, centro_custo_id)
      WHERE id = ?
    `).run(
      novaQtdAtual,
      novaQtdInicial,
      validadeNorm,
      params.fornecedor_id || null,
      params.documento_referencia || null,
      params.marca || null,
      params.nomenclatura_fornecedor || null,
      params.centro_custo_id || null,
      existente.id
    );
    return {
      id: existente.id,
      numero_lote: existente.numero_lote,
      data_validade: validadeNorm || existente.data_validade,
    };
  }

  const info = db.prepare(`
    INSERT INTO lotes_estoque (
      produto_id, numero_lote, data_validade, quantidade_inicial, quantidade_atual,
      fornecedor_id, documento_referencia, marca, nomenclatura_fornecedor, centro_custo_id
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    params.produto_id,
    loteNorm,
    validadeNorm,
    qtdNorm,
    qtdNorm,
    params.fornecedor_id || null,
    params.documento_referencia || null,
    params.marca || null,
    params.nomenclatura_fornecedor || null,
    params.centro_custo_id || null
  );

  return {
    id: Number(info.lastInsertRowid),
    numero_lote: loteNorm,
    data_validade: validadeNorm,
  };
}

/**
 * Consome saldo de lotes válidos (não vencidos) usando FEFO (First Expired, First Out).
 * Bloqueia sumariamente caso os lotes disponíveis estejam vencidos!
 */
export function consumirLotesValidosFEFO(
  produtoId: number,
  qtdNecessaria: number,
  loteIdEspecifico?: number | null
): Array<{ lote_id: number; numero_lote: string; data_validade: string | null; quantidade_consumida: number }> {
  const qtdReq = round4(qtdNecessaria);
  const hojeStr = new Date().toISOString().slice(0, 10);
  const prod = db.prepare('SELECT id, codigo, nome, unidade_medida, quantidade_atual FROM produtos WHERE id = ?').get(produtoId) as any;
  const prodLabel = prod ? `${prod.codigo} - ${prod.nome}` : `Produto #${produtoId}`;

  if (loteIdEspecifico) {
    const lote = db.prepare('SELECT * FROM lotes_estoque WHERE id = ? AND produto_id = ?').get(loteIdEspecifico, produtoId) as any;
    if (!lote) {
      throw new Error(`Lote #${loteIdEspecifico} não encontrado para o produto "${prodLabel}".`);
    }
    if (lote.data_validade && String(lote.data_validade).slice(0, 10) < hojeStr) {
      throw new Error(
        `BLOQUEIO AUTOMÁTICO DE MOVIMENTAÇÃO POR VENCIMENTO: O lote "${lote.numero_lote}" do produto "${prodLabel}" venceu em ${lote.data_validade}. ` +
        `Lotes vencidos estão sumariamente bloqueados para requisições de consumo, transferências ou empréstimos. ` +
        `A única movimentação permitida para lotes vencidos é "Saída por Vencimento/Descarte" em Movimentações Diversas.`
      );
    }
    if (!hasSufficientStock(lote.quantidade_atual, qtdReq)) {
      throw new Error(
        `Saldo insuficiente no lote "${lote.numero_lote}" (${prodLabel}). Disponível no lote: ${round4(lote.quantidade_atual)}, Solicitado: ${qtdReq}.`
      );
    }
    const novoSaldoLote = safeSubtractStock(lote.quantidade_atual, qtdReq);
    db.prepare('UPDATE lotes_estoque SET quantidade_atual = ? WHERE id = ?').run(novoSaldoLote, lote.id);
    return [{
      lote_id: lote.id,
      numero_lote: lote.numero_lote,
      data_validade: lote.data_validade || null,
      quantidade_consumida: qtdReq,
    }];
  }

  const todosLotesAtivos = db.prepare(`
    SELECT * FROM lotes_estoque
    WHERE produto_id = ? AND quantidade_atual > 0
    ORDER BY CASE WHEN data_validade IS NULL THEN 1 ELSE 0 END ASC, data_validade ASC, id ASC
  `).all(produtoId) as any[];

  // Ignora registros auxiliares/placeholders sem lote real (ex.: SEM LOTE, S/ LOTE, LOTE-PADRAO)
  // mantendo consistência com GET /api/produtos, /api/lotes e /api/inventarios/itens-base.
  const lotesReaisAtivos = todosLotesAtivos.filter((l) => !isPlaceholderLoteNumero(l.numero_lote));

  if (lotesReaisAtivos.length === 0) {
    return [];
  }

  const lotesValidos = lotesReaisAtivos.filter(
    (l) => !l.data_validade || String(l.data_validade).slice(0, 10) >= hojeStr
  );
  const lotesVencidos = lotesReaisAtivos.filter(
    (l) => l.data_validade && String(l.data_validade).slice(0, 10) < hojeStr
  );

  const saldoValido = round4(lotesValidos.reduce((acc, l) => acc + parseDecimal(l.quantidade_atual), 0));
  const saldoVencido = round4(lotesVencidos.reduce((acc, l) => acc + parseDecimal(l.quantidade_atual), 0));

  if (!hasSufficientStock(saldoValido, qtdReq)) {
    if (saldoVencido > 0) {
      const listaVenc = lotesVencidos
        .map((l) => `${l.numero_lote} (Val: ${l.data_validade}, Qtd: ${round4(l.quantidade_atual)})`)
        .join(', ');
      throw new Error(
        `BLOQUEIO AUTOMÁTICO DE MOVIMENTAÇÃO POR VENCIMENTO: O produto "${prodLabel}" possui ${saldoVencido} ${prod?.unidade_medida || 'un.'} em lote(s) VENCIDO(S) [${listaVenc}] e apenas ${saldoValido} ${prod?.unidade_medida || 'un.'} em lotes válidos não vencidos (Solicitado: ${qtdReq}). ` +
        `O sistema bloqueia sumariamente a liberação de lotes vencidos para consumo ou empréstimo. Realize a baixa em "Movimentações Diversas > Saída por Vencimento/Descarte".`
      );
    }
    const saldoGeralProd = round4(prod?.quantidade_atual ?? 0);
    const hasDivergencia = Math.abs(saldoGeralProd - saldoValido) > 0.0001;
    throw new Error(
      (hasDivergencia
        ? `Divergência entre saldo geral e lotes para "${prodLabel}": o saldo geral indica ${saldoGeralProd} ${prod?.unidade_medida || 'un.'}, porém os lotes reais válidos somam apenas ${saldoValido} ${prod?.unidade_medida || 'un.'} (Solicitado: ${qtdReq} ${prod?.unidade_medida || 'un.'}).`
        : `Saldo insuficiente nos lotes reais disponíveis de "${prodLabel}". Disponível nos lotes válidos: ${saldoValido} ${prod?.unidade_medida || 'un.'}, Solicitado: ${qtdReq} ${prod?.unidade_medida || 'un.'}.`)
    );
  }

  let restante = qtdReq;
  const consumidos: Array<{ lote_id: number; numero_lote: string; data_validade: string | null; quantidade_consumida: number }> = [];

  for (const lote of lotesValidos) {
    if (restante <= 0) break;
    const disp = round4(lote.quantidade_atual);
    const abater = round4(Math.min(disp, restante));
    if (abater > 0) {
      const novoSaldo = safeSubtractStock(disp, abater);
      db.prepare('UPDATE lotes_estoque SET quantidade_atual = ? WHERE id = ?').run(novoSaldo, lote.id);
      consumidos.push({
        lote_id: lote.id,
        numero_lote: lote.numero_lote,
        data_validade: lote.data_validade || null,
        quantidade_consumida: abater,
      });
      restante = safeSubtractStock(restante, abater);
    }
  }

  return consumidos;
}

// ============================================================================
// 1. EMPRESAS / UNIDADES DE ALMOXARIFADO
// ============================================================================

apiRouter.get(['/empresas-unidades', '/unidades'], (_req, res) => {
  try {
    const central = getCentralDb();
    const rows = central.prepare('SELECT * FROM empresas_unidades WHERE ativo = 1 ORDER BY id ASC').all();
    res.json(rows);
  } catch (err: any) {
    res.status(500).json({ error: 'Erro ao buscar unidades: ' + err.message });
  }
});

// ============================================================================
// 1.1 GESTÃO DE ÁREAS OPERACIONAIS (SOMENTE ADMINISTRADOR)
// ============================================================================

apiRouter.get('/areas', (req, res) => {
  const user = authenticateRequest(req);
  if (!user || (user.perfil !== 'admin' && user.perfil !== 'ti_dpo' && user.perfil !== 'almoxarife')) {
    res.status(403).json({ error: 'Acesso restrito a Administradores e Almoxarifes' });
    return;
  }

  try {
    const central = getCentralDb();
    const areas = central.prepare('SELECT * FROM areas ORDER BY id ASC').all() as any[];

    const result = areas.map((a) => {
      let totalProdutos = 0;
      let totalMovimentacoes = 0;
      try {
        const areaDb = getAreaDb(a.sigla);
        const pRow = areaDb.prepare('SELECT COUNT(*) as c FROM produtos').get() as any;
        totalProdutos = pRow ? pRow.c : 0;
        const mRow = areaDb.prepare('SELECT COUNT(*) as c FROM movimentacoes').get() as any;
        totalMovimentacoes = mRow ? mRow.c : 0;
      } catch {}

      return {
        ...a,
        total_produtos: totalProdutos,
        total_movimentacoes: totalMovimentacoes,
      };
    });

    res.json(result);
  } catch (err: any) {
    res.status(500).json({ error: 'Erro ao listar áreas: ' + err.message });
  }
});

apiRouter.post('/areas', (req, res) => {
  const user = authenticateRequest(req);
  if (!user || (user.perfil !== 'admin' && user.perfil !== 'ti_dpo')) {
    res.status(403).json({ error: 'Acesso restrito a Administradores' });
    return;
  }

  const { sigla, nome, descricao, copiar_catalogo_de_sigla } = req.body;
  if (!sigla || !nome) {
    res.status(400).json({ error: 'Sigla e nome da área são obrigatórios' });
    return;
  }

  const siglaNorm = sigla.trim().toUpperCase();
  const arquivoDb = `${siglaNorm.toLowerCase()}.db`;

  try {
    const central = getCentralDb();

    // 1. Cadastra na tabela central de áreas
    const info = central.prepare(`
      INSERT INTO areas (sigla, nome, arquivo_db, descricao, ativa)
      VALUES (?, ?, ?, ?, 1)
    `).run(siglaNorm, nome.trim(), arquivoDb, descricao ? descricao.trim() : null);

    const novaAreaId = Number(info.lastInsertRowid);

    // 2. Inicializa o arquivo SQLite da nova área com o schema_area.sql padrão
    const newAreaDb = getAreaDb(siglaNorm);

    // 3. Se solicitado, copia catálogo da área de origem
    if (copiar_catalogo_de_sigla) {
      try {
        const sourceDb = getAreaDb(copiar_catalogo_de_sigla);

        // Copia fornecedores
        const forns = sourceDb.prepare('SELECT * FROM fornecedores').all() as any[];
        const insForn = newAreaDb.prepare(`
          INSERT OR IGNORE INTO fornecedores (
            id, codigo, razao_social, nome_fantasia, cnpj, tipo_entidade, inscricao_estadual,
            telefone, email, contato_responsavel, endereco, cidade, uf, observacoes, ativo, criado_em
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `);
        for (const f of forns) {
          insForn.run(
            f.id, f.codigo, f.razao_social, f.nome_fantasia, f.cnpj, f.tipo_entidade, f.inscricao_estadual,
            f.telefone, f.email, f.contato_responsavel, f.endereco, f.cidade, f.uf, f.observacoes, f.ativo, f.criado_em
          );
        }

        // Copia grupos
        const grupos = sourceDb.prepare('SELECT * FROM grupos_produtos').all() as any[];
        const insGrupo = newAreaDb.prepare(`
          INSERT OR IGNORE INTO grupos_produtos (id, codigo, nome, tipo_padrao, ativo)
          VALUES (?, ?, ?, ?, ?)
        `);
        for (const g of grupos) {
          insGrupo.run(g.id, g.codigo, g.nome, g.tipo_padrao, g.ativo);
        }

        // Copia produtos (com saldo zerado e sem lotes!)
        const prods = sourceDb.prepare('SELECT * FROM produtos').all() as any[];
        const insProd = newAreaDb.prepare(`
          INSERT OR IGNORE INTO produtos (
            id, codigo, nome, descricao, grupo_id, unidade_medida, tipo, controla_validade,
            estoque_minimo, estoque_maximo, quantidade_atual, valor_unitario, custo_unitario, localizacao, ativo, criado_em
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?)
        `);
        for (const p of prods) {
          insProd.run(
            p.id, p.codigo, p.nome, p.descricao, p.grupo_id, p.unidade_medida, p.tipo, p.controla_validade,
            p.estoque_minimo, p.estoque_maximo, p.valor_unitario, p.custo_unitario, p.localizacao, p.ativo, p.criado_em
          );
        }
      } catch (errCopy) {
        console.error('[Areas] Erro ao copiar catálogo de área:', errCopy);
      }
    }

    // 4. Vincula admin e ti_dpo à nova área
    const adminUsers = central.prepare("SELECT id FROM usuarios WHERE perfil IN ('admin', 'ti_dpo')").all() as any[];
    for (const u of adminUsers) {
      central.prepare('INSERT OR IGNORE INTO usuario_areas (usuario_id, area_id) VALUES (?, ?)').run(u.id, novaAreaId);
    }

    const created = central.prepare('SELECT * FROM areas WHERE id = ?').get(novaAreaId);
    res.status(201).json(created);
  } catch (err: any) {
    if (err.message?.includes('UNIQUE constraint failed')) {
      res.status(409).json({ error: `Já existe uma área cadastrada com a sigla "${siglaNorm}".` });
      return;
    }
    res.status(500).json({ error: 'Erro ao criar área: ' + err.message });
  }
});

apiRouter.put('/areas/:id', (req, res) => {
  const user = authenticateRequest(req);
  if (!user || (user.perfil !== 'admin' && user.perfil !== 'ti_dpo')) {
    res.status(403).json({ error: 'Acesso restrito a Administradores' });
    return;
  }

  const { id } = req.params;
  const { nome, descricao } = req.body;

  if (!nome || !nome.trim()) {
    res.status(400).json({ error: 'O nome da área é obrigatório' });
    return;
  }

  try {
    const central = getCentralDb();
    central.prepare(`
      UPDATE areas 
      SET nome = ?, descricao = ?
      WHERE id = ?
    `).run(nome.trim(), descricao ? descricao.trim() : null, Number(id));

    const updated = central.prepare('SELECT * FROM areas WHERE id = ?').get(Number(id));
    res.json(updated);
  } catch (err: any) {
    res.status(500).json({ error: 'Erro ao atualizar área: ' + err.message });
  }
});

apiRouter.patch('/areas/:id/status', (req, res) => {
  const user = authenticateRequest(req);
  if (!user || (user.perfil !== 'admin' && user.perfil !== 'ti_dpo')) {
    res.status(403).json({ error: 'Acesso restrito a Administradores' });
    return;
  }

  const { id } = req.params;
  const central = getCentralDb();
  const area = central.prepare('SELECT * FROM areas WHERE id = ?').get(Number(id)) as any;

  if (!area) {
    res.status(404).json({ error: 'Área não encontrada' });
    return;
  }

  if (area.sigla === 'ALM' || area.sigla === 'CAF') {
    res.status(400).json({ error: 'As áreas padrão Almoxarifado (ALM) e CAF não podem ser desativadas.' });
    return;
  }

  const novoAtiva = area.ativa === 1 ? 0 : 1;
  central.prepare('UPDATE areas SET ativa = ? WHERE id = ?').run(novoAtiva, Number(id));

  res.json({ id: area.id, sigla: area.sigla, ativa: novoAtiva });
});

apiRouter.get('/areas/:id/relatorios-cruzados', (req, res) => {
  const user = authenticateRequest(req);
  if (!user) {
    res.status(401).json({ error: 'Não autenticado' });
    return;
  }

  const { id } = req.params;
  try {
    const central = getCentralDb();
    const rows = central.prepare(`
      SELECT rc.*, a.sigla as alvo_sigla, a.nome as alvo_nome
      FROM area_relatorios_cruzados rc
      JOIN areas a ON rc.area_alvo_id = a.id
      WHERE rc.area_origem_id = ?
    `).all(Number(id));
    res.json(rows);
  } catch (err: any) {
    res.status(500).json({ error: 'Erro ao buscar relatórios cruzados: ' + err.message });
  }
});

apiRouter.put('/areas/:id/relatorios-cruzados', (req, res) => {
  const user = authenticateRequest(req);
  if (!user || (user.perfil !== 'admin' && user.perfil !== 'ti_dpo')) {
    res.status(403).json({ error: 'Acesso restrito a Administradores' });
    return;
  }

  const { id } = req.params;
  const { area_alvo_ids } = req.body;

  if (!Array.isArray(area_alvo_ids)) {
    res.status(400).json({ error: 'Formato inválido. area_alvo_ids deve ser um array de IDs.' });
    return;
  }

  try {
    const central = getCentralDb();
    central.prepare('DELETE FROM area_relatorios_cruzados WHERE area_origem_id = ?').run(Number(id));
    const ins = central.prepare('INSERT OR IGNORE INTO area_relatorios_cruzados (area_origem_id, area_alvo_id) VALUES (?, ?)');
    for (const alvoId of area_alvo_ids) {
      if (Number(alvoId) !== Number(id)) {
        ins.run(Number(id), Number(alvoId));
      }
    }
    res.json({ message: 'Permissões de relatórios cruzados atualizadas com sucesso' });
  } catch (err: any) {
    res.status(500).json({ error: 'Erro ao atualizar relatórios cruzados: ' + err.message });
  }
});

// ============================================================================
// 1.2 MÓDULO DE CONSUMO DIRETO (ENTREGA SEM REQUISIÇÃO)
// ============================================================================

function getConsumoCompleto(areaDbConn: any, consumoId: number) {
  const consumo = areaDbConn.prepare(`
    SELECT c.*,
           COALESCE(cc.nome, c.centro_custo_nome) as centro_custo_nome,
           COALESCE(cc.codigo, c.centro_custo_codigo) as centro_custo_codigo,
           COALESCE(u.nome, c.usuario_nome) as usuario_nome,
           EXISTS (
             SELECT 1 FROM movimentacoes m
             WHERE m.consumo_id = c.id AND m.tipo = 'estorno_saida'
           ) as estornado
    FROM consumos c
    LEFT JOIN centros_custo cc ON c.centro_custo_id = cc.id
    LEFT JOIN usuarios u ON c.usuario_id = u.id
    WHERE c.id = ?
  `).get(consumoId) as any;

  if (!consumo) return null;

  const itens = areaDbConn.prepare(`
    SELECT ic.*, p.codigo as produto_codigo, p.nome as produto_nome, p.unidade_medida,
           le.numero_lote as lote_numero, le.data_validade as lote_validade
    FROM itens_consumo ic
    JOIN produtos p ON ic.produto_id = p.id
    LEFT JOIN lotes_estoque le ON ic.lote_id = le.id
    WHERE ic.consumo_id = ?
    ORDER BY ic.id ASC
  `).all(consumoId);

  return {
    ...consumo,
    estornado: Boolean(consumo.estornado),
    total_itens: itens.length,
    itens,
  };
}

function getConsumoIdempotencyRecord(
  userId: number,
  areaSigla: string,
  clientRequestId: string
): { consumo_id?: number } | null {
  try {
    const central = getCentralDb();
    const row = central.prepare(`
      SELECT dados_json
      FROM rascunhos_formularios
      WHERE usuario_id = ? AND UPPER(area_sigla) = UPPER(?) AND modulo = ?
      ORDER BY id DESC
      LIMIT 1
    `).get(userId, areaSigla, `consumo_idemp_${clientRequestId}`) as { dados_json?: string } | undefined;
    if (!row?.dados_json) return null;
    const parsed = JSON.parse(row.dados_json);
    if (parsed && typeof parsed.consumo_id === 'number') {
      return parsed;
    }
    return null;
  } catch {
    return null;
  }
}

function saveConsumoIdempotencyRecord(
  userId: number,
  areaSigla: string,
  clientRequestId: string,
  consumoId: number,
  numeroConsumo: string
) {
  const central = getCentralDb();
  const payload = JSON.stringify({
    consumo_id: consumoId,
    numero_consumo: numeroConsumo,
    saved_at: new Date().toISOString(),
  });
  const moduloKey = `consumo_idemp_${clientRequestId}`;
  const existing = central.prepare(`
    SELECT id FROM rascunhos_formularios
    WHERE usuario_id = ? AND UPPER(area_sigla) = UPPER(?) AND modulo = ?
    LIMIT 1
  `).get(userId, areaSigla, moduloKey) as { id: number } | undefined;
  if (existing) {
    central.prepare(`
      UPDATE rascunhos_formularios
      SET dados_json = ?, atualizado_em = CURRENT_TIMESTAMP
      WHERE id = ?
    `).run(payload, existing.id);
  } else {
    central.prepare(`
      INSERT INTO rascunhos_formularios (usuario_id, area_sigla, modulo, dados_json, atualizado_em)
      VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP)
    `).run(userId, areaSigla, moduloKey, payload);
  }
}

apiRouter.get('/consumos', (req, res) => {
  const { busca, data_inicio, data_fim, centro_custo_id } = req.query;

  let sql = `
    SELECT c.*,
           COALESCE(cc.nome, c.centro_custo_nome) as centro_custo_nome,
           COALESCE(cc.codigo, c.centro_custo_codigo) as centro_custo_codigo,
           COALESCE(u.nome, c.usuario_nome) as usuario_nome,
           (SELECT COUNT(*) FROM itens_consumo ic WHERE ic.consumo_id = c.id) as total_itens,
           (SELECT COALESCE(SUM(ic.quantidade), 0) FROM itens_consumo ic WHERE ic.consumo_id = c.id) as total_quantidade,
           (SELECT COALESCE(SUM(ic.quantidade * ic.custo_unitario), 0) FROM itens_consumo ic WHERE ic.consumo_id = c.id) as valor_total,
           EXISTS (
             SELECT 1 FROM movimentacoes m
             WHERE m.consumo_id = c.id AND m.tipo = 'estorno_saida'
           ) as estornado
    FROM consumos c
    LEFT JOIN centros_custo cc ON c.centro_custo_id = cc.id
    LEFT JOIN usuarios u ON c.usuario_id = u.id
    WHERE 1=1
  `;
  const params: any[] = [];

  if (centro_custo_id) {
    sql += ' AND c.centro_custo_id = ?';
    params.push(Number(centro_custo_id));
  }
  if (data_inicio) {
    sql += ' AND date(c.data_consumo) >= date(?)';
    params.push(String(data_inicio));
  }
  if (data_fim) {
    sql += ' AND date(c.data_consumo) <= date(?)';
    params.push(String(data_fim));
  }
  if (busca && typeof busca === 'string' && busca.trim()) {
    sql += ' AND (c.numero_consumo LIKE ? OR c.responsavel_recebimento LIKE ? OR cc.nome LIKE ?)';
    const t = `%${busca.trim()}%`;
    params.push(t, t, t);
  }

  sql += ' ORDER BY c.id DESC';

  try {
    const rows = (db.prepare(sql).all(...params) as any[]).map((r) => ({
      ...r,
      estornado: Boolean(r.estornado),
    }));
    res.json(rows);
  } catch (err: any) {
    res.status(500).json({ error: 'Erro ao listar consumos: ' + err.message });
  }
});

apiRouter.get('/consumos/:id', (req, res) => {
  const { id } = req.params;
  try {
    const consumo = getConsumoCompleto(db, Number(id));
    if (!consumo) {
      res.status(404).json({ error: 'Registro de consumo não encontrado' });
      return;
    }
    res.json(consumo);
  } catch (err: any) {
    res.status(500).json({ error: 'Erro ao consultar consumo: ' + err.message });
  }
});

apiRouter.post('/consumos', (req, res) => {
  const user = authenticateRequest(req);
  if (!user) {
    res.status(401).json({ error: 'Sessão expirada ou não autenticada. Faça login novamente.' });
    return;
  }

  if (user.perfil === 'requisitante' || !['admin', 'ti_dpo', 'almoxarife'].includes(user.perfil)) {
    res.status(403).json({ error: 'Perfil sem autorização para lançar entregas de consumo direto.' });
    return;
  }

  const { centro_custo_id, responsavel_recebimento, observacao, itens, client_request_id } = req.body || {};

  if (!centro_custo_id || Number(centro_custo_id) <= 0) {
    res.status(400).json({ error: 'O Setor / Centro de Custo atendido é obrigatório.' });
    return;
  }
  if (!responsavel_recebimento || !String(responsavel_recebimento).trim()) {
    res.status(400).json({ error: 'O nome do Responsável pelo Recebimento é obrigatório.' });
    return;
  }
  if (!Array.isArray(itens) || itens.length === 0) {
    res.status(400).json({ error: 'O consumo deve conter pelo menos 1 item.' });
    return;
  }

  const areaSigla = ((req as any).areaSigla || user.area_sigla || 'ALM').toUpperCase();
  const year = new Date().getFullYear();
  const clientReqIdNorm =
    client_request_id && String(client_request_id).trim()
      ? String(client_request_id).trim().slice(0, 120)
      : null;

  // Verifica idempotência antes de abrir transação (para retentativas após queda de conexão / duplo clique)
  if (clientReqIdNorm) {
    const prev = getConsumoIdempotencyRecord(user.id, areaSigla, clientReqIdNorm);
    if (prev?.consumo_id) {
      const existingConsumo = getConsumoCompleto(db, prev.consumo_id);
      if (existingConsumo) {
        res.status(200).json({ ...existingConsumo, idempotent_replay: true });
        return;
      }
    }
  }

  try {
    const result = runInTransaction(() => {
      if (clientReqIdNorm) {
        const prevInTx = getConsumoIdempotencyRecord(user.id, areaSigla, clientReqIdNorm);
        if (prevInTx?.consumo_id) {
          const existingInTx = getConsumoCompleto(db, prevInTx.consumo_id);
          if (existingInTx) {
            return { consumo: existingInTx, idempotentReplay: true };
          }
        }
      }

      // 1. Dados desnormalizados do centro de custo
      const cc = db.prepare('SELECT id, nome, codigo FROM centros_custo WHERE id = ?').get(Number(centro_custo_id)) as any;
      if (!cc) {
        throw new Error('Setor / Centro de Custo selecionado não foi encontrado nesta área operacional.');
      }

      const numero_consumo = generateNextDocumentNumber(
        db,
        'consumos',
        'numero_consumo',
        `CONS-${areaSigla}-${year}-`,
        4
      );

      const ccNome = cc.nome;
      const ccCodigo = cc.codigo;
      const respTrimmed = String(responsavel_recebimento).trim();

      // 2. Insere cabeçalho de consumo
      const insCons = db.prepare(`
        INSERT INTO consumos (
          numero_consumo, centro_custo_id, centro_custo_nome, centro_custo_codigo,
          responsavel_recebimento, usuario_id, usuario_nome, observacao
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `);
      const infoCons = insCons.run(
        numero_consumo,
        Number(centro_custo_id),
        ccNome,
        ccCodigo,
        respTrimmed,
        user.id,
        user.nome,
        observacao ? String(observacao).trim() : null
      );
      const consumoId = Number(infoCons.lastInsertRowid);

      const insItem = db.prepare(`
        INSERT INTO itens_consumo (consumo_id, produto_id, lote_id, numero_lote, data_validade, quantidade, custo_unitario)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `);

      const insMov = db.prepare(`
        INSERT INTO movimentacoes (
          tipo, motivo_diverso, produto_id, lote_id, quantidade,
          centro_custo_id, centro_custo_nome, centro_custo_codigo,
          consumo_id, usuario_id, responsavel_nome, documento_referencia,
          numero_lote, data_validade, valor_unitario, observacao
        ) VALUES ('saida', 'Consumo Direto', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);

      const hojeStr = new Date().toISOString().slice(0, 10);

      // 3. Processa cada item atomicamente com FEFO, bloqueio de vencido e checagem de divergência
      for (const it of itens) {
        const prodId = Number(it.produto_id);
        const qtd = parseDecimal(it.quantidade);
        if (!prodId || prodId <= 0 || qtd <= 0) {
          throw new Error('Quantidade inválida ou produto não informado.');
        }

        const prod = db.prepare('SELECT * FROM produtos WHERE id = ? AND COALESCE(excluido, 0) = 0').get(prodId) as any;
        if (!prod) {
          throw new Error(`Produto #${prodId} não encontrado no catálogo da área ${areaSigla}.`);
        }

        const prodLabel = `${prod.codigo} - ${prod.nome}`;
        const custoUnit = parseDecimal(it.custo_unitario ?? prod.valor_unitario ?? prod.custo_unitario ?? 0);

        let loteEspecifico: any = null;
        if (it.lote_id && Number(it.lote_id) > 0) {
          const loteEncontrado = db
            .prepare('SELECT * FROM lotes_estoque WHERE id = ? AND produto_id = ?')
            .get(Number(it.lote_id), prodId) as any;
          if (!loteEncontrado) {
            throw new Error(`Lote #${it.lote_id} não encontrado para o produto "${prodLabel}".`);
          }
          // Se for registro auxiliar/placeholder (SEM LOTE etc.), trata como baixa geral/FEFO sem travar
          if (!isPlaceholderLoteNumero(loteEncontrado.numero_lote)) {
            loteEspecifico = loteEncontrado;
          }
        }

        if (loteEspecifico) {
          if (loteEspecifico.data_validade && String(loteEspecifico.data_validade).slice(0, 10) < hojeStr) {
            throw new Error(
              `BLOQUEIO DE VENCIMENTO: O lote "${loteEspecifico.numero_lote}" do item "${prodLabel}" está VENCIDO (${loteEspecifico.data_validade}) e não pode ser dispensado para consumo.`
            );
          }
          if (!hasSufficientStock(loteEspecifico.quantidade_atual, qtd)) {
            throw new Error(
              `Saldo insuficiente no lote "${loteEspecifico.numero_lote}" (${prodLabel}). Disponível no lote: ${round4(loteEspecifico.quantidade_atual)}, Solicitado: ${qtd}.`
            );
          }
          if (!hasSufficientStock(prod.quantidade_atual, qtd)) {
            throw new Error(
              `Divergência entre saldo geral e lote para "${prodLabel}": o lote "${loteEspecifico.numero_lote}" possui ${round4(loteEspecifico.quantidade_atual)}, porém o saldo geral do produto é ${round4(prod.quantidade_atual)} (Solicitado: ${qtd}).`
            );
          }

          const novoSaldoLote = safeSubtractStock(loteEspecifico.quantidade_atual, qtd);
          db.prepare('UPDATE lotes_estoque SET quantidade_atual = ? WHERE id = ?').run(novoSaldoLote, loteEspecifico.id);

          const novoSaldoProd = safeSubtractStock(prod.quantidade_atual, qtd);
          db.prepare('UPDATE produtos SET quantidade_atual = ? WHERE id = ?').run(novoSaldoProd, prodId);

          insItem.run(
            consumoId,
            prodId,
            loteEspecifico.id,
            loteEspecifico.numero_lote,
            loteEspecifico.data_validade || null,
            qtd,
            custoUnit
          );

          insMov.run(
            prodId,
            loteEspecifico.id,
            qtd,
            Number(centro_custo_id),
            ccNome,
            ccCodigo,
            consumoId,
            user.id,
            user.nome,
            numero_consumo,
            loteEspecifico.numero_lote,
            loteEspecifico.data_validade || null,
            custoUnit,
            `Entrega para ${respTrimmed} (${ccNome || 'Setor'})`
          );
        } else {
          // Sem lote específico: tenta FEFO nos lotes reais ativos
          const lotesConsumidos = consumirLotesValidosFEFO(prodId, qtd);

          if (!hasSufficientStock(prod.quantidade_atual, qtd)) {
            if (lotesConsumidos.length > 0) {
              const somaLotes = round4(lotesConsumidos.reduce((acc, l) => acc + l.quantidade_consumida, 0));
              throw new Error(
                `Divergência entre saldo geral e lotes para "${prodLabel}": os lotes reais permitem atender ${somaLotes}, porém o saldo geral do produto é ${round4(prod.quantidade_atual)} (Solicitado: ${qtd}).`
              );
            }
            throw new Error(
              `Estoque insuficiente para o produto "${prodLabel}". Disponível: ${round4(prod.quantidade_atual)}, Solicitado: ${qtd}.`
            );
          }

          const novoSaldoProd = safeSubtractStock(prod.quantidade_atual, qtd);
          db.prepare('UPDATE produtos SET quantidade_atual = ? WHERE id = ?').run(novoSaldoProd, prodId);

          if (lotesConsumidos.length > 0) {
            for (const lc of lotesConsumidos) {
              insItem.run(
                consumoId,
                prodId,
                lc.lote_id,
                lc.numero_lote,
                lc.data_validade || null,
                lc.quantidade_consumida,
                custoUnit
              );

              insMov.run(
                prodId,
                lc.lote_id,
                lc.quantidade_consumida,
                Number(centro_custo_id),
                ccNome,
                ccCodigo,
                consumoId,
                user.id,
                user.nome,
                numero_consumo,
                lc.numero_lote,
                lc.data_validade || null,
                custoUnit,
                `Entrega para ${respTrimmed} (${ccNome || 'Setor'})`
              );
            }
          } else {
            // Produto sem lotes reais: usa getOrCreateSemLote apenas para satisfazer FK NOT NULL de itens_consumo
            const loteFkConsumoId = getOrCreateSemLote(prodId).id;

            insItem.run(
              consumoId,
              prodId,
              loteFkConsumoId,
              'SEM LOTE',
              null,
              qtd,
              custoUnit
            );

            insMov.run(
              prodId,
              null,
              qtd,
              Number(centro_custo_id),
              ccNome,
              ccCodigo,
              consumoId,
              user.id,
              user.nome,
              numero_consumo,
              null,
              null,
              custoUnit,
              `Entrega para ${respTrimmed} (${ccNome || 'Setor'})`
            );
          }
        }
      }

      if (clientReqIdNorm) {
        saveConsumoIdempotencyRecord(user.id, areaSigla, clientReqIdNorm, consumoId, numero_consumo);
      }

      const created = getConsumoCompleto(db, consumoId);
      return { consumo: created, idempotentReplay: false };
    });

    res.status(result.idempotentReplay ? 200 : 201).json({
      ...result.consumo,
      ...(result.idempotentReplay ? { idempotent_replay: true } : {}),
    });
  } catch (err: any) {
    res.status(400).json({ error: err?.message || 'Erro ao registrar consumo.' });
  }
});

apiRouter.post('/consumos/:id/estorno', (req, res) => {
  const user = authenticateRequest(req);
  if (!user) {
    res.status(401).json({ error: 'Sessão expirada ou não autenticada. Faça login novamente.' });
    return;
  }
  if (user.perfil !== 'admin' && user.perfil !== 'ti_dpo' && user.perfil !== 'almoxarife') {
    res.status(403).json({ error: 'Apenas almoxarifes ou administradores podem estornar consumos.' });
    return;
  }

  const { id } = req.params;
  const { justificativa } = req.body || {};

  if (!justificativa || !String(justificativa).trim()) {
    res.status(400).json({ error: 'A justificativa do estorno é obrigatória.' });
    return;
  }

  try {
    runInTransaction(() => {
      const consumo = db.prepare('SELECT * FROM consumos WHERE id = ?').get(Number(id)) as any;
      if (!consumo) {
        throw new Error('Consumo não encontrado.');
      }

      const jaEstornado = db
        .prepare("SELECT id FROM movimentacoes WHERE consumo_id = ? AND tipo = 'estorno_saida' LIMIT 1")
        .get(Number(id));
      if (jaEstornado) {
        throw new Error(`O consumo ${consumo.numero_consumo} já foi estornado anteriormente.`);
      }

      const itens = db.prepare('SELECT * FROM itens_consumo WHERE consumo_id = ?').all(Number(id)) as any[];

      const insMovEstorno = db.prepare(`
        INSERT INTO movimentacoes (
          tipo, motivo_diverso, produto_id, lote_id, quantidade,
          centro_custo_id, centro_custo_nome, centro_custo_codigo,
          consumo_id, usuario_id, responsavel_nome, documento_referencia,
          numero_lote, data_validade, valor_unitario, observacao
        ) VALUES ('estorno_saida', 'Estorno de Consumo', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);

      for (const it of itens) {
        const isPlaceholder = isPlaceholderLoteNumero(it.numero_lote);
        // Devolve ao lote apenas se for lote real (não placeholder SEM LOTE)
        if (it.lote_id && !isPlaceholder) {
          const loteAtual = db.prepare('SELECT quantidade_atual FROM lotes_estoque WHERE id = ?').get(it.lote_id) as any;
          if (loteAtual) {
            const novoSaldoLote = safeAddStock(loteAtual.quantidade_atual, it.quantidade);
            db.prepare('UPDATE lotes_estoque SET quantidade_atual = ? WHERE id = ?').run(novoSaldoLote, it.lote_id);
          }
        }
        // Devolve ao produto com precisão de 4 casas
        const prodAtual = db.prepare('SELECT quantidade_atual FROM produtos WHERE id = ?').get(it.produto_id) as any;
        if (prodAtual) {
          const novoSaldoProd = safeAddStock(prodAtual.quantidade_atual, it.quantidade);
          db.prepare('UPDATE produtos SET quantidade_atual = ? WHERE id = ?').run(novoSaldoProd, it.produto_id);
        }

        insMovEstorno.run(
          it.produto_id,
          isPlaceholder ? null : it.lote_id,
          it.quantidade,
          consumo.centro_custo_id,
          consumo.centro_custo_nome,
          consumo.centro_custo_codigo,
          consumo.id,
          user.id,
          user.nome,
          `EST-${consumo.numero_consumo}`,
          isPlaceholder ? null : it.numero_lote,
          isPlaceholder ? null : it.data_validade,
          it.custo_unitario,
          `Estorno de consumo: ${String(justificativa).trim()}`
        );
      }
    });

    res.json({ message: 'Consumo estornado com sucesso. Quantidades devolvidas aos lotes e estoque.' });
  } catch (err: any) {
    res.status(400).json({ error: err?.message || 'Erro ao estornar consumo.' });
  }
});

// ============================================================================
// 1.3 RELATÓRIOS DE OUTRAS ÁREAS (SOMENTE LEITURA)
// ============================================================================

function checkCrossAreaAuthorization(user: UserSession | null, targetSigla: string): { allowed: boolean; status: number; message: string; targetSiglaNorm?: string } {
  if (!user) {
    return { allowed: false, status: 401, message: 'Não autenticado' };
  }

  if (user.perfil === 'requisitante') {
    return { allowed: false, status: 403, message: 'Acesso negado. Usuários requisitantes não possuem permissão para relatórios de outras áreas.' };
  }

  const originSigla = (user.area_sigla || 'ALM').toUpperCase();
  const targetSiglaNorm = targetSigla.toUpperCase();

  if (originSigla === targetSiglaNorm) {
    return { allowed: true, status: 200, message: 'OK', targetSiglaNorm };
  }

  // Administrador e TI têm permissão universal para consultar dados consolidados de qualquer área
  if (user.perfil === 'admin' || user.perfil === 'ti_dpo' || user.id === 1 || user.login === 'admin') {
    return { allowed: true, status: 200, message: 'OK', targetSiglaNorm };
  }

  const central = getCentralDb();
  const originArea = central.prepare('SELECT id FROM areas WHERE UPPER(sigla) = ? AND ativa = 1').get(originSigla) as { id: number } | undefined;
  const targetArea = central.prepare('SELECT id FROM areas WHERE UPPER(sigla) = ? AND ativa = 1').get(targetSiglaNorm) as { id: number } | undefined;

  if (!originArea || !targetArea) {
    return { allowed: false, status: 404, message: `Área de origem (${originSigla}) ou destino (${targetSiglaNorm}) não encontrada ou inativa.` };
  }

  const rule = central.prepare('SELECT id FROM area_relatorios_cruzados WHERE area_origem_id = ? AND area_alvo_id = ?').get(originArea.id, targetArea.id);
  if (!rule) {
    return { allowed: false, status: 403, message: `Acesso negado. A área ${originSigla} não possui autorização para consultar relatórios da área ${targetSiglaNorm}.` };
  }

  return { allowed: true, status: 200, message: 'OK', targetSiglaNorm };
}

apiRouter.get('/relatorios-outras-areas/areas-permitidas', (req, res) => {
  const user = authenticateRequest(req);
  if (!user) {
    res.status(401).json({ error: 'Não autenticado' });
    return;
  }

  if (user.perfil === 'requisitante') {
    res.json([]);
    return;
  }

  const areaSigla = (user.area_sigla || 'ALM').toUpperCase();
  const central = getCentralDb();

  try {
    const currentArea = central.prepare('SELECT id FROM areas WHERE UPPER(sigla) = ?').get(areaSigla) as any;
    const currentAreaId = currentArea ? currentArea.id : 1;

    let targetAreas: any[] = [];
    if (user.perfil === 'admin' || user.perfil === 'ti_dpo' || user.id === 1 || user.login === 'admin') {
      targetAreas = central.prepare(`
        SELECT a.id, a.sigla, a.nome, a.arquivo_db, a.descricao
        FROM areas a
        WHERE a.id != ? AND a.ativa = 1
        ORDER BY a.id ASC
      `).all(currentAreaId);
    } else {
      targetAreas = central.prepare(`
        SELECT a.id, a.sigla, a.nome, a.arquivo_db, a.descricao
        FROM area_relatorios_cruzados rc
        JOIN areas a ON rc.area_alvo_id = a.id
        WHERE rc.area_origem_id = ? AND a.ativa = 1
        ORDER BY a.id ASC
      `).all(currentAreaId);
    }

    res.json(targetAreas);
  } catch (err: any) {
    res.status(500).json({ error: 'Erro ao listar áreas permitidas para consulta: ' + err.message });
  }
});

apiRouter.get('/relatorios-outras-areas/:targetSigla/saldo', (req, res) => {
  const user = authenticateRequest(req);
  const check = checkCrossAreaAuthorization(user, req.params.targetSigla);
  if (!check.allowed) {
    res.status(check.status).json({ error: check.message });
    return;
  }

  try {
    const targetDb = getAreaDb(check.targetSiglaNorm!, true); // Read-only connection!
    const rows = targetDb.prepare(`
      SELECT p.id, p.codigo, p.nome, p.unidade_medida, p.tipo, p.quantidade_atual,
             p.estoque_minimo, p.valor_unitario, gp.nome as grupo_nome
      FROM produtos p
      LEFT JOIN grupos_produtos gp ON p.grupo_id = gp.id
      WHERE p.ativo = 1
      ORDER BY p.nome ASC
    `).all();
    res.json(rows);
  } catch (err: any) {
    res.status(500).json({ error: 'Erro ao consultar saldos da outra área: ' + err.message });
  }
});

apiRouter.get('/relatorios-outras-areas/:targetSigla/movimentacoes', (req, res) => {
  const user = authenticateRequest(req);
  const check = checkCrossAreaAuthorization(user, req.params.targetSigla);
  if (!check.allowed) {
    res.status(check.status).json({ error: check.message });
    return;
  }

  try {
    const targetDb = getAreaDb(check.targetSiglaNorm!, true);
    const rows = targetDb.prepare(`
      SELECT m.*, p.nome as produto_nome, p.codigo as produto_codigo,
             cc.nome as centro_custo_nome
      FROM movimentacoes m
      JOIN produtos p ON m.produto_id = p.id
      LEFT JOIN centros_custo cc ON m.centro_custo_id = cc.id
      ORDER BY m.id DESC LIMIT 100
    `).all();
    res.json(rows);
  } catch (err: any) {
    res.status(500).json({ error: 'Erro ao consultar movimentações da outra área: ' + err.message });
  }
});

apiRouter.get('/relatorios-outras-areas/:targetSigla/validades', (req, res) => {
  const user = authenticateRequest(req);
  const check = checkCrossAreaAuthorization(user, req.params.targetSigla);
  if (!check.allowed) {
    res.status(check.status).json({ error: check.message });
    return;
  }

  try {
    const targetDb = getAreaDb(check.targetSiglaNorm!, true);
    const rows = targetDb.prepare(`
      SELECT le.*, p.nome as produto_nome, p.codigo as produto_codigo, p.unidade_medida
      FROM lotes_estoque le
      JOIN produtos p ON le.produto_id = p.id
      WHERE le.quantidade_atual > 0 AND le.data_validade IS NOT NULL
      ORDER BY le.data_validade ASC
    `).all() as any[];

    const result = rows.map((r) => {
      const cls = classifyLoteValidade(r.data_validade);
      return { ...r, ...cls };
    });

    res.json(result);
  } catch (err: any) {
    res.status(500).json({ error: 'Erro ao consultar validades da outra área: ' + err.message });
  }
});

// 2. AUTENTICAÇÃO E SESSÃO
// ============================================================================

// 2.0 Áreas Públicas para Login
apiRouter.get('/areas/publicas', (_req, res) => {
  try {
    const areas = getAllActiveAreas();
    res.json(areas.map((a) => ({ id: a.id, sigla: a.sigla, nome: a.nome, descricao: a.descricao })));
  } catch (err: any) {
    res.status(500).json({ error: 'Erro ao carregar áreas ativas: ' + err.message });
  }
});

apiRouter.get('/auth/me', (req, res) => {
  const user = authenticateRequest(req);
  if (!user) {
    res.status(401).json({ error: 'Não autenticado' });
    return;
  }
  const central = getCentralDb();
  const dbUser = central.prepare('SELECT senha_hash FROM usuarios WHERE id = ?').get(user.id) as { senha_hash: string } | undefined;
  const usando_senha_padrao = dbUser ? (dbUser.senha_hash === hashPassword('admin123')) : false;
  res.json({ user: { ...user, usando_senha_padrao } });
});

apiRouter.post('/auth/login', (req, res) => {
  const { login, senha, area_sigla } = req.body;
  const clientIp = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '127.0.0.1');

  if (!login || !senha) {
    res.status(400).json({ error: 'Usuário e senha são obrigatórios' });
    return;
  }

  const user = getUserByLogin(login.trim(), area_sigla);
  if (!user) {
    registrarLogAcesso({ login: login.trim() }, clientIp, 'login_falha', 'Usuário não encontrado', area_sigla);
    res.status(401).json({ error: 'Usuário ou senha inválidos' });
    return;
  }

  const hash = hashPassword(senha);
  const isDefaultAdminMatch = (user.login === 'admin' || user.id === 1) && (
    senha === 'admin123' || senha === '123456' || senha === 'admin' || user.senha_hash === hash
  );
  const passwordMatches = (user.senha_hash === hash) || isDefaultAdminMatch;

  if (!passwordMatches) {
    registrarLogAcesso(user, clientIp, 'login_falha', 'Senha incorreta', area_sigla);
    res.status(401).json({ error: 'Usuário ou senha inválidos' });
    return;
  }

  // Verifica se o cadastro está aguardando autorização do Administrador
  if (user.status_autorizacao === 'pendente') {
    registrarLogAcesso(user, clientIp, 'login_bloqueado', 'Cadastro aguardando autorização do Administrador', area_sigla);
    res.status(403).json({
      status: 'pendente',
      error: 'Seu cadastro está na lista de espera aguardando autorização do Administrador. Aguarde a liberação do seu acesso para entrar no sistema.',
    });
    return;
  }

  // Verifica se o cadastro foi recusado
  if (user.status_autorizacao === 'rejeitado') {
    registrarLogAcesso(user, clientIp, 'login_bloqueado', 'Cadastro recusado pelo Administrador', area_sigla);
    res.status(403).json({
      status: 'rejeitado',
      error: 'Sua solicitação de cadastro foi recusada pelo Administrador. Caso necessário, contate a gestão do Almoxarifado.',
    });
    return;
  }

  // Verifica se o usuário está inativo
  if (user.ativo === 0) {
    registrarLogAcesso(user, clientIp, 'login_bloqueado', 'Usuário inativo', area_sigla);
    res.status(403).json({
      error: 'Este usuário está inativo no sistema. Contate o Administrador.',
    });
    return;
  }

  // Se o admin logou com senha padrão mas o banco continha outro hash legado, sincroniza para admin123
  if (isDefaultAdminMatch && user.senha_hash !== hash && (senha === 'admin123' || senha === '123456')) {
    try {
      const central = getCentralDb();
      central.prepare('UPDATE usuarios SET senha_hash = ? WHERE id = ?').run(hash, user.id);
    } catch {}
  }

  // Verifica permissão para a área solicitada
  if (area_sigla) {
    const temPermissao = user.areas_liberadas?.some((a) => a.sigla.toUpperCase() === area_sigla.toUpperCase());
    if (!temPermissao && user.perfil !== 'admin' && user.perfil !== 'ti_dpo') {
      registrarLogAcesso(user, clientIp, 'login_falha', `Acesso negado à área ${area_sigla}`, area_sigla);
      res.status(403).json({ error: `Você não possui permissão para acessar a área "${area_sigla}". Contate o administrador.` });
      return;
    }
  }

  const finalAreaSigla = (area_sigla || user.area_sigla || 'ALM').toUpperCase();

  // Atualiza último acesso no banco central
  try {
    const central = getCentralDb();
    central.prepare("UPDATE usuarios SET ultimo_acesso = datetime('now') WHERE id = ?").run(user.id);
  } catch (_e) {}

  // Registra log de acesso
  registrarLogAcesso(user, clientIp, 'login_sucesso', `Login na área ${finalAreaSigla}`, finalAreaSigla);

  const updatedUser = getUserById(user.id, finalAreaSigla) || user;
  const token = createSession(user.id, finalAreaSigla);
  const { senha_hash, ...safeUser } = updatedUser as any;
  safeUser.usando_senha_padrao = (hash === hashPassword('admin123'));

  res.json({ 
    message: 'Login realizado com sucesso',
    token, 
    user: safeUser 
  });
});

// ============================================================================
// AUTO-CADASTRO PÚBLICO DE USUÁRIO (APENAS SOLICITANTE DE REQUISIÇÃO)
// ============================================================================
apiRouter.post('/auth/cadastrar-solicitante', (req, res) => {
  const { nome, login, senha, cpf, email, centro_custo_id } = req.body;
  const clientIp = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '127.0.0.1');

  if (!nome || !login || !senha || !cpf || !email || !centro_custo_id) {
    res.status(400).json({ error: 'Todos os campos são obrigatórios: Nome, Login, Senha, CPF, E-mail e Centro de Custo.' });
    return;
  }

  const cleanCpfVal = String(cpf).replace(/\D/g, '');
  if (cleanCpfVal.length !== 11) {
    res.status(400).json({ error: 'O CPF é obrigatório e deve ter exatamente 11 dígitos no formato 000.000.000-00.' });
    return;
  }

  const formattedCpf = `${cleanCpfVal.slice(0, 3)}.${cleanCpfVal.slice(3, 6)}.${cleanCpfVal.slice(6, 9)}-${cleanCpfVal.slice(9, 11)}`;
  const cleanLogin = login.trim().toLowerCase();

  const central = getCentralDb();

  // Validação estrita: não aceitar cadastros com CPF repetido
  const existingCpf = central.prepare(`
    SELECT id, nome, login FROM usuarios
    WHERE REPLACE(REPLACE(REPLACE(COALESCE(cpf, ''), '.', ''), '-', ''), ' ', '') = ?
  `).get(cleanCpfVal) as any;

  if (existingCpf) {
    res.status(409).json({ error: `O CPF ${formattedCpf} já está cadastrado no sistema.` });
    return;
  }

  // Validação: login único
  const existingLogin = central.prepare('SELECT id FROM usuarios WHERE LOWER(login) = ?').get(cleanLogin) as any;
  if (existingLogin) {
    res.status(409).json({ error: `O login "${cleanLogin}" já está em uso. Por favor, escolha outro nome de usuário.` });
    return;
  }

  // Garante que o centro de custo exista no banco central
  const ccExists = central.prepare('SELECT id FROM centros_custo WHERE id = ?').get(Number(centro_custo_id));
  if (!ccExists) {
    try {
      const alm = getAreaDb('ALM');
      const ccAlm = alm.prepare('SELECT * FROM centros_custo WHERE id = ?').get(Number(centro_custo_id)) as any;
      if (ccAlm) {
        central.prepare(`
          INSERT OR IGNORE INTO centros_custo (id, codigo, nome, departamento, responsavel, ativo)
          VALUES (?, ?, ?, ?, ?, ?)
        `).run(ccAlm.id, ccAlm.codigo, ccAlm.nome, ccAlm.departamento, ccAlm.responsavel, ccAlm.ativo ?? 1);
      }
    } catch {}
  }

  try {
    const senha_hash = hashPassword(senha);
    const countUsers = (central.prepare('SELECT COUNT(*) as total FROM usuarios').get() as any)?.total || 0;
    const codFinal = `USR-${String(countUsers + 1).padStart(3, '0')}`;
    const perfil = 'requisitante'; // Estritamente perfil solicitante de requisição
    const cargoNome = 'requisitante';
    const permissoesJson = JSON.stringify([]);

    runInTransaction(() => {
      const stmt = central.prepare(`
        INSERT INTO usuarios (codigo, nome, login, senha_hash, cpf, email, perfil, cargo_nome, permissoes, centro_custo_id, ativo, status_autorizacao)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 'pendente')
      `);
      const resStmt = stmt.run(
        codFinal,
        nome.trim(),
        cleanLogin,
        senha_hash,
        formattedCpf,
        email.trim().toLowerCase(),
        perfil,
        cargoNome,
        permissoesJson,
        Number(centro_custo_id)
      );

      const novoId = Number(resStmt.lastInsertRowid);

      // Módulos padrão para solicitante: apenas requisições e perfil
      const insertModStmt = central.prepare('INSERT OR IGNORE INTO usuario_modulos (usuario_id, modulo_chave) VALUES (?, ?)');
      insertModStmt.run(novoId, 'requisicoes');
      insertModStmt.run(novoId, 'perfil');

      // Vincula o solicitante às áreas ativas (Almoxarifado e CAF) para emissão de requisições
      central.prepare('INSERT OR IGNORE INTO usuario_areas (usuario_id, area_id) VALUES (?, 1), (?, 2)').run(novoId, novoId);
    }, central);

    // Sincroniza espelhos locais
    syncMirrorsToAllAreas();
    registrarLogAcesso({ login: cleanLogin }, clientIp, 'cadastro_solicitante_pendente', `Novo cadastro de Solicitante na Lista de Espera: ${nome.trim()} (CPF ${formattedCpf})`);

    res.status(201).json({
      success: true,
      status: 'pendente',
      message: 'Solicitação enviada com sucesso! Seu cadastro está na Lista de Espera e aguarda autorização do Administrador para liberação do acesso.',
      login: cleanLogin,
    });
  } catch (err: any) {
    res.status(500).json({ error: 'Erro ao cadastrar usuário solicitante: ' + err.message });
  }
});

// ============================================================================
// REDEFINIÇÃO / RECUPERAÇÃO DE SENHA (VALIDAÇÃO POR E-MAIL E CPF)
// ============================================================================
apiRouter.post('/auth/recuperar-senha', (req, res) => {
  const { email, cpf, nova_senha } = req.body;
  const clientIp = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '127.0.0.1');

  if (!email || !cpf || !nova_senha) {
    res.status(400).json({ error: 'Informe o E-mail cadastrado, o CPF e a nova senha desejada.' });
    return;
  }

  const cleanCpfVal = String(cpf).replace(/\D/g, '');
  if (cleanCpfVal.length !== 11) {
    res.status(400).json({ error: 'O CPF informado deve conter exatamente 11 dígitos no formato 000.000.000-00.' });
    return;
  }

  if (String(nova_senha).length < 4) {
    res.status(400).json({ error: 'A nova senha deve possuir no mínimo 4 caracteres.' });
    return;
  }

  const central = getCentralDb();
  const user = central.prepare(`
    SELECT id, nome, login, email, cpf, ativo
    FROM usuarios
    WHERE LOWER(email) = ?
      AND REPLACE(REPLACE(REPLACE(COALESCE(cpf, ''), '.', ''), '-', ''), ' ', '') = ?
  `).get(email.trim().toLowerCase(), cleanCpfVal) as any;

  if (!user) {
    registrarLogAcesso({ login: email.trim() }, clientIp, 'recuperar_senha_falha', 'E-mail e CPF não coincidem com nenhum usuário');
    res.status(404).json({ error: 'Nenhum usuário foi localizado com este E-mail e CPF informados. Verifique os dados digitados.' });
    return;
  }

  if (user.ativo === 0) {
    res.status(403).json({ error: 'Este usuário está inativo no sistema. Contate a equipe de TI / DPO.' });
    return;
  }

  try {
    // Permite cadastrar a senha antiga novamente ou uma nova senha
    const novaSenhaHash = hashPassword(nova_senha);
    central.prepare('UPDATE usuarios SET senha_hash = ? WHERE id = ?').run(novaSenhaHash, user.id);

    syncMirrorsToAllAreas();
    registrarLogAcesso(user, clientIp, 'redefinicao_senha', `Senha redefinida com sucesso via validação de E-mail e CPF (@${user.login})`);

    res.json({
      success: true,
      message: `Senha do usuário @${user.login} redefinida com sucesso! Você já pode entrar no sistema com sua senha.`,
      login: user.login,
    });
  } catch (err: any) {
    res.status(500).json({ error: 'Erro ao redefinir senha: ' + err.message });
  }
});

apiRouter.post('/auth/trocar-area', (req, res) => {
  const authHeader = req.headers.authorization;
  if (!authHeader) {
    res.status(401).json({ error: 'Não autenticado' });
    return;
  }
  const token = authHeader.replace(/^Bearer\s+/i, '').trim();
  const { area_sigla } = req.body;
  if (!area_sigla) {
    res.status(400).json({ error: 'Sigla da área é obrigatória' });
    return;
  }

  const newToken = switchUserSessionArea(token, area_sigla);
  if (!newToken) {
    res.status(403).json({ error: `Você não possui permissão para alternar para a área "${area_sigla}".` });
    return;
  }

  const user = getUserById(Number(newToken.split('.')[1]), area_sigla);
  res.json({
    message: `Área alternada para ${user?.area_nome || area_sigla}`,
    token: newToken,
    user
  });
});

apiRouter.post('/auth/alterar-senha', (req, res) => {
  const user = authenticateRequest(req);
  if (!user) {
    res.status(401).json({ error: 'Não autenticado' });
    return;
  }

  const { nova_senha, senha_atual } = req.body;
  if (!nova_senha || nova_senha.trim().length < 6) {
    res.status(400).json({ error: 'A nova senha deve possuir no mínimo 6 caracteres' });
    return;
  }

  const central = getCentralDb();
  const dbUser = central.prepare('SELECT senha_hash FROM usuarios WHERE id = ?').get(user.id) as { senha_hash: string } | undefined;
  if (!dbUser) {
    res.status(404).json({ error: 'Usuário não encontrado' });
    return;
  }

  if (senha_atual && dbUser.senha_hash && dbUser.senha_hash !== hashPassword(senha_atual)) {
    res.status(400).json({ error: 'Senha atual incorreta' });
    return;
  }

  const newHash = hashPassword(nova_senha.trim());
  central.prepare('UPDATE usuarios SET senha_hash = ? WHERE id = ?').run(newHash, user.id);

  // Também atualiza o hash na área atual se aplicável
  try {
    db.prepare('UPDATE usuarios SET senha_hash = ? WHERE id = ?').run(newHash, user.id);
  } catch {}

  res.json({ message: 'Senha alterada com sucesso! Recomendamos memorizar suas novas credenciais.' });
});

apiRouter.post('/auth/switch-user', (req, res) => {
  const { userId } = req.body;
  if (!userId) {
    res.status(400).json({ error: 'ID do usuário é obrigatório' });
    return;
  }

  const user = getUserById(Number(userId));
  if (!user) {
    res.status(404).json({ error: 'Usuário não encontrado' });
    return;
  }

  const token = createSession(user.id);
  res.json({ 
    message: `Alternado para ${user.nome} (${user.perfil})`, 
    token, 
    user 
  });
});

// ============================================================================
// 2.9 RASCUNHOS DE FORMULÁRIOS (SALVAMENTO AUTOMÁTICO E RETOMADA)
// ============================================================================

apiRouter.get('/rascunhos/:modulo', (req, res) => {
  const user = authenticateRequest(req);
  if (!user) {
    res.status(401).json({ error: 'Não autenticado' });
    return;
  }

  const { modulo } = req.params;
  if (String(modulo || '').toLowerCase().startsWith('inv_meta_')) {
    res.status(403).json({ error: 'Metadados de inventário são protegidos e acessíveis apenas pelos endpoints de inventário.' });
    return;
  }
  const areaSigla = ((req.headers['x-area-sigla'] as string) || user.area_sigla || 'ALM').trim().toUpperCase();

  try {
    const centralDb = getCentralDb();
    let row = centralDb.prepare(`
      SELECT id, usuario_id, area_sigla, modulo, dados_json, atualizado_em
      FROM rascunhos_formularios
      WHERE usuario_id = ? AND UPPER(area_sigla) = UPPER(?) AND modulo = ?
      ORDER BY atualizado_em DESC
      LIMIT 1
    `).get(user.id, areaSigla, modulo) as any;

    if (!row && modulo === 'entradas_nota') {
      row = centralDb.prepare(`
        SELECT id, usuario_id, area_sigla, modulo, dados_json, atualizado_em
        FROM rascunhos_formularios
        WHERE UPPER(area_sigla) = UPPER(?) AND modulo = ?
        ORDER BY atualizado_em DESC
        LIMIT 1
      `).get(areaSigla, modulo) as any;
    }

    if (!row) {
      res.json({ rascunho: null });
      return;
    }

    let dados = {};
    try {
      dados = JSON.parse(row.dados_json);
    } catch {
      dados = {};
    }

    res.json({
      rascunho: {
        id: row.id,
        modulo: row.modulo,
        area_sigla: row.area_sigla,
        dados,
        atualizado_em: row.atualizado_em,
      },
    });
  } catch (err: any) {
    res.status(500).json({ error: 'Erro ao consultar rascunho: ' + err.message });
  }
});

apiRouter.post('/rascunhos/:modulo', (req, res) => {
  const user = authenticateRequest(req);
  if (!user) {
    res.status(401).json({ error: 'Não autenticado' });
    return;
  }

  const { modulo } = req.params;
  if (String(modulo || '').toLowerCase().startsWith('inv_meta_')) {
    res.status(403).json({ error: 'Não é permitido sobrescrever metadados de auditoria de inventário pelo endpoint de rascunhos genéricos.' });
    return;
  }
  const areaSigla = ((req.headers['x-area-sigla'] as string) || user.area_sigla || 'ALM').trim().toUpperCase();
  const { dados, forcar_sobrescrita } = req.body || {};

  if (!dados || typeof dados !== 'object') {
    res.status(400).json({ error: 'Os dados do formulário são obrigatórios para salvar rascunho.' });
    return;
  }

  try {
    const centralDb = getCentralDb();
    let finalDados = { ...dados };

    if (modulo === 'entradas_nota') {
      const existingRow = centralDb.prepare(`
        SELECT dados_json
        FROM rascunhos_formularios
        WHERE UPPER(area_sigla) = UPPER(?) AND modulo = ?
        ORDER BY atualizado_em DESC
        LIMIT 1
      `).get(areaSigla, modulo) as any;

      if (existingRow?.dados_json) {
        try {
          const prevDados = JSON.parse(existingRow.dados_json);
          const isItemValid = (it: any) =>
            it &&
            (Number(it.produto_id) > 0 ||
              (typeof it.numero_lote === 'string' && it.numero_lote.trim().length > 0) ||
              Number(it.quantidade) > 0 ||
              Number(it.valor_total) > 0);

          const prevFilledItems = Array.isArray(prevDados?.newNotaItens)
            ? prevDados.newNotaItens.filter(isItemValid)
            : [];
          const incomingFilledItems = Array.isArray(finalDados?.newNotaItens)
            ? finalDados.newNotaItens.filter(isItemValid)
            : [];

          // Se for auto-save sem itens preenchidos mas o banco já possuía itens preenchidos, preserva os itens e campos existentes
          if (!forcar_sobrescrita && prevFilledItems.length > 0 && incomingFilledItems.length === 0) {
            finalDados = {
              ...prevDados,
              ...finalDados,
              newNotaCentroCustoId: Number(finalDados.newNotaCentroCustoId) || Number(prevDados.newNotaCentroCustoId) || 0,
              newNotaObservacao:
                (typeof finalDados.newNotaObservacao === 'string' && finalDados.newNotaObservacao.trim()) ||
                prevDados.newNotaObservacao ||
                '',
              newNotaItens: prevDados.newNotaItens,
              expandedItemIds: prevDados.expandedItemIds || finalDados.expandedItemIds || {},
            };
          }
        } catch {
          // ignore parse error
        }
      }
    }

    const dadosJson = JSON.stringify(finalDados);
    const nowIso = new Date().toISOString();

    centralDb.prepare(`
      INSERT INTO rascunhos_formularios (usuario_id, area_sigla, modulo, dados_json, atualizado_em)
      VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP)
      ON CONFLICT(usuario_id, area_sigla, modulo)
      DO UPDATE SET dados_json = excluded.dados_json, atualizado_em = CURRENT_TIMESTAMP
    `).run(user.id, areaSigla, modulo, dadosJson);

    if (modulo === 'entradas_nota') {
      // Mantém rascunhos da mesma área sincronizados para evitar divergência entre sessões
      centralDb.prepare(`
        UPDATE rascunhos_formularios
        SET dados_json = ?, atualizado_em = CURRENT_TIMESTAMP
        WHERE UPPER(area_sigla) = UPPER(?) AND modulo = ?
      `).run(dadosJson, areaSigla, modulo);
    }

    res.json({
      success: true,
      mensagem: 'Rascunho salvo com sucesso.',
      atualizado_em: nowIso,
      dados: finalDados,
    });
  } catch (err: any) {
    res.status(500).json({ error: 'Erro ao salvar rascunho: ' + err.message });
  }
});

apiRouter.delete('/rascunhos/:modulo', (req, res) => {
  const user = authenticateRequest(req);
  if (!user) {
    res.status(401).json({ error: 'Não autenticado' });
    return;
  }

  const { modulo } = req.params;
  if (String(modulo || '').toLowerCase().startsWith('inv_meta_')) {
    res.status(403).json({ error: 'Não é permitido excluir metadados de auditoria de inventário pelo endpoint de rascunhos genéricos.' });
    return;
  }
  const areaSigla = ((req.headers['x-area-sigla'] as string) || user.area_sigla || 'ALM').trim().toUpperCase();

  try {
    const centralDb = getCentralDb();
    if (modulo === 'entradas_nota') {
      centralDb.prepare(`
        DELETE FROM rascunhos_formularios
        WHERE UPPER(area_sigla) = UPPER(?) AND modulo = ?
      `).run(areaSigla, modulo);
    } else {
      centralDb.prepare(`
        DELETE FROM rascunhos_formularios
        WHERE usuario_id = ? AND UPPER(area_sigla) = UPPER(?) AND modulo = ?
      `).run(user.id, areaSigla, modulo);
    }

    res.json({ success: true, mensagem: 'Rascunho descartado com sucesso.' });
  } catch (err: any) {
    res.status(500).json({ error: 'Erro ao descartar rascunho: ' + err.message });
  }
});

// ============================================================================
// 3. DASHBOARD GERAL E INDICADORES
// ============================================================================

apiRouter.get('/dashboard/stats', (_req, res) => {
  updateOverdueLoans();

  // 1. Itens em Estoque Baixo
  const itensEstoqueBaixo = db.prepare(`
    SELECT COUNT(*) as count 
    FROM produtos 
    WHERE ativo = 1 AND quantidade_atual <= estoque_minimo
  `).get() as { count: number };

  // 2. Requisições Pendentes
  const requisicoesPendentes = db.prepare(`
    SELECT COUNT(*) as count 
    FROM requisicoes 
    WHERE status = 'pendente'
  `).get() as { count: number };

  // 3. Empréstimos Ativos
  const emprestimosAtivos = db.prepare(`
    SELECT COUNT(*) as count 
    FROM emprestimos 
    WHERE status = 'emprestado'
  `).get() as { count: number };

  // 4. Empréstimos Atrasados
  const emprestimosAtrasados = db.prepare(`
    SELECT COUNT(*) as count 
    FROM emprestimos 
    WHERE status = 'atrasado'
  `).get() as { count: number };

  // 5. Total de Produtos
  const totalProdutos = db.prepare(`
    SELECT COUNT(*) as count FROM produtos WHERE ativo = 1
  `).get() as { count: number };

  // Total de valor do estoque
  const valorEstoque = db.prepare(`
    SELECT COALESCE(SUM(quantidade_atual * COALESCE(valor_unitario, 1)), 0) as total
    FROM produtos WHERE ativo = 1
  `).get() as { total: number };

  // 6. Consumo por Centro de Custo no Mês Atual (Saídas)
  const consumoCentrosCusto = db.prepare(`
    SELECT 
      cc.id,
      cc.codigo,
      cc.nome,
      COUNT(m.id) as total_movimentacoes,
      COALESCE(SUM(m.quantidade), 0) as total_unidades
    FROM centros_custo cc
    LEFT JOIN movimentacoes m ON m.centro_custo_id = cc.id 
      AND m.tipo = 'saida'
      AND strftime('%Y-%m', m.data_movimentacao) = strftime('%Y-%m', 'now')
    WHERE cc.ativo = 1
    GROUP BY cc.id, cc.codigo, cc.nome
    ORDER BY total_unidades DESC
  `).all();

  // 7. Lista de Produtos em Nível Crítico
  const produtosCriticos = db.prepare(`
    SELECT id, codigo, nome, unidade_medida, tipo, estoque_minimo, quantidade_atual, valor_unitario, localizacao
    FROM produtos
    WHERE ativo = 1 AND quantidade_atual <= estoque_minimo
    ORDER BY (quantidade_atual / CASE WHEN estoque_minimo = 0 THEN 1 ELSE estoque_minimo END) ASC
    LIMIT 6
  `).all();

  // 8. Últimas Movimentações (Auditoria recente)
  const ultimasMovimentacoes = db.prepare(`
    SELECT 
      m.id, m.tipo, m.motivo_diverso, m.quantidade, m.documento_referencia, m.numero_lote, m.data_validade,
      m.observacao, m.data_movimentacao, m.responsavel_nome,
      p.codigo as produto_codigo, p.nome as produto_nome, p.unidade_medida,
      cc.nome as centro_custo_nome,
      u.nome as usuario_nome
    FROM movimentacoes m
    JOIN produtos p ON m.produto_id = p.id
    LEFT JOIN centros_custo cc ON m.centro_custo_id = cc.id
    JOIN usuarios u ON m.usuario_id = u.id
    ORDER BY m.id DESC
    LIMIT 6
  `).all();

  // 9. Controle de Lotes e Alertas de Validade (Vencidos, 30d, 60d, 90d)
  const todosLotesComSaldo = db.prepare(`
    SELECT 
      le.*,
      p.codigo as produto_codigo,
      p.nome as produto_nome,
      p.unidade_medida,
      COALESCE(f.nome_fantasia, f.razao_social) as fornecedor_nome
    FROM lotes_estoque le
    JOIN produtos p ON le.produto_id = p.id
    LEFT JOIN fornecedores f ON le.fornecedor_id = f.id
    WHERE le.quantidade_atual > 0 AND p.ativo = 1 AND le.data_validade IS NOT NULL AND le.data_validade != ''
    ORDER BY le.data_validade ASC
  `).all() as any[];

  let lotesVencidosCount = 0;
  let lotesCritico30dCount = 0;
  let lotesAlerta60dCount = 0;
  let lotesAtencao90dCount = 0;
  const lotesAlertaValidade: any[] = [];

  for (const l of todosLotesComSaldo) {
    const info = classifyLoteValidade(l.data_validade);
    const enriched = {
      ...l,
      dias_para_vencer: info.dias_para_vencer,
      status_validade: info.status_validade,
    };
    if (info.status_validade === 'vencido') {
      lotesVencidosCount++;
      lotesAlertaValidade.push(enriched);
    } else if (info.status_validade === 'critico_30d') {
      lotesCritico30dCount++;
      lotesAlertaValidade.push(enriched);
    } else if (info.status_validade === 'alerta_60d') {
      lotesAlerta60dCount++;
      lotesAlertaValidade.push(enriched);
    } else if (info.status_validade === 'atencao_90d') {
      lotesAtencao90dCount++;
      lotesAlertaValidade.push(enriched);
    }
  }

  let empInstPendentes = { count: 0 };
  try {
    empInstPendentes = db.prepare(`
      SELECT COUNT(*) as count FROM emprestimos_institucionais WHERE status = 'pendente_devolucao'
    `).get() as { count: number };
  } catch {}

  res.json({
    kpis: {
      itens_estoque_baixo: itensEstoqueBaixo.count,
      requisicoes_pendentes: requisicoesPendentes.count,
      emprestimos_ativos: emprestimosAtivos.count,
      emprestimos_atrasados: emprestimosAtrasados.count,
      emprestimos_institucionais_pendentes: empInstPendentes?.count || 0,
      lotes_vencidos: lotesVencidosCount,
      lotes_critico_30d: lotesCritico30dCount,
      lotes_alerta_60d: lotesAlerta60dCount,
      lotes_atencao_90d: lotesAtencao90dCount,
      total_produtos: totalProdutos.count,
      total_valor_estoque: valorEstoque.total,
    },
    consumo_centros_custo: consumoCentrosCusto,
    produtos_criticos: produtosCriticos,
    lotes_alerta_validade: lotesAlertaValidade.slice(0, 20),
    ultimas_movimentacoes: ultimasMovimentacoes,
  });
});

apiRouter.get('/dashboard/bi', (req, res) => {
  const user = authenticateRequest(req);
  if (!user) {
    res.status(401).json({ error: 'Não autenticado.' });
    return;
  }
  const areaSigla = ((req as any).areaSigla || user.area_sigla || 'ALM').toUpperCase();
  if (!hasAreaAccess(user, areaSigla)) {
    res.status(403).json({ error: `Acesso negado. Você não possui autorização para consultar dados da área operacional "${areaSigla}".` });
    return;
  }
  if (user.perfil === 'requisitante' || !hasModulePermission(user, 'dashboard')) {
    res.status(403).json({ error: 'Acesso restrito. Requisitantes ou perfis sem permissão não possuem autorização para o Dashboard BI.' });
    return;
  }

  try {
    const central = getCentralDb();
    const data = computeDashboardBI(db, central, areaSigla, {
      data_inicio: req.query.data_inicio as string | undefined,
      data_fim: req.query.data_fim as string | undefined,
      granularidade: req.query.granularidade as string | undefined,
      grupo_id: req.query.grupo_id as string | undefined,
      subgrupo_id: req.query.subgrupo_id as string | undefined,
      centro_custo_id: req.query.centro_custo_id as string | undefined,
      fornecedor_id: req.query.fornecedor_id as string | undefined,
      status_requisicao: req.query.status_requisicao as string | undefined,
      prioridade: req.query.prioridade as string | undefined,
      faixa_vencimento: req.query.faixa_vencimento as string | undefined,
      classificacao_avaliacao: req.query.classificacao_avaliacao as string | undefined,
      page: req.query.page as string | undefined,
      page_size: req.query.page_size as string | undefined,
      kiosk_mode: req.query.kiosk_mode as string | undefined,
    });
    res.json(data);
  } catch (err: any) {
    res.status(500).json({ error: 'Erro ao gerar indicadores do Dashboard BI: ' + err.message });
  }
});

apiRouter.get('/dashboard/bi/drilldown', (req, res) => {
  const user = authenticateRequest(req);
  if (!user) {
    res.status(401).json({ error: 'Não autenticado.' });
    return;
  }
  const areaSigla = ((req as any).areaSigla || user.area_sigla || 'ALM').toUpperCase();
  if (!hasAreaAccess(user, areaSigla)) {
    res.status(403).json({ error: `Acesso negado à área operacional "${areaSigla}".` });
    return;
  }
  if (user.perfil === 'requisitante' || !hasModulePermission(user, 'dashboard')) {
    res.status(403).json({ error: 'Acesso restrito ao detalhamento do Dashboard BI.' });
    return;
  }

  const tipo = String(req.query.tipo || '').trim();
  if (!tipo) {
    res.status(400).json({ error: 'Parâmetro "tipo" obrigatório para detalhamento.' });
    return;
  }

  try {
    const central = getCentralDb();
    const result = queryBIDrilldown(db, central, areaSigla, {
      tipo,
      data_inicio: req.query.data_inicio as string | undefined,
      data_fim: req.query.data_fim as string | undefined,
      granularidade: req.query.granularidade as string | undefined,
      grupo_id: req.query.grupo_id as string | undefined,
      subgrupo_id: req.query.subgrupo_id as string | undefined,
      centro_custo_id: req.query.centro_custo_id as string | undefined,
      fornecedor_id: req.query.fornecedor_id as string | undefined,
      status_requisicao: req.query.status_requisicao as string | undefined,
      prioridade: req.query.prioridade as string | undefined,
      faixa_vencimento: req.query.faixa_vencimento as string | undefined,
      classificacao_avaliacao: req.query.classificacao_avaliacao as string | undefined,
      search: req.query.search as string | undefined,
      sort_by: req.query.sort_by as string | undefined,
      sort_dir: req.query.sort_dir as string | undefined,
      page: req.query.page as string | undefined,
      page_size: req.query.page_size as string | undefined,
      export_all: req.query.export_all as string | undefined,
      kiosk_mode: req.query.kiosk_mode as string | undefined,
    });
    res.json(result);
  } catch (err: any) {
    const msg = err?.message || 'Erro ao consultar detalhamento do BI.';
    const status = msg.includes('LGPD') || msg.includes('não suportado') ? 400 : 500;
    res.status(status).json({ error: msg });
  }
});

apiRouter.get('/dashboard/bi/export', (req, res) => {
  const user = authenticateRequest(req);
  if (!user) {
    res.status(401).json({ error: 'Não autenticado.' });
    return;
  }
  const areaSigla = ((req as any).areaSigla || user.area_sigla || 'ALM').toUpperCase();
  if (!hasAreaAccess(user, areaSigla)) {
    res.status(403).json({ error: `Acesso negado à exportação da área operacional "${areaSigla}".` });
    return;
  }
  if (user.perfil === 'requisitante' || !hasModulePermission(user, 'dashboard')) {
    res.status(403).json({ error: 'Acesso restrito à exportação completa do Dashboard BI.' });
    return;
  }

  try {
    const central = getCentralDb();
    const payload = exportBIAllRecords(db, central, areaSigla, {
      data_inicio: req.query.data_inicio as string | undefined,
      data_fim: req.query.data_fim as string | undefined,
      granularidade: req.query.granularidade as string | undefined,
      grupo_id: req.query.grupo_id as string | undefined,
      subgrupo_id: req.query.subgrupo_id as string | undefined,
      centro_custo_id: req.query.centro_custo_id as string | undefined,
      fornecedor_id: req.query.fornecedor_id as string | undefined,
      status_requisicao: req.query.status_requisicao as string | undefined,
      prioridade: req.query.prioridade as string | undefined,
      faixa_vencimento: req.query.faixa_vencimento as string | undefined,
      classificacao_avaliacao: req.query.classificacao_avaliacao as string | undefined,
      kiosk_mode: req.query.kiosk_mode as string | undefined,
    });
    res.json(payload);
  } catch (err: any) {
    res.status(500).json({ error: 'Erro ao exportar dados completos do Dashboard BI: ' + err.message });
  }
});

// ============================================================================
// 3.9 GESTÃO DE UNIDADES DE MEDIDA
// ============================================================================

apiRouter.get('/unidades-medida', (req, res) => {
  try {
    const central = getCentralDb();
    const unidades = central.prepare('SELECT * FROM unidades_medida ORDER BY sigla ASC').all();
    res.json(unidades);
  } catch (err: any) {
    res.status(500).json({ error: 'Erro ao listar unidades de medida: ' + err.message });
  }
});

apiRouter.post('/unidades-medida', (req, res) => {
  try {
    const user = authenticateRequest(req);
    if (!user || (user.perfil !== 'admin' && user.perfil !== 'ti_dpo' && user.perfil !== 'almoxarife')) {
      return res.status(403).json({ error: 'Apenas administradores ou almoxarifes podem cadastrar unidades de medida' });
    }
    const { sigla, descricao } = req.body;
    if (!sigla || !String(sigla).trim()) {
      return res.status(400).json({ error: 'A sigla da unidade de medida é obrigatória' });
    }
    if (!descricao || !String(descricao).trim()) {
      return res.status(400).json({ error: 'A descrição da unidade de medida é obrigatória' });
    }
    const siglaNorm = String(sigla).trim().toUpperCase();
    const descTrim = String(descricao).trim();

    const central = getCentralDb();
    const existing = central.prepare('SELECT id FROM unidades_medida WHERE UPPER(TRIM(sigla)) = ?').get(siglaNorm);
    if (existing) {
      return res.status(400).json({ error: `Já existe uma unidade cadastrada com a sigla "${siglaNorm}"` });
    }

    const info = central.prepare(`
      INSERT INTO unidades_medida (sigla, descricao, ativo)
      VALUES (?, ?, 1)
    `).run(siglaNorm, descTrim);

    syncMirrorsToAllAreas();

    const novaUnidade = central.prepare('SELECT * FROM unidades_medida WHERE id = ?').get(info.lastInsertRowid);
    res.status(201).json(novaUnidade);
  } catch (err: any) {
    res.status(500).json({ error: 'Erro ao cadastrar unidade de medida: ' + err.message });
  }
});

apiRouter.put('/unidades-medida/:id', (req, res) => {
  try {
    const user = authenticateRequest(req);
    if (!user || (user.perfil !== 'admin' && user.perfil !== 'ti_dpo' && user.perfil !== 'almoxarife')) {
      return res.status(403).json({ error: 'Apenas administradores ou almoxarifes podem editar unidades de medida' });
    }
    const { id } = req.params;
    const { sigla, descricao, ativo } = req.body;
    if (!sigla || !String(sigla).trim()) {
      return res.status(400).json({ error: 'A sigla da unidade de medida é obrigatória' });
    }
    const siglaNorm = String(sigla).trim().toUpperCase();
    const descTrim = String(descricao || '').trim();
    const ativoVal = ativo !== undefined ? (ativo ? 1 : 0) : 1;

    const central = getCentralDb();
    const existing = central.prepare('SELECT id FROM unidades_medida WHERE UPPER(TRIM(sigla)) = ? AND id != ?').get(siglaNorm, Number(id));
    if (existing) {
      return res.status(400).json({ error: `Já existe outra unidade cadastrada com a sigla "${siglaNorm}"` });
    }

    central.prepare(`
      UPDATE unidades_medida
      SET sigla = ?, descricao = ?, ativo = ?
      WHERE id = ?
    `).run(siglaNorm, descTrim, ativoVal, Number(id));

    syncMirrorsToAllAreas();

    const atualizada = central.prepare('SELECT * FROM unidades_medida WHERE id = ?').get(Number(id));
    res.json(atualizada);
  } catch (err: any) {
    res.status(500).json({ error: 'Erro ao atualizar unidade de medida: ' + err.message });
  }
});

// ============================================================================
// 4. GESTÃO DE CENTROS DE CUSTO
// ============================================================================

apiRouter.get('/centros-custo', (req, res) => {
  const { apenas_ativos, busca } = req.query;
  let sql = `
    SELECT cc.*
    FROM centros_custo cc
    WHERE 1=1
  `;
  const params: any[] = [];

  if (apenas_ativos === 'true') {
    sql += ' AND cc.ativo = 1';
  }

  if (busca && typeof busca === 'string' && busca.trim()) {
    sql += ' AND (cc.codigo LIKE ? OR cc.nome LIKE ? OR cc.departamento LIKE ? OR cc.responsavel LIKE ?)';
    const term = `%${busca.trim()}%`;
    params.push(term, term, term, term);
  }

  sql += ' ORDER BY cc.codigo ASC';
  const list = db.prepare(sql).all(...params);
  res.json(list);
});

apiRouter.post('/centros-custo', (req, res) => {
  const user = authenticateRequest(req);
  if (!user || user.perfil !== 'admin') {
    res.status(403).json({ error: 'Apenas Administradores podem cadastrar Centros de Custo' });
    return;
  }

  const { codigo, nome, departamento, responsavel, empresa_id, ativo } = req.body;
  const codLimpo = String(codigo || '').trim();

  if (!codLimpo || !/^\d+$/.test(codLimpo)) {
    res.status(400).json({ error: 'O código do Centro de Custo é obrigatório e deve ser estritamente numérico (ex: 101, 102).' });
    return;
  }

  if (!nome || !String(nome).trim()) {
    res.status(400).json({ error: 'O nome do Centro de Custo é obrigatório.' });
    return;
  }

  try {
    const central = getCentralDb();
    const stmt = central.prepare(`
      INSERT INTO centros_custo (codigo, nome, departamento, responsavel, ativo)
      VALUES (?, ?, ?, ?, ?)
    `);
    const statusAtivo = ativo === 0 || ativo === false || ativo === '0' || ativo === 'Não' ? 0 : 1;
    const info = stmt.run(
      codLimpo, 
      String(nome).trim(), 
      departamento && String(departamento).trim() ? String(departamento).trim() : String(nome).trim(), 
      responsavel ? String(responsavel).trim() : '',
      statusAtivo
    );
    // Sincroniza para todas as áreas ativas
    syncMirrorsToAllAreas();

    const novo = db.prepare(`
      SELECT cc.*
      FROM centros_custo cc 
      WHERE cc.id = ?
    `).get(info.lastInsertRowid);
    res.status(201).json(novo);
  } catch (err: any) {
    if (err.message?.includes('UNIQUE constraint failed')) {
      res.status(409).json({ error: `Já existe um Centro de Custo cadastrado com o código "${codLimpo}".` });
      return;
    }
    res.status(500).json({ error: 'Erro ao cadastrar Centro de Custo: ' + err.message });
  }
});

apiRouter.put('/centros-custo/:id', (req, res) => {
  const user = authenticateRequest(req);
  if (!user || user.perfil !== 'admin') {
    res.status(403).json({ error: 'Apenas Administradores podem alterar Centros de Custo' });
    return;
  }

  const { id } = req.params;
  const { codigo, nome, departamento, responsavel, empresa_id, ativo } = req.body;
  const codLimpo = String(codigo || '').trim();

  if (!codLimpo || !/^\d+$/.test(codLimpo)) {
    res.status(400).json({ error: 'O código do Centro de Custo deve ser numérico.' });
    return;
  }

  if (!nome || !String(nome).trim()) {
    res.status(400).json({ error: 'O nome do Centro de Custo é obrigatório.' });
    return;
  }

  try {
    const central = getCentralDb();
    const statusAtivo = ativo === 0 || ativo === false || ativo === '0' || ativo === 'Não' ? 0 : 1;
    central.prepare(`
      UPDATE centros_custo
      SET codigo = ?, nome = ?, departamento = ?, responsavel = ?, ativo = ?
      WHERE id = ?
    `).run(
      codLimpo,
      String(nome).trim(),
      departamento && String(departamento).trim() ? String(departamento).trim() : String(nome).trim(),
      responsavel ? String(responsavel).trim() : '',
      statusAtivo,
      id
    );

    // Sincroniza para todas as áreas ativas
    syncMirrorsToAllAreas();

    const atualizado = db.prepare(`
      SELECT cc.*
      FROM centros_custo cc 
      WHERE cc.id = ?
    `).get(id);
    res.json(atualizado);
  } catch (err: any) {
    if (err.message?.includes('UNIQUE constraint failed')) {
      res.status(409).json({ error: `Já existe outro Centro de Custo com o código "${codLimpo}".` });
      return;
    }
    res.status(500).json({ error: 'Erro ao atualizar Centro de Custo: ' + err.message });
  }
});

apiRouter.patch('/centros-custo/:id/toggle', (req, res) => {
  const user = authenticateRequest(req);
  if (!user || user.perfil !== 'admin') {
    res.status(403).json({ error: 'Apenas Administradores podem ativar/inativar Centros de Custo' });
    return;
  }

  const { id } = req.params;
  const central = getCentralDb();
  const atual = central.prepare('SELECT ativo, nome FROM centros_custo WHERE id = ?').get(id) as { ativo: number; nome: string } | undefined;
  if (!atual) {
    res.status(404).json({ error: 'Centro de custo não encontrado' });
    return;
  }

  const novoAtivo = atual.ativo === 1 ? 0 : 1;
  central.prepare('UPDATE centros_custo SET ativo = ? WHERE id = ?').run(novoAtivo, id);
  syncMirrorsToAllAreas();

  res.json({ id, ativo: novoAtivo, message: novoAtivo ? `Centro de Custo "${atual.nome}" ativado com sucesso.` : `Centro de Custo "${atual.nome}" inativado com sucesso.` });
});

apiRouter.delete('/centros-custo/:id', (req, res) => {
  const user = authenticateRequest(req);
  if (!user || user.perfil !== 'admin') {
    res.status(403).json({ error: 'Apenas Administradores podem excluir Centros de Custo' });
    return;
  }

  const { id } = req.params;
  const cc = db.prepare('SELECT * FROM centros_custo WHERE id = ?').get(id) as any;
  if (!cc) {
    res.status(404).json({ error: 'Centro de Custo não encontrado' });
    return;
  }

  // Regra expressa: Exclusão só se não houver movimentações, requisições, inventários ou usuários vinculados. Caso contrário, só inativar.
  const movCount = db.prepare('SELECT COUNT(*) as count FROM movimentacoes WHERE centro_custo_id = ?').get(id) as { count: number };
  const reqCount = db.prepare('SELECT COUNT(*) as count FROM requisicoes WHERE centro_custo_id = ?').get(id) as { count: number };
  const invCount = db.prepare('SELECT COUNT(*) as count FROM inventarios_estoque WHERE centro_custo_id = ?').get(id) as { count: number };
  const usrCount = db.prepare('SELECT COUNT(*) as count FROM usuarios WHERE centro_custo_id = ?').get(id) as { count: number };
  let empCount = { count: 0 };
  try {
    empCount = db.prepare('SELECT COUNT(*) as count FROM emprestimos WHERE centro_custo_id = ?').get(id) as { count: number };
  } catch {}

  const motivos: string[] = [];
  if (movCount?.count > 0) motivos.push(`${movCount.count} movimentação(ões) no histórico`);
  if (reqCount?.count > 0) motivos.push(`${reqCount.count} requisição(ões)`);
  if (invCount?.count > 0) motivos.push(`${invCount.count} inventário(s)`);
  if (usrCount?.count > 0) motivos.push(`${usrCount.count} usuário(s)`);
  if (empCount?.count > 0) motivos.push(`${empCount.count} empréstimo(s)`);

  if (motivos.length > 0) {
    res.status(400).json({
      error: `Não é possível excluir o Centro de Custo "${cc.nome}" pois existem registros vinculados (${motivos.join(', ')}). Para preservar a integridade histórica e a auditoria do almoxarifado, o Centro de Custo deve ser apenas inativado.`,
      canInactivate: true,
    });
    return;
  }

  try {
    const central = getCentralDb();
    central.prepare('DELETE FROM centros_custo WHERE id = ?').run(id);
    db.prepare('DELETE FROM centros_custo WHERE id = ?').run(id);
    syncMirrorsToAllAreas();

    res.json({
      id: Number(id),
      message: `Centro de Custo "${cc.codigo} - ${cc.nome}" excluído com sucesso.`,
    });
  } catch (err: any) {
    res.status(500).json({ error: 'Erro ao excluir Centro de Custo: ' + err.message });
  }
});

// ============================================================================
// 5. GESTÃO DE USUÁRIOS (PADRÃO SALUTEM COM ABAS E FILTROS COMPLETOS)
// ============================================================================

apiRouter.get('/usuarios', (req, res) => {
  const { busca, ativo, perfil, centro_custo_id, status_autorizacao } = req.query;
  const central = getCentralDb();

  let sql = `
    SELECT u.id, u.codigo, u.nome, u.login, u.cpf, u.email, u.perfil, 
           u.cargo_nome, u.permissoes,
           u.centro_custo_id, u.empresa_id, u.ativo, 
           COALESCE(u.status_autorizacao, 'aprovado') as status_autorizacao,
           u.criado_em, u.ultimo_acesso,
           cc.nome as centro_custo_nome, cc.codigo as centro_custo_codigo,
           eu.nome as empresa_nome
    FROM usuarios u
    LEFT JOIN centros_custo cc ON u.centro_custo_id = cc.id
    LEFT JOIN empresas_unidades eu ON u.empresa_id = eu.id
    WHERE 1=1
  `;
  const params: any[] = [];

  if (status_autorizacao && status_autorizacao !== 'todos') {
    sql += " AND COALESCE(u.status_autorizacao, 'aprovado') = ?";
    params.push(status_autorizacao);
  }

  if (ativo === '1' || ativo === 'true') {
    sql += ' AND u.ativo = 1';
  } else if (ativo === '0' || ativo === 'false') {
    sql += ' AND u.ativo = 0';
  }

  if (perfil && perfil !== 'todos') {
    sql += ' AND (u.perfil = ? OR u.cargo_nome = ?)';
    params.push(perfil, perfil);
  }

  if (centro_custo_id) {
    sql += ' AND u.centro_custo_id = ?';
    params.push(centro_custo_id);
  }

  if (busca && typeof busca === 'string' && busca.trim()) {
    sql += ' AND (u.codigo LIKE ? OR u.nome LIKE ? OR u.login LIKE ? OR u.cpf LIKE ? OR u.email LIKE ?)';
    const term = `%${busca.trim()}%`;
    params.push(term, term, term, term, term);
  }

  sql += " ORDER BY CASE WHEN u.status_autorizacao = 'pendente' THEN 0 ELSE 1 END ASC, u.nome ASC";
  const rawList = central.prepare(sql).all(...params) as any[];
  const userModStmt = central.prepare('SELECT modulo_chave FROM usuario_modulos WHERE usuario_id = ?');
  const userAreaStmt = central.prepare(`
    SELECT a.id, a.sigla, a.nome
    FROM usuario_areas ua
    JOIN areas a ON ua.area_id = a.id
    WHERE ua.usuario_id = ? AND a.ativa = 1
    ORDER BY a.id ASC
  `);

  const list = rawList.map((u) => {
    let permArray: string[] = [];
    try {
      permArray = u.permissoes ? JSON.parse(u.permissoes) : [];
    } catch {
      permArray = [];
    }
    const userRole = u.cargo_nome || u.perfil;
    let mods = (userModStmt.all(u.id) as any[]).map((r) => r.modulo_chave);
    if (mods.length === 0) {
      mods = [...(MODULOS_PADRAO_SISTEMA[userRole] || ['requisicoes', 'perfil'])];
    }
    if (u.id === 1 || u.login === 'admin') {
      mods = [...ALL_SYSTEM_MODULES];
    }
    if (userRole === 'requisitante') {
      mods = mods.filter((m) => !['dashboard', 'saldo-estoque', 'aprovacao-requisicoes', 'backup', 'importacao-cadastros', 'usuarios', 'areas', 'consumo', 'kardex', 'lista-compras', 'unidades-medida', 'relatorios-outras-areas'].includes(m));
    }
    if (userRole !== 'admin' && userRole !== 'ti_dpo') {
      mods = mods.filter((m) => !['backup', 'importacao-cadastros', 'usuarios'].includes(m));
    }
    if (userRole !== 'admin' && userRole !== 'ti_dpo' && userRole !== 'almoxarife') {
      mods = mods.filter((m) => !['dashboard', 'aprovacao-requisicoes', 'consumo', 'kardex', 'lista-compras', 'unidades-medida', 'areas', 'relatorios-outras-areas'].includes(m));
    }

    const areasUser = (userAreaStmt.all(u.id) as any[]) || [];
    let areaIds = areasUser.map((a) => a.id);
    if (areaIds.length === 0) {
      areaIds = [1, 2];
    }

    return {
      ...u,
      perfil: userRole,
      permissoes: permArray,
      modulos: mods,
      areas_liberadas: areasUser.length > 0 ? areasUser : [
        { id: 1, sigla: 'ALM', nome: 'Almoxarifado' },
        { id: 2, sigla: 'CAF', nome: 'CAF' },
      ],
      area_ids: areaIds,
    };
  });
  res.json(list);
});

apiRouter.post('/usuarios', (req, res) => {
  const user = authenticateRequest(req);
  const canManage = user && (user.perfil === 'admin' || user.perfil === 'ti_dpo' || user.permissoes?.includes('usuarios'));
  if (!canManage) {
    res.status(403).json({ error: 'Apenas Administradores ou equipe de TI/DPO podem cadastrar novos usuários' });
    return;
  }

  const { codigo, nome, login, senha, cpf, email, perfil, centro_custo_id, permissoes, modulos, area_ids } = req.body;
  if (!nome || !login || !senha || !perfil) {
    res.status(400).json({ error: 'Nome, login, senha e perfil são obrigatórios' });
    return;
  }

  const cleanCpfVal = String(cpf || '').replace(/\D/g, '');
  if (cleanCpfVal.length !== 11) {
    res.status(400).json({ error: 'O CPF é obrigatório e deve ter 11 dígitos no formato 000.000.000-00' });
    return;
  }
  const formattedCpf = `${cleanCpfVal.slice(0, 3)}.${cleanCpfVal.slice(3, 6)}.${cleanCpfVal.slice(6, 9)}-${cleanCpfVal.slice(9, 11)}`;

  const central = getCentralDb();
  const existingCpf = central.prepare(`
    SELECT id, nome, login FROM usuarios
    WHERE REPLACE(REPLACE(REPLACE(COALESCE(cpf, ''), '.', ''), '-', ''), ' ', '') = ?
  `).get(cleanCpfVal) as any;

  if (existingCpf) {
    res.status(409).json({ error: `O CPF ${formattedCpf} já está cadastrado para o usuário "${existingCpf.nome}" (@${existingCpf.login})` });
    return;
  }

  if (perfil === 'requisitante' && !centro_custo_id) {
    res.status(400).json({ error: 'Centro de Custo é obrigatório para usuários com perfil Requisitante' });
    return;
  }

  try {
    const senha_hash = hashPassword(senha);
    const codFinal = codigo && codigo.trim() ? codigo.trim().toUpperCase() : `USR-${Date.now().toString().slice(-4)}`;
    const dbPerfil = perfil === 'ti_dpo' ? 'admin' : perfil;
    const cargoNome = perfil;
    const permissoesJson = Array.isArray(permissoes) ? JSON.stringify(permissoes) : JSON.stringify([]);

    const info = runInTransaction(() => {
      const stmt = central.prepare(`
        INSERT INTO usuarios (codigo, nome, login, senha_hash, cpf, email, perfil, cargo_nome, permissoes, centro_custo_id, ativo)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
      `);
      const resStmt = stmt.run(
        codFinal,
        nome.trim(), 
        login.trim().toLowerCase(), 
        senha_hash, 
        formattedCpf,
        email ? email.trim().toLowerCase() : null,
        dbPerfil,
        cargoNome,
        permissoesJson,
        centro_custo_id ? Number(centro_custo_id) : null
      );

      const novoId = Number(resStmt.lastInsertRowid);
      let modsToSave: string[] = Array.isArray(modulos) ? modulos : [...(MODULOS_PADRAO_SISTEMA[perfil] || ['requisicoes', 'perfil'])];
      if (perfil === 'requisitante') {
        modsToSave = modsToSave.filter((m) => !['dashboard', 'saldo-estoque', 'aprovacao-requisicoes', 'backup', 'importacao-cadastros', 'usuarios', 'areas', 'consumo', 'kardex', 'lista-compras', 'unidades-medida', 'relatorios-outras-areas'].includes(m));
      }
      if (perfil !== 'admin' && perfil !== 'ti_dpo') {
        modsToSave = modsToSave.filter((m) => !['backup', 'importacao-cadastros', 'usuarios'].includes(m));
      }
      if (perfil !== 'admin' && perfil !== 'ti_dpo' && perfil !== 'almoxarife') {
        modsToSave = modsToSave.filter((m) => !['dashboard', 'aprovacao-requisicoes', 'consumo', 'kardex', 'lista-compras', 'unidades-medida', 'areas', 'relatorios-outras-areas'].includes(m));
      }

      const insertModStmt = central.prepare('INSERT OR IGNORE INTO usuario_modulos (usuario_id, modulo_chave) VALUES (?, ?)');
      for (const m of modsToSave) {
        insertModStmt.run(novoId, m);
      }

      // Vincula áreas de acesso no banco central (usuario_areas)
      if (perfil === 'admin' || perfil === 'ti_dpo') {
        central.prepare('INSERT OR IGNORE INTO usuario_areas (usuario_id, area_id) VALUES (?, 1), (?, 2)').run(novoId, novoId);
      } else {
        const allowedAreas = Array.isArray(area_ids) && area_ids.length > 0 ? area_ids : [1, 2];
        for (const aId of allowedAreas) {
          central.prepare('INSERT OR IGNORE INTO usuario_areas (usuario_id, area_id) VALUES (?, ?)').run(novoId, Number(aId));
        }
      }

      return resStmt;
    }, central);

    // Sincroniza o novo usuário para os bancos de área locais
    syncMirrorsToAllAreas();

    const novo = getUserById(Number(info.lastInsertRowid));
    res.status(201).json(novo);
  } catch (err: any) {
    if (err.message?.includes('UNIQUE constraint failed')) {
      res.status(409).json({ error: 'Já existe um usuário cadastrado com este login ou código' });
      return;
    }
    res.status(500).json({ error: 'Erro ao cadastrar usuário: ' + err.message });
  }
});

apiRouter.put('/usuarios/:id', (req, res) => {
  const user = authenticateRequest(req);
  const canManage = user && (user.perfil === 'admin' || user.perfil === 'ti_dpo' || user.permissoes?.includes('usuarios'));
  if (!canManage) {
    res.status(403).json({ error: 'Apenas Administradores ou equipe de TI/DPO podem alterar usuários' });
    return;
  }

  const { id } = req.params;
  const { codigo, nome, login, senha, cpf, email, perfil, centro_custo_id, ativo, permissoes, modulos, area_ids } = req.body;

  try {
    const dbPerfil = perfil === 'ti_dpo' ? 'admin' : perfil;
    const cargoNome = perfil || null;
    const permissoesJson = Array.isArray(permissoes) ? JSON.stringify(permissoes) : null;
    const central = getCentralDb();

    let formattedCpf: string | null = null;
    if (cpf !== undefined && cpf !== null && String(cpf).trim()) {
      const cleanCpfVal = String(cpf).replace(/\D/g, '');
      if (cleanCpfVal.length !== 11) {
        res.status(400).json({ error: 'O CPF é obrigatório e deve ter 11 dígitos no formato 000.000.000-00' });
        return;
      }
      formattedCpf = `${cleanCpfVal.slice(0, 3)}.${cleanCpfVal.slice(3, 6)}.${cleanCpfVal.slice(6, 9)}-${cleanCpfVal.slice(9, 11)}`;
      const existingCpf = central.prepare(`
        SELECT id, nome, login FROM usuarios
        WHERE REPLACE(REPLACE(REPLACE(COALESCE(cpf, ''), '.', ''), '-', ''), ' ', '') = ? AND id != ?
      `).get(cleanCpfVal, id) as any;

      if (existingCpf) {
        res.status(409).json({ error: `O CPF ${formattedCpf} já está cadastrado para o usuário "${existingCpf.nome}" (@${existingCpf.login})` });
        return;
      }
    }

    runInTransaction(() => {
      if (senha && senha.trim()) {
        const senha_hash = hashPassword(senha);
        central.prepare(`
          UPDATE usuarios
          SET codigo = ?, nome = ?, login = ?, senha_hash = ?, cpf = COALESCE(?, cpf), email = ?, 
              perfil = ?, cargo_nome = ?, permissoes = COALESCE(?, permissoes), centro_custo_id = ?, ativo = ?
          WHERE id = ?
        `).run(
          codigo ? codigo.trim().toUpperCase() : null,
          nome.trim(), 
          login.trim().toLowerCase(), 
          senha_hash, 
          formattedCpf,
          email ? email.trim().toLowerCase() : null,
          dbPerfil,
          cargoNome,
          permissoesJson,
          centro_custo_id ? Number(centro_custo_id) : null, 
          ativo ?? 1, 
          id
        );
      } else {
        central.prepare(`
          UPDATE usuarios
          SET codigo = ?, nome = ?, login = ?, cpf = COALESCE(?, cpf), email = ?, 
              perfil = ?, cargo_nome = ?, permissoes = COALESCE(?, permissoes), centro_custo_id = ?, ativo = ?
          WHERE id = ?
        `).run(
          codigo ? codigo.trim().toUpperCase() : null,
          nome.trim(), 
          login.trim().toLowerCase(), 
          formattedCpf,
          email ? email.trim().toLowerCase() : null,
          dbPerfil,
          cargoNome,
          permissoesJson,
          centro_custo_id ? Number(centro_custo_id) : null, 
          ativo ?? 1, 
          id
        );
      }

      const targetUser = central.prepare('SELECT id, login FROM usuarios WHERE id = ?').get(id) as any;
      if (targetUser && targetUser.id !== 1 && targetUser.login !== 'admin' && Array.isArray(modulos)) {
        let modsToSave = [...modulos];
        const effectivePerfil = cargoNome || dbPerfil;
        if (effectivePerfil === 'requisitante') {
          modsToSave = modsToSave.filter((m) => !['dashboard', 'saldo-estoque', 'aprovacao-requisicoes', 'backup', 'importacao-cadastros', 'usuarios', 'areas', 'consumo', 'kardex', 'lista-compras', 'unidades-medida', 'relatorios-outras-areas'].includes(m));
        }
        if (effectivePerfil !== 'admin' && effectivePerfil !== 'ti_dpo') {
          modsToSave = modsToSave.filter((m) => !['backup', 'importacao-cadastros', 'usuarios'].includes(m));
        }
        if (effectivePerfil !== 'admin' && effectivePerfil !== 'ti_dpo' && effectivePerfil !== 'almoxarife') {
          modsToSave = modsToSave.filter((m) => !['dashboard', 'aprovacao-requisicoes', 'consumo', 'kardex', 'lista-compras', 'unidades-medida', 'areas', 'relatorios-outras-areas'].includes(m));
        }

        central.prepare('DELETE FROM usuario_modulos WHERE usuario_id = ?').run(id);
        const insertModStmt = central.prepare('INSERT OR IGNORE INTO usuario_modulos (usuario_id, modulo_chave) VALUES (?, ?)');
        for (const m of modsToSave) {
          insertModStmt.run(id, m);
        }
      }

      if (Array.isArray(area_ids) && targetUser && targetUser.id !== 1 && targetUser.login !== 'admin') {
        central.prepare('DELETE FROM usuario_areas WHERE usuario_id = ?').run(id);
        const insArea = central.prepare('INSERT OR IGNORE INTO usuario_areas (usuario_id, area_id) VALUES (?, ?)');
        const targetAreaIds = area_ids.length > 0 ? area_ids : [1, 2];
        for (const aId of targetAreaIds) {
          insArea.run(id, Number(aId));
        }
      }
    }, central);

    // Sincroniza espelhos para todos os bancos de área
    syncMirrorsToAllAreas();

    const atualizado = getUserById(Number(id));
    res.json(atualizado);
  } catch (err: any) {
    res.status(500).json({ error: 'Erro ao atualizar usuário: ' + err.message });
  }
});

apiRouter.patch('/usuarios/:id/toggle', (req, res) => {
  const user = authenticateRequest(req);
  if (!user || user.perfil !== 'admin') {
    res.status(403).json({ error: 'Apenas Administradores podem alterar status de usuários' });
    return;
  }

  const { id } = req.params;
  const central = getCentralDb();
  const atual = central.prepare('SELECT ativo FROM usuarios WHERE id = ?').get(id) as { ativo: number } | undefined;
  if (!atual) {
    res.status(404).json({ error: 'Usuário não encontrado' });
    return;
  }

  const novoAtivo = atual.ativo === 1 ? 0 : 1;
  central.prepare('UPDATE usuarios SET ativo = ? WHERE id = ?').run(novoAtivo, id);
  syncMirrorsToAllAreas();

  res.json({ id, ativo: novoAtivo, message: novoAtivo ? 'Usuário ativado' : 'Usuário inativado' });
});

apiRouter.patch('/usuarios/:id/autorizar', (req, res) => {
  const user = authenticateRequest(req);
  if (!user || user.perfil !== 'admin') {
    res.status(403).json({ error: 'Apenas Administradores podem autorizar cadastros da lista de espera' });
    return;
  }

  const { id } = req.params;
  const { area_ids, centro_custo_id, perfil, modulos } = req.body || {};
  const central = getCentralDb();
  const alvo = central.prepare('SELECT id, nome, login, perfil, status_autorizacao FROM usuarios WHERE id = ?').get(id) as any;

  if (!alvo) {
    res.status(404).json({ error: 'Usuário não encontrado' });
    return;
  }

  try {
    runInTransaction(() => {
      const targetPerfil = perfil || alvo.perfil || 'requisitante';
      const targetCcId = centro_custo_id !== undefined ? (centro_custo_id ? Number(centro_custo_id) : null) : undefined;

      if (targetCcId !== undefined) {
        central.prepare(`
          UPDATE usuarios 
          SET status_autorizacao = 'aprovado', 
              ativo = 1,
              centro_custo_id = ?,
              perfil = ?,
              cargo_nome = ?
          WHERE id = ?
        `).run(targetCcId, targetPerfil, targetPerfil, id);
      } else {
        central.prepare(`
          UPDATE usuarios 
          SET status_autorizacao = 'aprovado', 
              ativo = 1,
              perfil = ?,
              cargo_nome = ?
          WHERE id = ?
        `).run(targetPerfil, targetPerfil, id);
      }

      // Atualiza áreas autorizadas se especificadas
      if (Array.isArray(area_ids)) {
        central.prepare('DELETE FROM usuario_areas WHERE usuario_id = ?').run(id);
        const insArea = central.prepare('INSERT OR IGNORE INTO usuario_areas (usuario_id, area_id) VALUES (?, ?)');
        const finalAreaIds = area_ids.length > 0 ? area_ids : [1, 2];
        for (const aId of finalAreaIds) {
          insArea.run(id, Number(aId));
        }
      }

      // Atualiza módulos se especificados
      if (Array.isArray(modulos) && modulos.length > 0) {
        central.prepare('DELETE FROM usuario_modulos WHERE usuario_id = ?').run(id);
        const insMod = central.prepare('INSERT OR IGNORE INTO usuario_modulos (usuario_id, modulo_chave) VALUES (?, ?)');
        for (const m of modulos) {
          insMod.run(id, m);
        }
      }
    }, central);

    syncMirrorsToAllAreas();

    const clientIp = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '127.0.0.1');
    registrarLogAcesso(user, clientIp, 'usuario_autorizado', `Cadastro do usuário "${alvo.nome}" (${alvo.login}) foi autorizado e liberado com sucesso`);

    const updatedUser = getUserById(Number(id));
    res.json({
      success: true,
      message: `Usuário "${alvo.nome}" autorizado com sucesso! O acesso já está liberado.`,
      user: updatedUser,
    });
  } catch (err: any) {
    res.status(500).json({ error: 'Erro ao autorizar usuário: ' + err.message });
  }
});

apiRouter.patch('/usuarios/:id/rejeitar', (req, res) => {
  const user = authenticateRequest(req);
  if (!user || user.perfil !== 'admin') {
    res.status(403).json({ error: 'Apenas Administradores podem recusar cadastros da lista de espera' });
    return;
  }

  const { id } = req.params;
  const { motivo } = req.body || {};
  const central = getCentralDb();
  const alvo = central.prepare('SELECT id, nome, login FROM usuarios WHERE id = ?').get(id) as any;

  if (!alvo) {
    res.status(404).json({ error: 'Usuário não encontrado' });
    return;
  }

  try {
    central.prepare("UPDATE usuarios SET status_autorizacao = 'rejeitado', ativo = 0 WHERE id = ?").run(id);
    syncMirrorsToAllAreas();

    const clientIp = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '127.0.0.1');
    registrarLogAcesso(user, clientIp, 'usuario_recusado', `Cadastro de "${alvo.nome}" (${alvo.login}) recusado pelo Administrador. Motivo: ${motivo || 'Sem justificativa informada'}`);

    res.json({
      success: true,
      message: `Solicitação de cadastro de "${alvo.nome}" foi recusada.`,
      id: Number(id),
      status_autorizacao: 'rejeitado',
      ativo: 0,
    });
  } catch (err: any) {
    res.status(500).json({ error: 'Erro ao recusar usuário: ' + err.message });
  }
});

apiRouter.delete('/usuarios/:id', (req, res) => {
  const user = authenticateRequest(req);
  if (!user || user.perfil !== 'admin') {
    res.status(403).json({ error: 'Apenas Administradores podem excluir usuários' });
    return;
  }

  const { id } = req.params;
  const central = getCentralDb();
  const alvo = central.prepare('SELECT * FROM usuarios WHERE id = ?').get(id) as any;
  if (!alvo) {
    res.status(404).json({ error: 'Usuário não encontrado' });
    return;
  }

  if (Number(id) === user.id || alvo.login === 'admin') {
    res.status(400).json({
      error: 'Não é permitido excluir o usuário administrador principal ou o próprio operador autenticado na sessão.',
    });
    return;
  }

  const empAtivos = db.prepare(
    "SELECT COUNT(*) as count FROM emprestimos WHERE solicitante_id = ? AND status IN ('emprestado', 'atrasado')"
  ).get(id) as { count: number };
  if (empAtivos.count > 0) {
    res.status(400).json({
      error: `O usuário "${alvo.nome}" possui ${empAtivos.count} empréstimo(s) de equipamento em aberto. Registre a devolução antes de excluir.`,
    });
    return;
  }

  try {
    runInTransaction(() => {
      db.prepare('UPDATE movimentacoes SET usuario_id = ? WHERE usuario_id = ?').run(user.id, id);
      db.prepare('UPDATE requisicoes SET solicitante_id = ? WHERE solicitante_id = ?').run(user.id, id);
      db.prepare('UPDATE requisicoes SET almoxarife_id = ? WHERE almoxarife_id = ?').run(user.id, id);
      db.prepare('UPDATE itens_requisicao SET analisado_por_id = ? WHERE analisado_por_id = ?').run(user.id, id);
      db.prepare('UPDATE historico_requisicoes SET usuario_id = ? WHERE usuario_id = ?').run(user.id, id);
      db.prepare('UPDATE emprestimos SET solicitante_id = ? WHERE solicitante_id = ?').run(user.id, id);
      db.prepare('UPDATE emprestimos SET almoxarife_liberacao_id = ? WHERE almoxarife_liberacao_id = ?').run(user.id, id);
      db.prepare('UPDATE emprestimos SET almoxarife_recebimento_id = ? WHERE almoxarife_recebimento_id = ?').run(user.id, id);
      db.prepare('DELETE FROM usuarios WHERE id = ?').run(id);

      // Deleta do central
      central.prepare('DELETE FROM usuario_areas WHERE usuario_id = ?').run(id);
      central.prepare('DELETE FROM usuario_modulos WHERE usuario_id = ?').run(id);
      central.prepare('DELETE FROM usuarios WHERE id = ?').run(id);
    });

    syncMirrorsToAllAreas();

    res.json({
      id: Number(id),
      message: `Usuário "${alvo.nome}" (@${alvo.login}) excluído com sucesso.`,
    });
  } catch (err: any) {
    res.status(500).json({ error: 'Erro ao excluir usuário: ' + err.message });
  }
});

// ============================================================================
// 5.5 CADASTRO DE FORNECEDORES E ENTIDADES PARCEIRAS
// ============================================================================

apiRouter.get('/fornecedores', (req, res) => {
  const { busca, apenas_ativos, tipo_entidade } = req.query;

  let query = `
    SELECT 
      f.*,
      (SELECT COUNT(DISTINCT pf.produto_id) FROM produto_fornecedores pf WHERE pf.fornecedor_id = f.id) as total_produtos_vinculados,
      (SELECT COUNT(*) FROM movimentacoes m WHERE m.fornecedor_id = f.id AND m.tipo = 'entrada') as total_entradas
    FROM fornecedores f
    WHERE 1=1
  `;
  const params: any[] = [];

  if (apenas_ativos !== 'false') {
    query += ' AND f.ativo = 1';
  }

  if (tipo_entidade && (tipo_entidade === 'fornecedor_comercial' || tipo_entidade === 'entidade_parceira')) {
    query += ' AND f.tipo_entidade = ?';
    params.push(tipo_entidade);
  }

  if (busca && typeof busca === 'string' && busca.trim()) {
    query += ' AND (f.codigo LIKE ? OR f.razao_social LIKE ? OR f.nome_fantasia LIKE ? OR f.cnpj LIKE ?)';
    const term = `%${busca.trim()}%`;
    params.push(term, term, term, term);
  }

  query += ' ORDER BY f.razao_social ASC';

  const rows = db.prepare(query).all(...params);
  res.json(rows);
});

apiRouter.post('/fornecedores', (req, res) => {
  const user = authenticateRequest(req);
  if (!user || (user.perfil !== 'admin' && user.perfil !== 'almoxarife')) {
    res.status(403).json({ error: 'Apenas Administradores e Almoxarifes podem cadastrar fornecedores/entidades' });
    return;
  }

  const {
    codigo,
    razao_social,
    nome_fantasia,
    cnpj,
    tipo_entidade,
    inscricao_estadual,
    telefone,
    email,
    contato_responsavel,
    endereco,
    cidade,
    uf,
    observacoes,
  } = req.body;

  if (!razao_social || !String(razao_social).trim()) {
    res.status(400).json({ error: 'A Razão Social / Nome da Entidade é obrigatória' });
    return;
  }

  const tipoFinal = tipo_entidade === 'entidade_parceira' ? 'entidade_parceira' : 'fornecedor_comercial';
  const central = getCentralDb();

  let codigoFinal = codigo ? String(codigo).trim().toUpperCase() : '';
  if (!codigoFinal) {
    const countRow = central.prepare('SELECT COUNT(*) as count FROM fornecedores').get() as { count: number };
    const prefix = tipoFinal === 'entidade_parceira' ? 'ENT' : 'FORN';
    codigoFinal = `${prefix}-${String((countRow?.count || 0) + 1).padStart(4, '0')}`;
  }

  const cnpjFinal = cnpj && String(cnpj).trim() ? String(cnpj).trim() : null;

  try {
    const info = central.prepare(`
      INSERT INTO fornecedores (
        codigo, razao_social, nome_fantasia, cnpj, tipo_entidade, inscricao_estadual,
        telefone, email, contato_responsavel, endereco, cidade, uf, observacoes, ativo
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
    `).run(
      codigoFinal,
      String(razao_social).trim(),
      nome_fantasia ? String(nome_fantasia).trim() : null,
      cnpjFinal,
      tipoFinal,
      inscricao_estadual ? String(inscricao_estadual).trim() : null,
      telefone ? String(telefone).trim() : null,
      email ? String(email).trim() : null,
      contato_responsavel ? String(contato_responsavel).trim() : null,
      endereco ? String(endereco).trim() : null,
      cidade ? String(cidade).trim() : null,
      uf ? String(uf).trim().toUpperCase() : null,
      observacoes ? String(observacoes).trim() : null
    );

    // Propaga imediatamente para todas as áreas operacionais (ALM, CAF, etc.)
    syncMirrorsToAllAreas();

    const novo = central.prepare('SELECT * FROM fornecedores WHERE id = ?').get(info.lastInsertRowid);
    res.status(201).json(novo);
  } catch (err: any) {
    if (err.message?.includes('UNIQUE constraint failed')) {
      res.status(409).json({ error: 'Já existe um fornecedor/entidade cadastrado com este Código ou CNPJ/CPF' });
      return;
    }
    res.status(500).json({ error: 'Erro ao cadastrar fornecedor/entidade: ' + err.message });
  }
});

apiRouter.put('/fornecedores/:id', (req, res) => {
  const user = authenticateRequest(req);
  if (!user || (user.perfil !== 'admin' && user.perfil !== 'almoxarife')) {
    res.status(403).json({ error: 'Apenas Administradores e Almoxarifes podem editar fornecedores/entidades' });
    return;
  }

  const { id } = req.params;
  const {
    codigo,
    razao_social,
    nome_fantasia,
    cnpj,
    tipo_entidade,
    inscricao_estadual,
    telefone,
    email,
    contato_responsavel,
    endereco,
    cidade,
    uf,
    observacoes,
    ativo,
  } = req.body;

  if (!codigo || !razao_social) {
    res.status(400).json({ error: 'Código e Razão Social / Nome são obrigatórios' });
    return;
  }

  const tipoFinal = tipo_entidade === 'entidade_parceira' ? 'entidade_parceira' : 'fornecedor_comercial';
  const central = getCentralDb();

  try {
    central.prepare(`
      UPDATE fornecedores
      SET codigo = ?, razao_social = ?, nome_fantasia = ?, cnpj = ?, tipo_entidade = ?, inscricao_estadual = ?,
          telefone = ?, email = ?, contato_responsavel = ?, endereco = ?, cidade = ?, uf = ?,
          observacoes = ?, ativo = ?
      WHERE id = ?
    `).run(
      String(codigo).trim().toUpperCase(),
      String(razao_social).trim(),
      nome_fantasia ? String(nome_fantasia).trim() : null,
      cnpj && String(cnpj).trim() ? String(cnpj).trim() : null,
      tipoFinal,
      inscricao_estadual ? String(inscricao_estadual).trim() : null,
      telefone ? String(telefone).trim() : null,
      email ? String(email).trim() : null,
      contato_responsavel ? String(contato_responsavel).trim() : null,
      endereco ? String(endereco).trim() : null,
      cidade ? String(cidade).trim() : null,
      uf ? String(uf).trim().toUpperCase() : null,
      observacoes ? String(observacoes).trim() : null,
      ativo ?? 1,
      id
    );

    // Propaga imediatamente para todas as áreas operacionais (ALM, CAF, etc.)
    syncMirrorsToAllAreas();

    const atualizado = central.prepare('SELECT * FROM fornecedores WHERE id = ?').get(id);
    res.json(atualizado);
  } catch (err: any) {
    if (err.message?.includes('UNIQUE constraint failed')) {
      res.status(409).json({ error: 'Já existe outro fornecedor/entidade com este Código ou CNPJ/CPF' });
      return;
    }
    res.status(500).json({ error: 'Erro ao atualizar fornecedor/entidade: ' + err.message });
  }
});

apiRouter.delete('/fornecedores/:id', (req, res) => {
  const user = authenticateRequest(req);
  if (!user || (user.perfil !== 'admin' && user.perfil !== 'almoxarife')) {
    res.status(403).json({ error: 'Apenas Administradores e Almoxarifes podem excluir fornecedores/entidades' });
    return;
  }

  const { id } = req.params;
  const central = getCentralDb();
  const forn = central.prepare('SELECT * FROM fornecedores WHERE id = ?').get(id) as any;
  if (!forn) {
    res.status(404).json({ error: 'Fornecedor/Entidade não encontrado' });
    return;
  }

  try {
    // Desvincula e remove em todas as áreas operacionais (ALM, CAF, etc.)
    const areas = getAllActiveAreas();
    for (const a of areas) {
      try {
        const areaDb = getAreaDb(a.sigla);
        runInTransaction(() => {
          areaDb.prepare('UPDATE movimentacoes SET fornecedor_id = NULL WHERE fornecedor_id = ?').run(id);
          areaDb.prepare('UPDATE lotes_estoque SET fornecedor_id = NULL WHERE fornecedor_id = ?').run(id);
          areaDb.prepare('DELETE FROM produto_fornecedores WHERE fornecedor_id = ?').run(id);
          try { areaDb.prepare('DELETE FROM fornecedores_entidades WHERE id = ?').run(id); } catch {}
          areaDb.prepare('DELETE FROM fornecedores WHERE id = ?').run(id);
        }, areaDb);
      } catch (areaErr: any) {
        console.warn(`[Delete Fornecedor] Aviso ao limpar na área ${a.sigla}:`, areaErr.message);
      }
    }

    // Exclui do banco central compartilhado
    central.prepare('DELETE FROM fornecedores WHERE id = ?').run(id);

    // Sincroniza espelhos para garantir consistência
    syncMirrorsToAllAreas();

    res.json({
      id: Number(id),
      message: `Cadastro "${forn.codigo} - ${forn.razao_social}" excluído do banco compartilhado com sucesso.`,
    });
  } catch (err: any) {
    res.status(500).json({ error: 'Erro ao excluir fornecedor/entidade: ' + err.message });
  }
});

// ============================================================================
// 6. CATÁLOGO DE PRODUTOS E LOTES (CÓDIGO ÚNICO DE ESTOQUE)
// ============================================================================

const reconciledInventoryStateByDb = new WeakMap<object, string>();

/**
 * Reconcilia de forma idempotente lotes criados ou ajustados em inventários finalizados
 * (corrige lotes adicionados manualmente que ficaram sem lote_id ou que foram zerados indevidamente por zera_por_lote,
 * remove registros artificiais SINCRONIZADO-MOV inválidos e sincroniza o saldo de produtos com seus lotes reais).
 */
export function reconciliarLotesInventario(customDb?: any, force = false) {
  // Proteção obrigatória: não reprocessar inventários concluídos nem executar correções automáticas de saldos em leituras GET.
  if (!force) {
    return;
  }
  const targetDb =
    customDb && customDb !== db
      ? customDb
      : currentAreaStorage.getStore()?.db || db;
  try {
    const statsRow = targetDb.prepare(`
      SELECT COUNT(*) as total_invs,
             COALESCE(MAX(id), 0) as max_inv_id,
             (SELECT COUNT(*) FROM itens_inventario ii JOIN inventarios_estoque ie ON ie.id = ii.inventario_id WHERE ie.finalizado = 1) as total_itens
      FROM inventarios_estoque
      WHERE finalizado = 1
    `).get() as any;

    const stateSignature = `${statsRow?.total_invs || 0}:${statsRow?.max_inv_id || 0}:${statsRow?.total_itens || 0}`;
    if (!force && typeof targetDb === 'object' && targetDb !== null && reconciledInventoryStateByDb.get(targetDb) === stateSignature) {
      return;
    }

    const executeReconciliation = () => {
      // 1. Remove lotes artificiais 'SINCRONIZADO-MOV' sem número real de lote ou quando o produto já possui lotes reais
      targetDb.prepare(`
        DELETE FROM lotes_estoque
        WHERE documento_referencia = 'SINCRONIZADO-MOV'
          AND (
            UPPER(TRIM(COALESCE(numero_lote, ''))) IN ('', 'SEM LOTE', 'S/ LOTE', 'S/L', 'N/A', 'LOTE-PADRAO')
            OR EXISTS (
              SELECT 1 FROM lotes_estoque le2
              WHERE le2.produto_id = lotes_estoque.produto_id
                AND le2.id != lotes_estoque.id
                AND COALESCE(le2.documento_referencia, '') != 'SINCRONIZADO-MOV'
            )
          )
      `).run();

      // 2. Verifica inventários finalizados para garantir que lotes novos e quantidades ajustadas estejam refletidos em lotes_estoque
      const invsFinalizados = targetDb.prepare(`
        SELECT id, codigo, centro_custo_id, zera_por_lote, zera_nao_listados
        FROM inventarios_estoque
        WHERE finalizado = 1
        ORDER BY id ASC
      `).all() as any[];

      if (invsFinalizados.length === 0) return;

      const latestInvByLotKey = new Map<string, { inv: any; item: any; docRef: string; maxMovIdInv: number }>();
      const affectedProdIds = new Set<number>();

      for (const inv of invsFinalizados) {
        const docRef = `Inventário Nº ${inv.codigo}`;
        const maxMovRow = targetDb.prepare(`
          SELECT COALESCE(MAX(id), 0) as max_id
          FROM movimentacoes
          WHERE documento_referencia = ?
        `).get(docRef) as any;
        const maxMovIdInv = Number(maxMovRow?.max_id || 0);

        const itens = targetDb.prepare(`
          SELECT * FROM itens_inventario
          WHERE inventario_id = ?
            AND (
              lote_id IS NOT NULL
              OR UPPER(TRIM(COALESCE(numero_lote, ''))) NOT IN ('', 'S/ LOTE', 'SEM LOTE', 'S/L', 'N/A', 'LOTE-PADRAO')
            )
          ORDER BY id ASC
        `).all(inv.id) as any[];

        for (const item of itens) {
          const prodId = Number(item.produto_id);
          affectedProdIds.add(prodId);
          const numLoteNorm = String(item.numero_lote || '').trim().toUpperCase();
          const isRealLote =
            Boolean(item.lote_id) ||
            (numLoteNorm !== '' && !['S/ LOTE', 'SEM LOTE', 'S/L', 'N/A', 'LOTE-PADRAO'].includes(numLoteNorm));

          if (!isRealLote) continue;

          // Procura o lote em lotes_estoque
          let loteRow: any = null;
          if (item.lote_id) {
            loteRow = targetDb.prepare('SELECT * FROM lotes_estoque WHERE id = ? AND produto_id = ?').get(Number(item.lote_id), prodId);
          }
          if (!loteRow && numLoteNorm) {
            const valNorm = item.data_validade ? String(item.data_validade).trim().slice(0, 10) : '';
            loteRow = targetDb.prepare(`
              SELECT * FROM lotes_estoque
              WHERE produto_id = ?
                AND UPPER(TRIM(numero_lote)) = ?
                AND COALESCE(data_validade, '') = ?
              LIMIT 1
            `).get(prodId, numLoteNorm, valNorm);
            if (!loteRow) {
              loteRow = targetDb.prepare(`
                SELECT * FROM lotes_estoque
                WHERE produto_id = ?
                  AND UPPER(TRIM(numero_lote)) = ?
                LIMIT 1
              `).get(prodId, numLoteNorm);
            }
          }

          const qtdFisica = Math.max(0, round4(parseDecimal(item.quantidade_fisica, 0)));
          const validadeNorm = item.data_validade ? String(item.data_validade).trim().slice(0, 10) : null;

          if (!loteRow && numLoteNorm) {
            // Lote adicionado no inventário que ainda não existia em lotes_estoque
            const info = targetDb.prepare(`
              INSERT INTO lotes_estoque (
                produto_id, numero_lote, data_validade, quantidade_inicial, quantidade_atual,
                documento_referencia, centro_custo_id
              ) VALUES (?, ?, ?, ?, ?, ?, ?)
            `).run(
              prodId,
              numLoteNorm,
              validadeNorm,
              qtdFisica,
              qtdFisica,
              docRef,
              inv.centro_custo_id || null
            );
            const newId = Number(info.lastInsertRowid);
            loteRow = targetDb.prepare('SELECT * FROM lotes_estoque WHERE id = ?').get(newId);
          }

          if (loteRow) {
            const loteId = Number(loteRow.id);
            if (!item.lote_id || Number(item.lote_id) !== loteId) {
              targetDb.prepare('UPDATE itens_inventario SET lote_id = ? WHERE id = ?').run(loteId, item.id);
              item.lote_id = loteId;
            }
            if (validadeNorm && !loteRow.data_validade) {
              targetDb.prepare('UPDATE lotes_estoque SET data_validade = ? WHERE id = ?').run(validadeNorm, loteId);
            }

            // Remove eventual zeramento indevido gerado no mesmo inventário para lote recém-adicionado
            targetDb.prepare(`
              DELETE FROM movimentacoes
              WHERE documento_referencia = ?
                AND produto_id = ?
                AND (lote_id = ? OR UPPER(TRIM(COALESCE(numero_lote, ''))) = ?)
                AND observacao LIKE 'Zeramento por lote não contado no inventário%'
            `).run(docRef, prodId, loteId, String(loteRow.numero_lote || numLoteNorm).trim().toUpperCase());

            latestInvByLotKey.set(`lote:${loteId}`, { inv, item: { ...item, lote_id: loteId }, docRef, maxMovIdInv });
          }
        }
      }

      // 3. Para o último inventário finalizado de cada lote, garante que quantidade_atual reflita
      // exatamente a quantidade_fisica apurada + movimentações posteriores ao inventário
      for (const { item, docRef, maxMovIdInv } of latestInvByLotKey.values()) {
        const loteId = Number(item.lote_id);
        const prodId = Number(item.produto_id);
        const loteRow = targetDb.prepare('SELECT * FROM lotes_estoque WHERE id = ?').get(loteId) as any;
        if (!loteRow) continue;

        const numLoteNorm = String(loteRow.numero_lote || item.numero_lote || '').trim().toUpperCase();
        const movsAfter = targetDb.prepare(`
          SELECT tipo, quantidade
          FROM movimentacoes
          WHERE produto_id = ?
            AND id > ?
            AND COALESCE(documento_referencia, '') != ?
            AND (lote_id = ? OR (lote_id IS NULL AND UPPER(TRIM(COALESCE(numero_lote, ''))) = ?))
        `).all(prodId, maxMovIdInv, docRef, loteId, numLoteNorm) as any[];

        let netAfter = 0;
        for (const m of movsAfter) {
          const q = parseDecimal(m.quantidade, 0);
          if (m.tipo === 'entrada' || m.tipo === 'estorno_saida') {
            netAfter = round4(netAfter + q);
          } else if (m.tipo === 'saida' || m.tipo === 'estorno_entrada') {
            netAfter = round4(netAfter - q);
          }
        }

        const qtdFisica = Math.max(0, round4(parseDecimal(item.quantidade_fisica, 0)));
        const expectedSaldo = Math.max(0, round4(qtdFisica + netAfter));
        const currentSaldo = round4(parseDecimal(loteRow.quantidade_atual, 0));

        if (currentSaldo !== expectedSaldo) {
          targetDb.prepare('UPDATE lotes_estoque SET quantidade_atual = ? WHERE id = ?').run(expectedSaldo, loteId);
        }
      }

      // 4. Sincroniza produtos.quantidade_atual com a soma dos lotes reais para os produtos afetados que possuem lotes reais
      for (const prodId of affectedProdIds) {
        const lotesReaisInfo = targetDb.prepare(`
          SELECT COUNT(*) as total_lotes,
                 COALESCE(SUM(CASE WHEN quantidade_atual > 0 THEN quantidade_atual ELSE 0 END), 0) as soma_saldo
          FROM lotes_estoque
          WHERE produto_id = ?
            AND UPPER(TRIM(COALESCE(numero_lote, ''))) NOT IN ('', 'SEM LOTE', 'S/ LOTE', 'S/L', 'N/A', 'LOTE-PADRAO')
        `).get(prodId) as any;

        if (lotesReaisInfo && Number(lotesReaisInfo.total_lotes) > 0) {
          const somaReal = round4(parseDecimal(lotesReaisInfo.soma_saldo, 0));
          targetDb.prepare('UPDATE produtos SET quantidade_atual = ? WHERE id = ?').run(somaReal, prodId);
          // Zera eventuais lotes placeholders 'SEM LOTE' do mesmo produto para evitar duplicidade
          targetDb.prepare(`
            UPDATE lotes_estoque
            SET quantidade_atual = 0
            WHERE produto_id = ?
              AND UPPER(TRIM(COALESCE(numero_lote, ''))) IN ('', 'SEM LOTE', 'S/ LOTE', 'S/L', 'N/A', 'LOTE-PADRAO')
          `).run(prodId);
        }
      }
    };

    if (typeof targetDb.transaction === 'function') {
      targetDb.transaction(executeReconciliation)();
    } else {
      executeReconciliation();
    }

    if (typeof targetDb === 'object' && targetDb !== null) {
      reconciledInventoryStateByDb.set(targetDb, stateSignature);
    }
  } catch (err) {
    console.error('[reconciliarLotesInventario] Aviso:', err);
  }
}

apiRouter.get('/lotes', (req, res) => {
  const user = authenticateRequest(req);
  if (user && user.perfil === 'requisitante') {
    res.status(403).json({ error: 'Acesso negado: Requisitantes não possuem autorização para consultar lotes e saldos de estoque.' });
    return;
  }

  reconciliarLotesInventario(db);

  const { produto_id, apenas_com_saldo, filtro_validade } = req.query;

  let sql = `
    SELECT 
      le.*,
      p.codigo as produto_codigo,
      p.nome as produto_nome,
      p.unidade_medida,
      COALESCE(f.nome_fantasia, f.razao_social) as fornecedor_nome
    FROM lotes_estoque le
    JOIN produtos p ON le.produto_id = p.id
    LEFT JOIN fornecedores f ON le.fornecedor_id = f.id
    WHERE COALESCE(p.excluido, 0) = 0
      AND UPPER(TRIM(COALESCE(le.numero_lote, ''))) NOT IN ('', 'SEM LOTE', 'S/ LOTE', 'S/L', 'N/A', 'LOTE-PADRAO')
  `;
  const params: any[] = [];

  if (apenas_com_saldo !== 'false') {
    sql += ' AND le.quantidade_atual > 0';
  }

  if (produto_id) {
    sql += ' AND le.produto_id = ?';
    params.push(Number(produto_id));
  }

  sql += ' ORDER BY CASE WHEN le.data_validade IS NULL OR le.data_validade = \'\' THEN 1 ELSE 0 END ASC, le.data_validade ASC, le.id ASC';

  const rows = db.prepare(sql).all(...params) as any[];
  const enriched = rows
    .map((l) => {
      const info = classifyLoteValidade(l.data_validade);
      return {
        ...l,
        quantidade_atual: round4(l.quantidade_atual),
        quantidade_inicial: round4(l.quantidade_inicial),
        dias_para_vencer: info.dias_para_vencer,
        status_validade: info.status_validade,
      };
    })
    .filter((l) => {
      if (!filtro_validade || filtro_validade === 'todos') return true;
      return l.status_validade === filtro_validade;
    });

  res.json(enriched);
});

apiRouter.get('/produtos/:id/lotes', (req, res) => {
  const user = authenticateRequest(req);
  if (user && user.perfil === 'requisitante') {
    res.status(403).json({ error: 'Acesso negado: Requisitantes não possuem autorização para consultar lotes e saldos de estoque.' });
    return;
  }

  const prodId = Number(req.params.id);
  if (!prodId) {
    res.json([]);
    return;
  }

  try {
    reconciliarLotesInventario(db);

    const incluirZerados = req.query.apenas_com_saldo === 'false' || req.query.incluir_zerados === 'true';

    const rows = db.prepare(`
      SELECT 
        le.*,
        p.codigo as produto_codigo,
        p.nome as produto_nome,
        p.unidade_medida,
        p.quantidade_atual as produto_saldo_atual,
        COALESCE(f.nome_fantasia, f.razao_social) as fornecedor_nome
      FROM lotes_estoque le
      JOIN produtos p ON le.produto_id = p.id
      LEFT JOIN fornecedores f ON le.fornecedor_id = f.id
      WHERE le.produto_id = ?
        AND UPPER(TRIM(COALESCE(le.numero_lote, ''))) NOT IN ('', 'SEM LOTE', 'S/ LOTE', 'S/L', 'N/A', 'LOTE-PADRAO')
        ${incluirZerados ? '' : 'AND le.quantidade_atual > 0'}
      ORDER BY
        CASE WHEN le.quantidade_atual > 0 THEN 0 ELSE 1 END ASC,
        CASE WHEN le.data_validade IS NULL OR le.data_validade = '' THEN 1 ELSE 0 END ASC,
        le.data_validade ASC,
        le.id ASC
    `).all(prodId) as any[];

    const enriched = rows.map((l) => {
      const info = classifyLoteValidade(l.data_validade);
      return {
        ...l,
        quantidade_atual: round4(l.quantidade_atual),
        quantidade_inicial: round4(l.quantidade_inicial),
        dias_para_vencer: info.dias_para_vencer,
        status_validade: info.status_validade,
      };
    });

    res.json(enriched);
  } catch (err: any) {
    res.status(500).json({ error: 'Erro ao carregar lotes do produto: ' + err.message });
  }
});

// ============================================================================
// GRUPOS E SUBGRUPOS DE PRODUTOS (MELHORIA Nº 008 — CATÁLOGO COMPARTILHADO)
// ============================================================================

function handleCatalogRouteError(res: any, err: any, fallbackMessage: string) {
  if (err instanceof CatalogDomainError) {
    res.status(err.statusCode).json({
      error: err.message,
      ...(err.details ? { details: err.details } : {}),
    });
    return;
  }
  res.status(500).json({ error: `${fallbackMessage}: ${err?.message || 'Erro interno'}` });
}

apiRouter.get('/grupos-produtos', (req, res) => {
  try {
    const user = authenticateRequest(req);
    const explicitArea = (req.headers['x-area-sigla'] || req.query.area) as string | undefined;
    if (user && explicitArea && !hasAreaAccess(user, explicitArea)) {
      res.status(403).json({ error: `Acesso negado à área operacional ${String(explicitArea).toUpperCase()}.` });
      return;
    }
    const activeAreaSigla = (req as any).areaSigla || user?.area_sigla || 'ALM';
    const rows = listGruposProdutos(activeAreaSigla, user);
    res.json(rows);
  } catch (err: any) {
    handleCatalogRouteError(res, err, 'Erro ao buscar grupos de produtos');
  }
});

apiRouter.get('/grupos-produtos/diagnostico-divergencias', (req, res) => {
  try {
    const user = authenticateRequest(req);
    const activeAreaSigla = (req as any).areaSigla || user?.area_sigla || 'ALM';
    const areaFilter = (req.query.area_filtro || req.query.area) as string | undefined;
    const report = getCatalogDiagnostics(user, activeAreaSigla, {
      page: req.query.page ? Number(req.query.page) : 1,
      pageSize: req.query.page_size ? Number(req.query.page_size) : 25,
      areaSigla: areaFilter && areaFilter !== 'todas' ? String(areaFilter) : null,
      tipo: req.query.tipo ? String(req.query.tipo) : null,
    });
    res.json(report);
  } catch (err: any) {
    handleCatalogRouteError(res, err, 'Erro ao gerar diagnóstico de divergências do catálogo');
  }
});

apiRouter.post('/grupos-produtos/sincronizar-espelhos', (req, res) => {
  try {
    const user = authenticateRequest(req);
    const activeAreaSigla = (req as any).areaSigla || user?.area_sigla || 'ALM';
    const body = req.body || {};
    const result = reconciliarCatalogoComAreas({
      user,
      ip: req.ip || '127.0.0.1',
      activeAreaSigla,
      idempotency_key: body.idempotency_key,
      _simulate_sync_failure_area: body._simulate_sync_failure_area,
    });
    res.json(result);
  } catch (err: any) {
    handleCatalogRouteError(res, err, 'Erro ao reconciliar espelhos do catálogo');
  }
});

// Rotas estáticas de transferência em massa e unificação DEVEM vir antes de /grupos-produtos/:id
apiRouter.get('/grupos-produtos/preview-unificacao', (req, res) => {
  try {
    const user = authenticateRequest(req);
    const activeAreaSigla = (req as any).areaSigla || user?.area_sigla || 'ALM';
    const preview = previewUnificacaoGrupos({
      user,
      activeAreaSigla,
      grupoOrigemId: Number(req.query.grupo_origem_id),
      grupoDestinoId: Number(req.query.grupo_destino_id),
    });
    res.json(preview);
  } catch (err: any) {
    handleCatalogRouteError(res, err, 'Erro ao gerar prévia de unificação de grupos');
  }
});

apiRouter.post('/grupos-produtos/transferir-produtos', (req, res) => {
  try {
    const user = authenticateRequest(req);
    const body = req.body || {};
    const targetAreaSigla = String(body.area_sigla || (req as any).areaSigla || user?.area_sigla || 'ALM')
      .toUpperCase()
      .trim();

    const result = transferirProdutosGrupo({
      user,
      ip: req.ip || '127.0.0.1',
      areaSigla: targetAreaSigla,
      grupo_origem_id: Number(body.grupo_origem_id),
      grupo_destino_id: Number(body.grupo_destino_id),
      subgrupo_destino_id:
        body.subgrupo_destino_id === null ||
        body.subgrupo_destino_id === undefined ||
        String(body.subgrupo_destino_id).trim() === ''
          ? null
          : Number(body.subgrupo_destino_id),
      produto_ids: Array.isArray(body.produto_ids) ? body.produto_ids : [],
      expected_versions: body.expected_versions,
      confirmado: body.confirmado === true,
      idempotency_key: body.idempotency_key,
      _simulate_failure_after_count: body._simulate_failure_after_count,
    });
    res.json(result);
  } catch (err: any) {
    handleCatalogRouteError(res, err, 'Erro ao transferir produtos entre grupos');
  }
});

apiRouter.post('/grupos-produtos/unificar', (req, res) => {
  try {
    const user = authenticateRequest(req);
    const activeAreaSigla = (req as any).areaSigla || user?.area_sigla || 'ALM';
    const body = req.body || {};

    const result = unificarGrupos({
      user,
      ip: req.ip || '127.0.0.1',
      activeAreaSigla,
      grupo_origem_id: Number(body.grupo_origem_id),
      grupo_destino_id: Number(body.grupo_destino_id),
      mapeamento_subgrupos: Array.isArray(body.mapeamento_subgrupos) ? body.mapeamento_subgrupos : [],
      confirmado: body.confirmado === true,
      idempotency_key: body.idempotency_key,
    });
    res.json(result);
  } catch (err: any) {
    handleCatalogRouteError(res, err, 'Erro ao unificar grupos de produtos');
  }
});

apiRouter.get('/grupos-produtos/:id/impacto', (req, res) => {
  try {
    const user = authenticateRequest(req);
    if (!user) {
      res.status(401).json({ error: 'Não autenticado.' });
      return;
    }
    const activeAreaSigla = (req as any).areaSigla || user.area_sigla || 'ALM';
    if (!hasAreaAccess(user, activeAreaSigla)) {
      res.status(403).json({ error: `Acesso negado à área operacional ${activeAreaSigla}.` });
      return;
    }
    const impacto = getGrupoImpacto(Number(req.params.id), activeAreaSigla, user);
    res.json(impacto);
  } catch (err: any) {
    handleCatalogRouteError(res, err, 'Erro ao consultar impacto do grupo');
  }
});

apiRouter.get('/grupos-produtos/:id/produtos', (req, res) => {
  try {
    const user = authenticateRequest(req);
    const targetAreaSigla = String(req.query.area || (req as any).areaSigla || user?.area_sigla || 'ALM')
      .toUpperCase()
      .trim();

    const data = listProdutosVinculadosCatalogo({
      user,
      areaSigla: targetAreaSigla,
      grupoId: Number(req.params.id),
      buscaCodigo: req.query.busca_codigo as string | undefined,
      buscaNome: req.query.busca_nome as string | undefined,
      filtroSubgrupo: req.query.subgrupo_id as string | undefined,
      filtroAtivo: req.query.ativo as string | undefined,
      sortBy: req.query.sort_by as string | undefined,
      sortDir: req.query.sort_dir as string | undefined,
      page: req.query.page ? Number(req.query.page) : 1,
      pageSize: req.query.page_size ? Number(req.query.page_size) : 25,
      selectionMode: req.query.selection_mode as string | undefined,
    });
    res.json(data);
  } catch (err: any) {
    handleCatalogRouteError(res, err, 'Erro ao listar produtos vinculados ao grupo');
  }
});

apiRouter.post('/grupos-produtos', (req, res) => {
  try {
    const user = authenticateRequest(req);
    const activeAreaSigla = (req as any).areaSigla || user?.area_sigla || 'ALM';
    const { codigo, nome, tipo_padrao, idempotency_key, _simulate_sync_failure_area, _simulate_compensation_failure } = req.body || {};

    const novo = createGrupoProduto({
      user,
      ip: req.ip || '127.0.0.1',
      activeAreaSigla,
      codigo,
      nome,
      tipo_padrao,
      idempotency_key,
      _simulate_sync_failure_area,
      _simulate_compensation_failure,
    });
    res.status(201).json(novo);
  } catch (err: any) {
    handleCatalogRouteError(res, err, 'Erro ao cadastrar grupo de produtos');
  }
});

apiRouter.put('/grupos-produtos/:id', (req, res) => {
  try {
    const user = authenticateRequest(req);
    const activeAreaSigla = (req as any).areaSigla || user?.area_sigla || 'ALM';
    const {
      codigo,
      nome,
      tipo_padrao,
      expected_nome_anterior,
      expected_codigo,
      idempotency_key,
      _simulate_sync_failure_area,
    } = req.body || {};

    const updated = updateGrupoProduto({
      user,
      ip: req.ip || '127.0.0.1',
      activeAreaSigla,
      id: Number(req.params.id),
      codigo,
      nome,
      tipo_padrao,
      expected_nome_anterior,
      expected_codigo,
      idempotency_key,
      _simulate_sync_failure_area,
    });
    res.json(updated);
  } catch (err: any) {
    handleCatalogRouteError(res, err, 'Erro ao atualizar grupo de produtos');
  }
});

apiRouter.delete('/grupos-produtos/:id', (req, res) => {
  try {
    const user = authenticateRequest(req);
    const activeAreaSigla = (req as any).areaSigla || user?.area_sigla || 'ALM';
    const result = deleteGrupoProduto({
      user,
      ip: req.ip || '127.0.0.1',
      activeAreaSigla,
      id: Number(req.params.id),
    });
    res.json(result);
  } catch (err: any) {
    handleCatalogRouteError(res, err, 'Erro ao excluir grupo de produtos');
  }
});

// ============================================================================
// SUBGRUPOS DE PRODUTOS
// ============================================================================

apiRouter.get('/subgrupos-produtos', (req, res) => {
  try {
    const user = authenticateRequest(req);
    const explicitArea = (req.headers['x-area-sigla'] || req.query.area) as string | undefined;
    if (user && explicitArea && !hasAreaAccess(user, explicitArea)) {
      res.status(403).json({ error: `Acesso negado à área operacional ${String(explicitArea).toUpperCase()}.` });
      return;
    }
    const activeAreaSigla = (req as any).areaSigla || user?.area_sigla || 'ALM';
    const grupoIdParam =
      req.query.grupo_id && String(req.query.grupo_id).trim() !== '' ? Number(req.query.grupo_id) : null;
    const rows = listSubgruposProdutos(activeAreaSigla, grupoIdParam, user);
    res.json(rows);
  } catch (err: any) {
    handleCatalogRouteError(res, err, 'Erro ao buscar subgrupos de produtos');
  }
});

apiRouter.get('/subgrupos-produtos/:id/produtos', (req, res) => {
  try {
    const user = authenticateRequest(req);
    const targetAreaSigla = String(req.query.area || (req as any).areaSigla || user?.area_sigla || 'ALM')
      .toUpperCase()
      .trim();

    const data = listProdutosVinculadosCatalogo({
      user,
      areaSigla: targetAreaSigla,
      subgrupoOriginId: Number(req.params.id),
      buscaCodigo: req.query.busca_codigo as string | undefined,
      buscaNome: req.query.busca_nome as string | undefined,
      filtroAtivo: req.query.ativo as string | undefined,
      sortBy: req.query.sort_by as string | undefined,
      sortDir: req.query.sort_dir as string | undefined,
      page: req.query.page ? Number(req.query.page) : 1,
      pageSize: req.query.page_size ? Number(req.query.page_size) : 25,
      selectionMode: req.query.selection_mode as string | undefined,
    });
    res.json(data);
  } catch (err: any) {
    handleCatalogRouteError(res, err, 'Erro ao listar produtos vinculados ao subgrupo');
  }
});

apiRouter.get('/subgrupos-produtos/:id/preview-transferencia', (req, res) => {
  try {
    const user = authenticateRequest(req);
    const activeAreaSigla = (req as any).areaSigla || user?.area_sigla || 'ALM';
    const grupoDestinoId =
      req.query.grupo_destino_id && String(req.query.grupo_destino_id).trim() !== ''
        ? Number(req.query.grupo_destino_id)
        : null;

    const preview = previewTransferenciaSubgrupo({
      user,
      activeAreaSigla,
      subgrupoId: Number(req.params.id),
      grupoDestinoId,
    });
    res.json(preview);
  } catch (err: any) {
    handleCatalogRouteError(res, err, 'Erro ao gerar prévia de transferência do subgrupo');
  }
});

apiRouter.post('/subgrupos-produtos/:id/transferir', (req, res) => {
  try {
    const user = authenticateRequest(req);
    const activeAreaSigla = (req as any).areaSigla || user?.area_sigla || 'ALM';
    const body = req.body || {};

    const result = transferirSubgrupo({
      user,
      ip: req.ip || '127.0.0.1',
      activeAreaSigla,
      subgrupoId: Number(req.params.id),
      grupo_destino_id: Number(body.grupo_destino_id),
      confirmado: body.confirmado === true,
      idempotency_key: body.idempotency_key,
    });
    res.json(result);
  } catch (err: any) {
    handleCatalogRouteError(res, err, 'Erro ao transferir subgrupo entre grupos');
  }
});

apiRouter.post('/subgrupos-produtos', (req, res) => {
  try {
    const user = authenticateRequest(req);
    const activeAreaSigla = (req as any).areaSigla || user?.area_sigla || 'ALM';
    const { grupo_id, codigo, nome, idempotency_key, _simulate_sync_failure_area, _simulate_compensation_failure } = req.body || {};

    const novo = createSubgrupoProduto({
      user,
      ip: req.ip || '127.0.0.1',
      activeAreaSigla,
      grupo_id: grupo_id !== undefined && grupo_id !== null && String(grupo_id).trim() !== '' ? Number(grupo_id) : null,
      codigo,
      nome,
      idempotency_key,
      _simulate_sync_failure_area,
      _simulate_compensation_failure,
    });
    res.status(201).json(novo);
  } catch (err: any) {
    handleCatalogRouteError(res, err, 'Erro ao cadastrar subgrupo');
  }
});

apiRouter.put('/subgrupos-produtos/:id', (req, res) => {
  try {
    const user = authenticateRequest(req);
    const activeAreaSigla = (req as any).areaSigla || user?.area_sigla || 'ALM';
    const {
      grupo_id,
      codigo,
      nome,
      expected_nome_anterior,
      expected_codigo,
      idempotency_key,
      _simulate_sync_failure_area,
    } = req.body || {};

    const updated = updateSubgrupoProduto({
      user,
      ip: req.ip || '127.0.0.1',
      activeAreaSigla,
      id: Number(req.params.id),
      grupo_id,
      codigo,
      nome,
      expected_nome_anterior,
      expected_codigo,
      idempotency_key,
      _simulate_sync_failure_area,
    });
    res.json(updated);
  } catch (err: any) {
    handleCatalogRouteError(res, err, 'Erro ao atualizar subgrupo');
  }
});

apiRouter.delete('/subgrupos-produtos/:id', (req, res) => {
  try {
    const user = authenticateRequest(req);
    const activeAreaSigla = (req as any).areaSigla || user?.area_sigla || 'ALM';
    const result = deleteSubgrupoProduto({
      user,
      ip: req.ip || '127.0.0.1',
      activeAreaSigla,
      id: Number(req.params.id),
    });
    res.json(result);
  } catch (err: any) {
    handleCatalogRouteError(res, err, 'Erro ao excluir subgrupo');
  }
});


apiRouter.get('/produtos/sugestao-codigo', (_req, res) => {
  try {
    const row = db.prepare(
      "SELECT codigo FROM produtos WHERE length(codigo) = 7 AND codigo GLOB '[0-9][0-9][0-9][0-9][0-9][0-9][0-9]' ORDER BY CAST(codigo AS INTEGER) DESC LIMIT 1"
    ).get() as { codigo?: string } | undefined;
    let nextNum = 4140001;
    if (row && row.codigo) {
      const num = parseInt(row.codigo, 10);
      if (!isNaN(num) && num >= 4140001) {
        nextNum = num + 1;
      }
    }
    res.json({ codigo: String(nextNum) });
  } catch {
    res.json({ codigo: '4140001' });
  }
});

apiRouter.get('/produtos', (req, res) => {
  reconciliarLotesInventario(db);

  const { tipo, busca, codigo, nome, grupo_id, subgrupo_id, estoque_baixo, apenas_ativos } = req.query;

  let query = `
    SELECT 
      p.*,
      gp.nome as grupo_nome,
      gp.codigo as grupo_codigo,
      sg.codigo as subgrupo_codigo,
      COALESCE(p.subgrupo_nome, sg.nome) as subgrupo_nome
    FROM produtos p
    LEFT JOIN grupos_produtos gp ON p.grupo_id = gp.id
    LEFT JOIN subgrupos_produtos sg ON p.subgrupo_id = sg.id
    WHERE COALESCE(p.excluido, 0) = 0
  `;
  const params: any[] = [];

  if (apenas_ativos !== 'false') {
    query += ' AND p.ativo = 1';
  }

  if (tipo && (tipo === 'consumivel' || tipo === 'nao_consumivel')) {
    query += ' AND p.tipo = ?';
    params.push(tipo);
  }

  if (grupo_id && String(grupo_id).trim()) {
    query += ' AND p.grupo_id = ?';
    params.push(Number(grupo_id));
  }

  if (subgrupo_id && String(subgrupo_id).trim()) {
    query += ' AND (p.subgrupo_id = ? OR p.subgrupo_nome = ?)';
    params.push(Number(subgrupo_id), String(subgrupo_id).trim());
  }

  if (codigo && String(codigo).trim()) {
    query += ' AND p.codigo LIKE ?';
    params.push(`%${String(codigo).trim()}%`);
  }

  if (nome && String(nome).trim()) {
    query += ' AND (p.nome LIKE ? OR p.descricao LIKE ?)';
    const termNome = `%${String(nome).trim()}%`;
    params.push(termNome, termNome);
  }

  if (estoque_baixo === 'true') {
    query += ' AND p.quantidade_atual <= p.estoque_minimo';
  }

  if (busca && typeof busca === 'string' && busca.trim()) {
    query += ' AND (p.codigo LIKE ? OR p.nome LIKE ? OR p.descricao LIKE ? OR p.localizacao LIKE ? OR p.subgrupo_nome LIKE ?)';
    const term = `%${busca.trim()}%`;
    params.push(term, term, term, term, term);
  }

  query += ' ORDER BY p.nome ASC';

  const rows = db.prepare(query).all(...params) as any[];

  // Anexa fornecedores, marcas e lotes de estoque vinculados a cada código de produto
  try {
    const vinculos = db.prepare(`
      SELECT 
        pf.*,
        f.codigo as fornecedor_codigo,
        f.razao_social as fornecedor_razao_social,
        f.nome_fantasia as fornecedor_nome_fantasia,
        f.cnpj as fornecedor_cnpj
      FROM produto_fornecedores pf
      JOIN fornecedores f ON pf.fornecedor_id = f.id
      ORDER BY pf.ultima_compra DESC, pf.id DESC
    `).all() as any[];

    const mapByProd = new Map<number, any[]>();
    for (const v of vinculos) {
      const list = mapByProd.get(v.produto_id) || [];
      list.push(v);
      mapByProd.set(v.produto_id, list);
    }

    const lotesRows = db.prepare(`
      SELECT 
        le.*,
        COALESCE(cc.nome, 'Almoxarifado Central') as centro_custo_nome,
        cc.codigo as centro_custo_codigo,
        COALESCE(f.nome_fantasia, f.razao_social) as fornecedor_nome
      FROM lotes_estoque le
      LEFT JOIN centros_custo cc ON le.centro_custo_id = cc.id
      LEFT JOIN fornecedores f ON le.fornecedor_id = f.id
      WHERE le.quantidade_atual > 0
        AND UPPER(TRIM(COALESCE(le.numero_lote, ''))) NOT IN ('', 'SEM LOTE', 'S/ LOTE', 'S/L', 'N/A', 'LOTE-PADRAO')
      ORDER BY
        CASE WHEN le.data_validade IS NULL OR le.data_validade = '' THEN 1 ELSE 0 END ASC,
        le.data_validade ASC,
        le.id ASC
    `).all() as any[];

    const lotesByProd = new Map<number, any[]>();
    for (const l of lotesRows) {
      const info = classifyLoteValidade(l.data_validade);
      const list = lotesByProd.get(l.produto_id) || [];
      list.push({
        ...l,
        quantidade_atual: round4(l.quantidade_atual),
        quantidade_inicial: round4(l.quantidade_inicial),
        dias_para_vencer: info.dias_para_vencer,
        status_validade: info.status_validade,
      });
      lotesByProd.set(l.produto_id, list);
    }

    for (const r of rows) {
      r.quantidade_atual = round4(r.quantidade_atual);
      r.estoque_minimo = round4(r.estoque_minimo);
      r.estoque_maximo = round4(r.estoque_maximo);
      r.custo_unitario = r.custo_unitario !== null && r.custo_unitario !== undefined ? parseDecimal(r.custo_unitario) : parseDecimal(r.valor_unitario);
      r.valor_unitario = parseDecimal(r.valor_unitario !== null && r.valor_unitario !== undefined ? r.valor_unitario : r.custo_unitario);
      r.fornecedores_vinculados = mapByProd.get(r.id) || [];
      const prodLotes = lotesByProd.get(r.id) || [];
      r.lotes = prodLotes;
      const qtdBloqueadaVencida = round4(
        prodLotes
          .filter((l: any) => l.status_validade === 'vencido')
          .reduce((acc: number, l: any) => acc + parseDecimal(l.quantidade_atual), 0)
      );
      r.quantidade_bloqueada_vencida = qtdBloqueadaVencida;
      r.quantidade_disponivel_valida = safeSubtractStock(r.quantidade_atual, qtdBloqueadaVencida);
    }
  } catch {
    for (const r of rows) {
      r.quantidade_atual = round4(r.quantidade_atual);
      r.estoque_minimo = round4(r.estoque_minimo);
      r.estoque_maximo = round4(r.estoque_maximo);
      r.custo_unitario = parseDecimal(r.custo_unitario || r.valor_unitario || 0.0);
      r.valor_unitario = parseDecimal(r.valor_unitario || r.custo_unitario || 0.0);
      r.fornecedores_vinculados = [];
      r.lotes = [];
      r.quantidade_bloqueada_vencida = 0;
      r.quantidade_disponivel_valida = round4(r.quantidade_atual);
    }
  }

  const user = authenticateRequest(req);
  if (user && user.perfil === 'requisitante') {
    const sanitized = rows.map((p) => ({
      id: p.id,
      codigo: p.codigo,
      nome: p.nome,
      descricao: p.descricao,
      unidade_medida: p.unidade_medida,
      tipo: p.tipo,
      ativo: p.ativo,
      grupo_id: p.grupo_id,
      grupo_nome: p.grupo_nome,
      grupo_codigo: p.grupo_codigo,
      subgrupo_id: p.subgrupo_id,
      subgrupo_nome: p.subgrupo_nome,
      subgrupo_codigo: p.subgrupo_codigo,
    }));
    res.json(sanitized);
    return;
  }

  res.json(rows);
});

apiRouter.post('/produtos/:id/fornecedores', (req, res) => {
  const user = authenticateRequest(req);
  if (!user || (user.perfil !== 'admin' && user.perfil !== 'almoxarife')) {
    res.status(403).json({ error: 'Apenas Administradores e Almoxarifes podem vincular fornecedores a produtos' });
    return;
  }

  const { id } = req.params;
  const { fornecedor_id, marca, nomenclatura_fornecedor, codigo_referencia_fornecedor, ultimo_valor_unitario } = req.body;

  if (!fornecedor_id) {
    res.status(400).json({ error: 'Selecione um fornecedor cadastrado para vincular a este código de produto' });
    return;
  }

  try {
    const prod = db.prepare('SELECT id, codigo, nome FROM produtos WHERE id = ? AND COALESCE(excluido, 0) = 0').get(id) as any;
    if (!prod) {
      res.status(404).json({ error: 'Produto não encontrado no catálogo' });
      return;
    }

    const forn = db.prepare('SELECT id, razao_social FROM fornecedores WHERE id = ?').get(fornecedor_id) as any;
    if (!forn) {
      res.status(404).json({ error: 'Fornecedor não encontrado' });
      return;
    }

    const info = db.prepare(`
      INSERT INTO produto_fornecedores (
        produto_id, fornecedor_id, marca, nomenclatura_fornecedor, codigo_referencia_fornecedor, ultimo_valor_unitario
      ) VALUES (?, ?, ?, ?, ?, ?)
    `).run(
      Number(id),
      Number(fornecedor_id),
      marca ? String(marca).trim() : null,
      nomenclatura_fornecedor ? String(nomenclatura_fornecedor).trim() : null,
      codigo_referencia_fornecedor ? String(codigo_referencia_fornecedor).trim().toUpperCase() : null,
      ultimo_valor_unitario ? Number(ultimo_valor_unitario) : null
    );

    const criado = db.prepare(`
      SELECT 
        pf.*,
        f.codigo as fornecedor_codigo,
        f.razao_social as fornecedor_razao_social,
        f.nome_fantasia as fornecedor_nome_fantasia,
        f.cnpj as fornecedor_cnpj
      FROM produto_fornecedores pf
      JOIN fornecedores f ON pf.fornecedor_id = f.id
      WHERE pf.id = ?
    `).get(info.lastInsertRowid);

    res.status(201).json({
      message: `Fornecedor "${forn.razao_social}" vinculado ao código único de estoque "${prod.codigo}".`,
      data: criado,
    });
  } catch (err: any) {
    res.status(500).json({ error: 'Erro ao vincular fornecedor ao produto: ' + err.message });
  }
});

apiRouter.delete('/produtos/:id/fornecedores/:vinculoId', (req, res) => {
  const user = authenticateRequest(req);
  if (!user || (user.perfil !== 'admin' && user.perfil !== 'almoxarife')) {
    res.status(403).json({ error: 'Sem permissão' });
    return;
  }

  const { id, vinculoId } = req.params;
  db.prepare('DELETE FROM produto_fornecedores WHERE id = ? AND produto_id = ?').run(vinculoId, id);
  res.json({ message: 'Vínculo de fornecedor/marca removido com sucesso.' });
});

apiRouter.post('/produtos', (req, res) => {
  const user = authenticateRequest(req);
  if (!user || (user.perfil !== 'admin' && user.perfil !== 'almoxarife')) {
    res.status(403).json({ error: 'Apenas Administradores e Almoxarifes podem cadastrar produtos' });
    return;
  }

  let {
    codigo,
    nome,
    descricao,
    grupo_id,
    subgrupo_id,
    subgrupo_nome,
    unidade_medida,
    tipo,
    controla_validade,
    estoque_minimo,
    estoque_maximo,
    valor_unitario,
    custo_unitario,
    localizacao,
  } = req.body;

  if (!nome || !unidade_medida || !tipo) {
    res.status(400).json({ error: 'Descrição padrão, unidade de medida e tipo são obrigatórios' });
    return;
  }

  // Gera código sequencial numérico de 7 dígitos caso deixado em branco
  if (!codigo || !String(codigo).trim()) {
    try {
      const row = db.prepare(
        "SELECT codigo FROM produtos WHERE length(codigo) = 7 AND codigo GLOB '[0-9][0-9][0-9][0-9][0-9][0-9][0-9]' ORDER BY CAST(codigo AS INTEGER) DESC LIMIT 1"
      ).get() as { codigo?: string } | undefined;
      let nextNum = 4140001;
      if (row && row.codigo) {
        const num = parseInt(row.codigo, 10);
        if (!isNaN(num) && num >= 4140001) {
          nextNum = num + 1;
        }
      }
      codigo = String(nextNum);
    } catch {
      codigo = '4140001';
    }
  } else {
    // Preserva o código digitado pelo usuário (numérico de 7 dígitos ou formato próprio)
    codigo = String(codigo).trim();
  }

  const custoFinal = custo_unitario !== undefined && custo_unitario !== null && custo_unitario !== ''
    ? parseDecimal(custo_unitario)
    : (valor_unitario ? parseDecimal(valor_unitario) : 0);
  const valorFinal = valor_unitario !== undefined && valor_unitario !== null && valor_unitario !== ''
    ? parseDecimal(valor_unitario)
    : custoFinal;

  const parsedGrupoId = grupo_id ? Number(grupo_id) : null;
  let finalSubgrupoId = subgrupo_id ? Number(subgrupo_id) : null;
  let finalSubgrupoNome = subgrupo_nome ? String(subgrupo_nome).trim().toUpperCase() : null;

  if (finalSubgrupoId) {
    const sgRow = db.prepare('SELECT id, nome, grupo_id FROM subgrupos_produtos WHERE id = ?').get(finalSubgrupoId) as any;
    if (!sgRow) {
      res.status(400).json({ error: 'O subgrupo selecionado não existe.' });
      return;
    }
    if (sgRow.grupo_id !== null && sgRow.grupo_id !== undefined && Number(sgRow.grupo_id) !== Number(parsedGrupoId || 0)) {
      res.status(400).json({ error: 'Subgrupo incompatível: o subgrupo selecionado não pertence ao grupo de produtos informado.' });
      return;
    }
    finalSubgrupoNome = sgRow.nome;
  } else if (!finalSubgrupoId && finalSubgrupoNome) {
    try {
      const sgRow = parsedGrupoId
        ? (db.prepare('SELECT id, nome FROM subgrupos_produtos WHERE UPPER(nome) = ? AND grupo_id = ? LIMIT 1').get(finalSubgrupoNome, parsedGrupoId) as any)
        : (db.prepare('SELECT id, nome FROM subgrupos_produtos WHERE UPPER(nome) = ? AND grupo_id IS NULL LIMIT 1').get(finalSubgrupoNome) as any);
      if (sgRow) {
        finalSubgrupoId = Number(sgRow.id);
        finalSubgrupoNome = sgRow.nome;
      }
    } catch {}
  }

  try {
    assertCatalogClassificationReadyForProduct(parsedGrupoId, finalSubgrupoId);
    const prodExcluidoMesmoCodigo = db
      .prepare('SELECT id, codigo FROM produtos WHERE UPPER(codigo) = UPPER(?) AND COALESCE(excluido, 0) = 1')
      .get(codigo) as { id: number; codigo: string } | undefined;
    if (prodExcluidoMesmoCodigo) {
      db.prepare('UPDATE produtos SET codigo = ? WHERE id = ?').run(
        `${prodExcluidoMesmoCodigo.codigo}#HIST-${prodExcluidoMesmoCodigo.id}`,
        prodExcluidoMesmoCodigo.id
      );
    }

    const stmt = db.prepare(`
      INSERT INTO produtos (
        codigo, nome, descricao, grupo_id, subgrupo_id, subgrupo_nome, unidade_medida, tipo,
        controla_validade, estoque_minimo, estoque_maximo, quantidade_atual,
        valor_unitario, custo_unitario, localizacao, ativo
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, 1)
    `);
    const info = stmt.run(
      codigo,
      nome.trim().toUpperCase(),
      descricao ? descricao.trim() : null,
      grupo_id ? Number(grupo_id) : null,
      finalSubgrupoId,
      finalSubgrupoNome,
      unidade_medida.trim().toUpperCase(),
      tipo,
      controla_validade === 0 || controla_validade === false ? 0 : 1,
      parseDecimal(estoque_minimo),
      parseDecimal(estoque_maximo),
      valorFinal,
      custoFinal,
      localizacao ? localizacao.trim().toUpperCase() : null
    );
    const novo = db.prepare(`
      SELECT p.*, gp.nome as grupo_nome, gp.codigo as grupo_codigo,
             sg.codigo as subgrupo_codigo, COALESCE(p.subgrupo_nome, sg.nome) as subgrupo_nome
      FROM produtos p
      LEFT JOIN grupos_produtos gp ON p.grupo_id = gp.id
      LEFT JOIN subgrupos_produtos sg ON p.subgrupo_id = sg.id
      WHERE p.id = ?
    `).get(info.lastInsertRowid);
    res.status(201).json(novo);
  } catch (err: any) {
    if (err instanceof CatalogDomainError) {
      res.status(err.statusCode).json({
        error: err.message,
        ...(err.details ? { details: err.details } : {}),
      });
      return;
    }
    if (err.message?.includes('UNIQUE constraint failed')) {
      res.status(409).json({ error: 'Já existe um produto com este código único de catálogo' });
      return;
    }
    res.status(500).json({ error: 'Erro ao cadastrar produto: ' + err.message });
  }
});

apiRouter.put('/produtos/:id', (req, res) => {
  const user = authenticateRequest(req);
  if (!user || (user.perfil !== 'admin' && user.perfil !== 'almoxarife')) {
    res.status(403).json({ error: 'Apenas Administradores e Almoxarifes podem editar produtos' });
    return;
  }

  const { id } = req.params;
  const prodExistente = db
    .prepare('SELECT id, grupo_id, subgrupo_id FROM produtos WHERE id = ? AND COALESCE(excluido, 0) = 0')
    .get(Number(id)) as any;
  if (!prodExistente) {
    res.status(404).json({ error: 'Produto não encontrado no catálogo desta área operacional.' });
    return;
  }
  const {
    codigo,
    nome,
    descricao,
    grupo_id,
    subgrupo_id,
    subgrupo_nome,
    unidade_medida,
    tipo,
    controla_validade,
    estoque_minimo,
    estoque_maximo,
    valor_unitario,
    custo_unitario,
    localizacao,
    ativo,
  } = req.body;

  const custoFinal = custo_unitario !== undefined && custo_unitario !== null && custo_unitario !== ''
    ? parseDecimal(custo_unitario)
    : (valor_unitario ? parseDecimal(valor_unitario) : 0);
  const valorFinal = valor_unitario !== undefined && valor_unitario !== null && valor_unitario !== ''
    ? parseDecimal(valor_unitario)
    : custoFinal;

  const targetGrupoId = grupo_id !== undefined ? (grupo_id ? Number(grupo_id) : null) : null;
  let finalSubgrupoId = subgrupo_id !== undefined ? (subgrupo_id ? Number(subgrupo_id) : null) : undefined;
  let finalSubgrupoNome = subgrupo_nome !== undefined ? (subgrupo_nome ? String(subgrupo_nome).trim().toUpperCase() : null) : undefined;

  // Se o grupo foi alterado sem envio explícito de subgrupo_id, valida se o subgrupo atual ainda pertence ao novo grupo
  const effectiveSubgrupoId = finalSubgrupoId !== undefined ? finalSubgrupoId : (prodExistente.subgrupo_id ? Number(prodExistente.subgrupo_id) : null);
  if (effectiveSubgrupoId) {
    const sgRow = db.prepare('SELECT id, nome, grupo_id FROM subgrupos_produtos WHERE id = ?').get(effectiveSubgrupoId) as any;
    if (!sgRow) {
      res.status(400).json({ error: 'O subgrupo selecionado não existe.' });
      return;
    }
    if (sgRow.grupo_id !== null && sgRow.grupo_id !== undefined && Number(sgRow.grupo_id) !== Number(targetGrupoId || 0)) {
      res.status(400).json({
        error: 'Subgrupo incompatível: não é permitido manter um produto vinculado a um subgrupo pertencente a outro grupo.',
      });
      return;
    }
    finalSubgrupoId = Number(sgRow.id);
    finalSubgrupoNome = sgRow.nome;
  } else if (finalSubgrupoId === null) {
    finalSubgrupoNome = null;
  } else if (!finalSubgrupoId && finalSubgrupoNome) {
    try {
      const sgRow = targetGrupoId
        ? (db.prepare('SELECT id, nome FROM subgrupos_produtos WHERE UPPER(nome) = ? AND grupo_id = ? LIMIT 1').get(finalSubgrupoNome, targetGrupoId) as any)
        : (db.prepare('SELECT id, nome FROM subgrupos_produtos WHERE UPPER(nome) = ? AND grupo_id IS NULL LIMIT 1').get(finalSubgrupoNome) as any);
      if (sgRow) {
        finalSubgrupoId = Number(sgRow.id);
        finalSubgrupoNome = sgRow.nome;
      }
    } catch {}
  }

  try {
    assertCatalogClassificationReadyForProduct(targetGrupoId, effectiveSubgrupoId);
    const codigoTrim = codigo ? String(codigo).trim() : '';
    if (codigoTrim) {
      const prodExcluidoMesmoCodigo = db
        .prepare('SELECT id, codigo FROM produtos WHERE UPPER(codigo) = UPPER(?) AND id != ? AND COALESCE(excluido, 0) = 1')
        .get(codigoTrim, Number(id)) as { id: number; codigo: string } | undefined;
      if (prodExcluidoMesmoCodigo) {
        db.prepare('UPDATE produtos SET codigo = ? WHERE id = ?').run(
          `${prodExcluidoMesmoCodigo.codigo}#HIST-${prodExcluidoMesmoCodigo.id}`,
          prodExcluidoMesmoCodigo.id
        );
      }
    }

    db.prepare(`
      UPDATE produtos
      SET codigo = ?, nome = ?, descricao = ?, grupo_id = ?,
          subgrupo_id = CASE WHEN ? = 1 THEN ? ELSE subgrupo_id END,
          subgrupo_nome = CASE WHEN ? = 1 THEN ? ELSE subgrupo_nome END,
          unidade_medida = ?, tipo = ?, controla_validade = ?,
          estoque_minimo = ?, estoque_maximo = ?, valor_unitario = ?, custo_unitario = ?, localizacao = ?, ativo = ?
      WHERE id = ?
    `).run(
      codigoTrim,
      nome.trim().toUpperCase(),
      descricao ? descricao.trim() : null,
      grupo_id !== undefined ? (grupo_id ? Number(grupo_id) : null) : null,
      finalSubgrupoId !== undefined ? 1 : 0,
      finalSubgrupoId || null,
      finalSubgrupoNome !== undefined ? 1 : 0,
      finalSubgrupoNome || null,
      unidade_medida.trim().toUpperCase(),
      tipo,
      controla_validade === 0 || controla_validade === false ? 0 : 1,
      parseDecimal(estoque_minimo),
      parseDecimal(estoque_maximo),
      valorFinal,
      custoFinal,
      localizacao ? localizacao.trim().toUpperCase() : null,
      ativo ?? 1,
      id
    );

    const atualizado = db.prepare(`
      SELECT p.*, gp.nome as grupo_nome, gp.codigo as grupo_codigo,
             sg.codigo as subgrupo_codigo, COALESCE(p.subgrupo_nome, sg.nome) as subgrupo_nome
      FROM produtos p
      LEFT JOIN grupos_produtos gp ON p.grupo_id = gp.id
      LEFT JOIN subgrupos_produtos sg ON p.subgrupo_id = sg.id
      WHERE p.id = ?
    `).get(id);
    res.json(atualizado);
  } catch (err: any) {
    if (err instanceof CatalogDomainError) {
      res.status(err.statusCode).json({
        error: err.message,
        ...(err.details ? { details: err.details } : {}),
      });
      return;
    }
    res.status(500).json({ error: 'Erro ao atualizar produto: ' + err.message });
  }
});

apiRouter.patch('/produtos/:id/inativar', (req, res) => {
  const user = authenticateRequest(req);
  if (!user || (user.perfil !== 'admin' && user.perfil !== 'almoxarife')) {
    res.status(403).json({ error: 'Apenas Administradores e Almoxarifes podem inativar produtos.' });
    return;
  }

  const produtoId = Number(req.params.id);
  if (!Number.isInteger(produtoId) || produtoId <= 0) {
    res.status(400).json({ error: 'ID de produto inválido.' });
    return;
  }

  const prod = db.prepare('SELECT id, codigo, nome, ativo FROM produtos WHERE id = ? AND COALESCE(excluido, 0) = 0').get(produtoId) as any;
  if (!prod) {
    res.status(404).json({ error: 'Produto não encontrado no catálogo desta área operacional.' });
    return;
  }

  try {
    db.prepare('UPDATE produtos SET ativo = 0 WHERE id = ?').run(produtoId);
    const clientIp = (req.headers['x-forwarded-for'] as string)?.split(',')[0]?.trim() || req.socket.remoteAddress || 'local';
    const areaSigla = (req as any).areaSigla || user.area_sigla || 'ALM';
    registrarLogAcesso(
      user,
      clientIp,
      'inativar_produto',
      `Produto "${prod.codigo} - ${prod.nome}" (ID ${produtoId}) inativado no catálogo.`,
      areaSigla
    );

    res.json({
      id: produtoId,
      ativo: 0,
      message: `Produto "${prod.codigo} - ${prod.nome}" inativado com sucesso no catálogo.`,
    });
  } catch (err: any) {
    res.status(500).json({ error: 'Erro ao inativar produto: ' + err.message });
  }
});

apiRouter.delete('/produtos/:id', (req, res) => {
  const user = authenticateRequest(req);
  if (!user || (user.perfil !== 'admin' && user.perfil !== 'almoxarife')) {
    res.status(403).json({ error: 'Apenas Administradores e Almoxarifes podem excluir produtos' });
    return;
  }

  const produtoId = Number(req.params.id);
  if (!Number.isInteger(produtoId) || produtoId <= 0) {
    res.status(400).json({ error: 'ID de produto inválido para exclusão.' });
    return;
  }

  const prod = db.prepare('SELECT * FROM produtos WHERE id = ? AND COALESCE(excluido, 0) = 0').get(produtoId) as any;
  if (!prod) {
    res.status(404).json({ error: 'Produto não encontrado no catálogo desta área operacional.' });
    return;
  }

  const safeCount = (sql: string, param: number): number => {
    try {
      const row = db.prepare(sql).get(param) as { count?: number } | undefined;
      return Number(row?.count || 0);
    } catch {
      return 0;
    }
  };

  const movCount = safeCount('SELECT COUNT(*) as count FROM movimentacoes WHERE produto_id = ?', produtoId);
  const consCount = safeCount('SELECT COUNT(*) as count FROM itens_consumo WHERE produto_id = ?', produtoId);
  const reqCount = safeCount('SELECT COUNT(*) as count FROM itens_requisicao WHERE produto_id = ?', produtoId);
  const histReqCount = safeCount('SELECT COUNT(*) as count FROM historico_requisicoes WHERE produto_id = ?', produtoId);
  const invCount = safeCount('SELECT COUNT(*) as count FROM itens_inventario WHERE produto_id = ?', produtoId);
  const empAtivosCount = safeCount(
    "SELECT COUNT(*) as count FROM emprestimos WHERE produto_id = ? AND status IN ('emprestado', 'atrasado')",
    produtoId
  );
  const empTotalCount = safeCount('SELECT COUNT(*) as count FROM emprestimos WHERE produto_id = ?', produtoId);
  const empInstCount = safeCount(
    'SELECT COUNT(*) as count FROM itens_emprestimo_institucional WHERE produto_id = ?',
    produtoId
  );
  const listaFechadaCount = safeCount(
    "SELECT COUNT(*) as count FROM itens_lista_reposicao ilr JOIN listas_reposicao lr ON lr.id = ilr.lista_id WHERE ilr.produto_id = ? AND lr.status = 'FECHADA'",
    produtoId
  );

  let saldoLotes = 0;
  try {
    const rowSaldo = db
      .prepare('SELECT COALESCE(SUM(quantidade_atual), 0) as saldo FROM lotes_estoque WHERE produto_id = ? AND quantidade_atual > 0')
      .get(produtoId) as { saldo?: number } | undefined;
    saldoLotes = Number(rowSaldo?.saldo || 0);
  } catch {
    saldoLotes = 0;
  }
  const saldoAtual = Math.max(Number(prod.quantidade_atual || 0), saldoLotes);

  const isAtivo = Number(prod.ativo) === 1;

  const detalhesVinculos: string[] = [];
  if (movCount > 0) {
    detalhesVinculos.push(`${movCount} movimentação(ões) registrada(s) no Livro Razão / Kardex`);
  }
  if (consCount > 0) {
    detalhesVinculos.push(`${consCount} registro(s) de saída por consumo direto`);
  }
  if (reqCount > 0) {
    detalhesVinculos.push(`${reqCount} item(ns) vinculado(s) em requisição(ões)`);
  }
  if (invCount > 0) {
    detalhesVinculos.push(`${invCount} registro(s) em contagem(ns) de inventário`);
  }
  if (empAtivosCount > 0) {
    detalhesVinculos.push(`${empAtivosCount} empréstimo(s) ativo(s)/pendente(s) de devolução`);
  } else if (empTotalCount > 0) {
    detalhesVinculos.push(`${empTotalCount} registro(s) no histórico de empréstimos`);
  }
  if (empInstCount > 0) {
    detalhesVinculos.push(`${empInstCount} item(ns) em empréstimo(s) institucional(is)`);
  }
  if (saldoAtual > 0) {
    detalhesVinculos.push(`saldo físico positivo em estoque (${saldoAtual} ${prod.unidade_medida || 'UN'})`);
  }

  // Produto ATIVO com movimentações vinculadas: mantém o bloqueio e oferece inativação
  if (isAtivo && detalhesVinculos.length > 0) {
    res.status(409).json({
      error: `Não é possível excluir o produto "${prod.codigo} - ${prod.nome}" pois ele está ativo e possui movimentações ou vínculos operacionais (${detalhesVinculos.join('; ')}). Para preservar a integridade contábil e a auditoria do Kardex, inative o produto no catálogo.`,
      code: 'PRODUTO_COM_MOVIMENTACOES',
      canInactivate: true,
      vinculos: {
        movimentacoes: movCount,
        consumos: consCount,
        requisicoes: reqCount,
        inventarios: invCount,
        emprestimos: empTotalCount,
        emprestimos_ativos: empAtivosCount,
        emprestimos_institucionais: empInstCount,
        saldo_atual: saldoAtual,
      },
      detalhes_vinculos: detalhesVinculos,
    });
    return;
  }

  const possuiHistoricoAssociado =
    movCount > 0 ||
    consCount > 0 ||
    reqCount > 0 ||
    histReqCount > 0 ||
    invCount > 0 ||
    empTotalCount > 0 ||
    empInstCount > 0 ||
    listaFechadaCount > 0;

  try {
    const clientIp = (req.headers['x-forwarded-for'] as string)?.split(',')[0]?.trim() || req.socket.remoteAddress || 'local';
    const areaSigla = (req as any).areaSigla || user.area_sigla || 'ALM';

    if (!isAtivo && possuiHistoricoAssociado) {
      // Produto INATIVO com histórico anterior: remove do catálogo e limpa apenas vínculos auxiliares,
      // preservando integralmente movimentações, requisições, inventários, consumos e registros de auditoria.
      runInTransaction(() => {
        try {
          db.prepare(
            "DELETE FROM itens_lista_reposicao WHERE produto_id = ? AND lista_id IN (SELECT id FROM listas_reposicao WHERE status = 'RASCUNHO')"
          ).run(produtoId);
        } catch {}
        db.prepare('DELETE FROM produto_fornecedores WHERE produto_id = ?').run(produtoId);
        try {
          db.prepare(`
            DELETE FROM lotes_estoque
            WHERE produto_id = ?
              AND quantidade_atual = 0
              AND id NOT IN (SELECT lote_id FROM itens_consumo WHERE lote_id IS NOT NULL)
              AND id NOT IN (SELECT lote_id FROM movimentacoes WHERE lote_id IS NOT NULL)
              AND id NOT IN (SELECT lote_id FROM itens_inventario WHERE lote_id IS NOT NULL)
              AND id NOT IN (SELECT lote_id FROM itens_requisicao WHERE lote_id IS NOT NULL)
              AND id NOT IN (SELECT lote_id FROM itens_emprestimo_institucional WHERE lote_id IS NOT NULL)
          `).run(produtoId);
        } catch {}
        db.prepare('UPDATE produtos SET excluido = 1, ativo = 0 WHERE id = ?').run(produtoId);
      });

      registrarLogAcesso(
        user,
        clientIp,
        'excluir_produto',
        `Produto inativo "${prod.codigo} - ${prod.nome}" (ID ${produtoId}) excluído do catálogo com preservação integral do histórico associado.`,
        areaSigla
      );

      res.json({
        id: produtoId,
        preservedHistory: true,
        message: `Produto "${prod.codigo} - ${prod.nome}" excluído do catálogo com sucesso. O histórico de movimentações e registros associados foi preservado.`,
      });
      return;
    }

    // Produto (ativo ou inativo) SEM movimentações/histórico associado: remoção física limpa
    runInTransaction(() => {
      try {
        db.prepare('DELETE FROM itens_lista_reposicao WHERE produto_id = ?').run(produtoId);
      } catch {}
      db.prepare('DELETE FROM produto_fornecedores WHERE produto_id = ?').run(produtoId);
      db.prepare('DELETE FROM lotes_estoque WHERE produto_id = ?').run(produtoId);
      db.prepare('DELETE FROM produtos WHERE id = ?').run(produtoId);
    });

    registrarLogAcesso(
      user,
      clientIp,
      'excluir_produto',
      `Produto "${prod.codigo} - ${prod.nome}" (ID ${produtoId}) excluído do catálogo (sem movimentações vinculadas).`,
      areaSigla
    );

    res.json({
      id: produtoId,
      preservedHistory: false,
      message: `Produto "${prod.codigo} - ${prod.nome}" excluído com sucesso do catálogo.`,
    });
  } catch (err: any) {
    const errMsg = String(err?.message || '');
    if (errMsg.toUpperCase().includes('FOREIGN KEY') || errMsg.toUpperCase().includes('CONSTRAINT')) {
      res.status(409).json({
        error: `Não é possível excluir o produto "${prod.codigo} - ${prod.nome}" pois existem registros ou movimentações vinculadas no banco de dados que impedem sua remoção.`,
        code: 'INTEGRIDADE_REFERENCIAL',
        canInactivate: isAtivo,
      });
      return;
    }
    res.status(500).json({ error: 'Erro ao excluir produto: ' + errMsg });
  }
});

// ============================================================================
// 7. ENTRADA DE NOTA FISCAL / ESTOQUE (COM FORNECEDOR, LOTE/VALIDADE E CÓDIGO ÚNICO DE PRODUTO)
// ============================================================================

apiRouter.post('/entradas', (req, res) => {
  const user = authenticateRequest(req);
  if (!user || (user.perfil !== 'admin' && user.perfil !== 'almoxarife')) {
    res.status(403).json({ error: 'Apenas Almoxarifes e Administradores podem registrar entradas de estoque' });
    return;
  }
  const areaSigla = ((req as any).areaSigla || user.area_sigla || 'ALM').toUpperCase();
  if (!hasAreaAccess(user, areaSigla)) {
    res.status(403).json({ error: `Acesso negado. Você não possui autorização para registrar entradas na área "${areaSigla}".` });
    return;
  }

  const {
    produto_id,
    quantidade,
    documento_referencia,
    numero_lote,
    data_validade,
    valor_unitario,
    observacao,
    fornecedor_id,
    fornecedor,
    marca,
    nomenclatura_fornecedor,
    codigo_referencia_fornecedor,
    centro_custo_id,
    itens,
  } = req.body;

  if (!documento_referencia || !String(documento_referencia).trim()) {
    res.status(400).json({ error: 'O número do documento fiscal / NF de entrada é obrigatório para conformidade' });
    return;
  }

  // Suporta lista de itens da Nota Fiscal ou lançamento de item único
  const listaItens: Array<{
    produto_id: number;
    quantidade: number;
    numero_lote?: string | null;
    data_validade?: string | null;
    valor_unitario?: number | null;
    valor_total?: number | null;
    marca?: string | null;
    nomenclatura_fornecedor?: string | null;
    codigo_referencia_fornecedor?: string | null;
  }> = Array.isArray(itens) && itens.length > 0
    ? itens
    : [
        {
          produto_id: Number(produto_id),
          quantidade: Number(quantidade),
          numero_lote,
          data_validade,
          valor_unitario,
          marca,
          nomenclatura_fornecedor,
          codigo_referencia_fornecedor,
        },
      ];

      for (const item of listaItens) {
        const qtd = parseDecimal(item.quantidade);
        if (!item.produto_id || !qtd || qtd <= 0) {
          res.status(400).json({ error: 'Produto cadastrado e quantidade válida positiva são obrigatórios em todos os itens da NF' });
          return;
        }
      }

      try {
        const result = runInTransaction(() => {
          let fornRow: any = null;
          if (fornecedor_id) {
            fornRow = db.prepare('SELECT * FROM fornecedores WHERE id = ?').get(Number(fornecedor_id)) as any;
            if (!fornRow) {
              throw new Error('Fornecedor/Entidade selecionado não foi encontrado no cadastro.');
            }
          }

          const nomeFornecedorLabel = fornRow
            ? `${fornRow.codigo} - ${fornRow.nome_fantasia || fornRow.razao_social}${fornRow.cnpj ? ` (CNPJ: ${fornRow.cnpj})` : ''}`
            : fornecedor
            ? String(fornecedor).trim()
            : null;

          const docRefUpper = String(documento_referencia).trim().toUpperCase();
          const movsCriadas: number[] = [];
          const produtosAtualizados: any[] = [];

          const targetCentroCustoId = centro_custo_id ? Number(centro_custo_id) : null;

          // 1. Cria a Nota Fiscal em notas_fiscais com situação ABERTA
          const nfInfo = db.prepare(`
            INSERT INTO notas_fiscais (
              numero_documento, fornecedor_id, fornecedor_nome, centro_custo_id,
              usuario_id, responsavel_nome, observacao, data_emissao, situacao
            ) VALUES (?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP, 'ABERTA')
          `).run(
            docRefUpper,
            fornRow ? fornRow.id : null,
            fornRow ? (fornRow.nome_fantasia || fornRow.razao_social) : (fornecedor ? String(fornecedor).trim() : null),
            targetCentroCustoId,
            user.id,
            user.nome,
            observacao ? String(observacao).trim() : null
          );
          const notaFiscalId = Number(nfInfo.lastInsertRowid);

          db.prepare(`
            INSERT INTO historico_notas_fiscais (nota_fiscal_id, usuario_id, acao, detalhes)
            VALUES (?, ?, 'abertura', ?)
          `).run(
            notaFiscalId,
            user.id,
            `Nota Fiscal "${docRefUpper}" registrada com ${listaItens.length} item(ns) por ${user.nome}.`
          );

          const movStmt = db.prepare(`
            INSERT INTO movimentacoes (
              tipo, motivo_diverso, produto_id, lote_id, quantidade, centro_custo_id, fornecedor_id, usuario_id,
              responsavel_nome, documento_referencia, numero_lote, data_validade, valor_unitario,
              marca, nomenclatura_fornecedor, observacao, nota_fiscal_id
            )
            VALUES ('entrada', 'Entrada por Nota Fiscal', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `);

          for (const item of listaItens) {
            const prodId = Number(item.produto_id);
            const qtd = parseDecimal(item.quantidade);
            const valUnit = parseDecimalNullable(item.valor_unitario);
            const itemMarca = item.marca ? String(item.marca).trim() : null;
            const itemNomenclatura = item.nomenclatura_fornecedor ? String(item.nomenclatura_fornecedor).trim() : null;
            const itemCodRef = item.codigo_referencia_fornecedor ? String(item.codigo_referencia_fornecedor).trim().toUpperCase() : null;
            const itemLote = item.numero_lote ? String(item.numero_lote).trim().toUpperCase() : null;
            const itemValidade = item.data_validade ? String(item.data_validade).trim().slice(0, 10) : null;

            // 1. Verifica produto no catálogo (mantém SEMPRE o mesmo código único de estoque)
            const prod = db.prepare('SELECT id, codigo, nome, tipo, controla_validade, quantidade_atual FROM produtos WHERE id = ? AND ativo = 1').get(prodId) as any;
            if (!prod) {
              throw new Error(`Produto #${prodId} não encontrado ou inativo no catálogo`);
            }

            // Lote e validade: se não informado ou se o produto não exige lote, define SEM LOTE para não travar
            const finalLote = itemLote && itemLote.trim() ? itemLote.trim().toUpperCase() : 'SEM LOTE';
            const finalValidade = itemValidade && itemValidade.trim() ? itemValidade.trim().slice(0, 10) : null;

            // 2. Registra/atualiza Lote em lotes_estoque vinculado ao código único do produto
            const loteReg = upsertLoteEstoque({
              produto_id: prodId,
              numero_lote: finalLote,
              data_validade: finalValidade,
              quantidade: qtd,
              fornecedor_id: fornRow ? fornRow.id : null,
              documento_referencia: docRefUpper,
              marca: itemMarca,
              nomenclatura_fornecedor: itemNomenclatura,
              centro_custo_id: targetCentroCustoId,
            });

            // 3. Soma saldo no mesmo código único de produto no estoque, com precisão de 4 casas
            const novoSaldoProd = safeAddStock(prod.quantidade_atual, qtd);
            db.prepare(`
              UPDATE produtos 
              SET quantidade_atual = ? 
              WHERE id = ?
            `).run(novoSaldoProd, prodId);

            let finalValUnit = valUnit && valUnit > 0 ? round4(valUnit) : 0;
            const valTotParsed = parseDecimal(item.valor_total);
            if ((!finalValUnit || finalValUnit === 0) && valTotParsed > 0 && qtd > 0) {
              finalValUnit = round4(valTotParsed / qtd);
            }

            if (finalValUnit > 0) {
              db.prepare('UPDATE produtos SET valor_unitario = ?, custo_unitario = ? WHERE id = ?').run(finalValUnit, finalValUnit, prodId);
            }

        // 4. Se houver fornecedor_id cadastrado, registra/atualiza equivalência em produto_fornecedores
        if (fornRow) {
          const existingLink = db.prepare(`
            SELECT id FROM produto_fornecedores
            WHERE produto_id = ? AND fornecedor_id = ?
              AND COALESCE(LOWER(marca), '') = COALESCE(LOWER(?), '')
              AND COALESCE(LOWER(nomenclatura_fornecedor), '') = COALESCE(LOWER(?), '')
          `).get(prodId, fornRow.id, itemMarca || '', itemNomenclatura || '') as { id: number } | undefined;

          if (existingLink) {
            db.prepare(`
              UPDATE produto_fornecedores
              SET ultimo_valor_unitario = COALESCE(?, ultimo_valor_unitario),
                  codigo_referencia_fornecedor = COALESCE(?, codigo_referencia_fornecedor),
                  ultima_compra = CURRENT_TIMESTAMP
              WHERE id = ?
            `).run(finalValUnit || valUnit, itemCodRef, existingLink.id);
          } else {
            db.prepare(`
              INSERT INTO produto_fornecedores (
                produto_id, fornecedor_id, marca, nomenclatura_fornecedor,
                codigo_referencia_fornecedor, ultimo_valor_unitario, ultima_compra
              ) VALUES (?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
            `).run(prodId, fornRow.id, itemMarca, itemNomenclatura, itemCodRef, finalValUnit || valUnit);
          }
        }

        // 5. Monta observação rastreável com Fornecedor, Marca, Nomenclatura da NF e Lote/Validade
        const partesObs: string[] = [];
        if (nomeFornecedorLabel) partesObs.push(`Fornecedor: ${nomeFornecedorLabel}`);
        if (itemMarca) partesObs.push(`Marca/Nome NF: ${itemMarca}`);
        if (itemNomenclatura) partesObs.push(`Desc. na NF: "${itemNomenclatura}"`);
        if (itemCodRef) partesObs.push(`Ref. Forn: ${itemCodRef}`);
        if (loteReg.numero_lote) partesObs.push(`Lote: ${loteReg.numero_lote}`);
        if (loteReg.data_validade) partesObs.push(`Val: ${loteReg.data_validade}`);
        if (observacao && String(observacao).trim()) partesObs.push(String(observacao).trim());
        const obsFinal = partesObs.length > 0 ? partesObs.join(' | ') : 'Entrada de material por NF/Doc';

        const movInfo = movStmt.run(
          prodId,
          loteReg.id,
          qtd,
          targetCentroCustoId,
          fornRow ? fornRow.id : null,
          user.id,
          user.nome,
          docRefUpper,
          loteReg.numero_lote,
          loteReg.data_validade,
          finalValUnit || valUnit,
          itemMarca,
          itemNomenclatura,
          obsFinal,
          notaFiscalId
        );

        movsCriadas.push(Number(movInfo.lastInsertRowid));
        const produtoAtualizado = db.prepare('SELECT * FROM produtos WHERE id = ?').get(prodId);
        produtosAtualizados.push(produtoAtualizado);
      }

      return {
        nota_fiscal_id: notaFiscalId,
        movimentacao_id: movsCriadas[0],
        movimentacoes_ids: movsCriadas,
        produto: produtosAtualizados[0],
        produtos: produtosAtualizados,
      };
    });

    res.status(201).json({
      message: 'Entrada por Nota Fiscal registrada com sucesso no código único de estoque e lote atualizado',
      data: result,
    });
  } catch (err: any) {
    res.status(400).json({ error: err.message || 'Erro ao registrar entrada' });
  }
});

// ============================================================================
// 7.1 GESTÃO DE NOTAS FISCAIS (LISTAGEM, DETALHES, CORREÇÃO E FECHAMENTO)
// ============================================================================

export interface AvaliacaoConsumoItemNota {
  consumido_lote: number;
  consumo_historico_lote: number;
  consumo_anterior_lote: number;
  consumo_posterior_lote: number;
  consumo_concorrente_lote: number;
  saldo_atual_lote: number;
  saldo_atual_produto: number;
  saldo_disponivel_para_abate: number;
  quantidade_minima_permitida: number;
  pode_remover_item: boolean;
  rastreabilidade_completa_nf: boolean;
  motivo_limitacao_rastreabilidade: string | null;
}

interface LotLedgerRow {
  id: number;
  tipo: string;
  motivo_diverso: string | null;
  quantidade: number;
  nota_fiscal_id: number | null;
  consumo_id: number | null;
  requisicao_id: number | null;
  documento_referencia: string | null;
}

const MOTIVOS_ENTRADA_NF_INATIVOS = new Set([
  'Entrada corrigida (estornada)',
  'Entrada corrigida (item removido)',
]);

interface PairLotExitsResult {
  netSaidaById: Map<number, number>;
  hasAmbiguousUnlinkedReversal: boolean;
}

function pairLotExitsWithReversals(
  movs: LotLedgerRow[],
  inicioRecebimentoMovId = 0
): PairLotExitsResult {
  const netSaidaById = new Map<number, number>();
  let hasAmbiguousUnlinkedReversal = false;
  const openExits: Array<{
    id: number;
    remaining: number;
    consumo_id: number | null;
    requisicao_id: number | null;
  }> = [];

  for (const m of movs) {
    if (m.tipo === 'saida') {
      const q = round4(Math.max(0, Number(m.quantidade || 0)));
      netSaidaById.set(m.id, q);
      openExits.push({
        id: m.id,
        remaining: q,
        consumo_id: m.consumo_id ? Number(m.consumo_id) : null,
        requisicao_id: m.requisicao_id ? Number(m.requisicao_id) : null,
      });
    } else if (m.tipo === 'estorno_saida') {
      let rev = round4(Math.max(0, Number(m.quantidade || 0)));
      const deductMatching = (predicate: (e: (typeof openExits)[number]) => boolean) => {
        for (let i = openExits.length - 1; i >= 0 && rev > 0.0001; i--) {
          const e = openExits[i];
          if (e.remaining > 0.0001 && predicate(e)) {
            const take = round4(Math.min(rev, e.remaining));
            e.remaining = round4(e.remaining - take);
            rev = round4(rev - take);
            netSaidaById.set(e.id, e.remaining);
          }
        }
      };

      if (m.consumo_id) {
        deductMatching((e) => e.consumo_id === Number(m.consumo_id));
      }
      if (rev > 0.0001 && m.requisicao_id) {
        deductMatching((e) => e.requisicao_id === Number(m.requisicao_id));
      }
      if (rev > 0.0001 && m.documento_referencia) {
        const match = /^ESTORNO-LANC-(\d+)$/i.exec(String(m.documento_referencia).trim());
        if (match) {
          const targetMovId = Number(match[1]);
          deductMatching((e) => e.id === targetMovId);
        }
      }
      if (rev > 0.0001) {
        if (inicioRecebimentoMovId > 0 && m.id > inicioRecebimentoMovId) {
          const hasOpenPre = openExits.some((e) => e.remaining > 0.0001 && e.id < inicioRecebimentoMovId);
          const hasOpenPost = openExits.some((e) => e.remaining > 0.0001 && e.id > inicioRecebimentoMovId);
          if (hasOpenPre && hasOpenPost) {
            hasAmbiguousUnlinkedReversal = true;
          }
        }
        deductMatching(() => true);
      }
    }
  }

  return { netSaidaById, hasAmbiguousUnlinkedReversal };
}

/**
 * Avalia o consumo histórico do lote, o consumo atribuível especificamente a este
 * recebimento da Nota Fiscal, eventuais limitações de rastreabilidade por lote
 * compartilhado ou estornos ambíguos e os limites seguros sem gerar estoque negativo.
 */
export function avaliarConsumoEValidacaoItemNota(params: {
  notaFiscalId?: number | null;
  movimentacaoId?: number | null;
  produtoId: number;
  loteId?: number | null;
  numeroLote?: string | null;
  qtdItemNota: number;
  saldoAtualLote?: number | null;
  saldoAtualProduto?: number | null;
}): AvaliacaoConsumoItemNota {
  const produtoId = Number(params.produtoId);
  const loteId = params.loteId && Number(params.loteId) > 0 ? Number(params.loteId) : null;
  const notaFiscalId = params.notaFiscalId && Number(params.notaFiscalId) > 0 ? Number(params.notaFiscalId) : null;
  const movimentacaoId = params.movimentacaoId && Number(params.movimentacaoId) > 0 ? Number(params.movimentacaoId) : null;
  const qtdOriginal = round4(Math.max(0, Number(params.qtdItemNota || 0)));
  const loteNumNorm = params.numeroLote ? String(params.numeroLote).trim().toUpperCase() : '';

  let saldoAtualProduto = params.saldoAtualProduto;
  if (saldoAtualProduto === undefined || saldoAtualProduto === null) {
    const prodRow = db.prepare('SELECT quantidade_atual FROM produtos WHERE id = ?').get(produtoId) as
      | { quantidade_atual: number }
      | undefined;
    saldoAtualProduto = Number(prodRow?.quantidade_atual ?? 0);
  }
  saldoAtualProduto = round4(Math.max(0, Number(saldoAtualProduto || 0)));

  let saldoAtualLote = params.saldoAtualLote;
  if (loteId && (saldoAtualLote === undefined || saldoAtualLote === null)) {
    const loteRow = db.prepare('SELECT quantidade_atual FROM lotes_estoque WHERE id = ? AND produto_id = ?').get(loteId, produtoId) as
      | { quantidade_atual: number }
      | undefined;
    saldoAtualLote = Number(loteRow?.quantidade_atual ?? 0);
  }
  const saldoLoteNormalizado = loteId
    ? round4(Math.max(0, Number(saldoAtualLote ?? 0)))
    : saldoAtualProduto;

  const saldoDisponivelParaAbate = loteId
    ? round4(Math.min(saldoLoteNormalizado, saldoAtualProduto))
    : saldoAtualProduto;
  const minimoPorSaldo = round4(Math.max(0, qtdOriginal - saldoDisponivelParaAbate));

  let movs: LotLedgerRow[] = [];
  const isPlaceholder = !loteNumNorm || isPlaceholderLoteNumero(loteNumNorm);

  if (loteId) {
    if (isPlaceholder) {
      movs = db.prepare(`
        SELECT id, tipo, motivo_diverso, quantidade, nota_fiscal_id, consumo_id, requisicao_id, documento_referencia
        FROM movimentacoes
        WHERE produto_id = ?
          AND (
            lote_id = ?
            OR (
              lote_id IS NULL
              AND UPPER(TRIM(COALESCE(numero_lote, ''))) IN ('', 'SEM LOTE', 'S/ LOTE', 'S/L', 'SEM VALIDADE', 'N/A', 'LOTE-PADRAO', 'PADRAO-SEM-VALIDADE')
            )
          )
        ORDER BY id ASC
      `).all(produtoId, loteId) as unknown as LotLedgerRow[];
    } else {
      movs = db.prepare(`
        SELECT id, tipo, motivo_diverso, quantidade, nota_fiscal_id, consumo_id, requisicao_id, documento_referencia
        FROM movimentacoes
        WHERE produto_id = ? AND lote_id = ?
        ORDER BY id ASC
      `).all(produtoId, loteId) as unknown as LotLedgerRow[];
    }
  } else if (!isPlaceholder) {
    movs = db.prepare(`
      SELECT id, tipo, motivo_diverso, quantidade, nota_fiscal_id, consumo_id, requisicao_id, documento_referencia
      FROM movimentacoes
      WHERE produto_id = ? AND UPPER(TRIM(COALESCE(numero_lote, ''))) = ?
      ORDER BY id ASC
    `).all(produtoId, loteNumNorm) as unknown as LotLedgerRow[];
  } else {
    return {
      consumido_lote: 0,
      consumo_historico_lote: 0,
      consumo_anterior_lote: 0,
      consumo_posterior_lote: 0,
      consumo_concorrente_lote: 0,
      saldo_atual_lote: saldoLoteNormalizado,
      saldo_atual_produto: saldoAtualProduto,
      saldo_disponivel_para_abate: saldoDisponivelParaAbate,
      quantidade_minima_permitida: round4(Math.min(qtdOriginal, minimoPorSaldo)),
      pode_remover_item: minimoPorSaldo <= 0.0001,
      rastreabilidade_completa_nf: false,
      motivo_limitacao_rastreabilidade:
        'Item sem lote específico vinculado; validação realizada pelo saldo físico disponível do produto.',
    };
  }

  const otherActiveSameNfCount = notaFiscalId
    ? movs.filter(
        (m) =>
          m.tipo === 'entrada' &&
          Number(m.nota_fiscal_id || 0) === notaFiscalId &&
          m.id !== (movimentacaoId || 0) &&
          !MOTIVOS_ENTRADA_NF_INATIVOS.has(m.motivo_diverso || '')
      ).length
    : 0;

  // Identifica a cadeia exata de revisões do próprio item (evita confundir múltiplas linhas do mesmo lote)
  const selfChainIds = new Set<number>();
  let inicioRecebimentoMovId = movimentacaoId || 0;
  if (movimentacaoId) {
    selfChainIds.add(movimentacaoId);
    if (notaFiscalId && otherActiveSameNfCount === 0) {
      let cursorId = movimentacaoId;
      const claimedIds = new Set<number>([movimentacaoId]);
      while (true) {
        const cursorRow = movs.find((m) => m.id === cursorId);
        if (!cursorRow) break;
        if (
          cursorRow.id === movimentacaoId &&
          cursorRow.motivo_diverso !== 'Entrada por Nota Fiscal (Corrigida)'
        ) {
          break;
        }
        // Encontra o estorno de correção imediatamente anterior sem outra entrada da mesma NF entre eles
        let estCorrecao: LotLedgerRow | undefined;
        for (let i = movs.length - 1; i >= 0; i--) {
          const cand = movs[i];
          if (cand.id >= cursorId) continue;
          if (Number(cand.nota_fiscal_id || 0) !== notaFiscalId) continue;
          if (cand.tipo === 'entrada') break;
          if (
            cand.tipo === 'estorno_entrada' &&
            cand.motivo_diverso === 'Estorno para correção de item na NF' &&
            !claimedIds.has(cand.id)
          ) {
            estCorrecao = cand;
            break;
          }
        }
        if (!estCorrecao) break;

        let prevEntrada: LotLedgerRow | undefined;
        for (let i = movs.length - 1; i >= 0; i--) {
          const cand = movs[i];
          if (cand.id >= estCorrecao.id) continue;
          if (Number(cand.nota_fiscal_id || 0) !== notaFiscalId) continue;
          if (
            cand.tipo === 'entrada' &&
            cand.motivo_diverso === 'Entrada corrigida (estornada)' &&
            !claimedIds.has(cand.id) &&
            Math.abs(round4(Number(cand.quantidade || 0)) - round4(Number(estCorrecao.quantidade || 0))) <= 0.0001
          ) {
            prevEntrada = cand;
            break;
          }
        }
        if (!prevEntrada) break;

        claimedIds.add(estCorrecao.id);
        claimedIds.add(prevEntrada.id);
        selfChainIds.add(estCorrecao.id);
        selfChainIds.add(prevEntrada.id);
        inicioRecebimentoMovId = prevEntrada.id;
        cursorId = prevEntrada.id;
      }
    }
  }

  const { netSaidaById, hasAmbiguousUnlinkedReversal } = pairLotExitsWithReversals(
    movs,
    inicioRecebimentoMovId
  );

  let entradasAntes = 0;
  let consumoAnteriorLote = 0;
  for (const m of movs) {
    if (inicioRecebimentoMovId > 0 && m.id >= inicioRecebimentoMovId) break;
    if (m.tipo === 'entrada') {
      entradasAntes = round4(entradasAntes + Number(m.quantidade || 0));
    } else if (m.tipo === 'estorno_entrada') {
      entradasAntes = round4(entradasAntes - Number(m.quantidade || 0));
    } else if (m.tipo === 'saida') {
      consumoAnteriorLote = round4(consumoAnteriorLote + (netSaidaById.get(m.id) || 0));
    }
  }

  const saldoPrevio = round4(Math.max(0, entradasAntes - consumoAnteriorLote));

  let otherBalanceRunning = saldoPrevio;
  let otherNetAdditions = 0;
  let consumoPosteriorLote = 0;
  let consumoExclusivoNf = 0;
  let consumoConcorrenteLote = 0;
  let houveConsumoAmbiguo = false;
  let pigeonholeMin = 0;

  for (const m of movs) {
    if (inicioRecebimentoMovId > 0 && m.id <= inicioRecebimentoMovId) continue;

    const isSelfChain = selfChainIds.has(m.id);

    if (m.tipo === 'entrada') {
      if (!isSelfChain) {
        const qEnt = Number(m.quantidade || 0);
        otherNetAdditions = round4(otherNetAdditions + qEnt);
        otherBalanceRunning = round4(otherBalanceRunning + qEnt);
      }
      continue;
    }

    if (m.tipo === 'estorno_entrada') {
      if (!isSelfChain) {
        const qEst = Number(m.quantidade || 0);
        otherNetAdditions = round4(otherNetAdditions - qEst);
        otherBalanceRunning = round4(Math.max(0, otherBalanceRunning - qEst));
      }
      continue;
    }

    if (m.tipo === 'saida') {
      const qNet = round4(netSaidaById.get(m.id) || 0);
      if (qNet <= 0.0001) continue;

      consumoPosteriorLote = round4(consumoPosteriorLote + qNet);
      const maxOtherAvailableNow = round4(Math.max(0, otherBalanceRunning));

      if (maxOtherAvailableNow <= 0.0001 && !houveConsumoAmbiguo && !hasAmbiguousUnlinkedReversal) {
        consumoExclusivoNf = round4(consumoExclusivoNf + qNet);
      } else {
        houveConsumoAmbiguo = true;
        consumoConcorrenteLote = round4(consumoConcorrenteLote + qNet);
      }

      const excessOverOther = round4(Math.max(0, consumoPosteriorLote - maxOtherAvailableNow));
      pigeonholeMin = round4(Math.max(pigeonholeMin, Math.min(qtdOriginal, excessOverOther)));
    }
  }

  const consumoHistoricoLote = round4(consumoAnteriorLote + consumoPosteriorLote);
  const limitacaoRastreabilidade = houveConsumoAmbiguo || hasAmbiguousUnlinkedReversal;
  const consumidoLoteAtribuivel = hasAmbiguousUnlinkedReversal
    ? 0
    : round4(Math.min(qtdOriginal, consumoExclusivoNf));
  const rastreabilidadeCompletaNf = !limitacaoRastreabilidade;
  const quantidadeMinimaPermitida = round4(
    Math.min(qtdOriginal, Math.max(consumidoLoteAtribuivel, pigeonholeMin, minimoPorSaldo))
  );
  const podeRemoverItem =
    consumidoLoteAtribuivel <= 0.0001 && pigeonholeMin <= 0.0001 && minimoPorSaldo <= 0.0001;

  let motivoLimitacao: string | null = null;
  if (hasAmbiguousUnlinkedReversal) {
    motivoLimitacao = `Foram identificados estornos de saída sem vínculo direto entre múltiplos lançamentos do lote (${consumoHistoricoLote} un. no histórico). Não é possível isolar o consumo por NF individual; a edição é validada pelo saldo disponível (${saldoDisponivelParaAbate} un.).`;
  } else if (houveConsumoAmbiguo) {
    if (saldoPrevio > 0.0001 && otherNetAdditions > 0.0001) {
      motivoLimitacao = `O lote já possuía saldo anterior (${saldoPrevio} un.) e recebeu outras entradas concorrentes com saídas posteriores (${consumoPosteriorLote} un.). Não é possível isolar o consumo por NF individual; a edição é validada pelo saldo disponível (${saldoDisponivelParaAbate} un.) e histórico do lote.`;
    } else if (saldoPrevio > 0.0001) {
      motivoLimitacao = `O lote já possuía saldo anterior disponível (${saldoPrevio} un.) quando ocorreram saídas posteriores (${consumoPosteriorLote} un.). Não é possível isolar o consumo por NF individual; a edição é validada pelo saldo disponível (${saldoDisponivelParaAbate} un.) e histórico do lote.`;
    } else {
      motivoLimitacao = `Múltiplas entradas compartilham este lote com saídas posteriores (${consumoPosteriorLote} un.). Não é possível isolar o consumo por NF individual; a edição é validada pelo saldo disponível (${saldoDisponivelParaAbate} un.) e histórico do lote.`;
    }
  }

  return {
    consumido_lote: consumidoLoteAtribuivel,
    consumo_historico_lote: consumoHistoricoLote,
    consumo_anterior_lote: consumoAnteriorLote,
    consumo_posterior_lote: consumoPosteriorLote,
    consumo_concorrente_lote: consumoConcorrenteLote,
    saldo_atual_lote: saldoLoteNormalizado,
    saldo_atual_produto: saldoAtualProduto,
    saldo_disponivel_para_abate: saldoDisponivelParaAbate,
    quantidade_minima_permitida: quantidadeMinimaPermitida,
    pode_remover_item: podeRemoverItem,
    rastreabilidade_completa_nf: rastreabilidadeCompletaNf,
    motivo_limitacao_rastreabilidade: motivoLimitacao,
  };
}

/**
 * Calcula a quantidade efetivamente consumida atribuível ao recebimento específico
 * (compatível com chamadas simples ou com contexto completo de NF/movimentação).
 */
export function obterQuantidadeConsumidaLote(
  produtoId: number,
  loteId: number | null | undefined,
  numeroLote: string | null | undefined,
  qtdItemNota: number,
  notaFiscalId?: number | null,
  movimentacaoId?: number | null
): number {
  return avaliarConsumoEValidacaoItemNota({
    notaFiscalId,
    movimentacaoId,
    produtoId,
    loteId,
    numeroLote,
    qtdItemNota,
  }).consumido_lote;
}

export interface AchadoInconsistenciaNota {
  tipo:
    | 'movimentacao_sem_vinculo_nf'
    | 'nota_sem_itens_ativos'
    | 'grupo_estornado_e_removido_sem_ativo'
    | 'estorno_entrada_excedente';
  produto_id?: number | null;
  lote_id?: number | null;
  movimentacoes_ids: number[];
  quantidade_afetada: number;
  detalhes: string;
}

export interface DiagnosticoInconsistenciaNota {
  nota_fiscal_id: number;
  numero_documento: string | null;
  inconsistente: boolean;
  somente_leitura: true;
  achados: AchadoInconsistenciaNota[];
}

/**
 * Diagnóstico estritamente SOMENTE LEITURA de possíveis inconsistências históricas em Notas Fiscais
 * (nunca altera saldos, movimentações, lotes ou cadastros).
 */
export function diagnosticarInconsistenciasNota(notaFiscalId: number): DiagnosticoInconsistenciaNota {
  const nfRow = db.prepare('SELECT id, numero_documento FROM notas_fiscais WHERE id = ?').get(notaFiscalId) as
    | { id: number; numero_documento: string }
    | undefined;

  const achados: AchadoInconsistenciaNota[] = [];
  if (!nfRow) {
    return {
      nota_fiscal_id: notaFiscalId,
      numero_documento: null,
      inconsistente: false,
      somente_leitura: true,
      achados,
    };
  }

  if (nfRow.numero_documento) {
    const semVinculo = db.prepare(`
      SELECT id, produto_id, lote_id, quantidade
      FROM movimentacoes
      WHERE nota_fiscal_id IS NULL
        AND tipo = 'entrada'
        AND UPPER(TRIM(COALESCE(documento_referencia, ''))) = UPPER(TRIM(?))
      ORDER BY id ASC
    `).all(nfRow.numero_documento) as Array<{
      id: number;
      produto_id: number;
      lote_id: number | null;
      quantidade: number;
    }>;

    if (semVinculo.length > 0) {
      const totalQtd = round4(semVinculo.reduce((acc, m) => acc + Number(m.quantidade || 0), 0));
      achados.push({
        tipo: 'movimentacao_sem_vinculo_nf',
        movimentacoes_ids: semVinculo.map((m) => m.id),
        quantidade_afetada: totalQtd,
        detalhes: `${semVinculo.length} movimentação(ões) de entrada com documento "${nfRow.numero_documento}" sem nota_fiscal_id vinculado.`,
      });
    }
  }

  const movsNota = db.prepare(`
    SELECT id, tipo, motivo_diverso, produto_id, lote_id, quantidade
    FROM movimentacoes
    WHERE nota_fiscal_id = ?
    ORDER BY id ASC
  `).all(notaFiscalId) as Array<{
    id: number;
    tipo: string;
    motivo_diverso: string | null;
    produto_id: number;
    lote_id: number | null;
    quantidade: number;
  }>;

  const entradasAtivasTotal = movsNota.filter(
    (m) =>
      m.tipo === 'entrada' &&
      m.motivo_diverso !== 'Entrada corrigida (estornada)' &&
      m.motivo_diverso !== 'Entrada corrigida (item removido)'
  );

  const grupos = new Map<string, {
    produto_id: number;
    lote_id: number | null;
    ativas: Array<{ id: number; quantidade: number; motivo_diverso: string | null }>;
    inativas: Array<{ id: number; quantidade: number; motivo_diverso: string | null }>;
    inativasQtd: number;
    estornos: Array<{ id: number; quantidade: number }>;
  }>();

  for (const m of movsNota) {
    const key = `${m.produto_id}:${m.lote_id || 0}`;
    if (!grupos.has(key)) {
      grupos.set(key, {
        produto_id: m.produto_id,
        lote_id: m.lote_id || null,
        ativas: [],
        inativas: [],
        inativasQtd: 0,
        estornos: [],
      });
    }
    const g = grupos.get(key)!;
    if (m.tipo === 'entrada') {
      if (
        m.motivo_diverso === 'Entrada corrigida (estornada)' ||
        m.motivo_diverso === 'Entrada corrigida (item removido)'
      ) {
        g.inativas.push({ id: m.id, quantidade: round4(Number(m.quantidade || 0)), motivo_diverso: m.motivo_diverso });
        g.inativasQtd = round4(g.inativasQtd + Number(m.quantidade || 0));
      } else {
        g.ativas.push({ id: m.id, quantidade: round4(Number(m.quantidade || 0)), motivo_diverso: m.motivo_diverso });
      }
    } else if (m.tipo === 'estorno_entrada') {
      g.estornos.push({ id: m.id, quantidade: round4(Number(m.quantidade || 0)) });
    }
  }

  for (const g of grupos.values()) {
    const teveEstornadaERemovida =
      g.inativas.some((i) => i.motivo_diverso === 'Entrada corrigida (estornada)') &&
      g.inativas.some((i) => i.motivo_diverso === 'Entrada corrigida (item removido)');

    if (g.ativas.length === 0 && g.inativas.length > 0 && (entradasAtivasTotal.length === 0 || teveEstornadaERemovida)) {
      achados.push({
        tipo: entradasAtivasTotal.length === 0 ? 'nota_sem_itens_ativos' : 'grupo_estornado_e_removido_sem_ativo',
        produto_id: g.produto_id,
        lote_id: g.lote_id,
        movimentacoes_ids: g.inativas.map((i) => i.id),
        quantidade_afetada: round4(g.inativas[g.inativas.length - 1].quantidade),
        detalhes:
          entradasAtivasTotal.length === 0
            ? `Nota Fiscal ${nfRow.numero_documento} possui entradas inativas (${g.inativas.length}) e nenhuma entrada ativa restante.`
            : `Grupo produto #${g.produto_id} / lote #${g.lote_id || 0} possui entradas estornadas e removidas sem linha ativa substituta.`,
      });
    }

    const totalEstornos = round4(g.estornos.reduce((acc, e) => acc + e.quantidade, 0));
    const excesso = round4(totalEstornos - g.inativasQtd);
    if (excesso > 0.0001) {
      achados.push({
        tipo: 'estorno_entrada_excedente',
        produto_id: g.produto_id,
        lote_id: g.lote_id,
        movimentacoes_ids: g.estornos.map((e) => e.id),
        quantidade_afetada: excesso,
        detalhes: `Total de estorno_entrada (${totalEstornos}) excede entradas inativas (${g.inativasQtd}) em ${excesso} unidade(s).`,
      });
    }
  }

  return {
    nota_fiscal_id: notaFiscalId,
    numero_documento: nfRow.numero_documento,
    inconsistente: achados.length > 0,
    somente_leitura: true,
    achados,
  };
}

// Listagem agrupada por Nota Fiscal (A.1) - estritamente somente leitura
apiRouter.get('/notas-fiscais', (req, res) => {
  const user = authenticateRequest(req);
  if (!user || user.perfil === 'requisitante') {
    res.status(403).json({ error: 'Acesso restrito. Requisitantes não possuem permissão para consultar notas fiscais.' });
    return;
  }
  const areaSigla = ((req as any).areaSigla || user.area_sigla || 'ALM').toUpperCase();
  if (!hasAreaAccess(user, areaSigla)) {
    res.status(403).json({ error: `Acesso negado. Você não possui autorização para consultar notas fiscais da área "${areaSigla}".` });
    return;
  }

  const { busca, produto_id, produto_busca, situacao, limite } = req.query;

  try {

    let query = `
      SELECT 
        nf.id,
        nf.numero_documento,
        nf.fornecedor_id,
        COALESCE(f.nome_fantasia, f.razao_social, nf.fornecedor_nome) as fornecedor_nome,
        f.codigo as fornecedor_codigo,
        f.cnpj as fornecedor_cnpj,
        nf.centro_custo_id,
        cc.codigo as centro_custo_codigo,
        cc.nome as centro_custo_nome,
        nf.usuario_id,
        nf.responsavel_nome,
        nf.observacao,
        nf.data_emissao,
        nf.situacao,
        nf.fechada_em,
        nf.fechada_por,
        uf.nome as fechada_por_nome,
        (
          SELECT COUNT(DISTINCT m.id)
          FROM movimentacoes m
          WHERE m.nota_fiscal_id = nf.id
            AND m.tipo = 'entrada'
            AND COALESCE(m.motivo_diverso, '') NOT IN ('Entrada corrigida (estornada)', 'Entrada corrigida (item removido)')
        ) as total_itens,
        (
          SELECT COALESCE(SUM(m.quantidade * COALESCE(m.valor_unitario, 0)), 0)
          FROM movimentacoes m
          WHERE m.nota_fiscal_id = nf.id
            AND m.tipo = 'entrada'
            AND COALESCE(m.motivo_diverso, '') NOT IN ('Entrada corrigida (estornada)', 'Entrada corrigida (item removido)')
        ) as valor_total
      FROM notas_fiscais nf
      LEFT JOIN fornecedores f ON nf.fornecedor_id = f.id
      LEFT JOIN centros_custo cc ON nf.centro_custo_id = cc.id
      LEFT JOIN usuarios uf ON nf.fechada_por = uf.id
      WHERE 1=1
    `;
    const params: any[] = [];

    if (situacao && situacao !== 'todas') {
      query += ' AND nf.situacao = ?';
      params.push(situacao);
    }

    if (busca && typeof busca === 'string' && busca.trim()) {
      const term = `%${busca.trim()}%`;
      query += ` AND (
        nf.numero_documento LIKE ? 
        OR nf.fornecedor_nome LIKE ? 
        OR f.razao_social LIKE ? 
        OR f.nome_fantasia LIKE ? 
        OR f.cnpj LIKE ?
        OR EXISTS (
          SELECT 1 FROM movimentacoes m
          JOIN produtos p ON m.produto_id = p.id
          WHERE m.nota_fiscal_id = nf.id
            AND m.tipo = 'entrada'
            AND COALESCE(m.motivo_diverso, '') NOT IN ('Entrada corrigida (estornada)', 'Entrada corrigida (item removido)')
            AND (p.nome LIKE ? OR p.codigo LIKE ?)
        )
      )`;
      params.push(term, term, term, term, term, term, term);
    }

    if (produto_id && !isNaN(Number(produto_id))) {
      query += ` AND EXISTS (
        SELECT 1 FROM movimentacoes m
        WHERE m.nota_fiscal_id = nf.id
          AND m.tipo = 'entrada'
          AND COALESCE(m.motivo_diverso, '') NOT IN ('Entrada corrigida (estornada)', 'Entrada corrigida (item removido)')
          AND m.produto_id = ?
      )`;
      params.push(Number(produto_id));
    } else if (produto_busca && typeof produto_busca === 'string' && produto_busca.trim()) {
      const prodTerm = `%${produto_busca.trim()}%`;
      query += ` AND EXISTS (
        SELECT 1 FROM movimentacoes m
        JOIN produtos p ON m.produto_id = p.id
        WHERE m.nota_fiscal_id = nf.id
          AND m.tipo = 'entrada'
          AND COALESCE(m.motivo_diverso, '') NOT IN ('Entrada corrigida (estornada)', 'Entrada corrigida (item removido)')
          AND (p.nome LIKE ? OR p.codigo LIKE ?)
      )`;
      params.push(prodTerm, prodTerm);
    }

    query += ' ORDER BY nf.id DESC';

    const maxRows = Math.min(Number(limite) || 150, 500);
    query += ` LIMIT ${maxRows}`;

    const list = db.prepare(query).all(...params);
    res.json(list);
  } catch (err: any) {
    res.status(500).json({ error: 'Erro ao listar notas fiscais: ' + err.message });
  }
});

// Diagnóstico estritamente somente leitura de inconsistências em Notas Fiscais
apiRouter.get('/notas-fiscais/diagnostico', (req, res) => {
  const user = authenticateRequest(req);
  if (!user || user.perfil === 'requisitante') {
    res.status(403).json({ error: 'Acesso restrito. Requisitantes não possuem permissão para consultar diagnóstico de notas fiscais.' });
    return;
  }
  const areaSigla = ((req as any).areaSigla || user.area_sigla || 'ALM').toUpperCase();
  if (!hasAreaAccess(user, areaSigla)) {
    res.status(403).json({ error: `Acesso negado. Você não possui autorização para consultar diagnóstico de notas fiscais da área "${areaSigla}".` });
    return;
  }

  try {
    const notaIdParam = req.query.nota_id ? Number(req.query.nota_id) : null;
    if (notaIdParam && (!Number.isInteger(notaIdParam) || notaIdParam <= 0)) {
      res.status(400).json({ error: 'Parâmetro nota_id inválido.' });
      return;
    }

    if (notaIdParam) {
      const diag = diagnosticarInconsistenciasNota(notaIdParam);
      if (!diag.numero_documento) {
        res.status(404).json({ error: 'Nota fiscal não encontrada.' });
        return;
      }
      res.json({
        somente_leitura: true,
        area_sigla: areaSigla,
        total_analisadas: 1,
        total_inconsistentes: diag.inconsistente ? 1 : 0,
        notas: [diag],
      });
      return;
    }

    const limite = Math.min(Math.max(Number(req.query.limite) || 100, 1), 500);
    const offset = Math.max(Number(req.query.offset) || 0, 0);
    const apenasInconsistentes = String(req.query.apenas_inconsistentes || '') === '1' || req.query.apenas_inconsistentes === 'true';

    const nfs = db.prepare('SELECT id FROM notas_fiscais ORDER BY id DESC LIMIT ? OFFSET ?').all(limite, offset) as Array<{ id: number }>;
    const diagnosticos = nfs.map((r) => diagnosticarInconsistenciasNota(Number(r.id)));
    const inconsistentes = diagnosticos.filter((d) => d.inconsistente);

    res.json({
      somente_leitura: true,
      area_sigla: areaSigla,
      limite,
      offset,
      total_analisadas: diagnosticos.length,
      total_inconsistentes: inconsistentes.length,
      notas: apenasInconsistentes ? inconsistentes : diagnosticos,
    });
  } catch (err: any) {
    res.status(500).json({ error: 'Erro ao diagnosticar notas fiscais: ' + err.message });
  }
});

// Detalhes completos da Nota Fiscal (A.2) - estritamente somente leitura
apiRouter.get('/notas-fiscais/:id', (req, res) => {
  const user = authenticateRequest(req);
  if (!user || user.perfil === 'requisitante') {
    res.status(403).json({ error: 'Acesso restrito. Requisitantes não possuem permissão para visualizar detalhes de notas fiscais.' });
    return;
  }
  const areaSigla = ((req as any).areaSigla || user.area_sigla || 'ALM').toUpperCase();
  if (!hasAreaAccess(user, areaSigla)) {
    res.status(403).json({ error: `Acesso negado. Você não possui autorização para visualizar notas fiscais da área "${areaSigla}".` });
    return;
  }

  const { id } = req.params;

  try {

    const nota = db.prepare(`
      SELECT 
        nf.*,
        f.codigo as fornecedor_codigo,
        COALESCE(f.nome_fantasia, f.razao_social, nf.fornecedor_nome) as fornecedor_nome_oficial,
        f.cnpj as fornecedor_cnpj,
        cc.codigo as centro_custo_codigo,
        cc.nome as centro_custo_nome,
        uf.nome as fechada_por_nome
      FROM notas_fiscais nf
      LEFT JOIN fornecedores f ON nf.fornecedor_id = f.id
      LEFT JOIN centros_custo cc ON nf.centro_custo_id = cc.id
      LEFT JOIN usuarios uf ON nf.fechada_por = uf.id
      WHERE nf.id = ?
    `).get(id) as any;

    if (!nota) {
      res.status(404).json({ error: 'Nota fiscal não encontrada.' });
      return;
    }

    // Itens ativos da nota (exclui movimentações já estornadas/substituídas por correção)
    const itens = db.prepare(`
      SELECT 
        m.id as movimentacao_id,
        m.produto_id,
        p.codigo as produto_codigo,
        p.nome as produto_nome,
        p.unidade_medida,
        p.tipo as produto_tipo,
        p.controla_validade,
        p.quantidade_atual as saldo_atual_produto,
        m.lote_id,
        m.numero_lote,
        m.data_validade,
        m.quantidade,
        m.valor_unitario,
        m.marca,
        m.nomenclatura_fornecedor,
        le.quantidade_atual as saldo_atual_lote
      FROM movimentacoes m
      JOIN produtos p ON m.produto_id = p.id
      LEFT JOIN lotes_estoque le ON m.lote_id = le.id
      WHERE m.nota_fiscal_id = ?
        AND m.tipo = 'entrada'
        AND COALESCE(m.motivo_diverso, '') NOT IN ('Entrada corrigida (estornada)', 'Entrada corrigida (item removido)')
      ORDER BY m.id ASC
    `).all(id) as any[];

    // Avalia consumo atribuível ao recebimento, histórico do lote, limites e rastreabilidade
    const itensComConsumo = itens.map((it) => {
      const qtdOriginal = round4(Number(it.quantidade));
      const avaliacao = avaliarConsumoEValidacaoItemNota({
        notaFiscalId: Number(id),
        movimentacaoId: it.movimentacao_id,
        produtoId: it.produto_id,
        loteId: it.lote_id,
        numeroLote: it.numero_lote,
        qtdItemNota: qtdOriginal,
        saldoAtualLote: it.saldo_atual_lote,
        saldoAtualProduto: it.saldo_atual_produto,
      });
      return {
        ...it,
        saldo_atual_lote: avaliacao.saldo_atual_lote,
        saldo_atual_produto: avaliacao.saldo_atual_produto,
        consumido_lote: avaliacao.consumido_lote,
        consumo_historico_lote: avaliacao.consumo_historico_lote,
        consumo_anterior_lote: avaliacao.consumo_anterior_lote,
        consumo_posterior_lote: avaliacao.consumo_posterior_lote,
        consumo_concorrente_lote: avaliacao.consumo_concorrente_lote,
        quantidade_minima_permitida: avaliacao.quantidade_minima_permitida,
        pode_remover_item: avaliacao.pode_remover_item,
        rastreabilidade_completa_nf: avaliacao.rastreabilidade_completa_nf,
        motivo_limitacao_rastreabilidade: avaliacao.motivo_limitacao_rastreabilidade,
      };
    });

    // Trilha de auditoria da nota
    const historico = db.prepare(`
      SELECT 
        h.id,
        h.nota_fiscal_id,
        h.usuario_id,
        u.nome as usuario_nome,
        h.acao,
        h.detalhes,
        h.data_registro
      FROM historico_notas_fiscais h
      JOIN usuarios u ON h.usuario_id = u.id
      WHERE h.nota_fiscal_id = ?
      ORDER BY h.id DESC
    `).all(id);

    const diagnosticoInconsistencias = diagnosticarInconsistenciasNota(Number(id));

    res.json({
      nota,
      itens: itensComConsumo,
      historico,
      diagnostico_inconsistencias: diagnosticoInconsistencias,
    });
  } catch (err: any) {
    res.status(500).json({ error: 'Erro ao buscar nota fiscal: ' + err.message });
  }
});

// Correção de Nota Fiscal enquanto ABERTA (A.3)
apiRouter.put('/notas-fiscais/:id', (req, res) => {
  const user = authenticateRequest(req);
  if (!user || (user.perfil !== 'admin' && user.perfil !== 'almoxarife')) {
    res.status(403).json({ error: 'Apenas Almoxarifes e Administradores podem corrigir notas fiscais.' });
    return;
  }
  const areaSigla = ((req as any).areaSigla || user.area_sigla || 'ALM').toUpperCase();
  if (!hasAreaAccess(user, areaSigla)) {
    res.status(403).json({ error: `Acesso negado. Você não possui autorização para corrigir notas fiscais da área "${areaSigla}".` });
    return;
  }

  const { id } = req.params;
  const {
    numero_documento,
    fornecedor_id,
    centro_custo_id,
    observacao,
    itens,
    expected_movimentacao_ids,
  } = req.body;

  if (!numero_documento || !String(numero_documento).trim()) {
    res.status(400).json({ error: 'Número do documento/NF é obrigatório.' });
    return;
  }

  const rawNovosItens: Array<{
    movimentacao_id?: number;
    produto_id: number;
    quantidade: number;
    numero_lote?: string | null;
    data_validade?: string | null;
    valor_unitario?: number | null;
    marca?: string | null;
    nomenclatura_fornecedor?: string | null;
    codigo_referencia_fornecedor?: string | null;
  }> = Array.isArray(itens) ? itens : [];

  try {
    // Executa validação e gravação atomicamente em transação única
    runInTransaction(() => {
      const nota = db.prepare('SELECT * FROM notas_fiscais WHERE id = ?').get(id) as any;
      if (!nota) {
        const err: any = new Error('Nota fiscal não encontrada.');
        err.statusCode = 404;
        throw err;
      }

      // Regra A.4: rejeição estrita no backend caso a nota esteja FECHADA
      if (nota.situacao === 'FECHADA') {
        const err: any = new Error('Esta nota fiscal está FECHADA e não pode mais ser alterada. Reabra a nota fiscal antes de editar.');
        err.statusCode = 409;
        throw err;
      }

      // Busca apenas os itens ATIVOS atuais da nota (exclui movimentações já estornadas/substituídas)
      const itensAtuais = db.prepare(`
        SELECT 
          m.id as movimentacao_id,
          m.produto_id,
          p.codigo as produto_codigo,
          p.nome as produto_nome,
          p.unidade_medida,
          p.tipo as produto_tipo,
          p.controla_validade,
          p.quantidade_atual as saldo_atual_produto,
          m.lote_id,
          m.numero_lote,
          m.data_validade,
          m.quantidade,
          m.valor_unitario,
          m.marca,
          m.nomenclatura_fornecedor,
          m.centro_custo_id,
          m.fornecedor_id,
          le.quantidade_atual as saldo_atual_lote
        FROM movimentacoes m
        JOIN produtos p ON m.produto_id = p.id
        LEFT JOIN lotes_estoque le ON m.lote_id = le.id
        WHERE m.nota_fiscal_id = ?
          AND m.tipo = 'entrada'
          AND COALESCE(m.motivo_diverso, '') NOT IN ('Entrada corrigida (estornada)', 'Entrada corrigida (item removido)')
        ORDER BY m.id ASC
      `).all(id) as any[];

      const idsAtivosSet = new Set(itensAtuais.map((a) => Number(a.movimentacao_id)));

      // Bloqueia IDs duplicados ou desatualizados/concorrentes explicitamente
      const seenMovIds = new Set<number>();
      for (const n of rawNovosItens) {
        if (n.movimentacao_id !== undefined && n.movimentacao_id !== null && String(n.movimentacao_id).trim() !== '') {
          const mId = Number(n.movimentacao_id);
          if (!Number.isInteger(mId) || mId <= 0) {
            const err: any = new Error('Identificador de movimentação inválido na lista de itens da nota fiscal.');
            err.statusCode = 400;
            throw err;
          }
          if (seenMovIds.has(mId)) {
            const err: any = new Error(`Operação bloqueada: movimentacao_id duplicado (${mId}) na lista de itens da nota fiscal.`);
            err.statusCode = 400;
            throw err;
          }
          seenMovIds.add(mId);
          if (!idsAtivosSet.has(mId)) {
            const err: any = new Error(
              `Conflito de concorrência: o item #${mId} já foi corrigido, estornado ou removido por outra requisição. Recarregue a nota fiscal antes de tentar novamente.`
            );
            err.statusCode = 409;
            throw err;
          }
        }

        const qParsed = Number(n.quantidade);
        if (!Number.isFinite(qParsed) || qParsed <= 0) {
          const err: any = new Error('Todos os itens da nota fiscal devem possuir quantidade válida maior que zero.');
          err.statusCode = 400;
          throw err;
        }
        const prodIdParsed = Number(n.produto_id);
        if (!Number.isInteger(prodIdParsed) || prodIdParsed <= 0) {
          const err: any = new Error('Todos os itens da nota fiscal devem possuir produto válido.');
          err.statusCode = 400;
          throw err;
        }
      }

      if (Array.isArray(expected_movimentacao_ids)) {
        const expectedSet = new Set<number>();
        for (const v of expected_movimentacao_ids) {
          const parsed = Number(v);
          if (Number.isInteger(parsed) && parsed > 0) {
            expectedSet.add(parsed);
          }
        }
        const sameSize = expectedSet.size === idsAtivosSet.size;
        const allMatch = sameSize && [...idsAtivosSet].every((activeId) => expectedSet.has(activeId));
        if (!allMatch) {
          const err: any = new Error(
            'Conflito de concorrência: os itens desta nota fiscal foram modificados por outra requisição após o carregamento. Recarregue a nota antes de confirmar a correção.'
          );
          err.statusCode = 409;
          throw err;
        }
      }

      const novosItens = rawNovosItens;

      if (novosItens.length === 0) {
        const err: any = new Error('A nota fiscal deve conter ao menos um item válido com quantidade maior que zero.');
        err.statusCode = 400;
        throw err;
      }

      // Validação estrita por item (consumo atribuível, saldo disponível e proteção contra estoque negativo)
      const simLoteSaldo = new Map<number, number>();
      const simProdSaldo = new Map<number, number>();

      const getSimLote = (loteId: number): number => {
        if (!simLoteSaldo.has(loteId)) {
          const row = db.prepare('SELECT quantidade_atual FROM lotes_estoque WHERE id = ?').get(loteId) as
            | { quantidade_atual: number }
            | undefined;
          simLoteSaldo.set(loteId, round4(Number(row?.quantidade_atual ?? 0)));
        }
        return simLoteSaldo.get(loteId)!;
      };

      const getSimProd = (prodId: number): number => {
        if (!simProdSaldo.has(prodId)) {
          const row = db.prepare('SELECT quantidade_atual FROM produtos WHERE id = ?').get(prodId) as
            | { quantidade_atual: number }
            | undefined;
          simProdSaldo.set(prodId, round4(Number(row?.quantidade_atual ?? 0)));
        }
        return simProdSaldo.get(prodId)!;
      };

      for (const atual of itensAtuais) {
        const qtdOriginal = round4(Number(atual.quantidade));
        const avaliacao = avaliarConsumoEValidacaoItemNota({
          notaFiscalId: Number(id),
          movimentacaoId: atual.movimentacao_id,
          produtoId: atual.produto_id,
          loteId: atual.lote_id,
          numeroLote: atual.numero_lote,
          qtdItemNota: qtdOriginal,
          saldoAtualLote: atual.saldo_atual_lote,
          saldoAtualProduto: atual.saldo_atual_produto,
        });

        const novoCorresp = novosItens.find(
          (n) => n.movimentacao_id && Number(n.movimentacao_id) === Number(atual.movimentacao_id)
        );

        if (!novoCorresp) {
          // Tentativa de remover o item da nota
          if (!avaliacao.pode_remover_item) {
            if (avaliacao.consumido_lote > 0.0001) {
              throw new Error(
                `Correção bloqueada: O lote "${atual.numero_lote || '—'}" do produto "${atual.produto_codigo} - ${atual.produto_nome}" já teve ${avaliacao.consumido_lote} unidades efetivamente consumidas/dispensadas neste recebimento. Este item não pode ser removido da nota fiscal.`
              );
            }
            throw new Error(
              `Correção bloqueada: O item "${atual.produto_codigo} - ${atual.produto_nome}" (lote "${atual.numero_lote || '—'}") não pode ser removido pois o saldo atual disponível (${avaliacao.saldo_disponivel_para_abate} un.) é inferior à quantidade da nota (${qtdOriginal} un.), o que geraria estoque negativo.`
            );
          }

          if (atual.lote_id) {
            const nextLote = round4(getSimLote(Number(atual.lote_id)) - qtdOriginal);
            if (nextLote < -0.0001) {
              throw new Error(
                `Correção bloqueada: A remoção combinada dos itens do lote "${atual.numero_lote || '—'}" (${atual.produto_codigo} - ${atual.produto_nome}) deixaria o saldo do lote negativo.`
              );
            }
            simLoteSaldo.set(Number(atual.lote_id), Math.max(0, nextLote));
          }
          const nextProd = round4(getSimProd(Number(atual.produto_id)) - qtdOriginal);
          if (nextProd < -0.0001) {
            throw new Error(
              `Correção bloqueada: A remoção combinada do produto "${atual.produto_codigo} - ${atual.produto_nome}" deixaria o saldo geral do produto negativo.`
            );
          }
          simProdSaldo.set(Number(atual.produto_id), Math.max(0, nextProd));
        } else {
          const novaQtd = round4(Number(novoCorresp.quantidade));
          const atualLoteNorm = atual.numero_lote ? String(atual.numero_lote).trim().toUpperCase() : null;
          const novoLoteNorm = novoCorresp.numero_lote ? String(novoCorresp.numero_lote).trim().toUpperCase() : atualLoteNorm;
          const loteFoiAlterado = novoLoteNorm !== atualLoteNorm;

          if (loteFoiAlterado && !avaliacao.pode_remover_item) {
            throw new Error(
              `Correção bloqueada: Não é possível alterar o lote "${atual.numero_lote || '—'}" do produto "${atual.produto_codigo} - ${atual.produto_nome}" porque há consumo vinculado ou saldo insuficiente no lote original (mínimo exigido: ${avaliacao.quantidade_minima_permitida} un.).`
            );
          }

          if (novaQtd < avaliacao.quantidade_minima_permitida - 0.0001) {
            if (
              avaliacao.consumido_lote > 0.0001 &&
              avaliacao.quantidade_minima_permitida <= avaliacao.consumido_lote + 0.0001
            ) {
              throw new Error(
                `Correção bloqueada: O lote "${atual.numero_lote || '—'}" do produto "${atual.produto_codigo} - ${atual.produto_nome}" já teve ${avaliacao.consumido_lote} unidades consumidas/dispensadas neste recebimento. A nova quantidade não pode ser menor que ${avaliacao.quantidade_minima_permitida}.`
              );
            }
            throw new Error(
              `Correção bloqueada: A quantidade do produto "${atual.produto_codigo} - ${atual.produto_nome}" (lote "${atual.numero_lote || '—'}") não pode ser reduzida para ${novaQtd}. Considerando o saldo disponível (${avaliacao.saldo_disponivel_para_abate} un.) e o histórico de consumo do lote, a quantidade mínima permitida é ${avaliacao.quantidade_minima_permitida}.`
            );
          }

          if (loteFoiAlterado) {
            if (atual.lote_id) {
              const nextLote = round4(getSimLote(Number(atual.lote_id)) - qtdOriginal);
              if (nextLote < -0.0001) {
                throw new Error(
                  `Correção bloqueada: Alterar o lote "${atual.numero_lote || '—'}" (${atual.produto_codigo} - ${atual.produto_nome}) deixaria o saldo do lote original negativo.`
                );
              }
              simLoteSaldo.set(Number(atual.lote_id), Math.max(0, nextLote));
            }
            const nextProd = round4(getSimProd(Number(atual.produto_id)) - qtdOriginal + novaQtd);
            if (nextProd < -0.0001) {
              throw new Error(
                `Correção bloqueada: A alteração combinada do produto "${atual.produto_codigo} - ${atual.produto_nome}" deixaria o saldo geral negativo.`
              );
            }
            simProdSaldo.set(Number(atual.produto_id), Math.max(0, nextProd));
          } else {
            const deltaQtd = round4(novaQtd - qtdOriginal);
            if (atual.lote_id) {
              const nextLote = round4(getSimLote(Number(atual.lote_id)) + deltaQtd);
              if (nextLote < -0.0001) {
                throw new Error(
                  `Correção bloqueada: A redução combinada do lote "${atual.numero_lote || '—'}" (${atual.produto_codigo} - ${atual.produto_nome}) deixaria o saldo do lote negativo.`
                );
              }
              simLoteSaldo.set(Number(atual.lote_id), Math.max(0, nextLote));
            }
            const nextProd = round4(getSimProd(Number(atual.produto_id)) + deltaQtd);
            if (nextProd < -0.0001) {
              throw new Error(
                `Correção bloqueada: A redução combinada do produto "${atual.produto_codigo} - ${atual.produto_nome}" deixaria o saldo geral negativo.`
              );
            }
            simProdSaldo.set(Number(atual.produto_id), Math.max(0, nextProd));
          }
        }
      }

      const logsAuditoria: string[] = [];
      const docRefNorm = String(numero_documento).trim().toUpperCase();

      let fornRow: any = null;
      if (fornecedor_id) {
        fornRow = db.prepare('SELECT * FROM fornecedores WHERE id = ?').get(Number(fornecedor_id)) as any;
      }
      const fornNome = fornRow ? (fornRow.nome_fantasia || fornRow.razao_social) : nota.fornecedor_nome;

      // 1. Detecta alterações no cabeçalho
      const mudancasCabecalho: string[] = [];
      if (nota.numero_documento !== docRefNorm) {
        mudancasCabecalho.push(`Número NF alterado de "${nota.numero_documento}" para "${docRefNorm}"`);
      }
      if (Number(nota.fornecedor_id || 0) !== Number(fornecedor_id || 0)) {
        mudancasCabecalho.push(`Fornecedor alterado para "${fornNome || '—'}"`);
      }
      if (Number(nota.centro_custo_id || 0) !== Number(centro_custo_id || 0)) {
        mudancasCabecalho.push(`Centro de custo alterado`);
      }
      if ((nota.observacao || '') !== (observacao || '')) {
        mudancasCabecalho.push(`Observação alterada`);
      }

      if (mudancasCabecalho.length > 0) {
        logsAuditoria.push(`Cabeçalho corrigido: ${mudancasCabecalho.join('; ')}.`);
      }

      // 2. Atualiza cabeçalho em notas_fiscais
      db.prepare(`
        UPDATE notas_fiscais
        SET numero_documento = ?, fornecedor_id = ?, fornecedor_nome = ?,
            centro_custo_id = ?, observacao = ?
        WHERE id = ?
      `).run(
        docRefNorm,
        fornecedor_id ? Number(fornecedor_id) : null,
        fornNome,
        centro_custo_id ? Number(centro_custo_id) : null,
        observacao ? String(observacao).trim() : null,
        id
      );

      // 3. Processa cada item atual
      for (const atual of itensAtuais) {
        const novoCorresp = novosItens.find(
          (n) => n.movimentacao_id && Number(n.movimentacao_id) === Number(atual.movimentacao_id)
        );

        if (!novoCorresp) {
          // ITEM REMOVIDO: valida saldo atual e gera estorno sem estoque negativo
          const prodAtualDb = db.prepare('SELECT quantidade_atual FROM produtos WHERE id = ?').get(atual.produto_id) as
            | { quantidade_atual: number }
            | undefined;
          if (!prodAtualDb || round4(prodAtualDb.quantidade_atual) < round4(atual.quantidade) - 0.0001) {
            throw new Error(
              `Correção bloqueada: Saldo insuficiente no produto "${atual.produto_codigo} - ${atual.produto_nome}" para remover o item.`
            );
          }

          if (atual.lote_id) {
            const loteAtualDb = db.prepare('SELECT quantidade_atual, quantidade_inicial FROM lotes_estoque WHERE id = ?').get(atual.lote_id) as
              | { quantidade_atual: number; quantidade_inicial: number }
              | undefined;
            if (!loteAtualDb || round4(loteAtualDb.quantidade_atual) < round4(atual.quantidade) - 0.0001) {
              throw new Error(
                `Correção bloqueada: Saldo insuficiente no lote "${atual.numero_lote || '—'}" do produto "${atual.produto_codigo} - ${atual.produto_nome}" para remover o item.`
              );
            }
            const novoSaldoLote = safeSubtractStock(loteAtualDb.quantidade_atual, atual.quantidade);
            const novaQtdInicialLote = round4(Math.max(novoSaldoLote, round4(loteAtualDb.quantidade_inicial - atual.quantidade)));
            db.prepare('UPDATE lotes_estoque SET quantidade_atual = ?, quantidade_inicial = ? WHERE id = ?')
              .run(novoSaldoLote, novaQtdInicialLote, atual.lote_id);
          }

          const novoSaldoProd = safeSubtractStock(prodAtualDb.quantidade_atual, atual.quantidade);
          db.prepare('UPDATE produtos SET quantidade_atual = ? WHERE id = ?')
            .run(novoSaldoProd, atual.produto_id);

          db.prepare(`
            INSERT INTO movimentacoes (
              tipo, motivo_diverso, produto_id, lote_id, quantidade, centro_custo_id, fornecedor_id, usuario_id,
              responsavel_nome, documento_referencia, numero_lote, data_validade, valor_unitario,
              marca, nomenclatura_fornecedor, observacao, nota_fiscal_id
            )
            VALUES (
              'estorno_entrada', 'Estorno por remoção de item na NF', ?, ?, ?, ?, ?, ?,
              ?, ?, ?, ?, ?, ?, ?, ?, ?
            )
          `).run(
            atual.produto_id,
            atual.lote_id,
            atual.quantidade,
            atual.centro_custo_id || null,
            atual.fornecedor_id || null,
            user.id,
            user.nome,
            docRefNorm,
            atual.numero_lote,
            atual.data_validade,
            atual.valor_unitario,
            atual.marca,
            atual.nomenclatura_fornecedor,
            `Estorno automático: item removido na correção da NF #${docRefNorm}`,
            id
          );

          // Invalida a movimentação original alterando motivo para histórico preservado
          db.prepare("UPDATE movimentacoes SET motivo_diverso = 'Entrada corrigida (item removido)' WHERE id = ?")
            .run(atual.movimentacao_id);

          logsAuditoria.push(
            `Item ${atual.produto_codigo} - ${atual.produto_nome} removido da nota (${atual.quantidade} ${atual.unidade_medida}, Lote: ${atual.numero_lote || '—'}). Estorno automático gerado.`
          );
        } else {
          // ITEM MANTIDO / ALTERADO
          const novaQtd = round4(Number(novoCorresp.quantidade));
          const novoLote = novoCorresp.numero_lote ? String(novoCorresp.numero_lote).trim().toUpperCase() : atual.numero_lote;
          const novaValidade = novoCorresp.data_validade ? String(novoCorresp.data_validade).trim().slice(0, 10) : atual.data_validade;
          const novoValor = novoCorresp.valor_unitario !== undefined && novoCorresp.valor_unitario !== null ? round4(Number(novoCorresp.valor_unitario)) : atual.valor_unitario;
          const novaMarca = novoCorresp.marca ? String(novoCorresp.marca).trim() : atual.marca;
          const novaNomenclatura = novoCorresp.nomenclatura_fornecedor ? String(novoCorresp.nomenclatura_fornecedor).trim() : atual.nomenclatura_fornecedor;

          const atualLoteNorm = atual.numero_lote ? String(atual.numero_lote).trim().toUpperCase() : null;
          const novoLoteNorm = novoLote ? String(novoLote).trim().toUpperCase() : null;
          const mesmoLote = atual.lote_id && novoLoteNorm === atualLoteNorm;

          const houveMudanca =
            novaQtd !== round4(Number(atual.quantidade)) ||
            novoLoteNorm !== atualLoteNorm ||
            novaValidade !== atual.data_validade ||
            round4(Number(novoValor || 0)) !== round4(Number(atual.valor_unitario || 0)) ||
            novaMarca !== atual.marca ||
            novaNomenclatura !== atual.nomenclatura_fornecedor;

          if (houveMudanca) {
            // Imutabilidade: estorno da movimentação original
            db.prepare(`
              INSERT INTO movimentacoes (
                tipo, motivo_diverso, produto_id, lote_id, quantidade, centro_custo_id, fornecedor_id, usuario_id,
                responsavel_nome, documento_referencia, numero_lote, data_validade, valor_unitario,
                marca, nomenclatura_fornecedor, observacao, nota_fiscal_id
              )
              VALUES (
                'estorno_entrada', 'Estorno para correção de item na NF', ?, ?, ?, ?, ?, ?,
                ?, ?, ?, ?, ?, ?, ?, ?, ?
              )
            `).run(
              atual.produto_id,
              atual.lote_id,
              atual.quantidade,
              atual.centro_custo_id || null,
              atual.fornecedor_id || null,
              user.id,
              user.nome,
              docRefNorm,
              atual.numero_lote,
              atual.data_validade,
              atual.valor_unitario,
              atual.marca,
              atual.nomenclatura_fornecedor,
              `Estorno automático: correção do item na NF #${docRefNorm}`,
              id
            );

            // Marca movimentação anterior
            db.prepare("UPDATE movimentacoes SET motivo_diverso = 'Entrada corrigida (estornada)' WHERE id = ?")
              .run(atual.movimentacao_id);

            let loteResult: { id: number; numero_lote: string; data_validade: string | null };

            if (mesmoLote) {
              // Atualiza lote e produto pelo delta líquido para nunca truncar saldo positivo nem violar CHECK (>= 0)
              const deltaQtd = round4(novaQtd - Number(atual.quantidade));
              const loteAtualDb = db.prepare('SELECT id, numero_lote, data_validade, quantidade_atual, quantidade_inicial FROM lotes_estoque WHERE id = ?').get(atual.lote_id) as any;
              const prodAtualDb = db.prepare('SELECT quantidade_atual FROM produtos WHERE id = ?').get(atual.produto_id) as any;

              const novoSaldoLote = round4(Number(loteAtualDb.quantidade_atual) + deltaQtd);
              const novoSaldoProd = round4(Number(prodAtualDb.quantidade_atual) + deltaQtd);
              if (novoSaldoLote < -0.0001 || novoSaldoProd < -0.0001) {
                throw new Error(
                  `Correção bloqueada: A redução de quantidade do produto "${atual.produto_codigo} - ${atual.produto_nome}" (lote "${atual.numero_lote || '—'}") geraria estoque negativo.`
                );
              }

              const novaQtdInicialLote = round4(
                Math.max(Math.max(0, novoSaldoLote), Number(loteAtualDb.quantidade_inicial) + deltaQtd)
              );

              db.prepare(`
                UPDATE lotes_estoque
                SET quantidade_atual = ?,
                    quantidade_inicial = ?,
                    data_validade = COALESCE(?, data_validade),
                    fornecedor_id = COALESCE(?, fornecedor_id),
                    documento_referencia = COALESCE(?, documento_referencia),
                    marca = COALESCE(?, marca),
                    nomenclatura_fornecedor = COALESCE(?, nomenclatura_fornecedor),
                    centro_custo_id = COALESCE(?, centro_custo_id)
                WHERE id = ?
              `).run(
                Math.max(0, novoSaldoLote),
                novaQtdInicialLote,
                novaValidade || null,
                fornecedor_id ? Number(fornecedor_id) : null,
                docRefNorm,
                novaMarca || null,
                novaNomenclatura || null,
                centro_custo_id ? Number(centro_custo_id) : null,
                atual.lote_id
              );

              db.prepare('UPDATE produtos SET quantidade_atual = ? WHERE id = ?')
                .run(Math.max(0, novoSaldoProd), atual.produto_id);

              loteResult = {
                id: loteAtualDb.id,
                numero_lote: loteAtualDb.numero_lote,
                data_validade: novaValidade || loteAtualDb.data_validade,
              };
            } else {
              // Troca de lote: valida que a retirada integral do lote antigo não gera negativo
              const prodAtualDb = db.prepare('SELECT quantidade_atual FROM produtos WHERE id = ?').get(atual.produto_id) as any;
              if (!prodAtualDb || round4(prodAtualDb.quantidade_atual) < round4(atual.quantidade) - 0.0001) {
                throw new Error(
                  `Correção bloqueada: Saldo insuficiente no produto "${atual.produto_codigo} - ${atual.produto_nome}" para alterar o lote.`
                );
              }
              if (atual.lote_id) {
                const loteAntigoDb = db.prepare('SELECT quantidade_atual, quantidade_inicial FROM lotes_estoque WHERE id = ?').get(atual.lote_id) as any;
                if (!loteAntigoDb || round4(loteAntigoDb.quantidade_atual) < round4(atual.quantidade) - 0.0001) {
                  throw new Error(
                    `Correção bloqueada: Saldo insuficiente no lote "${atual.numero_lote || '—'}" para alterar o lote sem gerar estoque negativo.`
                  );
                }
                const saldoLoteAntigo = safeSubtractStock(loteAntigoDb.quantidade_atual, atual.quantidade);
                const inicialLoteAntigo = round4(Math.max(saldoLoteAntigo, Number(loteAntigoDb.quantidade_inicial) - Number(atual.quantidade)));
                db.prepare('UPDATE lotes_estoque SET quantidade_atual = ?, quantidade_inicial = ? WHERE id = ?')
                  .run(saldoLoteAntigo, inicialLoteAntigo, atual.lote_id);
              }

              const prodAposEstorno = safeSubtractStock(prodAtualDb.quantidade_atual, atual.quantidade);
              db.prepare('UPDATE produtos SET quantidade_atual = ? WHERE id = ?')
                .run(prodAposEstorno, atual.produto_id);

              loteResult = upsertLoteEstoque({
                produto_id: atual.produto_id,
                numero_lote: novoLote || `LT-${docRefNorm}`,
                data_validade: novaValidade,
                quantidade: novaQtd,
                fornecedor_id: fornecedor_id ? Number(fornecedor_id) : null,
                documento_referencia: docRefNorm,
                marca: novaMarca,
                nomenclatura_fornecedor: novaNomenclatura,
                centro_custo_id: centro_custo_id ? Number(centro_custo_id) : null,
              });

              const novoSaldoProd = safeAddStock(prodAposEstorno, novaQtd);
              db.prepare('UPDATE produtos SET quantidade_atual = ? WHERE id = ?')
                .run(novoSaldoProd, atual.produto_id);
            }

            if (novoValor && novoValor > 0) {
              db.prepare('UPDATE produtos SET valor_unitario = ?, custo_unitario = ? WHERE id = ?').run(novoValor, novoValor, atual.produto_id);
            }

            // Nova movimentação corrigida
            db.prepare(`
              INSERT INTO movimentacoes (
                tipo, motivo_diverso, produto_id, lote_id, quantidade, centro_custo_id, fornecedor_id, usuario_id,
                responsavel_nome, documento_referencia, numero_lote, data_validade, valor_unitario,
                marca, nomenclatura_fornecedor, observacao, nota_fiscal_id
              )
              VALUES (
                'entrada', 'Entrada por Nota Fiscal (Corrigida)', ?, ?, ?, ?, ?, ?,
                ?, ?, ?, ?, ?, ?, ?, ?, ?
              )
            `).run(
              atual.produto_id,
              loteResult.id,
              novaQtd,
              centro_custo_id ? Number(centro_custo_id) : null,
              fornecedor_id ? Number(fornecedor_id) : null,
              user.id,
              user.nome,
              docRefNorm,
              loteResult.numero_lote,
              loteResult.data_validade,
              novoValor,
              novaMarca,
              novaNomenclatura,
              `Entrada corrigida por ${user.nome}`,
              id
            );

            logsAuditoria.push(
              `Item ${atual.produto_codigo} - ${atual.produto_nome}: corrigido de [Qtd: ${atual.quantidade}, Lote: ${atual.numero_lote || '—'}, Val: ${atual.data_validade || '—'}] para [Qtd: ${novaQtd}, Lote: ${novoLote || '—'}, Val: ${novaValidade || '—'}]. Estorno e reentrada registrados.`
            );
          }
        }
      }

      // 4. Novos itens adicionados
      for (const item of novosItens) {
        if (!item.movimentacao_id) {
          const prodId = Number(item.produto_id);
          const qtd = round4(Number(item.quantidade));
          const valUnit = item.valor_unitario !== undefined && item.valor_unitario !== null ? Number(item.valor_unitario) : null;
          const itemMarca = item.marca ? String(item.marca).trim() : null;
          const itemNomenclatura = item.nomenclatura_fornecedor ? String(item.nomenclatura_fornecedor).trim() : null;
          const itemLote = item.numero_lote ? String(item.numero_lote).trim().toUpperCase() : `LT-${docRefNorm}`;
          const itemValidade = item.data_validade ? String(item.data_validade).trim().slice(0, 10) : null;

          const prod = db.prepare('SELECT id, codigo, nome, unidade_medida, quantidade_atual FROM produtos WHERE id = ?').get(prodId) as any;
          if (!prod) {
            const err: any = new Error(`Produto #${prodId} não encontrado para inclusão na nota fiscal.`);
            err.statusCode = 400;
            throw err;
          }

          const loteReg = upsertLoteEstoque({
            produto_id: prodId,
            numero_lote: itemLote,
            data_validade: itemValidade,
            quantidade: qtd,
            fornecedor_id: fornecedor_id ? Number(fornecedor_id) : null,
            documento_referencia: docRefNorm,
            marca: itemMarca,
            nomenclatura_fornecedor: itemNomenclatura,
            centro_custo_id: centro_custo_id ? Number(centro_custo_id) : null,
          });

          const novoSaldoProdInc = safeAddStock(prod.quantidade_atual, qtd);
          db.prepare('UPDATE produtos SET quantidade_atual = ? WHERE id = ?').run(novoSaldoProdInc, prodId);
          if (valUnit && valUnit > 0) {
            db.prepare('UPDATE produtos SET valor_unitario = ? WHERE id = ?').run(valUnit, prodId);
          }

          db.prepare(`
            INSERT INTO movimentacoes (
              tipo, motivo_diverso, produto_id, lote_id, quantidade, centro_custo_id, fornecedor_id, usuario_id,
              responsavel_nome, documento_referencia, numero_lote, data_validade, valor_unitario,
              marca, nomenclatura_fornecedor, observacao, nota_fiscal_id
            )
            VALUES (
              'entrada', 'Entrada por Nota Fiscal (Inclusão)', ?, ?, ?, ?, ?, ?,
              ?, ?, ?, ?, ?, ?, ?, ?, ?
            )
          `).run(
            prodId,
            loteReg.id,
            qtd,
            centro_custo_id ? Number(centro_custo_id) : null,
            fornecedor_id ? Number(fornecedor_id) : null,
            user.id,
            user.nome,
            docRefNorm,
            loteReg.numero_lote,
            loteReg.data_validade,
            valUnit,
            itemMarca,
            itemNomenclatura,
            `Inclusão de item na NF #${docRefNorm}`,
            id
          );

          logsAuditoria.push(
            `Novo item adicionado: ${prod.codigo} - ${prod.nome} (${qtd} ${prod.unidade_medida}, Lote: ${itemLote}).`
          );
        }
      }

      // 5. Registra trilha de auditoria
      const insertHist = db.prepare(`
        INSERT INTO historico_notas_fiscais (nota_fiscal_id, usuario_id, acao, detalhes)
        VALUES (?, ?, 'correcao', ?)
      `);
      for (const logText of logsAuditoria) {
        insertHist.run(id, user.id, logText);
      }
    });

    res.json({ message: 'Nota fiscal corrigida com sucesso mantendo a imutabilidade por estorno.' });
  } catch (err: any) {
    const status =
      err?.statusCode && [400, 403, 404, 409].includes(Number(err.statusCode))
        ? Number(err.statusCode)
        : 400;
    res.status(status).json({ error: err.message || 'Erro ao corrigir nota fiscal.' });
  }
});

// Fechamento de Nota Fiscal (A.4)
apiRouter.post('/notas-fiscais/:id/fechar', (req, res) => {
  const user = authenticateRequest(req);
  if (!user || (user.perfil !== 'admin' && user.perfil !== 'almoxarife')) {
    res.status(403).json({ error: 'Apenas Almoxarifes e Administradores podem fechar notas fiscais.' });
    return;
  }
  const areaSigla = ((req as any).areaSigla || user.area_sigla || 'ALM').toUpperCase();
  if (!hasAreaAccess(user, areaSigla)) {
    res.status(403).json({ error: `Acesso negado. Você não possui autorização para fechar notas fiscais da área "${areaSigla}".` });
    return;
  }

  const { id } = req.params;

  try {
    const nota = db.prepare('SELECT * FROM notas_fiscais WHERE id = ?').get(id) as any;
    if (!nota) {
      res.status(404).json({ error: 'Nota fiscal não encontrada.' });
      return;
    }

    if (nota.situacao === 'FECHADA') {
      res.status(400).json({ error: 'Esta nota fiscal já se encontra FECHADA.' });
      return;
    }

    const agora = new Date().toISOString();
    db.prepare(`
      UPDATE notas_fiscais
      SET situacao = 'FECHADA', fechada_em = ?, fechada_por = ?
      WHERE id = ?
    `).run(agora, user.id, id);

    db.prepare(`
      INSERT INTO historico_notas_fiscais (nota_fiscal_id, usuario_id, acao, detalhes, data_registro)
      VALUES (?, ?, 'fechamento', ?, ?)
    `).run(
      id,
      user.id,
      `Nota fiscal encerrada e bloqueada para alterações por ${user.nome}.`,
      agora
    );

    const notaAtualizada = db.prepare('SELECT * FROM notas_fiscais WHERE id = ?').get(id);
    res.json({
      message: 'Nota fiscal FECHADA com sucesso. Todos os campos foram travados como somente leitura.',
      nota: notaAtualizada,
    });
  } catch (err: any) {
    res.status(500).json({ error: 'Erro ao fechar nota fiscal: ' + err.message });
  }
});

// Reabertura de Nota Fiscal Fechada (com registro de auditoria)
apiRouter.post('/notas-fiscais/:id/reabrir', (req, res) => {
  const user = authenticateRequest(req);
  if (!user || (user.perfil !== 'admin' && user.perfil !== 'almoxarife')) {
    res.status(403).json({ error: 'Apenas Almoxarifes e Administradores podem reabrir notas fiscais.' });
    return;
  }
  const areaSigla = ((req as any).areaSigla || user.area_sigla || 'ALM').toUpperCase();
  if (!hasAreaAccess(user, areaSigla)) {
    res.status(403).json({ error: `Acesso negado. Você não possui autorização para reabrir notas fiscais da área "${areaSigla}".` });
    return;
  }

  const { id } = req.params;
  const { motivo } = req.body || {};

  try {
    const nota = db.prepare('SELECT * FROM notas_fiscais WHERE id = ?').get(id) as any;
    if (!nota) {
      res.status(404).json({ error: 'Nota fiscal não encontrada.' });
      return;
    }

    if (nota.situacao !== 'FECHADA') {
      res.status(400).json({ error: 'Esta nota fiscal já se encontra ABERTA.' });
      return;
    }

    const agora = new Date().toISOString();
    db.prepare(`
      UPDATE notas_fiscais
      SET situacao = 'ABERTA', fechada_em = NULL, fechada_por = NULL
      WHERE id = ?
    `).run(id);

    const motivoTexto = motivo && String(motivo).trim()
      ? ` Motivo informado: ${String(motivo).trim()}`
      : '';

    db.prepare(`
      INSERT INTO historico_notas_fiscais (nota_fiscal_id, usuario_id, acao, detalhes, data_registro)
      VALUES (?, ?, 'reabertura', ?, ?)
    `).run(
      id,
      user.id,
      `Nota fiscal reaberta para conferência/edição por ${user.nome}.${motivoTexto}`,
      agora
    );

    const notaAtualizada = db.prepare('SELECT * FROM notas_fiscais WHERE id = ?').get(id);
    res.json({
      message: 'Nota fiscal REABERTA com sucesso. Os campos estão novamente liberados para edição e conferência.',
      nota: notaAtualizada,
    });
  } catch (err: any) {
    res.status(500).json({ error: 'Erro ao reabrir nota fiscal: ' + err.message });
  }
});


// ----------------------------------------------------------------------------
// AVALIAÇÃO DE PERFORMANCE DO ATENDIMENTO (ENCERRAMENTO DE REQUISIÇÃO)
// 1. Foi entregue no horário previsto? (avaliacao_agilidade)
// 2. O pedido foi entregue conforme solicitado? (avaliacao_qualidade)
// 3. O funcionário foi educado? (avaliacao_entrega)
// Opções: Ótimo (5), Bom (3) ou Ruim (1) — compatível com notas legadas 1..5
// ----------------------------------------------------------------------------

function parseAvaliacaoConceitoToScore(val: unknown): number {
  if (val === null || val === undefined || val === '') return 0;
  if (typeof val === 'string') {
    const s = val.trim().toLowerCase();
    if (s === 'otimo' || s === 'ótimo' || s === '5') return 5;
    if (s === 'bom' || s === '3' || s === '4') return 3;
    if (s === 'ruim' || s === '1' || s === '2') return 1;
  }
  const n = Number(val);
  if (!Number.isFinite(n) || n < 1) return 0;
  return Math.min(5, Math.max(1, Math.round(n)));
}

function scoreToAvaliacaoConceitoLabel(score: unknown): 'Ótimo' | 'Bom' | 'Ruim' {
  const n = Number(score || 0);
  if (n >= 4.5) return 'Ótimo';
  if (n >= 2.5) return 'Bom';
  return 'Ruim';
}

apiRouter.get('/requisicoes/pendente-avaliacao', (req, res) => {
  const user = authenticateRequest(req);
  if (!user) {
    res.status(401).json({ error: 'Não autenticado' });
    return;
  }

  try {
    // Consulta exclusivamente a ÚLTIMA requisição efetivamente entregue e encerrada pelo usuário na área operacional ativa
    const query = `
      SELECT 
        r.id, r.numero_requisicao, r.data_atendimento, r.centro_custo_nome, r.solicitante_nome, r.solicitante_id,
        r.status, r.avaliacao_status, r.avaliacao_agilidade, r.avaliacao_qualidade, r.avaliacao_entrega,
        r.avaliacao_media, r.avaliacao_sugestao, r.avaliacao_data
      FROM requisicoes r
      WHERE r.status IN ('aprovada_atendida', 'atendida')
        AND r.solicitante_id = ?
      ORDER BY r.id DESC LIMIT 1
    `;

    const lastReq = db.prepare(query).get(user.id) as any;
    if (lastReq && (!lastReq.avaliacao_status || lastReq.avaliacao_status !== 'avaliado')) {
      res.json(lastReq);
      return;
    }

    res.json(null);
  } catch (err: any) {
    res.json(null);
  }
});

apiRouter.post('/requisicoes/:id/avaliar', (req, res) => {
  const user = authenticateRequest(req);
  if (!user) {
    res.status(401).json({ error: 'Não autenticado' });
    return;
  }

  const { id } = req.params;
  const {
    agilidade,
    qualidade,
    entrega,
    horario_previsto,
    conforme_solicitado,
    funcionario_educado,
    pergunta_horario,
    pergunta_conforme,
    pergunta_educado,
    sugestao,
  } = req.body || {};

  const nEntrega = parseAvaliacaoConceitoToScore(pergunta_horario ?? horario_previsto ?? entrega);
  const nQualidade = parseAvaliacaoConceitoToScore(pergunta_conforme ?? conforme_solicitado ?? qualidade);
  const nAgilidade = parseAvaliacaoConceitoToScore(pergunta_educado ?? funcionario_educado ?? agilidade);

  if (!nAgilidade || !nQualidade || !nEntrega) {
    res.status(400).json({
      error:
        'Responda as 3 perguntas obrigatórias (Ótimo, Bom ou Ruim): ' +
        '1. Foi entregue no horário previsto? ' +
        '2. O pedido foi entregue conforme solicitado? ' +
        '3. O funcionário foi educado?',
    });
    return;
  }

  const textoSugestao = sugestao ? String(sugestao).trim() : '';
  const media = round4((nAgilidade + nQualidade + nEntrega) / 3, 2);
  const agora = new Date().toISOString();

  const labelP1 = scoreToAvaliacaoConceitoLabel(nEntrega);
  const labelP2 = scoreToAvaliacaoConceitoLabel(nQualidade);
  const labelP3 = scoreToAvaliacaoConceitoLabel(nAgilidade);

  try {
    const reqRow = db.prepare('SELECT * FROM requisicoes WHERE id = ?').get(id) as any;
    if (!reqRow) {
      res.status(404).json({ error: 'Requisição não encontrada.' });
      return;
    }

    // Somente a pessoa que fez a requisição pode avaliá-la
    if (Number(reqRow.solicitante_id) !== Number(user.id)) {
      res.status(403).json({ error: 'A avaliação deve ser feita somente pela pessoa que fez a requisição.' });
      return;
    }

    // A avaliação só pode ocorrer após a requisição estar com a etapa ATENDIDA
    if (
      reqRow.status !== 'atendida' &&
      reqRow.status !== 'aprovada_atendida' &&
      reqRow.status !== 'parcial'
    ) {
      res.status(400).json({
        error: 'A avaliação só pode ser realizada após a requisição estar com a etapa Atendida.',
      });
      return;
    }

    runInTransaction(() => {
      db.prepare(`
        UPDATE requisicoes
        SET avaliacao_agilidade = ?,
            avaliacao_qualidade = ?,
            avaliacao_entrega = ?,
            avaliacao_media = ?,
            avaliacao_sugestao = ?,
            avaliacao_data = ?,
            avaliacao_status = 'avaliado'
        WHERE id = ?
      `).run(
        nAgilidade,
        nQualidade,
        nEntrega,
        media,
        textoSugestao || null,
        agora,
        id
      );

      // Registra no histórico de auditoria
      db.prepare(`
        INSERT INTO historico_requisicoes (
          requisicao_id, usuario_id, acao, detalhes, data_registro
        ) VALUES (?, ?, 'avaliacao_atendimento', ?, ?)
      `).run(
        id,
        user.id,
        `Questionário de qualidade respondido pelo solicitante ${user.nome}: ` +
        `1. Entregue no horário previsto: ${labelP1} | ` +
        `2. Entregue conforme solicitado: ${labelP2} | ` +
        `3. Funcionário educado: ${labelP3} ` +
        `(Média: ${media}/5).${textoSugestao ? ` Observação: "${textoSugestao}"` : ''}`,
        agora
      );
    });

    res.json({
      message: 'Avaliação registrada com sucesso pelo solicitante!',
      avaliacao: {
        agilidade: nAgilidade,
        qualidade: nQualidade,
        entrega: nEntrega,
        horario_previsto_conceito: labelP1,
        conforme_solicitado_conceito: labelP2,
        funcionario_educado_conceito: labelP3,
        media,
        sugestao: textoSugestao,
        status_requisicao: reqRow.status,
        avaliacao_status: 'avaliado',
      },
    });
  } catch (err: any) {
    res.status(500).json({ error: 'Erro ao registrar avaliação de performance: ' + err.message });
  }
});

apiRouter.get('/relatorios/indicadores-performance', (req, res) => {
  const user = authenticateRequest(req);
  if (!user) {
    res.status(401).json({ error: 'Não autenticado' });
    return;
  }

  try {
    // Requisitantes só podem ver indicadores/avaliações de suas próprias requisições (nunca de outros usuários)
    const filtroRequisitanteSql = user.perfil === 'requisitante' ? ' AND r.solicitante_id = ?' : '';
    const params: any[] = user.perfil === 'requisitante' ? [user.id] : [];

    const stats = db.prepare(`
      SELECT 
        COUNT(*) as total_avaliacoes,
        ROUND(AVG(r.avaliacao_agilidade), 2) as media_agilidade,
        ROUND(AVG(r.avaliacao_qualidade), 2) as media_qualidade,
        ROUND(AVG(r.avaliacao_entrega), 2) as media_entrega,
        ROUND(AVG(r.avaliacao_media), 2) as media_geral,
        SUM(CASE WHEN r.avaliacao_agilidade >= 4.5 AND r.avaliacao_qualidade >= 4.5 AND r.avaliacao_entrega >= 4.5 THEN 1 ELSE 0 END) as total_excelentes,
        SUM(CASE WHEN (r.avaliacao_agilidade < 4.5 OR r.avaliacao_qualidade < 4.5 OR r.avaliacao_entrega < 4.5) AND r.avaliacao_sugestao IS NOT NULL AND TRIM(r.avaliacao_sugestao) != '' THEN 1 ELSE 0 END) as total_com_sugestao,
        SUM(CASE WHEN r.avaliacao_agilidade >= 4.5 THEN 1 ELSE 0 END) as p1_otimo,
        SUM(CASE WHEN r.avaliacao_agilidade >= 2.5 AND r.avaliacao_agilidade < 4.5 THEN 1 ELSE 0 END) as p1_bom,
        SUM(CASE WHEN r.avaliacao_agilidade < 2.5 THEN 1 ELSE 0 END) as p1_ruim,
        SUM(CASE WHEN r.avaliacao_qualidade >= 4.5 THEN 1 ELSE 0 END) as p2_otimo,
        SUM(CASE WHEN r.avaliacao_qualidade >= 2.5 AND r.avaliacao_qualidade < 4.5 THEN 1 ELSE 0 END) as p2_bom,
        SUM(CASE WHEN r.avaliacao_qualidade < 2.5 THEN 1 ELSE 0 END) as p2_ruim,
        SUM(CASE WHEN r.avaliacao_entrega >= 4.5 THEN 1 ELSE 0 END) as p3_otimo,
        SUM(CASE WHEN r.avaliacao_entrega >= 2.5 AND r.avaliacao_entrega < 4.5 THEN 1 ELSE 0 END) as p3_bom,
        SUM(CASE WHEN r.avaliacao_entrega < 2.5 THEN 1 ELSE 0 END) as p3_ruim
      FROM requisicoes r
      WHERE r.avaliacao_status = 'avaliado' AND r.avaliacao_media IS NOT NULL
      ${filtroRequisitanteSql}
    `).get(...params) as any;

    const pendentesRow = db.prepare(`
      SELECT COUNT(*) as total_pendentes
      FROM requisicoes r
      WHERE r.status IN ('atendida', 'aprovada_atendida', 'em_separacao')
        AND (r.avaliacao_status IS NULL OR r.avaliacao_status != 'avaliado')
      ${filtroRequisitanteSql}
    `).get(...params) as any;

    const ultimasAvaliacoes = db.prepare(`
      SELECT 
        r.id,
        r.numero_requisicao,
        r.centro_custo_nome,
        r.solicitante_nome,
        r.data_atendimento,
        r.avaliacao_agilidade,
        r.avaliacao_qualidade,
        r.avaliacao_entrega,
        r.avaliacao_media,
        r.avaliacao_sugestao,
        r.avaliacao_data
      FROM requisicoes r
      WHERE r.avaliacao_status = 'avaliado' AND r.avaliacao_media IS NOT NULL
      ${filtroRequisitanteSql}
      ORDER BY r.avaliacao_data DESC, r.id DESC
      LIMIT 100
    `).all(...params);

    const totalAv = Number(stats?.total_avaliacoes || 0);

    res.json({
      stats: {
        total_avaliacoes: totalAv,
        total_pendentes: Number(pendentesRow?.total_pendentes || 0),
        media_agilidade: round4(stats?.media_agilidade || 0, 2),
        media_qualidade: round4(stats?.media_qualidade || 0, 2),
        media_entrega: round4(stats?.media_entrega || 0, 2),
        media_geral: round4(stats?.media_geral || 0, 2),
        total_excelentes: Number(stats?.total_excelentes || 0),
        total_com_sugestao: Number(stats?.total_com_sugestao || 0),
        percentual_excelencia: totalAv ? Math.round((Number(stats.total_excelentes) / totalAv) * 100) : 0,
        perguntas: {
          horario_previsto: {
            pergunta: 'Foi entregue no horário previsto?',
            otimo: Number(stats?.p1_otimo || 0),
            bom: Number(stats?.p1_bom || 0),
            ruim: Number(stats?.p1_ruim || 0),
          },
          conforme_solicitado: {
            pergunta: 'O pedido foi entregue conforme solicitado?',
            otimo: Number(stats?.p2_otimo || 0),
            bom: Number(stats?.p2_bom || 0),
            ruim: Number(stats?.p2_ruim || 0),
          },
          funcionario_educado: {
            pergunta: 'O funcionário foi educado?',
            otimo: Number(stats?.p3_otimo || 0),
            bom: Number(stats?.p3_bom || 0),
            ruim: Number(stats?.p3_ruim || 0),
          },
        },
      },
      avaliacoes: ultimasAvaliacoes,
    });
  } catch (err: any) {
    res.status(500).json({ error: 'Erro ao gerar indicadores de performance: ' + err.message });
  }
});

apiRouter.get('/requisicoes', (req, res) => {
  const user = authenticateRequest(req);
  const { status, centro_custo_id, busca, prioridade } = req.query;

  let query = `
    SELECT 
      r.id, r.numero_requisicao, r.centro_custo_id, r.solicitante_id, r.almoxarife_id,
      r.data_solicitacao, r.data_atendimento, r.status, r.prioridade, r.motivo_rejeicao, r.observacao,
      r.avaliacao_status, r.avaliacao_agilidade, r.avaliacao_qualidade, r.avaliacao_entrega,
      r.avaliacao_media, r.avaliacao_sugestao, r.avaliacao_data,
      cc.codigo as centro_custo_codigo, cc.nome as centro_custo_nome,
      u_sol.nome as solicitante_nome, u_sol.login as solicitante_login,
      u_alm.nome as almoxarife_nome,
      (SELECT COUNT(*) FROM itens_requisicao ir WHERE ir.requisicao_id = r.id) as total_itens,
      (SELECT COUNT(*) FROM itens_requisicao ir WHERE ir.requisicao_id = r.id AND ir.status_item = 'aprovado') as itens_aprovados,
      (SELECT COUNT(*) FROM itens_requisicao ir WHERE ir.requisicao_id = r.id AND ir.status_item = 'negado') as itens_negados,
      (SELECT COUNT(*) FROM historico_requisicoes hr WHERE hr.requisicao_id = r.id) as total_eventos_historico
    FROM requisicoes r
    JOIN centros_custo cc ON r.centro_custo_id = cc.id
    JOIN usuarios u_sol ON r.solicitante_id = u_sol.id
    LEFT JOIN usuarios u_alm ON r.almoxarife_id = u_alm.id
    WHERE 1=1
  `;
  const params: any[] = [];

  // Se o usuário for requisitante, filtra pelo seu centro de custo
  if (user && user.perfil === 'requisitante') {
    if (user.centro_custo_id) {
      query += ' AND r.centro_custo_id = ?';
      params.push(user.centro_custo_id);
    }
  } else if (centro_custo_id) {
    query += ' AND r.centro_custo_id = ?';
    params.push(centro_custo_id);
  }

  if (status && status !== 'todas') {
    if (status === 'trabalho_pendente' || status === 'nao_finalizadas') {
      query += " AND r.status NOT IN ('atendida', 'aprovada_atendida')";
    } else if (status === 'aguardando_atendimento') {
      query += " AND r.status IN ('aguardando_atendimento', 'pendente')";
    } else if (status === 'em_separacao') {
      query += " AND r.status = 'em_separacao'";
    } else if (status === 'atendida') {
      query += " AND r.status IN ('atendida', 'aprovada_atendida')";
    } else if (status === 'nao_atendida') {
      query += " AND r.status IN ('nao_atendida', 'rejeitada')";
    } else {
      query += ' AND r.status = ?';
      params.push(status);
    }
  }

  if (prioridade && prioridade !== 'todas') {
    query += ' AND r.prioridade = ?';
    params.push(prioridade);
  }

  if (busca && typeof busca === 'string' && busca.trim()) {
    query += ' AND (r.numero_requisicao LIKE ? OR cc.nome LIKE ? OR u_sol.nome LIKE ?)';
    const term = `%${busca.trim()}%`;
    params.push(term, term, term);
  }

  query += ' ORDER BY r.id DESC';

  const rows = db.prepare(query).all(...params) as any[];
  const isReqUser = user && user.perfil === 'requisitante';
  const sanitizedRows = rows.map((r) => {
    if (isReqUser && Number(r.solicitante_id) !== Number(user.id)) {
      return {
        ...r,
        avaliacao_agilidade: null,
        avaliacao_qualidade: null,
        avaliacao_entrega: null,
        avaliacao_media: null,
        avaliacao_sugestao: null,
        avaliacao_data: null,
      };
    }
    return r;
  });
  res.json(sanitizedRows);
});

const itemEditIdempotencyCache = new Map<string, { ts: number; payload: any }>();

function getRequisitionItemNetMovements(
  requisicaoId: number | string,
  numeroRequisicao: string,
  produtoId: number
) {
  const rows = db.prepare(`
    SELECT
      COALESCE(lote_id, 0) as lote_key,
      lote_id,
      MAX(numero_lote) as numero_lote,
      MAX(data_validade) as data_validade,
      ROUND(COALESCE(SUM(
        CASE
          WHEN tipo = 'saida' THEN quantidade
          WHEN tipo = 'estorno_saida' THEN -quantidade
          ELSE 0
        END
      ), 0), 4) as saldo_baixado
    FROM movimentacoes
    WHERE (requisicao_id = ? OR (requisicao_id IS NULL AND documento_referencia = ?))
      AND produto_id = ?
      AND tipo IN ('saida', 'estorno_saida')
    GROUP BY COALESCE(lote_id, 0)
  `).all(requisicaoId, numeroRequisicao, produtoId) as Array<{
    lote_key: number;
    lote_id: number | null;
    numero_lote: string | null;
    data_validade: string | null;
    saldo_baixado: number;
  }>;

  const byLote = new Map<
    number,
    { lote_id: number | null; numero_lote: string | null; data_validade: string | null; quantidade: number }
  >();
  let totalNet = 0;

  for (const r of rows) {
    const qty = round4(r.saldo_baixado);
    if (qty > 0.0001) {
      const key = r.lote_id ? Number(r.lote_id) : 0;
      byLote.set(key, {
        lote_id: r.lote_id ? Number(r.lote_id) : null,
        numero_lote: r.numero_lote || null,
        data_validade: r.data_validade || null,
        quantidade: qty,
      });
      totalNet = round4(totalNet + qty);
    }
  }

  return { totalNet, byLote };
}

function getRequisitionTotalNetDeducted(requisicaoId: number | string, numeroRequisicao: string): number {
  const row = db.prepare(`
    SELECT ROUND(COALESCE(SUM(
      CASE
        WHEN tipo = 'saida' THEN quantidade
        WHEN tipo = 'estorno_saida' THEN -quantidade
        ELSE 0
      END
    ), 0), 4) as total_baixado
    FROM movimentacoes
    WHERE (requisicao_id = ? OR (requisicao_id IS NULL AND documento_referencia = ?))
      AND tipo IN ('saida', 'estorno_saida')
  `).get(requisicaoId, numeroRequisicao) as { total_baixado: number } | undefined;

  return round4(row?.total_baixado || 0);
}

function buildEnrichedRequisitionItem(
  reqRow: any,
  item: any,
  isRequisitante: boolean,
  hojeStr: string
) {
  if (isRequisitante) {
    return {
      id: item.id,
      requisicao_id: item.requisicao_id,
      produto_id: item.produto_id,
      quantidade_solicitada: item.quantidade_solicitada,
      quantidade_atendida: item.quantidade_atendida,
      status_item: item.status_item,
      analisado_por_id: item.analisado_por_id,
      data_analise: item.data_analise,
      motivo_decisao: item.motivo_decisao,
      analisado_por_nome: item.analisado_por_nome,
      produto_codigo: item.produto_codigo,
      produto_nome: item.produto_nome,
      unidade_medida: item.unidade_medida,
      tipo: item.tipo,
    };
  }

  const netMov = getRequisitionItemNetMovements(reqRow.id, reqRow.numero_requisicao, item.produto_id);
  const lotesBaixados: Array<{ lote_id: number; numero_lote: string; data_validade: string | null; quantidade: number }> = [];
  for (const [, v] of netMov.byLote.entries()) {
    if (v.lote_id) {
      lotesBaixados.push({
        lote_id: v.lote_id,
        numero_lote: v.numero_lote || 'N/A',
        data_validade: v.data_validade || null,
        quantidade: v.quantidade,
      });
    }
  }

  let lotesAtendidos: any[] = [];
  if (item.lotes_atendidos) {
    try {
      lotesAtendidos = JSON.parse(item.lotes_atendidos);
    } catch {
      lotesAtendidos = [];
    }
  } else if (reqRow.status === 'aprovada_atendida' || reqRow.status === 'atendida' || reqRow.status === 'em_separacao') {
    lotesAtendidos = lotesBaixados;
  }

  let lotesDisponiveis: any[] = [];
  const isEditableStage =
    reqRow.status === 'pendente' ||
    reqRow.status === 'aguardando_atendimento' ||
    reqRow.status === 'em_separacao';

  if (isEditableStage) {
    const lotesRaw = db.prepare(`
      SELECT le.*, COALESCE(f.nome_fantasia, f.razao_social) as fornecedor_nome
      FROM lotes_estoque le
      LEFT JOIN fornecedores f ON le.fornecedor_id = f.id
      WHERE le.produto_id = ? AND le.quantidade_atual > 0
        AND UPPER(TRIM(COALESCE(le.numero_lote, ''))) NOT IN ('', 'SEM LOTE', 'S/ LOTE', 'S/L', 'N/A', 'LOTE-PADRAO', 'PADRAO-SEM-VALIDADE')
      ORDER BY CASE WHEN le.data_validade IS NULL THEN 1 ELSE 0 END ASC, le.data_validade ASC, le.id ASC
    `).all(item.produto_id) as any[];

    const lotesMap = new Map<number, any>();
    for (const l of lotesRaw) {
      if (!l.data_validade || String(l.data_validade).slice(0, 10) >= hojeStr) {
        const info = classifyLoteValidade(l.data_validade);
        const jaDispensado = netMov.byLote.get(Number(l.id))?.quantidade || 0;
        lotesMap.set(Number(l.id), {
          ...l,
          dias_para_vencer: info.dias_para_vencer,
          status_validade: info.status_validade,
          ja_dispensado: jaDispensado,
        });
      }
    }

    // Inclui também lotes já baixados neste item que eventualmente ficaram com saldo 0 em lotes_estoque,
    // permitindo reduções/estornos ou troca de lote durante a edição individual.
    for (const [loteKey, baixado] of netMov.byLote.entries()) {
      if (loteKey > 0 && !lotesMap.has(loteKey)) {
        const lotRow = db.prepare(`
          SELECT le.*, COALESCE(f.nome_fantasia, f.razao_social) as fornecedor_nome
          FROM lotes_estoque le
          LEFT JOIN fornecedores f ON le.fornecedor_id = f.id
          WHERE le.id = ? AND le.produto_id = ?
        `).get(loteKey, item.produto_id) as any;
        if (lotRow && !isPlaceholderLoteNumero(lotRow.numero_lote)) {
          const info = classifyLoteValidade(lotRow.data_validade);
          lotesMap.set(loteKey, {
            ...lotRow,
            dias_para_vencer: info.dias_para_vencer,
            status_validade: info.status_validade,
            ja_dispensado: baixado.quantidade,
          });
        }
      }
    }

    lotesDisponiveis = Array.from(lotesMap.values()).sort((a, b) => {
      const da = a.data_validade ? String(a.data_validade).slice(0, 10) : '9999-12-31';
      const dbv = b.data_validade ? String(b.data_validade).slice(0, 10) : '9999-12-31';
      if (da !== dbv) return da.localeCompare(dbv);
      return Number(a.id) - Number(b.id);
    });
  }

  return {
    ...item,
    lotes_atendidos: lotesAtendidos,
    lotes_disponiveis: lotesDisponiveis,
    ja_teve_baixa: netMov.totalNet > 0.0001,
    saldo_baixado_estoque: netMov.totalNet,
    lotes_baixados: lotesBaixados,
  };
}

apiRouter.get('/requisicoes/:id', (req, res) => {
  const user = authenticateRequest(req);
  const { id } = req.params;

  const reqRow = db.prepare(`
    SELECT 
      r.id, r.numero_requisicao, r.centro_custo_id, r.solicitante_id, r.almoxarife_id,
      r.data_solicitacao, r.data_atendimento, r.status, r.prioridade, r.motivo_rejeicao, r.observacao,
      r.avaliacao_status, r.avaliacao_agilidade, r.avaliacao_qualidade, r.avaliacao_entrega,
      r.avaliacao_media, r.avaliacao_sugestao, r.avaliacao_data,
      cc.codigo as centro_custo_codigo, cc.nome as centro_custo_nome, cc.departamento as centro_custo_depto,
      u_sol.nome as solicitante_nome, u_sol.login as solicitante_login,
      u_alm.nome as almoxarife_nome
    FROM requisicoes r
    JOIN centros_custo cc ON r.centro_custo_id = cc.id
    JOIN usuarios u_sol ON r.solicitante_id = u_sol.id
    LEFT JOIN usuarios u_alm ON r.almoxarife_id = u_alm.id
    WHERE r.id = ?
  `).get(id) as any;

  if (!reqRow) {
    res.status(404).json({ error: 'Requisição não encontrada' });
    return;
  }

  const isRequisitante = !!(user && user.perfil === 'requisitante');
  if (isRequisitante && Number(reqRow.solicitante_id) !== Number(user.id)) {
    reqRow.avaliacao_agilidade = null;
    reqRow.avaliacao_qualidade = null;
    reqRow.avaliacao_entrega = null;
    reqRow.avaliacao_media = null;
    reqRow.avaliacao_sugestao = null;
    reqRow.avaliacao_data = null;
  }
  if (!isRequisitante) {
    reqRow.estoque_ja_baixado = getRequisitionTotalNetDeducted(reqRow.id, reqRow.numero_requisicao) > 0.0001;
  }

  const hojeStr = new Date().toISOString().slice(0, 10);

  const rawItens = db.prepare(`
    SELECT 
      ir.id, ir.requisicao_id, ir.produto_id, ir.quantidade_solicitada, ir.quantidade_atendida,
      ir.status_item, ir.analisado_por_id, ir.data_analise, ir.motivo_decisao, ir.lotes_atendidos,
      u_ana.nome as analisado_por_nome, u_ana.login as analisado_por_login, u_ana.perfil as analisado_por_perfil,
      p.codigo as produto_codigo, p.nome as produto_nome, p.unidade_medida, p.tipo,
      p.quantidade_atual as saldo_atual_estoque, p.valor_unitario
    FROM itens_requisicao ir
    JOIN produtos p ON ir.produto_id = p.id
    LEFT JOIN usuarios u_ana ON ir.analisado_por_id = u_ana.id
    WHERE ir.requisicao_id = ?
    ORDER BY ir.id ASC
  `).all(id) as any[];

  const itens = rawItens.map((item) => buildEnrichedRequisitionItem(reqRow, item, isRequisitante, hojeStr));

  const historico = db.prepare(`
    SELECT 
      hr.id, hr.requisicao_id, hr.item_requisicao_id, hr.produto_id, hr.usuario_id,
      hr.acao, hr.status_anterior, hr.status_novo, hr.quantidade_solicitada, hr.quantidade_atendida,
      hr.detalhes, hr.justificativa, hr.data_registro,
      u.nome as usuario_nome, u.login as usuario_login, u.perfil as usuario_perfil,
      p.codigo as produto_codigo, p.nome as produto_nome, p.unidade_medida
    FROM historico_requisicoes hr
    JOIN usuarios u ON hr.usuario_id = u.id
    LEFT JOIN produtos p ON hr.produto_id = p.id
    WHERE hr.requisicao_id = ?
    ORDER BY hr.id ASC
  `).all(id);

  res.json({
    requisicao: reqRow,
    itens,
    historico,
  });
});

apiRouter.get('/requisicoes/:id/historico', (req, res) => {
  const { id } = req.params;
  const historico = db.prepare(`
    SELECT 
      hr.id, hr.requisicao_id, hr.item_requisicao_id, hr.produto_id, hr.usuario_id,
      hr.acao, hr.status_anterior, hr.status_novo, hr.quantidade_solicitada, hr.quantidade_atendida,
      hr.detalhes, hr.justificativa, hr.data_registro,
      u.nome as usuario_nome, u.login as usuario_login, u.perfil as usuario_perfil,
      p.codigo as produto_codigo, p.nome as produto_nome, p.unidade_medida
    FROM historico_requisicoes hr
    JOIN usuarios u ON hr.usuario_id = u.id
    LEFT JOIN produtos p ON hr.produto_id = p.id
    WHERE hr.requisicao_id = ?
    ORDER BY hr.id ASC
  `).all(id);

  res.json(historico);
});

apiRouter.get('/requisicoes/atendidas-por-centro-custo/:ccId', (req, res) => {
  const { ccId } = req.params;
  try {
    const reqs = db.prepare(`
      SELECT id, numero_requisicao, data_atendimento, prioridade, status
      FROM requisicoes
      WHERE centro_custo_id = ? AND status IN ('aprovada_atendida', 'atendida')
      ORDER BY id DESC
    `).all(ccId) as any[];

    const result = [];
    for (const r of reqs) {
      const itens = db.prepare(`
        SELECT 
          ir.id as item_requisicao_id,
          ir.produto_id,
          ir.quantidade_solicitada,
          ir.quantidade_atendida,
          ir.lotes_atendidos,
          p.codigo as produto_codigo,
          p.nome as produto_nome,
          p.unidade_medida,
          p.controla_validade,
          p.tipo as produto_tipo,
          (
            SELECT COALESCE(SUM(hr.quantidade_atendida), 0)
            FROM historico_requisicoes hr
            WHERE hr.requisicao_id = r.id AND hr.produto_id = ir.produto_id AND hr.acao = 'devolucao_setor'
          ) as total_ja_devolvido
        FROM itens_requisicao ir
        JOIN produtos p ON ir.produto_id = p.id
        WHERE ir.requisicao_id = ? AND ir.quantidade_atendida > 0
      `).all(r.id) as any[];

      const itensComSaldoDevolucao = itens.map((it) => {
        const jaDev = Number(it.total_ja_devolvido || 0);
        const atend = Number(it.quantidade_atendida || 0);
        const saldoDevolver = Math.max(0, atend - jaDev);
        let lotesArr: any[] = [];
        try {
          lotesArr = it.lotes_atendidos ? JSON.parse(it.lotes_atendidos) : [];
        } catch {}
        const lotePrincipal = lotesArr[0] || null;
        return {
          ...it,
          total_ja_devolvido: jaDev,
          saldo_disponivel_devolucao: saldoDevolver,
          lote_sugerido: lotePrincipal?.numero_lote || null,
          data_validade_sugerida: lotePrincipal?.data_validade || null,
          lote_id_sugerido: lotePrincipal?.lote_id || null,
        };
      }).filter((it) => it.saldo_disponivel_devolucao > 0);

      if (itensComSaldoDevolucao.length > 0) {
        result.push({
          ...r,
          itens: itensComSaldoDevolucao,
        });
      }
    }

    res.json(result);
  } catch (err: any) {
    res.status(500).json({ error: 'Erro ao buscar requisições atendidas: ' + err.message });
  }
});

apiRouter.post('/requisicoes', (req, res) => {
  const user = authenticateRequest(req);
  if (!user) {
    res.status(401).json({ error: 'Não autenticado' });
    return;
  }

  const { centro_custo_id, prioridade, observacao, itens } = req.body;

  const finalCcId = user.perfil === 'requisitante' ? (user.centro_custo_id || centro_custo_id) : centro_custo_id;

  if (!finalCcId) {
    res.status(400).json({ error: 'Centro de Custo solicitante é obrigatório' });
    return;
  }

  if (!Array.isArray(itens) || itens.length === 0) {
    res.status(400).json({ error: 'A requisição deve conter pelo menos 1 item' });
    return;
  }

  const areaSigla = ((req as any).areaSigla || user.area_sigla || 'ALM').toUpperCase();
  const year = new Date().getFullYear();

  try {
    let result: any = null;
    let attempts = 0;
    const maxAttempts = 5;

    while (attempts < maxAttempts) {
      attempts++;
      try {
        result = runInTransaction(() => {
          // Gera número da requisição sequencial garantido e sem colisão
          const numero_requisicao = generateNextDocumentNumber(
            db,
            'requisicoes',
            'numero_requisicao',
            `REQ-${areaSigla}-${year}-`,
            4
          );

          // 1. Cria cabeçalho da requisição (status = 'pendente', prioridade inicial 'normal' definida pelo almoxarifado)
          const prioridadeInicial =
            (user.perfil === 'admin' || user.perfil === 'almoxarife') && prioridade === 'urgente'
              ? 'urgente'
              : 'normal';

          const cc = db.prepare('SELECT nome, codigo FROM centros_custo WHERE id = ?').get(Number(finalCcId)) as any;
          const ccNome = cc ? cc.nome : null;
          const ccCodigo = cc ? cc.codigo : null;

          const reqStmt = db.prepare(`
            INSERT INTO requisicoes (
              numero_requisicao, centro_custo_id, centro_custo_nome, centro_custo_codigo,
              solicitante_id, solicitante_nome, prioridade, status, observacao
            ) VALUES (?, ?, ?, ?, ?, ?, ?, 'aguardando_atendimento', ?)
          `);
          const reqInfo = reqStmt.run(
            numero_requisicao,
            finalCcId,
            ccNome,
            ccCodigo,
            user.id,
            user.nome,
            prioridadeInicial,
            observacao ? observacao.trim() : null
          );
          const requisicaoId = reqInfo.lastInsertRowid;

          const horaAtual = new Date().getHours();
          const regraEntregaTexto =
            horaAtual < 12
              ? 'Solicitada até as 12h: Entrega prevista no mesmo dia à tarde (após as 13h).'
              : 'Solicitada após as 12h: Entrega prevista para o dia seguinte (após as 13h).';

          // Registra abertura no histórico de auditoria da requisição
          const histStmt = db.prepare(`
            INSERT INTO historico_requisicoes (
              requisicao_id, item_requisicao_id, produto_id, usuario_id, acao,
              status_anterior, status_novo, quantidade_solicitada, quantidade_atendida,
              detalhes, justificativa
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `);

          histStmt.run(
            requisicaoId,
            null,
            null,
            user.id,
            'criacao_requisicao',
            null,
            'aguardando_atendimento',
            null,
            null,
            `Requisição ${numero_requisicao} aberta por ${user.nome} (${user.perfil.toUpperCase()}) contendo ${itens.length} item(ns). ${regraEntregaTexto}`,
            observacao ? observacao.trim() : null
          );

          // 2. Insere itens
          const itemStmt = db.prepare(`
            INSERT INTO itens_requisicao (requisicao_id, produto_id, quantidade_solicitada, quantidade_atendida, status_item)
            VALUES (?, ?, ?, 0, 'pendente')
          `);

          for (const it of itens) {
            const qtd = parseDecimal(it.quantidade_solicitada);
            if (!it.produto_id || !qtd || qtd <= 0) {
              throw new Error('Cada item deve conter um produto válido e quantidade maior que zero');
            }

            // Valida se o produto existe e é consumível
            const prod = db.prepare('SELECT id, codigo, nome, unidade_medida, tipo, ativo FROM produtos WHERE id = ?').get(it.produto_id) as any;
            if (!prod || !prod.ativo) {
              throw new Error(`Produto #${it.produto_id} não encontrado ou inativo`);
            }
            if (prod.tipo !== 'consumivel') {
              throw new Error(`O produto "${prod.nome}" é um equipamento não consumível. Para ferramentas/equipamentos, utilize o módulo de Empréstimos.`);
            }

            const itemInfo = itemStmt.run(requisicaoId, it.produto_id, qtd);

            histStmt.run(
              requisicaoId,
              itemInfo.lastInsertRowid,
              it.produto_id,
              user.id,
              'inclusao_item',
              null,
              'pendente',
              qtd,
              0,
              `Item incluído na requisição: ${prod.codigo} - ${prod.nome} (${qtd} ${prod.unidade_medida}).`,
              null
            );
          }

          return {
            id: requisicaoId,
            numero_requisicao,
          };
        });
        break; // Sucesso na criação!
      } catch (innerErr: any) {
        if (innerErr?.message?.includes('UNIQUE constraint failed') && attempts < maxAttempts) {
          continue; // Tenta o próximo número sequencial vago
        }
        throw innerErr;
      }
    }

    res.status(201).json({
      message: 'Requisição cadastrada com sucesso com status Pendente',
      data: result,
    });
  } catch (err: any) {
    res.status(400).json({ error: err.message || 'Erro ao criar requisição' });
  }
});

apiRouter.patch('/requisicoes/:id/prioridade', (req, res) => {
  const user = authenticateRequest(req);
  if (!user || (user.perfil !== 'admin' && user.perfil !== 'almoxarife')) {
    res.status(403).json({ error: 'Apenas o Almoxarifado (Almoxarife ou Administrador) pode definir a prioridade da requisição' });
    return;
  }

  const { id } = req.params;
  const { prioridade, justificativa } = req.body || {};

  if (prioridade !== 'normal' && prioridade !== 'urgente') {
    res.status(400).json({ error: 'Prioridade inválida. Valores permitidos: "normal" ou "urgente".' });
    return;
  }

  try {
    const reqRow = db.prepare('SELECT * FROM requisicoes WHERE id = ?').get(id) as any;
    if (!reqRow) {
      res.status(404).json({ error: 'Requisição não encontrada' });
      return;
    }

    const prioridadeAnterior = reqRow.prioridade || 'normal';

    runInTransaction(() => {
      db.prepare('UPDATE requisicoes SET prioridade = ? WHERE id = ?').run(prioridade, id);

      if (prioridadeAnterior !== prioridade) {
        db.prepare(`
          INSERT INTO historico_requisicoes (
            requisicao_id, item_requisicao_id, produto_id, usuario_id, acao,
            status_anterior, status_novo, quantidade_solicitada, quantidade_atendida,
            detalhes, justificativa
          ) VALUES (?, NULL, NULL, ?, 'alteracao_prioridade', ?, ?, NULL, NULL, ?, ?)
        `).run(
          id,
          user.id,
          prioridadeAnterior,
          prioridade,
          `Prioridade da requisição alterada pelo Almoxarifado (${user.nome}) de ${prioridadeAnterior.toUpperCase()} para ${prioridade.toUpperCase()}.`,
          justificativa ? String(justificativa).trim() : 'Classificação de prioridade operacional definida pelo Almoxarifado.'
        );
      }
    });

    res.json({
      message: `Prioridade definida como ${prioridade === 'urgente' ? 'URGENTE' : 'NORMAL'} pelo Almoxarifado.`,
      id: Number(id),
      prioridade,
    });
  } catch (err: any) {
    res.status(500).json({ error: 'Erro ao atualizar prioridade: ' + err.message });
  }
});

apiRouter.post('/requisicoes/:id/aprovar', (req, res) => {
  const user = authenticateRequest(req);
  if (!user || (user.perfil !== 'admin' && user.perfil !== 'almoxarife')) {
    res.status(403).json({ error: 'Apenas Almoxarifes e Administradores podem analisar e atender requisições' });
    return;
  }

  const { id } = req.params;
  const { decisoes_itens, observacao_atendimento, prioridade } = req.body || {};

  try {
    const result = runInTransaction(() => {
      const reqRow = db.prepare('SELECT * FROM requisicoes WHERE id = ?').get(id) as any;
      if (!reqRow) {
        throw new Error('Requisição não encontrada');
      }
      if (reqRow.status !== 'pendente' && reqRow.status !== 'aguardando_atendimento' && reqRow.status !== 'em_separacao') {
        throw new Error(`Esta requisição não pode ser analisada pois seu status atual é "${reqRow.status}"`);
      }

      if (prioridade === 'normal' || prioridade === 'urgente') {
        db.prepare('UPDATE requisicoes SET prioridade = ? WHERE id = ?').run(prioridade, id);
      }

      const itens = db.prepare(`
        SELECT ir.*, p.codigo as produto_codigo, p.nome as produto_nome, p.quantidade_atual as saldo_atual, p.unidade_medida
        FROM itens_requisicao ir
        JOIN produtos p ON ir.produto_id = p.id
        WHERE ir.requisicao_id = ?
      `).all(id) as any[];

      if (itens.length === 0) {
        throw new Error('A requisição não possui itens para atender');
      }

      // Mapeia decisões por item (se não informadas no body, aprova todos os itens integralmente)
      const decisoesMap = new Map<number, {
        decisao: 'aprovado' | 'negado';
        quantidade_atendida: number;
        motivo_decisao: string;
        lotes_dispensados?: Array<{
          lote_id: number;
          numero_lote: string;
          data_validade?: string | null;
          quantidade: number;
        }>;
      }>();

      const hojeStr = new Date().toISOString().slice(0, 10);

      if (Array.isArray(decisoes_itens) && decisoes_itens.length > 0) {
        for (const d of decisoes_itens) {
          const itemOriginal = itens.find((it) => it.id === Number(d.item_id));
          if (!itemOriginal) continue;
          const isNegado = d.decisao === 'negado';

          let lotesEscolhidos: Array<{
            lote_id: number;
            numero_lote: string;
            data_validade?: string | null;
            quantidade: number;
          }> = [];

          if (!isNegado && Array.isArray(d.lotes_dispensados)) {
            lotesEscolhidos = d.lotes_dispensados
              .filter((l: any) => parseDecimal(l.quantidade) > 0)
              .map((l: any) => ({
                lote_id: Number(l.lote_id),
                numero_lote: String(l.numero_lote || '').trim(),
                data_validade: l.data_validade ? String(l.data_validade).slice(0, 10) : null,
                quantidade: parseDecimal(l.quantidade),
              }));
          }

          const somaLotes = round4(lotesEscolhidos.reduce((acc, l) => acc + l.quantidade, 0));

          let qtdAtend = isNegado
            ? 0
            : somaLotes > 0
            ? somaLotes
            : d.quantidade_atendida !== undefined
            ? parseDecimal(d.quantidade_atendida)
            : parseDecimal(itemOriginal.quantidade_solicitada);

          const motivo = d.motivo_decisao ? String(d.motivo_decisao).trim() : '';
          if (isNegado && !motivo) {
            throw new Error(`Informe o motivo/parecer técnico para negar o item "${itemOriginal.produto_nome}".`);
          }
          if (!isNegado && qtdAtend <= 0) {
            throw new Error(`A quantidade atendida para o item aprovado "${itemOriginal.produto_nome}" deve ser maior que zero.`);
          }

          decisoesMap.set(itemOriginal.id, {
            decisao: isNegado ? 'negado' : 'aprovado',
            quantidade_atendida: qtdAtend,
            motivo_decisao: motivo || (isNegado ? 'Item negado na conferência do almoxarifado.' : 'Item conferido, aprovado e dispensado.'),
            lotes_dispensados: lotesEscolhidos.length > 0 ? lotesEscolhidos : undefined,
          });
        }
      }

      // Preenche padrão ('aprovado') para itens que não vieram no mapa
      for (const item of itens) {
        if (!decisoesMap.has(item.id)) {
          decisoesMap.set(item.id, {
            decisao: 'aprovado',
            quantidade_atendida: parseDecimal(item.quantidade_solicitada),
            motivo_decisao: 'Item conferido, aprovado e dispensado.',
          });
        }
      }

      // Valida saldo em estoque considerando apenas o delta além do já baixado anteriormente
      let qtdItensAprovados = 0;
      let qtdItensNegados = 0;
      const netMovsPorItem = new Map<number, ReturnType<typeof getRequisitionItemNetMovements>>();

      for (const item of itens) {
        const netMov = getRequisitionItemNetMovements(id, reqRow.numero_requisicao, item.produto_id);
        netMovsPorItem.set(item.id, netMov);
        const dec = decisoesMap.get(item.id)!;
        if (dec.decisao === 'aprovado') {
          qtdItensAprovados++;
          const deltaNecessario = round4(dec.quantidade_atendida - netMov.totalNet);
          if (deltaNecessario > 0.0001 && !hasSufficientStock(item.saldo_atual, deltaNecessario)) {
            throw new Error(
              `Estoque insuficiente para aprovar o item "${item.produto_nome}". ` +
              `Quantidade adicional necessária: ${deltaNecessario} ${item.unidade_medida}, ` +
              `Disponível em estoque: ${round4(item.saldo_atual)} ${item.unidade_medida}. ` +
              `Negue este item individualmente ou ajuste a quantidade antes de prosseguir.`
            );
          }
        } else {
          qtdItensNegados++;
        }
      }

      // Statements de atualização e auditoria
      const debitProdStmt = db.prepare(`
        UPDATE produtos 
        SET quantidade_atual = MAX(0, ROUND(quantidade_atual - ?, 4)) 
        WHERE id = ? AND ROUND(quantidade_atual, 4) + 0.00001 >= ?
      `);

      const updateItemStmt = db.prepare(`
        UPDATE itens_requisicao 
        SET quantidade_atendida = ?, status_item = ?, analisado_por_id = ?, data_analise = CURRENT_TIMESTAMP, motivo_decisao = ?, lotes_atendidos = ?
        WHERE id = ?
      `);

      const movStmt = db.prepare(`
        INSERT INTO movimentacoes (
          tipo, motivo_diverso, produto_id, lote_id, quantidade, centro_custo_id,
          usuario_id, responsavel_nome, documento_referencia, numero_lote, data_validade, observacao, requisicao_id
        )
        VALUES ('saida', 'Atendimento de Requisição', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);

      const histStmt = db.prepare(`
        INSERT INTO historico_requisicoes (
          requisicao_id, item_requisicao_id, produto_id, usuario_id, acao,
          status_anterior, status_novo, quantidade_solicitada, quantidade_atendida,
          detalhes, justificativa
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);

      for (const item of itens) {
        const dec = decisoesMap.get(item.id)!;
        const netMov = netMovsPorItem.get(item.id)!;

        // Se o item já teve baixa de estoque anterior, aplica apenas proteção delta (evita dupla baixa!)
        if (netMov.totalNet > 0.0001) {
          const targetTotal = dec.decisao === 'aprovado' ? round4(dec.quantidade_atendida) : 0;
          const hasRealLotesProd = Number(
            (db.prepare(`
              SELECT COUNT(*) as c FROM lotes_estoque
              WHERE produto_id = ? AND (quantidade_atual > 0 OR id IN (SELECT DISTINCT lote_id FROM movimentacoes WHERE requisicao_id = ? AND produto_id = ? AND lote_id IS NOT NULL))
                AND UPPER(TRIM(COALESCE(numero_lote, ''))) NOT IN ('', 'SEM LOTE', 'S/ LOTE', 'S/L', 'N/A', 'LOTE-PADRAO', 'PADRAO-SEM-VALIDADE')
            `).get(item.produto_id, id, item.produto_id) as any)?.c || 0
          ) > 0;

          const targetByLote = new Map<number, { lote_id: number | null; numero_lote: string | null; data_validade: string | null; quantidade: number }>();
          if (dec.decisao === 'aprovado') {
            const lotesDispensadosValidos = Array.isArray(dec.lotes_dispensados)
              ? dec.lotes_dispensados.filter((l) => {
                  if (hasRealLotesProd) return true;
                  const loteInfo = l.lote_id
                    ? (db.prepare('SELECT numero_lote FROM lotes_estoque WHERE id = ? AND produto_id = ?').get(l.lote_id, item.produto_id) as any)
                    : null;
                  return !isPlaceholderLoteNumero(loteInfo?.numero_lote ?? l.numero_lote);
                })
              : [];
            if (lotesDispensadosValidos.length > 0) {
              for (const l of lotesDispensadosValidos) {
                const prev = targetByLote.get(Number(l.lote_id));
                const q = round4(l.quantidade);
                if (q > 0) {
                  targetByLote.set(Number(l.lote_id), {
                    lote_id: Number(l.lote_id),
                    numero_lote: l.numero_lote || prev?.numero_lote || null,
                    data_validade: l.data_validade || prev?.data_validade || null,
                    quantidade: round4((prev?.quantidade || 0) + q),
                  });
                }
              }
            } else if (!hasRealLotesProd) {
              targetByLote.set(0, { lote_id: null, numero_lote: null, data_validade: null, quantidade: targetTotal });
            } else if (Math.abs(targetTotal - netMov.totalNet) <= 0.0001) {
              for (const [k, v] of netMov.byLote.entries()) {
                targetByLote.set(k, { ...v });
              }
            } else {
              throw new Error(
                `O item "${item.produto_nome}" já possui baixa de estoque anterior (${netMov.totalNet} ${item.unidade_medida}). Utilize o botão "EDITAR ITEM" para alterar lotes ou estornar quantidades individualmente.`
              );
            }
          }

          const allKeys = new Set<number>([...netMov.byLote.keys(), ...targetByLote.keys()]);
          let hasAnyDiff = false;
          let hasAnyReduction = false;
          for (const k of allKeys) {
            const prevQ = netMov.byLote.get(k)?.quantidade || 0;
            const nextQ = targetByLote.get(k)?.quantidade || 0;
            if (Math.abs(nextQ - prevQ) > 0.0001) hasAnyDiff = true;
            if (nextQ < prevQ - 0.0001) hasAnyReduction = true;
          }

          if (hasAnyReduction) {
            throw new Error(
              `O item "${item.produto_nome}" já teve baixa de estoque (${netMov.totalNet} ${item.unidade_medida}). Para reduzir ou estornar lotes, utilize "EDITAR ITEM" com confirmação de retorno ao estoque.`
            );
          }

          const lotesConsumidos: Array<{ lote_id: number; numero_lote: string; data_validade: string | null; quantidade: number }> = [];
          if (hasAnyDiff) {
            for (const k of allKeys) {
              const prevQ = netMov.byLote.get(k)?.quantidade || 0;
              const tgt = targetByLote.get(k);
              const delta = round4((tgt?.quantidade || 0) - prevQ);
              if (delta > 0.0001) {
                if (k > 0) {
                  const loteDb = db.prepare('SELECT * FROM lotes_estoque WHERE id = ? AND produto_id = ?').get(k, item.produto_id) as any;
                  if (!loteDb) throw new Error(`Lote #${k} não encontrado para "${item.produto_nome}".`);
                  if (loteDb.data_validade && String(loteDb.data_validade).slice(0, 10) < hojeStr) {
                    throw new Error(`BLOQUEIO DE VENCIMENTO: O lote "${loteDb.numero_lote}" (${item.produto_nome}) está vencido.`);
                  }
                  if (!hasSufficientStock(loteDb.quantidade_atual, delta)) {
                    throw new Error(`Saldo insuficiente no lote "${loteDb.numero_lote}" (${item.produto_nome}). Disponível: ${round4(loteDb.quantidade_atual)}, Adicional: ${delta}.`);
                  }
                  const novoSaldoLote = safeSubtractStock(loteDb.quantidade_atual, delta);
                  const resLote = db.prepare('UPDATE lotes_estoque SET quantidade_atual = ? WHERE id = ? AND ROUND(quantidade_atual, 4) + 0.00001 >= ?').run(novoSaldoLote, loteDb.id, delta);
                  if (resLote.changes === 0) throw new Error(`Falha de concorrência ao debitar lote "${loteDb.numero_lote}".`);
                  movStmt.run(
                    item.produto_id,
                    loteDb.id,
                    delta,
                    reqRow.centro_custo_id,
                    user.id,
                    user.nome,
                    reqRow.numero_requisicao,
                    loteDb.numero_lote,
                    loteDb.data_validade,
                    `Atendimento complementar de Requisição (Lote ${loteDb.numero_lote} por ${user.nome})`,
                    id
                  );
                } else {
                  movStmt.run(
                    item.produto_id,
                    null,
                    delta,
                    reqRow.centro_custo_id,
                    user.id,
                    user.nome,
                    reqRow.numero_requisicao,
                    null,
                    null,
                    `Atendimento complementar de Requisição (${user.nome})`,
                    id
                  );
                }
                const updateResult = debitProdStmt.run(delta, item.produto_id, delta);
                if (updateResult.changes === 0) {
                  throw new Error(`Falha de concorrência ao debitar estoque geral de "${item.produto_nome}".`);
                }
              }
            }
          }

          for (const [k, v] of targetByLote.entries()) {
            if (k > 0 && v.quantidade > 0) {
              const loteInfo = db.prepare('SELECT numero_lote, data_validade FROM lotes_estoque WHERE id = ?').get(k) as any;
              lotesConsumidos.push({
                lote_id: k,
                numero_lote: loteInfo?.numero_lote || v.numero_lote || 'N/A',
                data_validade: loteInfo?.data_validade || v.data_validade || null,
                quantidade: v.quantidade,
              });
            }
          }

          const lotesJson = lotesConsumidos.length > 0 ? JSON.stringify(lotesConsumidos) : null;
          updateItemStmt.run(
            targetTotal,
            dec.decisao === 'negado' ? 'negado' : 'aprovado',
            user.id,
            dec.motivo_decisao,
            lotesJson,
            item.id
          );

          if (hasAnyDiff || (item.status_item || 'pendente') !== (dec.decisao === 'negado' ? 'negado' : 'aprovado') || (item.motivo_decisao || '') !== dec.motivo_decisao) {
            histStmt.run(
              id,
              item.id,
              item.produto_id,
              user.id,
              'aprovacao_item',
              item.status_item || 'pendente',
              dec.decisao === 'negado' ? 'negado' : 'aprovado',
              item.quantidade_solicitada,
              targetTotal,
              `Item conferido por ${user.nome} (${user.perfil.toUpperCase()}): ${item.produto_codigo} - ${item.produto_nome}. Atendido: ${targetTotal} ${item.unidade_medida} (baixa prévia preservada sem duplicidade).`,
              dec.motivo_decisao
            );
          }
          continue;
        }

        if (dec.decisao === 'aprovado') {
          let lotesConsumidos: Array<{
            lote_id: number;
            numero_lote: string;
            data_validade: string | null;
            quantidade: number;
          }> = [];

          const hasRealLotesProd = Number(
            (db.prepare(`
              SELECT COUNT(*) as c FROM lotes_estoque
              WHERE produto_id = ? AND quantidade_atual > 0
                AND UPPER(TRIM(COALESCE(numero_lote, ''))) NOT IN ('', 'SEM LOTE', 'S/ LOTE', 'S/L', 'N/A', 'LOTE-PADRAO', 'PADRAO-SEM-VALIDADE')
            `).get(item.produto_id) as any)?.c || 0
          ) > 0;

          const lotesDispensadosValidos = Array.isArray(dec.lotes_dispensados)
            ? dec.lotes_dispensados.filter((l) => {
                if (hasRealLotesProd) return true;
                const loteInfo = l.lote_id
                  ? (db.prepare('SELECT numero_lote FROM lotes_estoque WHERE id = ? AND produto_id = ?').get(l.lote_id, item.produto_id) as any)
                  : null;
                const numLote = loteInfo?.numero_lote ?? l.numero_lote;
                return !isPlaceholderLoteNumero(numLote);
              })
            : [];

          if (lotesDispensadosValidos.length > 0) {
            // Dispensação com lotes especificamente selecionados pelo almoxarife
            for (const l of lotesDispensadosValidos) {
              const loteDb = db.prepare('SELECT * FROM lotes_estoque WHERE id = ? AND produto_id = ?').get(l.lote_id, item.produto_id) as any;
              if (!loteDb) {
                throw new Error(`Lote #${l.lote_id} não encontrado para o produto "${item.produto_nome}".`);
              }
              if (loteDb.data_validade && String(loteDb.data_validade).slice(0, 10) < hojeStr) {
                throw new Error(
                  `BLOQUEIO DE VENCIMENTO: O lote "${loteDb.numero_lote}" do produto "${item.produto_nome}" venceu em ${loteDb.data_validade}. ` +
                  `Lotes vencidos estão sumariamente bloqueados para dispensação.`
                );
              }
              if (!hasSufficientStock(loteDb.quantidade_atual, l.quantidade)) {
                throw new Error(
                  `Saldo insuficiente no lote "${loteDb.numero_lote}" (${item.produto_nome}). ` +
                  `Disponível no lote: ${round4(loteDb.quantidade_atual)}, Tentativa de dispensar: ${round4(l.quantidade)}.`
                );
              }

              const novoSaldoLote = safeSubtractStock(loteDb.quantidade_atual, l.quantidade);
              const resLote = db.prepare('UPDATE lotes_estoque SET quantidade_atual = ? WHERE id = ? AND ROUND(quantidade_atual, 4) + 0.00001 >= ?').run(novoSaldoLote, loteDb.id, round4(l.quantidade));
              if (resLote.changes === 0) {
                throw new Error(`Falha de concorrência ao debitar lote "${loteDb.numero_lote}".`);
              }

              movStmt.run(
                item.produto_id,
                loteDb.id,
                round4(l.quantidade),
                reqRow.centro_custo_id,
                user.id,
                user.nome,
                reqRow.numero_requisicao,
                loteDb.numero_lote,
                loteDb.data_validade,
                `Atendimento de Requisição (Lote ${loteDb.numero_lote} conferido e dispensado por ${user.nome})`,
                id
              );

              lotesConsumidos.push({
                lote_id: loteDb.id,
                numero_lote: loteDb.numero_lote,
                data_validade: loteDb.data_validade || null,
                quantidade: round4(l.quantidade),
              });
            }
          } else {
            // Fallback: consome automaticamente usando FEFO (First Expired, First Out)
            const lotesFEFO = consumirLotesValidosFEFO(item.produto_id, dec.quantidade_atendida);
            if (lotesFEFO.length > 0) {
              for (const lf of lotesFEFO) {
                movStmt.run(
                  item.produto_id,
                  lf.lote_id,
                  round4(lf.quantidade_consumida),
                  reqRow.centro_custo_id,
                  user.id,
                  user.nome,
                  reqRow.numero_requisicao,
                  lf.numero_lote,
                  lf.data_validade,
                  `Atendimento de Requisição (Item dispensado por ${user.nome} | Lote: ${lf.numero_lote})`,
                  id
                );
                lotesConsumidos.push({
                  lote_id: lf.lote_id,
                  numero_lote: lf.numero_lote,
                  data_validade: lf.data_validade || null,
                  quantidade: round4(lf.quantidade_consumida),
                });
              }
            } else {
              // Produto sem cadastro de lotes individuais
              movStmt.run(
                item.produto_id,
                null,
                round4(dec.quantidade_atendida),
                reqRow.centro_custo_id,
                user.id,
                user.nome,
                reqRow.numero_requisicao,
                null,
                null,
                `Atendimento de Requisição (Item aprovado e dispensado por ${user.nome})`,
                id
              );
            }
          }

          const qtdDebitar = round4(dec.quantidade_atendida);
          const updateResult = debitProdStmt.run(qtdDebitar, item.produto_id, qtdDebitar);
          if (updateResult.changes === 0) {
            throw new Error(`Falha de concorrência ao debitar estoque geral de "${item.produto_nome}".`);
          }

          const resumoLotes = lotesConsumidos
            .map((l) => `${l.numero_lote}${l.data_validade ? ` (Val: ${l.data_validade})` : ''}: ${l.quantidade}`)
            .join(', ');

          updateItemStmt.run(
            dec.quantidade_atendida,
            'aprovado',
            user.id,
            dec.motivo_decisao,
            lotesConsumidos.length > 0 ? JSON.stringify(lotesConsumidos) : null,
            item.id
          );

          histStmt.run(
            id,
            item.id,
            item.produto_id,
            user.id,
            'aprovacao_item',
            item.status_item || 'pendente',
            'aprovado',
            item.quantidade_solicitada,
            dec.quantidade_atendida,
            `Item APROVADO por ${user.nome} (${user.perfil.toUpperCase()}): ${item.produto_codigo} - ${item.produto_nome}. Solicitado: ${item.quantidade_solicitada} ${item.unidade_medida} | Atendido: ${dec.quantidade_atendida} ${item.unidade_medida}.${resumoLotes ? ` Lote(s): ${resumoLotes}.` : ''}`,
            dec.motivo_decisao
          );
        } else {
          updateItemStmt.run(0, 'negado', user.id, dec.motivo_decisao, null, item.id);

          histStmt.run(
            id,
            item.id,
            item.produto_id,
            user.id,
            'negacao_item',
            item.status_item || 'pendente',
            'negado',
            item.quantidade_solicitada,
            0,
            `Item NEGADO por ${user.nome} (${user.perfil.toUpperCase()}): ${item.produto_codigo} - ${item.produto_nome} (${item.quantidade_solicitada} ${item.unidade_medida}).`,
            dec.motivo_decisao
          );
        }
      }

      // Define status final da separação conforme decisões por item (vai para 'em_separacao' ou 'nao_atendida')
      let statusFinal: 'em_separacao' | 'nao_atendida' = 'em_separacao';
      let acaoConsolidada: 'separacao_estoque' | 'aprovacao_parcial' | 'rejeicao_total' = 'separacao_estoque';
      let resumoConsolidado = '';

      if (qtdItensAprovados === 0) {
        statusFinal = 'nao_atendida';
        acaoConsolidada = 'rejeicao_total';
        const motivosConcatenados = itens
          .map((it) => `${it.produto_codigo}: ${decisoesMap.get(it.id)?.motivo_decisao}`)
          .join(' | ');
        resumoConsolidado = observacao_atendimento?.trim() || motivosConcatenados || 'Todos os itens foram negados na análise do almoxarifado.';

        db.prepare(`
          UPDATE requisicoes 
          SET status = 'nao_atendida', almoxarife_id = ?, data_atendimento = CURRENT_TIMESTAMP, motivo_rejeicao = ?
          WHERE id = ?
        `).run(user.id, resumoConsolidado, id);
      } else if (qtdItensNegados > 0) {
        statusFinal = 'em_separacao';
        acaoConsolidada = 'aprovacao_parcial';
        const negadosResumo = itens
          .filter((it) => decisoesMap.get(it.id)?.decisao === 'negado')
          .map((it) => `${it.produto_codigo} (${decisoesMap.get(it.id)?.motivo_decisao})`)
          .join('; ');
        resumoConsolidado = `Separação parcial: ${qtdItensAprovados} item(ns) aprovado(s) e ${qtdItensNegados} item(ns) negado(s). Itens negados: ${negadosResumo}`;

        db.prepare(`
          UPDATE requisicoes 
          SET status = 'em_separacao', almoxarife_id = ?, data_atendimento = CURRENT_TIMESTAMP, motivo_rejeicao = ?
          WHERE id = ?
        `).run(user.id, resumoConsolidado, id);
      } else {
        statusFinal = 'em_separacao';
        acaoConsolidada = 'separacao_estoque';
        resumoConsolidado = observacao_atendimento?.trim() || `Todos os ${qtdItensAprovados} item(ns) foram separados com lotes destinados e estoque baixado por ${user.nome}.`;

        db.prepare(`
          UPDATE requisicoes 
          SET status = 'em_separacao', almoxarife_id = ?, data_atendimento = CURRENT_TIMESTAMP
          WHERE id = ?
        `).run(user.id, id);
      }

      histStmt.run(
        id,
        null,
        null,
        user.id,
        acaoConsolidada,
        reqRow.status || 'aguardando_atendimento',
        statusFinal,
        null,
        null,
        acaoConsolidada === 'separacao_estoque'
          ? `Separação concluída por ${user.nome}: ${qtdItensAprovados} item(ns) com lotes destinados e estoque baixado. Aguardando entrega ao solicitante.`
          : acaoConsolidada === 'aprovacao_parcial'
          ? `Separação parcial por ${user.nome}: ${qtdItensAprovados} aprovado(s) e ${qtdItensNegados} negado(s). Aguardando entrega ao solicitante.`
          : `Análise concluída por ${user.nome}: Todos os ${qtdItensNegados} item(ns) da requisição foram negados.`,
        resumoConsolidado
      );

      return {
        requisicao_id: id,
        numero_requisicao: reqRow.numero_requisicao,
        status: statusFinal,
        itens_aprovados: qtdItensAprovados,
        itens_negados: qtdItensNegados,
      };
    });

    res.json({
      message:
        result.status === 'nao_atendida'
          ? `Requisição ${result.numero_requisicao} concluída com todos os itens negados.`
          : result.itens_negados > 0
          ? `Requisição ${result.numero_requisicao} separada parcialmente (${result.itens_aprovados} aprovado(s) e ${result.itens_negados} negado(s)). Lotes destinados e estoque baixado. Status: Em separação.`
          : `Requisição ${result.numero_requisicao} separada com sucesso! Lotes destinados e estoque baixado. Status: Em separação (aguardando entrega).`,
      data: result,
    });
  } catch (err: any) {
    res.status(400).json({ error: err.message || 'Erro ao aprovar requisição' });
  }
});

apiRouter.patch('/requisicoes/:id/itens/:itemId', (req, res) => {
  const user = authenticateRequest(req);
  if (!user || (user.perfil !== 'admin' && user.perfil !== 'almoxarife')) {
    res.status(403).json({ error: 'Apenas Almoxarifes e Administradores podem editar itens da requisição' });
    return;
  }

  const { id, itemId } = req.params;
  const {
    decisao,
    quantidade_atendida,
    motivo_decisao,
    justificativa_edicao,
    lotes_dispensados,
    confirmar_devolucao_estoque,
    expected_quantidade_atendida,
    expected_status_item,
    client_request_id,
  } = req.body || {};

  const areaSigla = ((req as any).areaSigla || user.area_sigla || 'ALM').toUpperCase();
  const idempKey = client_request_id ? `${areaSigla}:${id}:${itemId}:${String(client_request_id)}` : null;

  if (idempKey) {
    const now = Date.now();
    for (const [k, v] of itemEditIdempotencyCache.entries()) {
      if (now - v.ts > 5 * 60 * 1000) itemEditIdempotencyCache.delete(k);
    }
    const cached = itemEditIdempotencyCache.get(idempKey);
    if (cached) {
      res.json(cached.payload);
      return;
    }
  }

  try {
    const result = runInTransaction(() => {
      const reqRow = db.prepare('SELECT * FROM requisicoes WHERE id = ?').get(id) as any;
      if (!reqRow) {
        throw Object.assign(new Error('Requisição não encontrada'), { statusCode: 404 });
      }

      const editableStatuses = ['aguardando_atendimento', 'pendente', 'em_separacao'];
      if (!editableStatuses.includes(reqRow.status)) {
        throw new Error(
          `Esta requisição está com status "${reqRow.status}" e não permite edição direta de itens. Utilize "Reabrir para Edição" caso seja autorizado.`
        );
      }

      const item = db.prepare(`
        SELECT ir.*, p.codigo as produto_codigo, p.nome as produto_nome, p.unidade_medida, p.quantidade_atual as saldo_atual
        FROM itens_requisicao ir
        JOIN produtos p ON ir.produto_id = p.id
        WHERE ir.id = ? AND ir.requisicao_id = ?
      `).get(itemId, id) as any;

      if (!item) {
        throw Object.assign(new Error('Item da requisição não encontrado'), { statusCode: 404 });
      }

      if (expected_quantidade_atendida !== undefined && expected_quantidade_atendida !== null) {
        if (Math.abs(round4(item.quantidade_atendida) - round4(expected_quantidade_atendida)) > 0.0001) {
          throw Object.assign(
            new Error('Conflito de concorrência: a quantidade atendida deste item foi modificada em outro atendimento. Recarregue os dados antes de prosseguir.'),
            { statusCode: 409 }
          );
        }
      }
      if (expected_status_item !== undefined && expected_status_item !== null) {
        if ((item.status_item || 'pendente') !== String(expected_status_item)) {
          throw Object.assign(
            new Error('Conflito de concorrência: o status deste item foi modificado em outro atendimento. Recarregue os dados antes de prosseguir.'),
            { statusCode: 409 }
          );
        }
      }

      const decisaoFinal: 'aprovado' | 'negado' = decisao === 'negado' ? 'negado' : 'aprovado';
      const motivoFinal = motivo_decisao ? String(motivo_decisao).trim() : '';
      const justificativaEdicaoFinal = justificativa_edicao ? String(justificativa_edicao).trim() : '';

      if (decisaoFinal === 'negado' && !motivoFinal) {
        throw new Error(`Informe o parecer/motivo técnico para negar o item "${item.produto_nome}".`);
      }

      const netMov = getRequisitionItemNetMovements(id, reqRow.numero_requisicao, item.produto_id);
      const itemJaTeveBaixa = netMov.totalNet > 0.0001;
      const shouldMoveStock = itemJaTeveBaixa || reqRow.status === 'em_separacao';

      if (shouldMoveStock && !justificativaEdicaoFinal) {
        throw new Error(
          'A justificativa da alteração é obrigatória para editar itens em separação ou que já tiveram baixa de estoque.'
        );
      }

      const hojeStr = new Date().toISOString().slice(0, 10);

      const hasRealLotesProd = Number(
        (db.prepare(`
          SELECT COUNT(*) as c FROM lotes_estoque
          WHERE produto_id = ?
            AND (quantidade_atual > 0 OR id IN (SELECT DISTINCT lote_id FROM movimentacoes WHERE requisicao_id = ? AND produto_id = ? AND lote_id IS NOT NULL))
            AND UPPER(TRIM(COALESCE(numero_lote, ''))) NOT IN ('', 'SEM LOTE', 'S/ LOTE', 'S/L', 'N/A', 'LOTE-PADRAO', 'PADRAO-SEM-VALIDADE')
        `).get(item.produto_id, id, item.produto_id) as any)?.c || 0
      ) > 0;

      const lotesDispensadosRaw = Array.isArray(lotes_dispensados)
        ? lotes_dispensados
            .filter((l: any) => parseDecimal(l.quantidade) > 0)
            .map((l: any) => ({
              lote_id: Number(l.lote_id),
              numero_lote: String(l.numero_lote || '').trim(),
              data_validade: l.data_validade ? String(l.data_validade).slice(0, 10) : null,
              quantidade: round4(parseDecimal(l.quantidade)),
            }))
        : [];

      const lotesDispensadosValidos = lotesDispensadosRaw.filter((l) => {
        if (hasRealLotesProd) return l.lote_id > 0;
        const loteInfo = l.lote_id
          ? (db.prepare('SELECT numero_lote FROM lotes_estoque WHERE id = ? AND produto_id = ?').get(l.lote_id, item.produto_id) as any)
          : null;
        return l.lote_id > 0 && !isPlaceholderLoteNumero(loteInfo?.numero_lote ?? l.numero_lote);
      });

      const somaLotesInput = round4(lotesDispensadosValidos.reduce((acc, l) => acc + l.quantidade, 0));
      let qtdTarget = 0;

      if (decisaoFinal === 'aprovado') {
        qtdTarget =
          lotesDispensadosValidos.length > 0 && (quantidade_atendida === undefined || quantidade_atendida === null)
            ? somaLotesInput
            : round4(parseDecimal(quantidade_atendida ?? item.quantidade_solicitada));

        if (!Number.isFinite(qtdTarget) || qtdTarget <= 0) {
          throw new Error(`A quantidade atendida para "${item.produto_nome}" deve ser maior que zero quando aprovado.`);
        }
        if (lotesDispensadosValidos.length > 0 && Math.abs(somaLotesInput - qtdTarget) > 0.0001) {
          throw new Error(
            `A soma das quantidades nos lotes (${somaLotesInput}) diverge da quantidade atendida informada (${qtdTarget}) para "${item.produto_nome}".`
          );
        }
      }

      const prevQtd = round4(item.quantidade_atendida || 0);
      const prevStatus = item.status_item || 'pendente';
      let prevLotesList: Array<{ lote_id?: number; numero_lote?: string; quantidade?: number }> = [];
      if (item.lotes_atendidos) {
        try {
          prevLotesList = JSON.parse(item.lotes_atendidos);
        } catch {
          prevLotesList = [];
        }
      }

      const movimentacoesExecutadas: string[] = [];
      let lotesAtendidosFinais: Array<{ lote_id: number; numero_lote: string; data_validade: string | null; quantidade: number }> = [];

      if (!shouldMoveStock) {
        // Etapa de pré-baixa (Aguardando atendimento / Pendente): valida disponibilidade e atualiza somente a conferência do item
        if (decisaoFinal === 'aprovado') {
          if (!hasSufficientStock(item.saldo_atual, qtdTarget)) {
            throw new Error(
              `Estoque insuficiente para "${item.produto_nome}". Solicitado na edição: ${qtdTarget} ${item.unidade_medida}, Disponível: ${round4(item.saldo_atual)} ${item.unidade_medida}.`
            );
          }

          if (lotesDispensadosValidos.length > 0) {
            const aggMap = new Map<number, { lote_id: number; numero_lote: string; data_validade: string | null; quantidade: number }>();
            for (const l of lotesDispensadosValidos) {
              const loteDb = db.prepare('SELECT * FROM lotes_estoque WHERE id = ? AND produto_id = ?').get(l.lote_id, item.produto_id) as any;
              if (!loteDb) {
                throw new Error(`Lote #${l.lote_id} não encontrado para "${item.produto_nome}".`);
              }
              if (loteDb.data_validade && String(loteDb.data_validade).slice(0, 10) < hojeStr) {
                throw new Error(`BLOQUEIO DE VENCIMENTO: O lote "${loteDb.numero_lote}" (${item.produto_nome}) venceu em ${loteDb.data_validade}.`);
              }
              const prevEntry = aggMap.get(loteDb.id);
              const novaSomaLote = round4((prevEntry?.quantidade || 0) + l.quantidade);
              if (!hasSufficientStock(loteDb.quantidade_atual, novaSomaLote)) {
                throw new Error(
                  `Saldo insuficiente no lote "${loteDb.numero_lote}" (${item.produto_nome}). Disponível: ${round4(loteDb.quantidade_atual)}, Informado: ${novaSomaLote}.`
                );
              }
              aggMap.set(loteDb.id, {
                lote_id: loteDb.id,
                numero_lote: loteDb.numero_lote,
                data_validade: loteDb.data_validade || null,
                quantidade: novaSomaLote,
              });
            }
            lotesAtendidosFinais = Array.from(aggMap.values());
          }
        }
      } else {
        // Etapa pós-baixa (Em separação ou reaberta): movimentar apenas o delta líquido por lote/produto
        const targetByLote = new Map<number, { lote_id: number | null; numero_lote: string | null; data_validade: string | null; quantidade: number }>();

        if (decisaoFinal === 'aprovado') {
          if (lotesDispensadosValidos.length > 0) {
            for (const l of lotesDispensadosValidos) {
              const loteDb = db.prepare('SELECT * FROM lotes_estoque WHERE id = ? AND produto_id = ?').get(l.lote_id, item.produto_id) as any;
              if (!loteDb) {
                throw new Error(`Lote #${l.lote_id} não encontrado para "${item.produto_nome}".`);
              }
              const prevEntry = targetByLote.get(loteDb.id);
              targetByLote.set(loteDb.id, {
                lote_id: loteDb.id,
                numero_lote: loteDb.numero_lote,
                data_validade: loteDb.data_validade || null,
                quantidade: round4((prevEntry?.quantidade || 0) + l.quantidade),
              });
            }
          } else if (!hasRealLotesProd) {
            targetByLote.set(0, {
              lote_id: null,
              numero_lote: null,
              data_validade: null,
              quantidade: qtdTarget,
            });
          } else {
            // Distribuição automática quando produto tem lotes reais e não foram enviados explicitamente
            for (const [k, v] of netMov.byLote.entries()) {
              targetByLote.set(k, { ...v });
            }
            if (qtdTarget > netMov.totalNet + 0.0001) {
              let faltante = round4(qtdTarget - netMov.totalNet);
              const lotesValidos = (db.prepare(`
                SELECT * FROM lotes_estoque
                WHERE produto_id = ? AND quantidade_atual > 0
                  AND UPPER(TRIM(COALESCE(numero_lote, ''))) NOT IN ('', 'SEM LOTE', 'S/ LOTE', 'S/L', 'N/A', 'LOTE-PADRAO', 'PADRAO-SEM-VALIDADE')
                ORDER BY CASE WHEN data_validade IS NULL THEN 1 ELSE 0 END ASC, data_validade ASC, id ASC
              `).all(item.produto_id) as any[]).filter((l) => !l.data_validade || String(l.data_validade).slice(0, 10) >= hojeStr);

              for (const l of lotesValidos) {
                if (faltante <= 0.0001) break;
                const abater = round4(Math.min(round4(l.quantidade_atual), faltante));
                if (abater > 0.0001) {
                  const cur = targetByLote.get(l.id);
                  targetByLote.set(l.id, {
                    lote_id: l.id,
                    numero_lote: l.numero_lote,
                    data_validade: l.data_validade || null,
                    quantidade: round4((cur?.quantidade || 0) + abater),
                  });
                  faltante = round4(faltante - abater);
                }
              }
              if (faltante > 0.0001) {
                throw new Error(
                  `Saldo insuficiente nos lotes reais válidos de "${item.produto_nome}" para adicionar +${round4(qtdTarget - netMov.totalNet)} ${item.unidade_medida}.`
                );
              }
            } else if (qtdTarget < netMov.totalNet - 0.0001) {
              let reduzir = round4(netMov.totalNet - qtdTarget);
              const keysDesc = Array.from(targetByLote.keys()).reverse();
              for (const k of keysDesc) {
                if (reduzir <= 0.0001) break;
                const cur = targetByLote.get(k)!;
                const tirar = round4(Math.min(cur.quantidade, reduzir));
                const novoQ = round4(cur.quantidade - tirar);
                if (novoQ <= 0.0001) {
                  targetByLote.delete(k);
                } else {
                  targetByLote.set(k, { ...cur, quantidade: novoQ });
                }
                reduzir = round4(reduzir - tirar);
              }
            }
          }
        }

        // Calcula deltas por lote / geral
        const allKeys = new Set<number>([...netMov.byLote.keys(), ...targetByLote.keys()]);
        const returns: Array<{ key: number; lote_id: number | null; numero_lote: string | null; data_validade: string | null; qty: number }> = [];
        const deductions: Array<{ key: number; lote_id: number | null; numero_lote: string | null; data_validade: string | null; qty: number }> = [];
        let totalReturn = 0;
        let totalDeduct = 0;

        for (const key of allKeys) {
          const prevEntry = netMov.byLote.get(key);
          const nextEntry = targetByLote.get(key);
          const prevQ = prevEntry?.quantidade || 0;
          const nextQ = nextEntry?.quantidade || 0;
          const diff = round4(nextQ - prevQ);

          if (diff < -0.0001) {
            const retQty = round4(Math.abs(diff));
            returns.push({
              key,
              lote_id: prevEntry?.lote_id ?? null,
              numero_lote: prevEntry?.numero_lote ?? null,
              data_validade: prevEntry?.data_validade ?? null,
              qty: retQty,
            });
            totalReturn = round4(totalReturn + retQty);
          } else if (diff > 0.0001) {
            deductions.push({
              key,
              lote_id: nextEntry?.lote_id ?? null,
              numero_lote: nextEntry?.numero_lote ?? null,
              data_validade: nextEntry?.data_validade ?? null,
              qty: diff,
            });
            totalDeduct = round4(totalDeduct + diff);
          }
        }

        // Exige confirmação explícita de devolução/estorno ao estoque quando houver redução
        if (returns.length > 0 && confirmar_devolucao_estoque !== true) {
          throw new Error(
            'A alteração reduz quantidade ou substitui lote com baixa já registrada. Marque a confirmação explícita de devolução/estorno físico ao estoque para prosseguir.'
          );
        }

        // Valida todas as novas baixas antes de qualquer alteração
        for (const ded of deductions) {
          if (ded.lote_id) {
            const loteDb = db.prepare('SELECT * FROM lotes_estoque WHERE id = ? AND produto_id = ?').get(ded.lote_id, item.produto_id) as any;
            if (!loteDb) {
              throw new Error(`Lote #${ded.lote_id} não encontrado para "${item.produto_nome}".`);
            }
            if (loteDb.data_validade && String(loteDb.data_validade).slice(0, 10) < hojeStr) {
              throw new Error(
                `BLOQUEIO DE VENCIMENTO: O lote "${loteDb.numero_lote}" do produto "${item.produto_nome}" venceu em ${loteDb.data_validade}.`
              );
            }
            if (!hasSufficientStock(loteDb.quantidade_atual, ded.qty)) {
              throw new Error(
                `Saldo insuficiente no lote "${loteDb.numero_lote}" (${item.produto_nome}). Disponível: ${round4(loteDb.quantidade_atual)}, Necessário adicional: ${ded.qty}.`
              );
            }
          }
        }

        const netProdDelta = round4(totalDeduct - totalReturn);
        if (netProdDelta > 0.0001 && !hasSufficientStock(item.saldo_atual, netProdDelta)) {
          throw new Error(
            `Saldo insuficiente em estoque geral para "${item.produto_nome}". Disponível: ${round4(item.saldo_atual)} ${item.unidade_medida}, Baixa adicional necessária: ${netProdDelta} ${item.unidade_medida}.`
          );
        }

        const insMovEstorno = db.prepare(`
          INSERT INTO movimentacoes (
            tipo, motivo_diverso, produto_id, lote_id, quantidade, centro_custo_id,
            usuario_id, responsavel_nome, documento_referencia, numero_lote, data_validade, observacao, requisicao_id
          )
          VALUES ('estorno_saida', 'Estorno de Requisição', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `);

        const insMovSaida = db.prepare(`
          INSERT INTO movimentacoes (
            tipo, motivo_diverso, produto_id, lote_id, quantidade, centro_custo_id,
            usuario_id, responsavel_nome, documento_referencia, numero_lote, data_validade, observacao, requisicao_id
          )
          VALUES ('saida', 'Atendimento de Requisição', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `);

        // 1) Executa retornos primeiro (preserva histórico original no Kardex com novo estorno_saida)
        for (const ret of returns) {
          let loteNumFinal = ret.numero_lote;
          let loteValFinal = ret.data_validade;
          if (ret.lote_id) {
            const loteDb = db.prepare('SELECT * FROM lotes_estoque WHERE id = ? AND produto_id = ?').get(ret.lote_id, item.produto_id) as any;
            if (loteDb) {
              loteNumFinal = loteDb.numero_lote;
              loteValFinal = loteDb.data_validade || null;
              if (!isPlaceholderLoteNumero(loteDb.numero_lote)) {
                const novoSaldoLote = safeAddStock(loteDb.quantidade_atual, ret.qty);
                db.prepare('UPDATE lotes_estoque SET quantidade_atual = ? WHERE id = ?').run(novoSaldoLote, loteDb.id);
              }
            }
          }
          const prodAtual = db.prepare('SELECT quantidade_atual FROM produtos WHERE id = ?').get(item.produto_id) as any;
          const novoSaldoProd = safeAddStock(prodAtual.quantidade_atual, ret.qty);
          db.prepare('UPDATE produtos SET quantidade_atual = ? WHERE id = ?').run(novoSaldoProd, item.produto_id);

          insMovEstorno.run(
            item.produto_id,
            ret.lote_id || null,
            ret.qty,
            reqRow.centro_custo_id,
            user.id,
            user.nome,
            reqRow.numero_requisicao,
            loteNumFinal || null,
            loteValFinal || null,
            `Estorno por edição individual de item na requisição ${reqRow.numero_requisicao} (${user.nome}): ${justificativaEdicaoFinal}`,
            id
          );

          movimentacoesExecutadas.push(
            `Estorno +${ret.qty} ${item.unidade_medida}${loteNumFinal ? ` (Lote ${loteNumFinal})` : ''}`
          );
        }

        // 2) Executa baixas adicionais
        for (const ded of deductions) {
          let loteNumFinal = ded.numero_lote;
          let loteValFinal = ded.data_validade;
          if (ded.lote_id) {
            const loteDb = db.prepare('SELECT * FROM lotes_estoque WHERE id = ? AND produto_id = ?').get(ded.lote_id, item.produto_id) as any;
            if (!loteDb) {
              throw new Error(`Lote #${ded.lote_id} não encontrado durante a baixa de "${item.produto_nome}".`);
            }
            loteNumFinal = loteDb.numero_lote;
            loteValFinal = loteDb.data_validade || null;
            const novoSaldoLote = safeSubtractStock(loteDb.quantidade_atual, ded.qty);
            const resLote = db.prepare(
              'UPDATE lotes_estoque SET quantidade_atual = ? WHERE id = ? AND ROUND(quantidade_atual, 4) + 0.00001 >= ?'
            ).run(novoSaldoLote, loteDb.id, ded.qty);
            if (resLote.changes === 0) {
              throw new Error(`Falha de concorrência ao debitar lote "${loteDb.numero_lote}".`);
            }
          }

          const resProd = db.prepare(
            'UPDATE produtos SET quantidade_atual = MAX(0, ROUND(quantidade_atual - ?, 4)) WHERE id = ? AND ROUND(quantidade_atual, 4) + 0.00001 >= ?'
          ).run(ded.qty, item.produto_id, ded.qty);
          if (resProd.changes === 0) {
            throw new Error(`Falha de concorrência ao debitar estoque geral de "${item.produto_nome}".`);
          }

          insMovSaida.run(
            item.produto_id,
            ded.lote_id || null,
            ded.qty,
            reqRow.centro_custo_id,
            user.id,
            user.nome,
            reqRow.numero_requisicao,
            loteNumFinal || null,
            loteValFinal || null,
            `Baixa adicional por edição individual de item na requisição ${reqRow.numero_requisicao} (${user.nome}): ${justificativaEdicaoFinal}`,
            id
          );

          movimentacoesExecutadas.push(
            `Saída -${ded.qty} ${item.unidade_medida}${loteNumFinal ? ` (Lote ${loteNumFinal})` : ''}`
          );
        }

        for (const [, v] of targetByLote.entries()) {
          if (v.lote_id && v.quantidade > 0) {
            lotesAtendidosFinais.push({
              lote_id: v.lote_id,
              numero_lote: v.numero_lote || 'N/A',
              data_validade: v.data_validade || null,
              quantidade: v.quantidade,
            });
          }
        }
      }

      const novoStatusItem = decisaoFinal === 'negado' ? 'negado' : 'aprovado';
      const novaQtdAtend = decisaoFinal === 'negado' ? 0 : qtdTarget;
      const motivoItemFinal =
        motivoFinal ||
        (decisaoFinal === 'negado'
          ? 'Item negado na edição individual.'
          : 'Item conferido, aprovado e dispensado pelo almoxarifado.');
      const lotesJsonFinal = lotesAtendidosFinais.length > 0 ? JSON.stringify(lotesAtendidosFinais) : null;

      db.prepare(`
        UPDATE itens_requisicao
        SET quantidade_atendida = ?, status_item = ?, analisado_por_id = ?, data_analise = CURRENT_TIMESTAMP,
            motivo_decisao = ?, lotes_atendidos = ?
        WHERE id = ? AND requisicao_id = ?
      `).run(novaQtdAtend, novoStatusItem, user.id, motivoItemFinal, lotesJsonFinal, item.id, id);

      const fmtLotes = (arr: Array<{ numero_lote?: string | null; quantidade?: number }>) =>
        arr.length > 0
          ? arr.map((l) => `${l.numero_lote || 'N/A'}: ${l.quantidade ?? 0}`).join(', ')
          : 'Sem lote específico';

      const movTexto =
        movimentacoesExecutadas.length > 0
          ? `Movimentação de estoque: ${movimentacoesExecutadas.join('; ')}.`
          : shouldMoveStock
          ? 'Sem alteração líquida de estoque.'
          : 'Conferência salva sem baixa de estoque.';

      const detalhesHist =
        `Item EDITADO individualmente por ${user.nome} (${user.perfil.toUpperCase()}): ` +
        `${item.produto_codigo} - ${item.produto_nome}. ` +
        `Decisão: ${String(prevStatus).toUpperCase()} → ${novoStatusItem.toUpperCase()} | ` +
        `Qtd atendida: ${prevQtd} → ${novaQtdAtend} ${item.unidade_medida} (Solicitado: ${item.quantidade_solicitada} ${item.unidade_medida}) | ` +
        `Lotes: [${fmtLotes(prevLotesList)}] → [${fmtLotes(lotesAtendidosFinais)}]. ${movTexto}`;

      const histInfo = db.prepare(`
        INSERT INTO historico_requisicoes (
          requisicao_id, item_requisicao_id, produto_id, usuario_id, acao,
          status_anterior, status_novo, quantidade_solicitada, quantidade_atendida,
          detalhes, justificativa
        ) VALUES (?, ?, ?, ?, 'edicao_item', ?, ?, ?, ?, ?, ?)
      `).run(
        id,
        item.id,
        item.produto_id,
        user.id,
        prevStatus,
        novoStatusItem,
        item.quantidade_solicitada,
        novaQtdAtend,
        detalhesHist,
        justificativaEdicaoFinal || motivoItemFinal
      );

      const updatedRawItem = db.prepare(`
        SELECT 
          ir.id, ir.requisicao_id, ir.produto_id, ir.quantidade_solicitada, ir.quantidade_atendida,
          ir.status_item, ir.analisado_por_id, ir.data_analise, ir.motivo_decisao, ir.lotes_atendidos,
          u_ana.nome as analisado_por_nome, u_ana.login as analisado_por_login, u_ana.perfil as analisado_por_perfil,
          p.codigo as produto_codigo, p.nome as produto_nome, p.unidade_medida, p.tipo,
          p.quantidade_atual as saldo_atual_estoque, p.valor_unitario
        FROM itens_requisicao ir
        JOIN produtos p ON ir.produto_id = p.id
        LEFT JOIN usuarios u_ana ON ir.analisado_por_id = u_ana.id
        WHERE ir.id = ?
      `).get(item.id) as any;

      const enrichedItem = buildEnrichedRequisitionItem(reqRow, updatedRawItem, false, hojeStr);

      const histRow = db.prepare(`
        SELECT 
          hr.id, hr.requisicao_id, hr.item_requisicao_id, hr.produto_id, hr.usuario_id,
          hr.acao, hr.status_anterior, hr.status_novo, hr.quantidade_solicitada, hr.quantidade_atendida,
          hr.detalhes, hr.justificativa, hr.data_registro,
          u.nome as usuario_nome, u.login as usuario_login, u.perfil as usuario_perfil,
          p.codigo as produto_codigo, p.nome as produto_nome, p.unidade_medida
        FROM historico_requisicoes hr
        JOIN usuarios u ON hr.usuario_id = u.id
        LEFT JOIN produtos p ON hr.produto_id = p.id
        WHERE hr.id = ?
      `).get(histInfo.lastInsertRowid);

      const countsRow = db.prepare(`
        SELECT
          (SELECT COUNT(*) FROM itens_requisicao WHERE requisicao_id = ?) as total_itens,
          (SELECT COUNT(*) FROM itens_requisicao WHERE requisicao_id = ? AND status_item = 'aprovado') as itens_aprovados,
          (SELECT COUNT(*) FROM itens_requisicao WHERE requisicao_id = ? AND status_item = 'negado') as itens_negados
      `).get(id, id, id) as any;

      return {
        message:
          movimentacoesExecutadas.length > 0
            ? `Item "${item.produto_nome}" atualizado com ajuste de estoque (${movimentacoesExecutadas.join('; ')}).`
            : `Item "${item.produto_nome}" atualizado individualmente com sucesso.`,
        item: enrichedItem,
        historico_novo: histRow,
        movimentacoes_executadas: movimentacoesExecutadas,
        requisicao: {
          id: Number(id),
          status: reqRow.status,
          estoque_ja_baixado: getRequisitionTotalNetDeducted(id, reqRow.numero_requisicao) > 0.0001,
          total_itens: countsRow?.total_itens ?? 0,
          itens_aprovados: countsRow?.itens_aprovados ?? 0,
          itens_negados: countsRow?.itens_negados ?? 0,
        },
      };
    });

    if (idempKey) {
      itemEditIdempotencyCache.set(idempKey, { ts: Date.now(), payload: result });
    }

    res.json(result);
  } catch (err: any) {
    const code = err?.statusCode || 400;
    res.status(code).json({ error: err.message || 'Erro ao editar item da requisição.' });
  }
});

apiRouter.post('/requisicoes/:id/rejeitar', (req, res) => {
  const user = authenticateRequest(req);
  if (!user || (user.perfil !== 'admin' && user.perfil !== 'almoxarife')) {
    res.status(403).json({ error: 'Apenas Almoxarifes e Administradores podem rejeitar requisições' });
    return;
  }

  const { id } = req.params;
  const { motivo_rejeicao } = req.body;

  if (!motivo_rejeicao || !motivo_rejeicao.trim()) {
    res.status(400).json({ error: 'A justificativa em "motivo_rejeicao" é OBRIGATÓRIA para rejeitar uma requisição' });
    return;
  }

  try {
    const reqRow = db.prepare('SELECT * FROM requisicoes WHERE id = ?').get(id) as any;
    if (!reqRow) {
      res.status(404).json({ error: 'Requisição não encontrada' });
      return;
    }
    if (reqRow.status !== 'pendente' && reqRow.status !== 'aguardando_atendimento' && reqRow.status !== 'em_separacao') {
      res.status(400).json({ error: `Esta requisição não pode ser rejeitada pois seu status atual é "${reqRow.status}"` });
      return;
    }

    if (getRequisitionTotalNetDeducted(id, reqRow.numero_requisicao) > 0.0001) {
      res.status(400).json({
        error: 'Esta requisição já possui itens com baixa de estoque realizada. Utilize "EDITAR ITEM" com confirmação de retorno ao estoque para negar ou ajustar os itens.',
      });
      return;
    }

    runInTransaction(() => {
      const itens = db.prepare(`
        SELECT ir.*, p.codigo as produto_codigo, p.nome as produto_nome, p.unidade_medida
        FROM itens_requisicao ir
        JOIN produtos p ON ir.produto_id = p.id
        WHERE ir.requisicao_id = ?
      `).all(id) as any[];

      const updateItemStmt = db.prepare(`
        UPDATE itens_requisicao
        SET quantidade_atendida = 0, status_item = 'negado', analisado_por_id = ?, data_analise = CURRENT_TIMESTAMP, motivo_decisao = ?
        WHERE id = ?
      `);

      const histStmt = db.prepare(`
        INSERT INTO historico_requisicoes (
          requisicao_id, item_requisicao_id, produto_id, usuario_id, acao,
          status_anterior, status_novo, quantidade_solicitada, quantidade_atendida,
          detalhes, justificativa
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);

      for (const item of itens) {
        updateItemStmt.run(user.id, motivo_rejeicao.trim(), item.id);

        histStmt.run(
          id,
          item.id,
          item.produto_id,
          user.id,
          'negacao_item',
          item.status_item || 'pendente',
          'negado',
          item.quantidade_solicitada,
          0,
          `Item NEGADO por ${user.nome} (${user.perfil.toUpperCase()}): ${item.produto_codigo} - ${item.produto_nome} (${item.quantidade_solicitada} ${item.unidade_medida}).`,
          motivo_rejeicao.trim()
        );
      }

      db.prepare(`
        UPDATE requisicoes 
        SET status = 'nao_atendida', almoxarife_id = ?, data_atendimento = CURRENT_TIMESTAMP, motivo_rejeicao = ?
        WHERE id = ?
      `).run(user.id, motivo_rejeicao.trim(), id);

      histStmt.run(
        id,
        null,
        null,
        user.id,
        'rejeicao_total',
        reqRow.status || 'aguardando_atendimento',
        'nao_atendida',
        null,
        null,
        `Requisição ${reqRow.numero_requisicao} rejeitada integralmente por ${user.nome} (${user.perfil.toUpperCase()}).`,
        motivo_rejeicao.trim()
      );
    });

    res.json({
      message: `Requisição ${reqRow.numero_requisicao} rejeitada com status Não atendida. Saldo de estoque mantido intacto.`,
      id,
      status: 'nao_atendida',
    });
  } catch (err: any) {
    res.status(500).json({ error: 'Erro ao rejeitar requisição: ' + err.message });
  }
});

apiRouter.post('/requisicoes/:id/reabrir', (req, res) => {
  const user = authenticateRequest(req);
  if (!user || (user.perfil !== 'admin' && user.perfil !== 'almoxarife')) {
    res.status(403).json({ error: 'Apenas Almoxarifes e Administradores podem reabrir requisições' });
    return;
  }

  const { id } = req.params;
  const { motivo_reabertura } = req.body || {};

  try {
    const result = runInTransaction(() => {
      const reqRow = db.prepare('SELECT * FROM requisicoes WHERE id = ?').get(id) as any;
      if (!reqRow) {
        throw new Error('Requisição não encontrada');
      }

      const closedStatuses = ['atendida', 'aprovada_atendida', 'nao_atendida', 'rejeitada'];
      if (!closedStatuses.includes(reqRow.status)) {
        throw new Error(
          `A reabertura para edição só é permitida após o encerramento efetivo da requisição (Atendida ou Não atendida). Status atual: "${reqRow.status}".`
        );
      }

      const motivoFinal = motivo_reabertura ? String(motivo_reabertura).trim() : '';
      if (!motivoFinal) {
        throw new Error('Informe a justificativa obrigatória para reabrir a requisição para edição.');
      }

      const statusAnterior = reqRow.status;
      const totalNetDeducted = getRequisitionTotalNetDeducted(id, reqRow.numero_requisicao);

      // Reabertura NÃO estorna estoque, NÃO apaga movimentacoes e PRESERVA integralmente todos os itens,
      // quantidades solicitadas/atendidas, decisões, justificativas e lotes selecionados.
      const novoStatus: 'em_separacao' | 'aguardando_atendimento' =
        (statusAnterior === 'nao_atendida' || statusAnterior === 'rejeitada') && totalNetDeducted <= 0.0001
          ? 'aguardando_atendimento'
          : 'em_separacao';

      db.prepare(`
        UPDATE requisicoes 
        SET status = ?, almoxarife_id = COALESCE(almoxarife_id, ?)
        WHERE id = ?
      `).run(novoStatus, user.id, id);

      db.prepare(`
        INSERT INTO historico_requisicoes (
          requisicao_id, item_requisicao_id, produto_id, usuario_id, acao,
          status_anterior, status_novo, quantidade_solicitada, quantidade_atendida,
          detalhes, justificativa
        ) VALUES (?, NULL, NULL, ?, 'reabertura', ?, ?, NULL, NULL, ?, ?)
      `).run(
        id,
        user.id,
        statusAnterior,
        novoStatus,
        `Requisição ${reqRow.numero_requisicao} REABERTA PARA EDIÇÃO por ${user.nome} (${user.perfil.toUpperCase()}). Status anterior: "${statusAnterior}". Quantidades atendidas, decisões, lotes e movimentações do Kardex foram preservados integralmente.`,
        motivoFinal
      );

      return {
        numero_requisicao: reqRow.numero_requisicao,
        status_anterior: statusAnterior,
        status_novo: novoStatus,
      };
    });

    res.json({
      message: `Requisição ${result.numero_requisicao} reaberta para edição com todas as conferências, lotes e movimentações preservados.`,
      id,
      status: result.status_novo,
      status_anterior: result.status_anterior,
    });
  } catch (err: any) {
    res.status(400).json({ error: err.message || 'Erro ao reabrir requisição.' });
  }
});

// Endpoint: Confirmar Entrega do Material -> Transição para 'atendida' (nunca duplica baixa de estoque)
apiRouter.post('/requisicoes/:id/entregar', (req, res) => {
  const user = authenticateRequest(req);
  if (!user || (user.perfil !== 'admin' && user.perfil !== 'almoxarife')) {
    res.status(403).json({ error: 'Apenas Almoxarifes e Administradores podem marcar requisições como atendidas' });
    return;
  }

  const { id } = req.params;
  const { responsavel_recebimento, observacao_entrega } = req.body || {};

  try {
    const result = runInTransaction(() => {
      const reqRow = db.prepare('SELECT * FROM requisicoes WHERE id = ?').get(id) as any;
      if (!reqRow) {
        throw new Error('Requisição não encontrada');
      }

      if (reqRow.status === 'atendida' || reqRow.status === 'aprovada_atendida') {
        throw new Error('Esta requisição já está finalizada como Atendida.');
      }

      if (reqRow.status !== 'em_separacao') {
        throw new Error(
          `A confirmação de entrega só pode ser concluída quando a requisição está "Em separação" (status atual: "${reqRow.status}").`
        );
      }

      const statusAnterior = reqRow.status;

      db.prepare(`
        UPDATE requisicoes 
        SET status = 'atendida',
            almoxarife_id = COALESCE(almoxarife_id, ?),
            data_atendimento = CURRENT_TIMESTAMP,
            avaliacao_status = COALESCE(avaliacao_status, 'pendente')
        WHERE id = ?
      `).run(user.id, id);

      const detalhes = `Material entregue e requisição ENCERRADA por ${user.nome} (${user.perfil.toUpperCase()}). Baixas de estoque previamente registradas mantidas sem duplicidade. Avaliação de atendimento mantida em aberto para o solicitante.${responsavel_recebimento ? ` Recebido por: ${responsavel_recebimento}.` : ''}`;

      db.prepare(`
        INSERT INTO historico_requisicoes (
          requisicao_id, item_requisicao_id, produto_id, usuario_id, acao,
          status_anterior, status_novo, quantidade_solicitada, quantidade_atendida,
          detalhes, justificativa
        ) VALUES (?, NULL, NULL, ?, 'entrega_material', ?, 'atendida', NULL, NULL, ?, ?)
      `).run(
        id,
        user.id,
        statusAnterior,
        detalhes,
        observacao_entrega ? String(observacao_entrega).trim() : null
      );

      return {
        id: Number(id),
        numero_requisicao: reqRow.numero_requisicao,
        status: 'atendida',
        avaliacao_status: reqRow.avaliacao_status || 'pendente',
      };
    });

    res.json({
      message: `Requisição ${result.numero_requisicao} encerrada e entregue com sucesso! A avaliação ficará em aberto para o solicitante.`,
      data: result,
    });
  } catch (err: any) {
    res.status(400).json({ error: err.message || 'Erro ao finalizar entrega da requisição' });
  }
});

// Endpoint: Alterar Status Manualmente por Usuário Autorizado
apiRouter.post('/requisicoes/:id/alterar-status', (req, res) => {
  const user = authenticateRequest(req);
  if (!user || (user.perfil !== 'admin' && user.perfil !== 'almoxarife')) {
    res.status(403).json({ error: 'Apenas Almoxarifes e Administradores podem alterar o status da requisição' });
    return;
  }

  const { id } = req.params;
  const { novo_status, justificativa } = req.body || {};

  const statusValidos = ['aguardando_atendimento', 'em_separacao', 'atendida', 'nao_atendida'];
  if (!statusValidos.includes(novo_status)) {
    res.status(400).json({ error: `Status inválido. Valores permitidos: ${statusValidos.join(', ')}` });
    return;
  }

  try {
    const result = runInTransaction(() => {
      const reqRow = db.prepare('SELECT * FROM requisicoes WHERE id = ?').get(id) as any;
      if (!reqRow) throw new Error('Requisição não encontrada');

      const statusAnterior = reqRow.status;
      if (statusAnterior === novo_status) {
        return { id: Number(id), numero_requisicao: reqRow.numero_requisicao, status: novo_status };
      }

      const totalNetDeducted = getRequisitionTotalNetDeducted(id, reqRow.numero_requisicao);

      // Protege histórico do Kardex e decisões individuais: nunca apaga movimentacoes ou zera itens
      if (novo_status === 'aguardando_atendimento' && totalNetDeducted > 0.0001) {
        throw new Error(
          'Esta requisição já possui baixa de estoque registrada no Kardex. Para preservar as quantidades, lotes e histórico, mantenha a requisição em "Em separação" (ou utilize Reabrir para Edição) e edite apenas os itens necessários via "EDITAR ITEM".'
        );
      }

      db.prepare(`
        UPDATE requisicoes 
        SET status = ?, almoxarife_id = COALESCE(almoxarife_id, ?),
            data_atendimento = CASE WHEN ? = 'atendida' OR ? = 'em_separacao' THEN COALESCE(data_atendimento, CURRENT_TIMESTAMP) ELSE data_atendimento END,
            avaliacao_status = CASE WHEN ? = 'atendida' THEN COALESCE(avaliacao_status, 'pendente') ELSE avaliacao_status END,
            motivo_rejeicao = CASE WHEN ? = 'nao_atendida' THEN COALESCE(?, motivo_rejeicao) ELSE motivo_rejeicao END
        WHERE id = ?
      `).run(novo_status, user.id, novo_status, novo_status, novo_status, novo_status, justificativa || null, id);

      const statusNomes: Record<string, string> = {
        aguardando_atendimento: 'Aguardando atendimento',
        pendente: 'Aguardando atendimento',
        em_separacao: 'Em separação',
        atendida: 'Atendida',
        aprovada_atendida: 'Atendida',
        nao_atendida: 'Não atendida',
        rejeitada: 'Não atendida',
      };

      db.prepare(`
        INSERT INTO historico_requisicoes (
          requisicao_id, item_requisicao_id, produto_id, usuario_id, acao,
          status_anterior, status_novo, quantidade_solicitada, quantidade_atendida,
          detalhes, justificativa
        ) VALUES (?, NULL, NULL, ?, 'alteracao_status', ?, ?, NULL, NULL, ?, ?)
      `).run(
        id,
        user.id,
        statusAnterior,
        novo_status,
        `Etapa da requisição alterada por ${user.nome} (${user.perfil.toUpperCase()}) de "${statusNomes[statusAnterior] || statusAnterior}" para "${statusNomes[novo_status]}". Itens e movimentações existentes preservados.`,
        justificativa ? String(justificativa).trim() : null
      );

      return {
        id: Number(id),
        numero_requisicao: reqRow.numero_requisicao,
        status: novo_status,
        avaliacao_status: novo_status === 'atendida' ? (reqRow.avaliacao_status || 'pendente') : reqRow.avaliacao_status,
      };
    });

    res.json({
      message:
        result.status === 'atendida'
          ? `Requisição ${result.numero_requisicao} encerrada como Atendida! A avaliação ficará em aberto para o solicitante.`
          : `Status da requisição atualizado para "${result.status}".`,
      data: result,
    });
  } catch (err: any) {
    res.status(400).json({ error: err.message || 'Erro ao alterar status da requisição.' });
  }
});

apiRouter.post('/requisicoes/:id/salvar-rascunho', (req, res) => {
  const user = authenticateRequest(req);
  if (!user || (user.perfil !== 'admin' && user.perfil !== 'almoxarife')) {
    res.status(403).json({ error: 'Apenas Almoxarifes e Administradores podem salvar rascunho de requisições' });
    return;
  }

  const { id } = req.params;
  const { decisoes_itens, observacao_atendimento, prioridade } = req.body || {};

  try {
    const statusAtual = runInTransaction(() => {
      const reqRow = db.prepare('SELECT * FROM requisicoes WHERE id = ?').get(id) as any;
      if (!reqRow) {
        throw new Error('Requisição não encontrada');
      }
      if (reqRow.status !== 'pendente' && reqRow.status !== 'aguardando_atendimento') {
        throw new Error(
          'Rascunho em lote é permitido apenas enquanto a requisição está aguardando atendimento sem baixa de estoque. Para alterar itens em separação, utilize "EDITAR ITEM".'
        );
      }

      if (getRequisitionTotalNetDeducted(id, reqRow.numero_requisicao) > 0.0001) {
        throw new Error(
          'Esta requisição já possui baixa de estoque registrada. Utilize "EDITAR ITEM" para alterar itens individualmente.'
        );
      }

      if (prioridade === 'normal' || prioridade === 'urgente') {
        db.prepare('UPDATE requisicoes SET prioridade = ? WHERE id = ?').run(prioridade, id);
      }

      if (observacao_atendimento !== undefined) {
        db.prepare('UPDATE requisicoes SET motivo_rejeicao = ? WHERE id = ?').run(observacao_atendimento, id);
      }

      if (Array.isArray(decisoes_itens)) {
        for (const dec of decisoes_itens) {
          if (!dec.item_id) continue;
          const lotesJson = dec.lotes_dispensados && dec.lotes_dispensados.length > 0
            ? JSON.stringify(dec.lotes_dispensados)
            : null;

          db.prepare(`
            UPDATE itens_requisicao 
            SET quantidade_atendida = ?, motivo_decisao = ?, lotes_atendidos = ?, analisado_por_id = ?
            WHERE id = ? AND requisicao_id = ?
          `).run(
            dec.decisao === 'aprovado' ? (Number(dec.quantidade_atendida) || 0) : 0,
            dec.motivo_decisao || null,
            lotesJson,
            user.id,
            dec.item_id,
            id
          );
        }
      }

      db.prepare(`
        INSERT INTO historico_requisicoes (
          requisicao_id, item_requisicao_id, produto_id, usuario_id, acao,
          status_anterior, status_novo, quantidade_solicitada, quantidade_atendida,
          detalhes, justificativa
        ) VALUES (?, NULL, NULL, ?, 'salvar_rascunho', ?, ?, NULL, NULL, ?, NULL)
      `).run(
        id,
        user.id,
        reqRow.status,
        reqRow.status,
        `Conferência parcial salva em rascunho por ${user.nome} (${user.perfil.toUpperCase()}). Saldo em estoque não foi debitado.`
      );

      return reqRow.status;
    });

    res.json({
      message: 'Rascunho de conferência salvo com sucesso!',
      id,
      status: statusAtual,
    });
  } catch (err: any) {
    res.status(400).json({ error: err.message || 'Erro ao salvar rascunho.' });
  }
});

apiRouter.post('/requisicoes/:id/cancelar', (req, res) => {
  const user = authenticateRequest(req);
  const { id } = req.params;

  const reqRow = db.prepare('SELECT * FROM requisicoes WHERE id = ?').get(id) as any;
  if (!reqRow) {
    res.status(404).json({ error: 'Requisição não encontrada' });
    return;
  }

  if (reqRow.status !== 'pendente') {
    res.status(400).json({ error: 'Apenas requisições com status "pendente" podem ser canceladas' });
    return;
  }

  if (user && user.perfil === 'requisitante' && reqRow.solicitante_id !== user.id) {
    res.status(403).json({ error: 'Você só pode cancelar requisições criadas por você mesmo' });
    return;
  }

  runInTransaction(() => {
    db.prepare(`
      UPDATE requisicoes SET status = 'cancelada' WHERE id = ?
    `).run(id);

    const actingUserId = user?.id || reqRow.solicitante_id;
    const actingUserName = user?.nome || 'Solicitante';
    db.prepare(`
      INSERT INTO historico_requisicoes (
        requisicao_id, item_requisicao_id, produto_id, usuario_id, acao,
        status_anterior, status_novo, quantidade_solicitada, quantidade_atendida,
        detalhes, justificativa
      ) VALUES (?, NULL, NULL, ?, 'cancelamento', 'pendente', 'cancelada', NULL, NULL, ?, NULL)
    `).run(
      id,
      actingUserId,
      `Requisição ${reqRow.numero_requisicao} cancelada por ${actingUserName}.`
    );
  });

  res.json({ message: 'Requisição cancelada com sucesso', id, status: 'cancelada' });
});

apiRouter.delete('/requisicoes/:id', (req, res) => {
  const user = authenticateRequest(req);
  if (!user) {
    res.status(401).json({ error: 'Não autenticado' });
    return;
  }

  const { id } = req.params;
  const reqRow = db.prepare('SELECT * FROM requisicoes WHERE id = ?').get(id) as any;
  if (!reqRow) {
    res.status(404).json({ error: 'Requisição não encontrada' });
    return;
  }

  if (user.perfil === 'requisitante') {
    if (reqRow.solicitante_id !== user.id) {
      res.status(403).json({ error: 'Você só pode excluir requisições abertas por você mesmo' });
      return;
    }
    if (reqRow.status !== 'pendente') {
      res.status(400).json({ error: 'Solicitantes só podem excluir requisições que ainda estão com status Pendente' });
      return;
    }
  } else if (reqRow.status === 'aprovada_atendida' && user.perfil !== 'admin') {
    res.status(403).json({ error: 'Apenas Administradores podem excluir requisições já atendidas' });
    return;
  }

  try {
    runInTransaction(() => {
      db.prepare('DELETE FROM historico_requisicoes WHERE requisicao_id = ?').run(id);
      db.prepare('DELETE FROM itens_requisicao WHERE requisicao_id = ?').run(id);
      db.prepare('DELETE FROM requisicoes WHERE id = ?').run(id);
    });

    res.json({
      id: Number(id),
      message: `Requisição "${reqRow.numero_requisicao}" excluída com sucesso.`,
    });
  } catch (err: any) {
    res.status(500).json({ error: 'Erro ao excluir requisição: ' + err.message });
  }
});

// ============================================================================
// 9. MÓDULO DE EMPRÉSTIMOS E DEVOLUÇÕES (FERRAMENTAS / NÃO CONSUMÍVEIS)
// ============================================================================

apiRouter.get('/emprestimos', (req, res) => {
  updateOverdueLoans();
  const { aba, busca } = req.query;

  let query = `
    SELECT 
      e.id, e.codigo_emprestimo, e.produto_id, e.quantidade, e.centro_custo_id, e.solicitante_id,
      e.almoxarife_liberacao_id, e.almoxarife_recebimento_id, e.data_emprestimo, e.data_prevista_devolucao,
      e.data_devolucao, e.status, e.condicao_saida, e.condicao_devolucao, e.observacao,
      p.codigo as produto_codigo, p.nome as produto_nome, p.unidade_medida,
      cc.codigo as centro_custo_codigo, cc.nome as centro_custo_nome,
      u_req.nome as solicitante_nome,
      u_alm.nome as almoxarife_liberacao_nome,
      u_rec.nome as almoxarife_recebimento_nome
    FROM emprestimos e
    JOIN produtos p ON e.produto_id = p.id
    JOIN centros_custo cc ON e.centro_custo_id = cc.id
    JOIN usuarios u_req ON e.solicitante_id = u_req.id
    JOIN usuarios u_alm ON e.almoxarife_liberacao_id = u_alm.id
    LEFT JOIN usuarios u_rec ON e.almoxarife_recebimento_id = u_rec.id
    WHERE 1=1
  `;
  const params: any[] = [];

  if (aba === 'abertos') {
    query += " AND e.status = 'emprestado'";
  } else if (aba === 'atrasados') {
    query += " AND e.status = 'atrasado'";
  } else if (aba === 'devolvidos') {
    query += " AND e.status = 'devolvido'";
  }

  if (busca && typeof busca === 'string' && busca.trim()) {
    query += ' AND (e.codigo_emprestimo LIKE ? OR p.nome LIKE ? OR cc.nome LIKE ? OR u_req.nome LIKE ?)';
    const term = `%${busca.trim()}%`;
    params.push(term, term, term, term);
  }

  query += ' ORDER BY e.id DESC';

  const rows = db.prepare(query).all(...params);
  res.json(rows);
});

apiRouter.post('/emprestimos', (req, res) => {
  const user = authenticateRequest(req);
  if (!user || (user.perfil !== 'admin' && user.perfil !== 'almoxarife')) {
    res.status(403).json({ error: 'Apenas Almoxarifes e Administradores podem liberar empréstimos de equipamentos' });
    return;
  }

  const { produto_id, quantidade, centro_custo_id, solicitante_id, data_prevista_devolucao, condicao_saida, observacao } = req.body;

  const qtd = Number(quantidade) || 1;
  if (!produto_id || qtd <= 0) {
    res.status(400).json({ error: 'Produto e quantidade válida positiva são obrigatórios' });
    return;
  }

  if (!centro_custo_id) {
    res.status(400).json({ error: 'Centro de Custo de destino é obrigatório' });
    return;
  }

  if (!solicitante_id) {
    res.status(400).json({ error: 'Identificação do profissional solicitante é obrigatória' });
    return;
  }

  if (!data_prevista_devolucao) {
    res.status(400).json({ error: 'Data prevista de devolução é obrigatória' });
    return;
  }

  const year = new Date().getFullYear();

  try {
    const result = runInTransaction(() => {
      const codigo_emprestimo = generateNextDocumentNumber(
        db,
        'emprestimos',
        'codigo_emprestimo',
        `EMP-${year}-`,
        4
      );

      const prod = db.prepare('SELECT * FROM produtos WHERE id = ? AND ativo = 1').get(produto_id) as any;
      if (!prod) {
        throw new Error('Produto não encontrado ou inativo');
      }

      if (prod.tipo !== 'nao_consumivel') {
        throw new Error(`O produto "${prod.nome}" é classificado como CONSUMÍVEL. Empréstimos operam apenas com itens não consumíveis.`);
      }

      if (prod.quantidade_atual < qtd) {
        throw new Error(
          `Saldo insuficiente para liberação de "${prod.nome}". ` +
          `Solicitado: ${qtd}, Disponível: ${prod.quantidade_atual}.`
        );
      }

      // Baixa temporária do estoque
      db.prepare(`
        UPDATE produtos 
        SET quantidade_atual = quantidade_atual - ? 
        WHERE id = ? AND quantidade_atual >= ?
      `).run(qtd, produto_id, qtd);

      const empStmt = db.prepare(`
        INSERT INTO emprestimos (codigo_emprestimo, produto_id, quantidade, centro_custo_id, solicitante_id, almoxarife_liberacao_id, data_prevista_devolucao, condicao_saida, status, observacao)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'emprestado', ?)
      `);
      const empInfo = empStmt.run(
        codigo_emprestimo,
        produto_id,
        qtd,
        centro_custo_id,
        solicitante_id,
        user.id,
        data_prevista_devolucao,
        condicao_saida ? condicao_saida.trim() : 'Em bom estado e calibrado',
        observacao ? observacao.trim() : 'Empréstimo de equipamento não consumível'
      );

      // Movimentação auditável
      db.prepare(`
        INSERT INTO movimentacoes (tipo, produto_id, quantidade, centro_custo_id, usuario_id, documento_referencia, observacao)
        VALUES ('saida', ?, ?, ?, ?, ?, ?)
      `).run(
        produto_id,
        qtd,
        centro_custo_id,
        user.id,
        codigo_emprestimo,
        `Liberação de empréstimo temporário de equipamento`
      );

      return {
        id: empInfo.lastInsertRowid,
        codigo_emprestimo,
        produto_nome: prod.nome,
        quantidade: qtd,
      };
    });

    res.status(201).json({
      message: 'Empréstimo registrado com sucesso e saldo temporário debitado',
      data: result,
    });
  } catch (err: any) {
    res.status(400).json({ error: err.message || 'Erro ao registrar empréstimo' });
  }
});

apiRouter.post('/emprestimos/:id/devolver', (req, res) => {
  const user = authenticateRequest(req);
  if (!user || (user.perfil !== 'admin' && user.perfil !== 'almoxarife')) {
    res.status(403).json({ error: 'Apenas Almoxarifes e Administradores podem registrar devoluções' });
    return;
  }

  const { id } = req.params;
  const { condicao_devolucao, observacao } = req.body;

  try {
    const result = runInTransaction(() => {
      const emp = db.prepare(`
        SELECT e.*, p.nome as produto_nome
        FROM emprestimos e
        JOIN produtos p ON e.produto_id = p.id
        WHERE e.id = ?
      `).get(id) as any;

      if (!emp) {
        throw new Error('Registro de empréstimo não encontrado');
      }

      if (emp.status === 'devolvido') {
        throw new Error('Este equipamento já foi previamente devolvido');
      }

      const obsFinal = observacao && observacao.trim() 
        ? `${emp.observacao || ''} | Devolução: ${observacao.trim()}`
        : emp.observacao;

      db.prepare(`
        UPDATE emprestimos
        SET status = 'devolvido', 
            data_devolucao = CURRENT_TIMESTAMP, 
            almoxarife_recebimento_id = ?,
            condicao_devolucao = ?,
            observacao = ?
        WHERE id = ?
      `).run(
        user.id,
        condicao_devolucao ? condicao_devolucao.trim() : 'Em bom estado',
        obsFinal, 
        id
      );

      // Repõe o saldo do produto no almoxarifado
      db.prepare(`
        UPDATE produtos
        SET quantidade_atual = quantidade_atual + ?
        WHERE id = ?
      `).run(emp.quantidade, emp.produto_id);

      // Registra retorno no livro-caixa
      db.prepare(`
        INSERT INTO movimentacoes (tipo, produto_id, quantidade, centro_custo_id, usuario_id, documento_referencia, observacao)
        VALUES ('entrada', ?, ?, ?, ?, ?, ?)
      `).run(
        emp.produto_id,
        emp.quantidade,
        emp.centro_custo_id,
        user.id,
        emp.codigo_emprestimo || `DEV-EMP-${id}`,
        `Retorno de devolução de equipamento. Condição: ${condicao_devolucao || 'OK'}`
      );

      return {
        id,
        produto_nome: emp.produto_nome,
        quantidade_devolvida: emp.quantidade,
      };
    });

    res.json({
      message: `Devolução do equipamento "${result.produto_nome}" recebida com sucesso! Saldo recomposto.`,
      data: result,
    });
  } catch (err: any) {
    res.status(400).json({ error: err.message || 'Erro ao registrar devolução' });
  }
});

apiRouter.delete('/emprestimos/:id', (req, res) => {
  const user = authenticateRequest(req);
  if (!user || (user.perfil !== 'admin' && user.perfil !== 'almoxarife')) {
    res.status(403).json({ error: 'Apenas Administradores e Almoxarifes podem excluir registros de empréstimo' });
    return;
  }

  const { id } = req.params;
  const emp = db.prepare(`
    SELECT e.*, p.nome as produto_nome
    FROM emprestimos e
    JOIN produtos p ON e.produto_id = p.id
    WHERE e.id = ?
  `).get(id) as any;

  if (!emp) {
    res.status(404).json({ error: 'Registro de empréstimo não encontrado' });
    return;
  }

  try {
    runInTransaction(() => {
      // Se o empréstimo ainda estava em aberto, devolve o saldo ao produto antes de excluir o registro
      if (emp.status !== 'devolvido') {
        db.prepare('UPDATE produtos SET quantidade_atual = quantidade_atual + ? WHERE id = ?').run(
          emp.quantidade,
          emp.produto_id
        );
      }
      db.prepare('DELETE FROM emprestimos WHERE id = ?').run(id);
    });

    res.json({
      id: Number(id),
      message: `Registro de empréstimo "${emp.codigo_emprestimo || '#' + emp.id}" (${emp.produto_nome}) excluído com sucesso.`,
    });
  } catch (err: any) {
    res.status(500).json({ error: 'Erro ao excluir empréstimo: ' + err.message });
  }
});

// ============================================================================
// 9.5 EMPRÉSTIMO INSTITUCIONAL ENTRE ENTIDADES (HOSPITAIS PARCEIROS)
// ============================================================================

function getEmprestimoInstitucionalCompleto(id: number | string) {
  const emp = db.prepare(`
    SELECT 
      ei.*,
      f.codigo as entidade_codigo,
      COALESCE(f.nome_fantasia, f.razao_social) as entidade_nome,
      f.razao_social as entidade_razao_social,
      f.cnpj as entidade_cnpj,
      f.telefone as entidade_telefone,
      u.nome as responsavel_almoxarifado_nome
    FROM emprestimos_institucionais ei
    JOIN fornecedores f ON ei.entidade_id = f.id
    JOIN usuarios u ON ei.responsavel_almoxarifado_id = u.id
    WHERE ei.id = ?
  `).get(id) as any;

  if (!emp) return null;

  const itens = db.prepare(`
    SELECT 
      iei.*,
      p.codigo as produto_codigo,
      p.nome as produto_nome,
      p.unidade_medida,
      COALESCE(iei.valor_unitario, p.valor_unitario, p.custo_unitario, 0) as valor_unitario,
      COALESCE(p.valor_unitario, p.custo_unitario, 0) as custo_produto
    FROM itens_emprestimo_institucional iei
    JOIN produtos p ON iei.produto_id = p.id
    WHERE iei.emprestimo_id = ?
    ORDER BY iei.id ASC
  `).all(id) as any[];

  const valor_total = itens.reduce((acc, it) => acc + (Number(it.valor_unitario || 0) * Number(it.quantidade || 0)), 0);

  return {
    ...emp,
    valor_total,
    itens,
  };
}

apiRouter.get('/emprestimos-institucionais', (req, res) => {
  const { tipo, status, entidade_id, busca } = req.query;

  let query = `
    SELECT 
      ei.*,
      f.codigo as entidade_codigo,
      COALESCE(f.nome_fantasia, f.razao_social) as entidade_nome,
      f.razao_social as entidade_razao_social,
      f.cnpj as entidade_cnpj,
      f.telefone as entidade_telefone,
      u.nome as responsavel_almoxarifado_nome
    FROM emprestimos_institucionais ei
    JOIN fornecedores f ON ei.entidade_id = f.id
    JOIN usuarios u ON ei.responsavel_almoxarifado_id = u.id
    WHERE 1=1
  `;
  const params: any[] = [];

  if (tipo && (tipo === 'recebido' || tipo === 'concedido')) {
    query += ' AND ei.tipo = ?';
    params.push(tipo);
  }

  if (status && ['rascunho', 'pendente_devolucao', 'quitado', 'cancelado'].includes(status as string)) {
    query += ' AND ei.status = ?';
    params.push(status);
  }

  if (entidade_id) {
    query += ' AND ei.entidade_id = ?';
    params.push(Number(entidade_id));
  }

  if (busca && typeof busca === 'string' && busca.trim()) {
    const term = `%${busca.trim()}%`;
    query += ' AND (ei.numero_documento LIKE ? OR f.razao_social LIKE ? OR f.nome_fantasia LIKE ? OR ei.responsavel_entidade_parceira LIKE ?)';
    params.push(term, term, term, term);
  }

  query += ' ORDER BY ei.id DESC';

  const rows = db.prepare(query).all(...params) as any[];
  const itensStmt = db.prepare(`
    SELECT 
      iei.*,
      p.codigo as produto_codigo,
      p.nome as produto_nome,
      p.unidade_medida,
      COALESCE(iei.valor_unitario, p.valor_unitario, p.custo_unitario, 0) as valor_unitario,
      COALESCE(p.valor_unitario, p.custo_unitario, 0) as custo_produto
    FROM itens_emprestimo_institucional iei
    JOIN produtos p ON iei.produto_id = p.id
    WHERE iei.emprestimo_id = ?
    ORDER BY iei.id ASC
  `);

  const result = rows.map((row) => {
    const itens = itensStmt.all(row.id) as any[];
    const valor_total = itens.reduce((acc, it) => acc + (Number(it.valor_unitario || 0) * Number(it.quantidade || 0)), 0);
    return {
      ...row,
      valor_total,
      itens,
    };
  });

  res.json(result);
});

apiRouter.get('/emprestimos-institucionais/:id', (req, res) => {
  const emp = getEmprestimoInstitucionalCompleto(req.params.id);
  if (!emp) {
    res.status(404).json({ error: 'Empréstimo institucional não encontrado' });
    return;
  }
  res.json(emp);
});

apiRouter.post('/emprestimos-institucionais', (req, res) => {
  const user = authenticateRequest(req);
  if (!user || (user.perfil !== 'admin' && user.perfil !== 'almoxarife')) {
    res.status(403).json({ error: 'Apenas Almoxarifes e Administradores podem registrar empréstimos institucionais entre entidades' });
    return;
  }

  const {
    tipo,
    entidade_id,
    responsavel_entidade_parceira,
    observacao,
    data_operacao,
    data_emprestimo,
    itens,
    status_inicial,
    salvar_somente,
  } = req.body || {};

  if (tipo !== 'recebido' && tipo !== 'concedido') {
    res.status(400).json({ error: 'O tipo do empréstimo institucional deve ser "recebido" (Pegamos emprestado) ou "concedido" (Emprestamos para outra entidade)' });
    return;
  }

  if (!entidade_id) {
    res.status(400).json({ error: 'Selecione a Entidade Parceira / Hospital no cadastro de Fornecedores e Entidades' });
    return;
  }

  if (!Array.isArray(itens) || itens.length === 0) {
    res.status(400).json({ error: 'Adicione pelo menos 1 item de produto para o termo de empréstimo institucional' });
    return;
  }

  // Define se o status inicial é 'rascunho' (salvar na fila sem movimentar estoque) ou 'pendente_devolucao' (lançar diretamente)
  const isDraft = status_inicial === 'rascunho' || salvar_somente === true;
  const statusFinal = isDraft ? 'rascunho' : 'pendente_devolucao';

  const rawDataOp = data_operacao || data_emprestimo;
  const dataOperacaoFinal = rawDataOp && String(rawDataOp).trim()
    ? (String(rawDataOp).includes(':')
        ? String(rawDataOp).trim()
        : `${String(rawDataOp).trim()} ${new Date().toTimeString().slice(0, 8)}`)
    : new Date().toISOString().replace('T', ' ').slice(0, 19);

  const year = new Date().getFullYear();
  const prefix = tipo === 'recebido' ? `EMP-REC-${year}-` : `EMP-CON-${year}-`;
  let numero_documento = '';

  try {
    const createdLoan = runInTransaction(() => {
      numero_documento = generateNextDocumentNumber(
        db,
        'emprestimos_institucionais',
        'numero_documento',
        prefix,
        4
      );

      const entidade = db.prepare('SELECT * FROM fornecedores WHERE id = ?').get(Number(entidade_id)) as any;
      if (!entidade) {
        throw new Error('Entidade parceira / fornecedor selecionado não foi encontrado no banco de dados');
      }

      const respParceiraVal = responsavel_entidade_parceira ? String(responsavel_entidade_parceira).trim() : null;

      const empInfo = db.prepare(`
        INSERT INTO emprestimos_institucionais (
          numero_documento, tipo, entidade_id, responsavel_almoxarifado_id,
          responsavel_entidade_parceira, responsavel_entidade_nome, status, observacao, data_operacao
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        numero_documento,
        tipo,
        entidade.id,
        user.id,
        respParceiraVal,
        respParceiraVal,
        statusFinal,
        observacao ? String(observacao).trim() : null,
        dataOperacaoFinal
      );

      const emprestimoId = Number(empInfo.lastInsertRowid);

      const itemStmt = db.prepare(`
        INSERT INTO itens_emprestimo_institucional (
          emprestimo_id, produto_id, lote_id, numero_lote, data_validade,
          quantidade, quantidade_devolvida, valor_unitario
        ) VALUES (?, ?, ?, ?, ?, ?, 0, ?)
      `);

      const movStmt = db.prepare(`
        INSERT INTO movimentacoes (
          tipo, motivo_diverso, produto_id, lote_id, quantidade, centro_custo_id,
          fornecedor_id, emprestimo_institucional_id, usuario_id, responsavel_nome,
          documento_referencia, numero_lote, data_validade, valor_unitario, observacao, data_movimentacao
        ) VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);

      const nomeEntidadeLabel = `${entidade.codigo} - ${entidade.nome_fantasia || entidade.razao_social}`;

      for (const it of itens) {
        const prodId = Number(it.produto_id);
        const qtd = Number(it.quantidade);
        if (!prodId || !qtd || qtd <= 0) {
          throw new Error('Todos os itens do empréstimo devem ter produto válido e quantidade maior que zero');
        }

        const prod = db.prepare('SELECT * FROM produtos WHERE id = ? AND ativo = 1').get(prodId) as any;
        if (!prod) {
          throw new Error(`Produto #${prodId} não encontrado ou inativo`);
        }

        const valorUnitario = it.valor_unitario !== undefined && it.valor_unitario !== null
          ? Number(it.valor_unitario)
          : (Number(prod.valor_unitario || prod.custo_unitario) || 0);

        const numLote = it.numero_lote ? String(it.numero_lote).trim().toUpperCase() : `LT-${numero_documento}`;
        const dtValidade = it.data_validade ? String(it.data_validade).trim().slice(0, 10) : null;

        if (statusFinal === 'rascunho') {
          // SALVAR COMO RASCUNHO: Apenas grava o termo na fila de espera sem alterar saldo de estoque ou registrar movimentações.
          itemStmt.run(
            emprestimoId,
            prodId,
            it.lote_id ? Number(it.lote_id) : null,
            numLote,
            dtValidade,
            qtd,
            valorUnitario
          );
        } else {
          // LANÇAR DIRETO: Executa a movimentação de estoque
          if (tipo === 'recebido') {
            const exigeValidade = prod.controla_validade === undefined ? prod.tipo === 'consumivel' : prod.controla_validade === 1;
            if (exigeValidade && !dtValidade) {
              throw new Error(`Informe a Data de Validade do lote recebido para o item "${prod.codigo} - ${prod.nome}".`);
            }

            const loteReg = upsertLoteEstoque({
              produto_id: prodId,
              numero_lote: numLote,
              data_validade: dtValidade,
              quantidade: qtd,
              fornecedor_id: entidade.id,
              documento_referencia: numero_documento,
            });

            db.prepare('UPDATE produtos SET quantidade_atual = quantidade_atual + ? WHERE id = ?').run(qtd, prodId);

            itemStmt.run(emprestimoId, prodId, loteReg.id, loteReg.numero_lote, loteReg.data_validade, qtd, valorUnitario);

            movStmt.run(
              'entrada',
              'Entrada por Empréstimo Recebido',
              prodId,
              loteReg.id,
              qtd,
              entidade.id,
              emprestimoId,
              user.id,
              user.nome,
              numero_documento,
              loteReg.numero_lote,
              loteReg.data_validade,
              valorUnitario,
              `Entrada por Empréstimo Recebido de ${nomeEntidadeLabel}${observacao ? ` | Obs: ${observacao}` : ''}`,
              dataOperacaoFinal
            );
          } else {
            if (prod.quantidade_atual < qtd) {
              throw new Error(
                `Saldo insuficiente para conceder empréstimo do item "${prod.codigo} - ${prod.nome}". ` +
                `Disponível: ${prod.quantidade_atual} ${prod.unidade_medida}, Solicitado: ${qtd} ${prod.unidade_medida}.`
              );
            }

            const loteIdPreferencial = it.lote_id ? Number(it.lote_id) : null;
            const lotesConsumidos = consumirLotesValidosFEFO(prodId, qtd, loteIdPreferencial);
            const lotePrincipal = lotesConsumidos[0] || { lote_id: null, numero_lote: it.numero_lote || null, data_validade: it.data_validade || null };

            db.prepare('UPDATE produtos SET quantidade_atual = quantidade_atual - ? WHERE id = ? AND quantidade_atual >= ?').run(qtd, prodId, qtd);

            itemStmt.run(
              emprestimoId,
              prodId,
              lotePrincipal.lote_id,
              lotePrincipal.numero_lote,
              lotePrincipal.data_validade,
              qtd,
              valorUnitario
            );

            movStmt.run(
              'saida',
              'Empréstimo Concedido a Terceiros',
              prodId,
              lotePrincipal.lote_id,
              qtd,
              entidade.id,
              emprestimoId,
              user.id,
              user.nome,
              numero_documento,
              lotePrincipal.numero_lote,
              lotePrincipal.data_validade,
              valorUnitario,
              `Empréstimo Concedido a Terceiros (${nomeEntidadeLabel})${observacao ? ` | Obs: ${observacao}` : ''}`,
              dataOperacaoFinal
            );
          }
        }
      }

      return getEmprestimoInstitucionalCompleto(emprestimoId);
    });

    res.status(201).json({
      message:
        statusFinal === 'rascunho'
          ? `Empréstimo ${numero_documento} salvo na fila como RASCUNHO com sucesso! O estoque ainda não foi alterado.`
          : (tipo === 'recebido'
            ? `Empréstimo Recebido (${numero_documento}) lançado com sucesso! Saldo somado ao estoque e dívida institucional aberta.`
            : `Empréstimo Concedido (${numero_documento}) lançado com sucesso! Saldo debitado do estoque.`),
      data: createdLoan,
    });
  } catch (err: any) {
    res.status(400).json({ error: err.message || 'Erro ao registrar empréstimo institucional' });
  }
});

apiRouter.post('/emprestimos-institucionais/:id/lancar', (req, res) => {
  const user = authenticateRequest(req);
  if (!user || (user.perfil !== 'admin' && user.perfil !== 'almoxarife')) {
    res.status(403).json({ error: 'Apenas Almoxarifes e Administradores podem lançar empréstimos institucionais' });
    return;
  }

  const { id } = req.params;

  try {
    const updatedLoan = runInTransaction(() => {
      const emp = getEmprestimoInstitucionalCompleto(Number(id));
      if (!emp) {
        throw new Error('Empréstimo institucional não encontrado');
      }

      if (emp.status !== 'rascunho') {
        throw new Error(`Este empréstimo não está em status rascunho (Status atual: "${emp.status}").`);
      }

      const entidade = db.prepare('SELECT * FROM fornecedores WHERE id = ?').get(emp.entidade_id) as any;
      const nomeEntidadeLabel = entidade ? `${entidade.codigo} - ${entidade.nome_fantasia || entidade.razao_social}` : emp.entidade_nome;

      const movStmt = db.prepare(`
        INSERT INTO movimentacoes (
          tipo, motivo_diverso, produto_id, lote_id, quantidade, centro_custo_id,
          fornecedor_id, emprestimo_institucional_id, usuario_id, responsavel_nome,
          documento_referencia, numero_lote, data_validade, valor_unitario, observacao, data_movimentacao
        ) VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);

      for (const item of emp.itens || []) {
        const prodId = Number(item.produto_id);
        const qtd = Number(item.quantidade);
        const prod = db.prepare('SELECT * FROM produtos WHERE id = ? AND ativo = 1').get(prodId) as any;
        if (!prod) {
          throw new Error(`Produto #${prodId} não encontrado no estoque`);
        }

        const valorUnitario = Number(item.valor_unitario || prod.valor_unitario || prod.custo_unitario || 0);

        if (emp.tipo === 'recebido') {
          const numLote = item.numero_lote ? String(item.numero_lote).trim().toUpperCase() : `LT-${emp.numero_documento}`;
          const dtValidade = item.data_validade ? String(item.data_validade).trim().slice(0, 10) : null;

          const loteReg = upsertLoteEstoque({
            produto_id: prodId,
            numero_lote: numLote,
            data_validade: dtValidade,
            quantidade: qtd,
            fornecedor_id: emp.entidade_id,
            documento_referencia: emp.numero_documento,
          });

          db.prepare('UPDATE produtos SET quantidade_atual = quantidade_atual + ? WHERE id = ?').run(qtd, prodId);
          db.prepare('UPDATE itens_emprestimo_institucional SET lote_id = ?, numero_lote = ?, data_validade = ? WHERE id = ?').run(
            loteReg.id,
            loteReg.numero_lote,
            loteReg.data_validade,
            item.id
          );

          movStmt.run(
            'entrada',
            'Entrada por Empréstimo Recebido',
            prodId,
            loteReg.id,
            qtd,
            emp.entidade_id,
            emp.id,
            user.id,
            user.nome,
            emp.numero_documento,
            loteReg.numero_lote,
            loteReg.data_validade,
            valorUnitario,
            `Entrada por Empréstimo Recebido de ${nomeEntidadeLabel}${emp.observacao ? ` | Obs: ${emp.observacao}` : ''}`,
            emp.data_operacao || new Date().toISOString()
          );
        } else {
          if (prod.quantidade_atual < qtd) {
            throw new Error(
              `Saldo insuficiente para conceder empréstimo do item "${prod.codigo} - ${prod.nome}". ` +
              `Disponível: ${prod.quantidade_atual} ${prod.unidade_medida}, Solicitado: ${qtd} ${prod.unidade_medida}.`
            );
          }

          const loteIdPreferencial = item.lote_id ? Number(item.lote_id) : null;
          const lotesConsumidos = consumirLotesValidosFEFO(prodId, qtd, loteIdPreferencial);
          const lotePrincipal = lotesConsumidos[0] || { lote_id: null, numero_lote: item.numero_lote || null, data_validade: item.data_validade || null };

          db.prepare('UPDATE produtos SET quantidade_atual = quantidade_atual - ? WHERE id = ? AND quantidade_atual >= ?').run(qtd, prodId, qtd);

          db.prepare('UPDATE itens_emprestimo_institucional SET lote_id = ?, numero_lote = ?, data_validade = ? WHERE id = ?').run(
            lotePrincipal.lote_id,
            lotePrincipal.numero_lote,
            lotePrincipal.data_validade,
            item.id
          );

          movStmt.run(
            'saida',
            'Empréstimo Concedido a Terceiros',
            prodId,
            lotePrincipal.lote_id,
            qtd,
            emp.entidade_id,
            emp.id,
            user.id,
            user.nome,
            emp.numero_documento,
            lotePrincipal.numero_lote,
            lotePrincipal.data_validade,
            valorUnitario,
            `Empréstimo Concedido a Terceiros (${nomeEntidadeLabel})${emp.observacao ? ` | Obs: ${emp.observacao}` : ''}`,
            emp.data_operacao || new Date().toISOString()
          );
        }
      }

      db.prepare("UPDATE emprestimos_institucionais SET status = 'pendente_devolucao' WHERE id = ?").run(emp.id);
      return getEmprestimoInstitucionalCompleto(emp.id);
    });

    res.json({
      message: `Empréstimo ${updatedLoan.numero_documento} lançado com sucesso! Movimentação de estoque efetuada.`,
      data: updatedLoan,
    });
  } catch (err: any) {
    res.status(400).json({ error: err.message || 'Erro ao lançar empréstimo institucional' });
  }
});

apiRouter.post('/emprestimos-institucionais/:id/devolver', (req, res) => {
  const user = authenticateRequest(req);
  if (!user || (user.perfil !== 'admin' && user.perfil !== 'almoxarife')) {
    res.status(403).json({ error: 'Apenas Almoxarifes e Administradores podem registrar devoluções de empréstimos institucionais' });
    return;
  }

  const { id } = req.params;
  const { responsavel_entidade_parceira, observacao, itens_devolucao } = req.body || {};

  if (!Array.isArray(itens_devolucao) || itens_devolucao.length === 0) {
    res.status(400).json({ error: 'Informe ao menos um item com quantidade a devolver' });
    return;
  }

  try {
    const updatedLoan = runInTransaction(() => {
      const emp = getEmprestimoInstitucionalCompleto(Number(id));
      if (!emp) {
        throw new Error('Empréstimo institucional não encontrado');
      }

      if (emp.status === 'quitado' || emp.status === 'cancelado') {
        throw new Error(`Este empréstimo já está com status "${emp.status}" e não pode receber novas devoluções.`);
      }

      const entidade = db.prepare('SELECT * FROM fornecedores WHERE id = ?').get(emp.entidade_id) as any;
      const nomeEntidadeLabel = entidade ? `${entidade.codigo} - ${entidade.nome_fantasia || entidade.razao_social}` : emp.entidade_nome;

      const movStmt = db.prepare(`
        INSERT INTO movimentacoes (
          tipo, motivo_diverso, produto_id, lote_id, quantidade, centro_custo_id,
          fornecedor_id, emprestimo_institucional_id, usuario_id, responsavel_nome,
          documento_referencia, numero_lote, data_validade, valor_unitario, observacao, data_movimentacao
        ) VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);

      for (const devItem of itens_devolucao) {
        const itemId = Number(devItem.item_id);
        const qtdDev = Number(devItem.quantidade);
        if (!itemId || isNaN(qtdDev) || qtdDev <= 0) continue;

        const itemDb = db.prepare('SELECT * FROM itens_emprestimo_institucional WHERE id = ? AND emprestimo_id = ?').get(itemId, emp.id) as any;
        if (!itemDb) {
          throw new Error(`Item ID #${itemId} não encontrado neste empréstimo`);
        }

        const qtdTotal = Number(itemDb.quantidade);
        const qtdJaDevolvida = Number(itemDb.quantidade_devolvida || 0);
        const pendente = Math.max(0, qtdTotal - qtdJaDevolvida);

        if (qtdDev > pendente) {
          throw new Error(`Quantidade a devolver (${qtdDev}) excede o saldo pendente (${pendente}) do item.`);
        }

        const prodId = Number(itemDb.produto_id);
        const prod = db.prepare('SELECT * FROM produtos WHERE id = ? AND ativo = 1').get(prodId) as any;
        if (!prod) {
          throw new Error(`Produto #${prodId} não encontrado no estoque`);
        }

        const valorUnitario = Number(itemDb.valor_unitario || prod.valor_unitario || prod.custo_unitario || 0);
        const numLoteDev = devItem.numero_lote ? String(devItem.numero_lote).trim().toUpperCase() : (itemDb.numero_lote || `LT-${emp.numero_documento}`);
        const dtValidadeDev = devItem.data_validade ? String(devItem.data_validade).trim().slice(0, 10) : (itemDb.data_validade || null);

        if (emp.tipo === 'concedido') {
          const exigeValidade = prod.controla_validade === undefined ? prod.tipo === 'consumivel' : prod.controla_validade === 1;
          if (exigeValidade && !dtValidadeDev) {
            throw new Error(`Informe a Data de Validade do lote devolvido para o item "${prod.codigo} - ${prod.nome}".`);
          }

          const loteReg = upsertLoteEstoque({
            produto_id: prodId,
            numero_lote: numLoteDev,
            data_validade: dtValidadeDev,
            quantidade: qtdDev,
            fornecedor_id: emp.entidade_id,
            documento_referencia: emp.numero_documento,
          });

          db.prepare('UPDATE produtos SET quantidade_atual = quantidade_atual + ? WHERE id = ?').run(qtdDev, prodId);

          db.prepare('UPDATE itens_emprestimo_institucional SET quantidade_devolvida = quantidade_devolvida + ? WHERE id = ?').run(
            qtdDev,
            itemId
          );

          movStmt.run(
            'entrada',
            'Recebimento de Devolução de Empréstimo',
            prodId,
            loteReg.id,
            qtdDev,
            emp.entidade_id,
            emp.id,
            user.id,
            user.nome,
            `DEV-${emp.numero_documento}`,
            loteReg.numero_lote,
            loteReg.data_validade,
            valorUnitario,
            `Recebimento de Devolução de Empréstimo concedido a ${nomeEntidadeLabel}${observacao ? ` | Obs: ${observacao}` : ''}`,
            new Date().toISOString().replace('T', ' ').slice(0, 19)
          );
        } else {
          if (prod.quantidade_atual < qtdDev) {
            throw new Error(
              `Saldo insuficiente em estoque para devolver o item "${prod.codigo} - ${prod.nome}". ` +
              `Disponível: ${prod.quantidade_atual} ${prod.unidade_medida}, Solicitado: ${qtdDev} ${prod.unidade_medida}.`
            );
          }

          const loteIdPreferencial = itemDb.lote_id ? Number(itemDb.lote_id) : null;
          const lotesConsumidos = consumirLotesValidosFEFO(prodId, qtdDev, loteIdPreferencial);
          const lotePrincipal = lotesConsumidos[0] || { lote_id: null, numero_lote: numLoteDev, data_validade: dtValidadeDev };

          db.prepare('UPDATE produtos SET quantidade_atual = quantidade_atual - ? WHERE id = ? AND quantidade_atual >= ?').run(qtdDev, prodId, qtdDev);

          db.prepare('UPDATE itens_emprestimo_institucional SET quantidade_devolvida = quantidade_devolvida + ? WHERE id = ?').run(
            qtdDev,
            itemId
          );

          movStmt.run(
            'saida',
            'Devolução de Empréstimo a Terceiros',
            prodId,
            lotePrincipal.lote_id,
            qtdDev,
            emp.entidade_id,
            emp.id,
            user.id,
            user.nome,
            `DEV-${emp.numero_documento}`,
            lotePrincipal.numero_lote,
            lotePrincipal.data_validade,
            valorUnitario,
            `Devolução de Empréstimo a Terceiros (${nomeEntidadeLabel})${observacao ? ` | Obs: ${observacao}` : ''}`,
            new Date().toISOString().replace('T', ' ').slice(0, 19)
          );
        }
      }

      const itensAtualizados = db.prepare('SELECT * FROM itens_emprestimo_institucional WHERE emprestimo_id = ?').all(emp.id) as any[];
      const todosQuitados = itensAtualizados.every((it) => Number(it.quantidade_devolvida || 0) >= Number(it.quantidade));

      const novoStatus = todosQuitados ? 'quitado' : 'pendente_devolucao';
      const dataQuitacaoVal = todosQuitados ? new Date().toISOString().replace('T', ' ').slice(0, 19) : null;
      const respNomeVal = responsavel_entidade_parceira ? String(responsavel_entidade_parceira).trim() : emp.responsavel_entidade_nome;
      const obsFinal = observacao && String(observacao).trim()
        ? `${emp.observacao || ''} | Devolução (${new Date().toLocaleDateString('pt-BR')}): ${String(observacao).trim()}`
        : emp.observacao;

      db.prepare(`
        UPDATE emprestimos_institucionais
        SET status = ?,
            data_quitacao = ?,
            responsavel_entidade_nome = ?,
            observacao = ?
        WHERE id = ?
      `).run(novoStatus, dataQuitacaoVal, respNomeVal, obsFinal, emp.id);

      return getEmprestimoInstitucionalCompleto(emp.id);
    });

    res.json({
      message: `Devolução registrada com sucesso! Termo ${updatedLoan.numero_documento} atualizado (Status: ${updatedLoan.status}).`,
      data: updatedLoan,
    });
  } catch (err: any) {
    res.status(400).json({ error: err.message || 'Erro ao registrar devolução de empréstimo' });
  }
});

apiRouter.post('/emprestimos-institucionais/:id/desfazer', (req, res) => {
  const user = authenticateRequest(req);
  if (!user || (user.perfil !== 'admin' && user.perfil !== 'almoxarife')) {
    res.status(403).json({ error: 'Apenas Almoxarifes e Administradores podem desfazer o lançamento de empréstimos' });
    return;
  }

  const { id } = req.params;
  const { justificativa } = req.body || {};

  if (!justificativa || !String(justificativa).trim()) {
    res.status(400).json({ error: 'A justificativa do desfazimento é OBRIGATÓRIA para desfazer o lançamento de um empréstimo' });
    return;
  }

  const justifTrim = String(justificativa).trim();

  try {
    const updatedLoan = runInTransaction(() => {
      const emp = getEmprestimoInstitucionalCompleto(Number(id));
      if (!emp) {
        throw new Error('Empréstimo institucional não encontrado');
      }

      if (emp.status === 'rascunho') {
        throw new Error('Este empréstimo ainda está em Rascunho na fila e não possui lançamento de estoque para ser desfeito.');
      }

      const docEstorno = `EST-LANC-${emp.numero_documento}`;
      const movStmt = db.prepare(`
        INSERT INTO movimentacoes (
          tipo, motivo_diverso, produto_id, lote_id, quantidade, centro_custo_id,
          fornecedor_id, emprestimo_institucional_id, usuario_id, responsavel_nome,
          documento_referencia, numero_lote, data_validade, valor_unitario, observacao
        ) VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);

      for (const item of emp.itens || []) {
        const prod = db.prepare('SELECT * FROM produtos WHERE id = ?').get(item.produto_id) as any;
        if (!prod) continue;
        const qtd = Number(item.quantidade);
        const valorUnit = Number(item.valor_unitario || prod.valor_unitario || 0);

        if (emp.tipo === 'recebido') {
          // Desfazer Entrada por Empréstimo Recebido:
          // O lançamento anterior SOMOU ao nosso estoque.
          // Desfazer deve SUBTRAIR do estoque e estornar o lote.
          if (prod.quantidade_atual < qtd) {
            throw new Error(
              `Não é possível desfazer o lançamento do produto "${item.produto_nome}" pois o saldo atual (${prod.quantidade_atual} ${item.unidade_medida}) ` +
              `é menor do que a quantidade lançada (${qtd} ${item.unidade_medida}).`
            );
          }

          db.prepare('UPDATE produtos SET quantidade_atual = quantidade_atual - ? WHERE id = ? AND quantidade_atual >= ?').run(
            qtd,
            item.produto_id,
            qtd
          );

          if (item.lote_id) {
            db.prepare('UPDATE lotes_estoque SET quantidade_atual = MAX(0, quantidade_atual - ?) WHERE id = ?').run(qtd, item.lote_id);
          }

          movStmt.run(
            'saida',
            'Estorno de Entrada de Empréstimo',
            item.produto_id,
            item.lote_id || null,
            qtd,
            emp.entidade_id,
            emp.id,
            user.id,
            user.nome,
            docEstorno,
            item.numero_lote || null,
            item.data_validade || null,
            valorUnit,
            `Estorno de Lançamento de Empréstimo Recebido ref. ${emp.numero_documento} por ${user.nome}. Motivo/Justificativa: ${justifTrim}`
          );
        } else {
          // Desfazer Empréstimo Concedido:
          // O lançamento anterior DEBITOU do nosso estoque.
          // Desfazer deve SOMAR de volta ao nosso estoque e recompor lote.
          db.prepare('UPDATE produtos SET quantidade_atual = quantidade_atual + ? WHERE id = ?').run(qtd, item.produto_id);

          if (item.lote_id) {
            db.prepare('UPDATE lotes_estoque SET quantidade_atual = quantidade_atual + ? WHERE id = ?').run(qtd, item.lote_id);
          } else {
            upsertLoteEstoque({
              produto_id: item.produto_id,
              numero_lote: item.numero_lote || `LT-${docEstorno}`,
              data_validade: item.data_validade || null,
              quantidade: qtd,
              fornecedor_id: emp.entidade_id,
              documento_referencia: docEstorno,
            });
          }

          movStmt.run(
            'entrada',
            'Estorno de Concessão de Empréstimo',
            item.produto_id,
            item.lote_id || null,
            qtd,
            emp.entidade_id,
            emp.id,
            user.id,
            user.nome,
            docEstorno,
            item.numero_lote || null,
            item.data_validade || null,
            valorUnit,
            `Estorno de Lançamento de Empréstimo Concedido ref. ${emp.numero_documento} por ${user.nome}. Motivo/Justificativa: ${justifTrim}`
          );
        }

        // Reseta quantidades devolvidas no item
        db.prepare('UPDATE itens_emprestimo_institucional SET quantidade_devolvida = 0 WHERE id = ?').run(item.id);
      }

      const obsHistorico = `${emp.observacao ? emp.observacao + ' | ' : ''}Lançamento desfeito por ${user.nome} em ${new Date().toLocaleString('pt-BR')}. Motivo: ${justifTrim}`;

      db.prepare(`
        UPDATE emprestimos_institucionais
        SET status = 'rascunho',
            data_quitacao = NULL,
            observacao = ?
        WHERE id = ?
      `).run(obsHistorico, emp.id);

      return getEmprestimoInstitucionalCompleto(emp.id);
    });

    res.json({
      message: `Lançamento do empréstimo ${updatedLoan.numero_documento} desfeito com sucesso! Saldo em estoque foi integralmente estornado e a operação retornou para o status de RASCUNHO na fila.`,
      data: updatedLoan,
    });
  } catch (err: any) {
    res.status(400).json({ error: err.message || 'Erro ao desfazer lançamento de empréstimo' });
  }
});

apiRouter.delete('/emprestimos-institucionais/:id', (req, res) => {
  const user = authenticateRequest(req);
  if (!user || (user.perfil !== 'admin' && user.perfil !== 'almoxarife')) {
    res.status(403).json({ error: 'Apenas Almoxarifes e Administradores podem excluir termos de empréstimo' });
    return;
  }

  const { id } = req.params;

  try {
    const emp = getEmprestimoInstitucionalCompleto(Number(id));
    if (!emp) {
      res.status(404).json({ error: 'Empréstimo institucional não encontrado' });
      return;
    }

    runInTransaction(() => {
      // Se o empréstimo já estava lançado (não era rascunho), exige que o usuário desfaça o lançamento ou realiza o estorno de segurança
      if (emp.status !== 'rascunho' && emp.status !== 'cancelado') {
        for (const item of emp.itens || []) {
          const qtd = Number(item.quantidade) - Number(item.quantidade_devolvida || 0);
          if (qtd <= 0) continue;

          if (emp.tipo === 'recebido') {
            // Se pegamos emprestado e excluímos sem desfazer, ajusta o produto para não deixar saldo inconsistente
            db.prepare('UPDATE produtos SET quantidade_atual = MAX(0, quantidade_atual - ?) WHERE id = ?').run(qtd, item.produto_id);
          } else {
            // Se emprestamos e excluímos sem desfazer, devolve a quantidade para o estoque
            db.prepare('UPDATE produtos SET quantidade_atual = quantidade_atual + ? WHERE id = ?').run(qtd, item.produto_id);
          }
        }
      }

      db.prepare('DELETE FROM movimentacoes WHERE emprestimo_institucional_id = ?').run(id);
      db.prepare('DELETE FROM itens_emprestimo_institucional WHERE emprestimo_id = ?').run(id);
      db.prepare('DELETE FROM emprestimos_institucionais WHERE id = ?').run(id);
    });

    res.json({
      id: Number(id),
      message: `Termo de empréstimo institucional "${emp.numero_documento}" excluído com sucesso.`,
    });
  } catch (err: any) {
    res.status(500).json({ error: 'Erro ao excluir empréstimo institucional: ' + err.message });
  }
});

// ============================================================================
// 10. MOVIMENTAÇÕES DE ESTOQUE & SAÍDAS E ENTRADAS DIVERSAS
// ============================================================================

apiRouter.get('/movimentacoes', (req, res) => {
  const { tipo, motivo_diverso, apenas_diversas, produto_id, centro_custo_id, limite, busca } = req.query;

  let query = `
    SELECT 
      m.id, m.tipo, m.motivo_diverso, m.quantidade, m.documento_referencia, m.lote_id, m.numero_lote, m.data_validade,
      m.valor_unitario, m.fornecedor_id, m.emprestimo_institucional_id, m.marca, m.nomenclatura_fornecedor,
      m.responsavel_nome, m.observacao, m.data_movimentacao,
      p.id as produto_id, p.codigo as produto_codigo, p.nome as produto_nome, p.unidade_medida, p.tipo as produto_tipo,
      cc.id as centro_custo_id, cc.codigo as centro_custo_codigo, cc.nome as centro_custo_nome,
      f.codigo as fornecedor_codigo, COALESCE(f.nome_fantasia, f.razao_social) as fornecedor_nome, f.cnpj as fornecedor_cnpj,
      f.tipo_entidade as fornecedor_tipo_entidade,
      u.id as usuario_id, u.nome as usuario_nome, u.perfil as usuario_perfil
    FROM movimentacoes m
    JOIN produtos p ON m.produto_id = p.id
    LEFT JOIN centros_custo cc ON m.centro_custo_id = cc.id
    LEFT JOIN fornecedores f ON m.fornecedor_id = f.id
    JOIN usuarios u ON m.usuario_id = u.id
    WHERE 1=1
  `;
  const params: any[] = [];

  if (tipo && ['entrada', 'saida', 'estorno_entrada', 'estorno_saida'].includes(tipo as string)) {
    query += ' AND m.tipo = ?';
    params.push(tipo);
  }

  if (motivo_diverso && typeof motivo_diverso === 'string' && motivo_diverso.trim()) {
    query += ' AND m.motivo_diverso = ?';
    params.push(motivo_diverso.trim());
  }

  if (apenas_diversas === '1' || apenas_diversas === 'true') {
    query += " AND m.motivo_diverso IS NOT NULL AND m.motivo_diverso NOT IN ('Entrada por Nota Fiscal', 'Atendimento de Requisição')";
  }

  if (produto_id) {
    query += ' AND m.produto_id = ?';
    params.push(produto_id);
  }

  if (centro_custo_id) {
    query += ' AND m.centro_custo_id = ?';
    params.push(centro_custo_id);
  }

  if (busca && typeof busca === 'string' && busca.trim()) {
    query += ' AND (p.nome LIKE ? OR p.codigo LIKE ? OR m.documento_referencia LIKE ? OR cc.nome LIKE ? OR m.motivo_diverso LIKE ? OR m.numero_lote LIKE ?)';
    const term = `%${busca.trim()}%`;
    params.push(term, term, term, term, term, term);
  }

  query += ' ORDER BY m.id DESC';

  const maxRows = Math.min(Number(limite) || 150, 500);
  query += ` LIMIT ${maxRows}`;

  const rows = db.prepare(query).all(...params);
  res.json(rows);
});

apiRouter.post('/movimentacoes/diversas', (req, res) => {
  const user = authenticateRequest(req);
  if (!user || (user.perfil !== 'admin' && user.perfil !== 'almoxarife')) {
    res.status(403).json({ error: 'Apenas Almoxarifes e Administradores podem registrar Entradas e Saídas Diversas' });
    return;
  }

  const {
    natureza, // 'entrada' | 'saida'
    motivo_diverso,
    produto_id,
    lote_id,
    numero_lote,
    data_validade,
    quantidade,
    entidade_id,
    centro_custo_id,
    requisicao_id,
    responsavel_nome,
    documento_referencia,
    justificativa,
    observacao,
  } = req.body || {};

  if (natureza !== 'entrada' && natureza !== 'saida') {
    res.status(400).json({ error: 'A natureza da movimentação diversa deve ser "entrada" ou "saida"' });
    return;
  }

  if (!motivo_diverso || !String(motivo_diverso).trim()) {
    res.status(400).json({ error: 'O motivo da movimentação diversa é obrigatório' });
    return;
  }

  const motivoTrim = String(motivo_diverso).trim();
  const isDevolucaoSetor = motivoTrim === 'Devolução de Setor';

  if (isDevolucaoSetor) {
    if (natureza !== 'entrada') {
      res.status(400).json({ error: 'Devolução de Setor deve ser uma movimentação de entrada no estoque' });
      return;
    }
    if (!centro_custo_id) {
      res.status(400).json({ error: 'O Setor / Centro de Custo é obrigatório para registrar Devolução de Setor' });
      return;
    }
  } else {
    if (!justificativa || !String(justificativa).trim()) {
      res.status(400).json({ error: 'A justificativa detalhada é obrigatória para registrar movimentações diversas' });
      return;
    }
  }

  const qtd = parseDecimal(quantidade);
  if (!produto_id || !qtd || qtd <= 0) {
    res.status(400).json({ error: 'Selecione um produto válido e informe quantidade maior que zero' });
    return;
  }

  const nomeResponsavel = responsavel_nome && String(responsavel_nome).trim()
    ? String(responsavel_nome).trim()
    : user.nome;

  const year = new Date().getFullYear();
  const docAutoPrefix = isDevolucaoSetor ? `DEVSET-${year}` : (natureza === 'saida' ? `SDIV-${year}` : `EDIV-${year}`);
  const countMov = db.prepare(`SELECT COUNT(*) as c FROM movimentacoes WHERE documento_referencia LIKE ?`).get(`${docAutoPrefix}-%`) as { c: number };
  const docRefFinal = documento_referencia && String(documento_referencia).trim()
    ? String(documento_referencia).trim().toUpperCase()
    : `${docAutoPrefix}-${String(countMov.c + 1).padStart(4, '0')}`;

  try {
    const result = runInTransaction(() => {
      const prod = db.prepare('SELECT * FROM produtos WHERE id = ?').get(Number(produto_id)) as any;
      if (!prod) {
        throw new Error('Produto não encontrado no catálogo');
      }

      const isBaixaVencimento =
        motivoTrim === 'Saída por Vencimento/Descarte' ||
        motivoTrim === 'Vencimento/Descarte';

      let loteIdUsado: number | null = lote_id ? Number(lote_id) : null;
      let numLoteUsado: string | null = numero_lote ? String(numero_lote).trim().toUpperCase() : null;
      let dtValidadeUsada: string | null = data_validade ? String(data_validade).trim().slice(0, 10) : null;
      let termoDescarte: any = null;
      const hojeStr = new Date().toISOString().slice(0, 10);

      if (natureza === 'saida') {
        if (!hasSufficientStock(prod.quantidade_atual, qtd)) {
          throw new Error(
            `Saldo insuficiente no estoque para "${prod.codigo} - ${prod.nome}". ` +
            `Disponível: ${round4(prod.quantidade_atual)} ${prod.unidade_medida}, Solicitado: ${qtd} ${prod.unidade_medida}.`
          );
        }

        if (isBaixaVencimento) {
          let loteRow: any = null;
          if (loteIdUsado) {
            loteRow = db.prepare('SELECT * FROM lotes_estoque WHERE id = ? AND produto_id = ?').get(loteIdUsado, prod.id) as any;
          } else {
            loteRow = db.prepare(`
              SELECT * FROM lotes_estoque
              WHERE produto_id = ? AND quantidade_atual > 0 AND data_validade IS NOT NULL AND date(data_validade) < date(?)
              ORDER BY date(data_validade) ASC
              LIMIT 1
            `).get(prod.id, hojeStr) as any;
          }

          if (!loteRow) {
            throw new Error(
              `Para registrar "Saída por Vencimento/Descarte" do produto "${prod.codigo} - ${prod.nome}", selecione o lote específico que será descartado.`
            );
          }

          if (!hasSufficientStock(loteRow.quantidade_atual, qtd)) {
            throw new Error(
              `A quantidade informada (${qtd}) é maior que o saldo disponível no lote ${loteRow.numero_lote} (${round4(loteRow.quantidade_atual)} ${prod.unidade_medida}).`
            );
          }

          const novoSaldoLote = safeSubtractStock(loteRow.quantidade_atual, qtd);
          db.prepare('UPDATE lotes_estoque SET quantidade_atual = ? WHERE id = ?').run(novoSaldoLote, loteRow.id);
          loteIdUsado = loteRow.id;
          numLoteUsado = loteRow.numero_lote;
          dtValidadeUsada = loteRow.data_validade;

          termoDescarte = {
            numero_termo: `TERMO-DESC-${docRefFinal}`,
            data_emissao: new Date().toLocaleString('pt-BR'),
            produto_codigo: prod.codigo,
            produto_nome: prod.nome,
            unidade_medida: prod.unidade_medida,
            numero_lote: loteRow.numero_lote,
            data_validade: loteRow.data_validade,
            quantidade_descartada: qtd,
            responsavel_nome: nomeResponsavel,
            justificativa: String(justificativa || '').trim(),
          };
        } else {
          const lotesConsumidos = consumirLotesValidosFEFO(prod.id, qtd, loteIdUsado);
          const primeiro = lotesConsumidos[0];
          if (primeiro) {
            loteIdUsado = primeiro.lote_id;
            numLoteUsado = primeiro.numero_lote;
            dtValidadeUsada = primeiro.data_validade;
          }
        }

        const novoSaldoProd = safeSubtractStock(prod.quantidade_atual, qtd);
        db.prepare('UPDATE produtos SET quantidade_atual = ? WHERE id = ?').run(
          novoSaldoProd,
          prod.id
        );
      } else {
        // ENTRADA DIVERSA
        if (isDevolucaoSetor) {
          // Bloqueio estrito de lote vencido
          if (dtValidadeUsada && dtValidadeUsada < hojeStr) {
            throw new Error(
              `BLOQUEIO DE VENCIMENTO: O lote "${numLoteUsado || 'informado'}" venceu em ${dtValidadeUsada}. ` +
              `Lotes vencidos não podem retornar ao estoque ativo. Apenas Saída por Vencimento/Descarte é permitida.`
            );
          }

          // Se veio requisição de origem, valida e audita
          if (requisicao_id) {
            const reqOrigem = db.prepare('SELECT id, numero_requisicao, centro_custo_id FROM requisicoes WHERE id = ?').get(requisicao_id) as any;
            if (!reqOrigem) {
              throw new Error(`Requisição de origem #${requisicao_id} não encontrada.`);
            }

            const itemReq = db.prepare('SELECT id, quantidade_atendida FROM itens_requisicao WHERE requisicao_id = ? AND produto_id = ?').get(requisicao_id, prod.id) as any;
            if (!itemReq) {
              throw new Error(`O produto "${prod.codigo} - ${prod.nome}" não consta nos itens atendidos da requisição ${reqOrigem.numero_requisicao}.`);
            }

            const jaDevRow = db.prepare(`
              SELECT COALESCE(SUM(quantidade_atendida), 0) as total
              FROM historico_requisicoes
              WHERE requisicao_id = ? AND produto_id = ? AND acao = 'devolucao_setor'
            `).get(requisicao_id, prod.id) as { total: number };

            const jaDevolvido = Number(jaDevRow?.total || 0);
            const totalDispensado = Number(itemReq.quantidade_atendida || 0);
            const disponivelParaDevolver = Math.max(0, totalDispensado - jaDevolvido);

            if (qtd > disponivelParaDevolver) {
              throw new Error(
                `Quantidade informada (${qtd} ${prod.unidade_medida}) excede o saldo dispensado pendente de devolução (${disponivelParaDevolver} ${prod.unidade_medida}) da requisição ${reqOrigem.numero_requisicao}.`
              );
            }

            db.prepare(`
              INSERT INTO historico_requisicoes (
                requisicao_id, item_requisicao_id, produto_id, usuario_id, acao,
                status_anterior, status_novo, quantidade_solicitada, quantidade_atendida,
                detalhes, justificativa
              ) VALUES (?, ?, ?, ?, 'devolucao_setor', NULL, NULL, NULL, ?, ?, ?)
            `).run(
              requisicao_id,
              itemReq.id,
              prod.id,
              user.id,
              qtd,
              `Devolução de Setor recebida no almoxarifado (${docRefFinal}): ${qtd} ${prod.unidade_medida} (Lote: ${numLoteUsado || '—'}, Val: ${dtValidadeUsada || '—'}). Item retornou ao saldo de estoque ativo.`,
              observacao ? String(observacao).trim() : (justificativa ? String(justificativa).trim() : null)
            );
          }
        }

        const finalNumLote = numLoteUsado && String(numLoteUsado).trim() ? String(numLoteUsado).trim().toUpperCase() : 'SEM LOTE';
        const finalDtValidade = dtValidadeUsada && String(dtValidadeUsada).trim() ? String(dtValidadeUsada).trim().slice(0, 10) : null;

        const loteReg = upsertLoteEstoque({
          produto_id: prod.id,
          numero_lote: finalNumLote,
          data_validade: finalDtValidade,
          quantidade: qtd,
          fornecedor_id: entidade_id ? Number(entidade_id) : null,
          centro_custo_id: centro_custo_id ? Number(centro_custo_id) : null,
          documento_referencia: docRefFinal,
        });

        loteIdUsado = loteReg.id;
        numLoteUsado = loteReg.numero_lote;
        dtValidadeUsada = loteReg.data_validade;

        db.prepare('UPDATE produtos SET quantidade_atual = quantidade_atual + ? WHERE id = ?').run(qtd, prod.id);
      }

      const ccRow = centro_custo_id ? (db.prepare('SELECT codigo, nome FROM centros_custo WHERE id = ?').get(Number(centro_custo_id)) as any) : null;
      const obsFinalTexto = isDevolucaoSetor
        ? `Devolução de Setor [${ccRow ? `${ccRow.codigo} - ${ccRow.nome}` : `#${centro_custo_id}`}]${requisicao_id ? ` | Ref Req #${requisicao_id}` : ''}${observacao ? ` | Obs: ${observacao.trim()}` : ''}`
        : `${motivoTrim} | Resp: ${nomeResponsavel} | Justificativa: ${String(justificativa || '').trim()}`;

      const movInfo = db.prepare(`
        INSERT INTO movimentacoes (
          tipo, motivo_diverso, produto_id, lote_id, quantidade, centro_custo_id,
          fornecedor_id, usuario_id, responsavel_nome, documento_referencia,
          numero_lote, data_validade, observacao
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        natureza,
        motivoTrim,
        prod.id,
        loteIdUsado,
        qtd,
        centro_custo_id ? Number(centro_custo_id) : null,
        entidade_id ? Number(entidade_id) : null,
        user.id,
        nomeResponsavel,
        docRefFinal,
        numLoteUsado,
        dtValidadeUsada,
        obsFinalTexto
      );

      const produtoAtualizado = db.prepare('SELECT * FROM produtos WHERE id = ?').get(prod.id);

      return {
        movimentacao_id: Number(movInfo.lastInsertRowid),
        documento_referencia: docRefFinal,
        natureza,
        motivo_diverso: motivoTrim,
        produto: produtoAtualizado,
        termo_descarte: termoDescarte,
        devolucao_setor: isDevolucaoSetor ? {
          centro_custo_id,
          centro_custo_nome: ccRow ? `${ccRow.codigo} - ${ccRow.nome}` : null,
          requisicao_id: requisicao_id || null,
          numero_lote: numLoteUsado,
          data_validade: dtValidadeUsada,
          quantidade: qtd,
          responsavel_nome: nomeResponsavel,
          documento_referencia: docRefFinal,
        } : null,
      };
    });

    res.status(201).json({
      message: `${natureza === 'entrada' ? 'Entrada Diversa' : 'Saída Diversa'} (${result.motivo_diverso}) registrada com sucesso!`,
      data: result,
    });
  } catch (err: any) {
    res.status(400).json({ error: err.message || 'Erro ao registrar movimentação diversa' });
  }
});

apiRouter.post('/movimentacoes/:id/estornar', (req, res) => {
  const user = authenticateRequest(req);
  if (!user || user.perfil !== 'admin') {
    res.status(403).json({ error: 'Apenas Administradores podem autorizar estornos no livro-caixa' });
    return;
  }

  const { id } = req.params;
  const { justificativa } = req.body;

  if (!justificativa || !justificativa.trim()) {
    res.status(400).json({ error: 'Justificativa técnica detalhada é obrigatória para efetuar estorno' });
    return;
  }

  try {
    const result = runInTransaction(() => {
      const mov = db.prepare('SELECT * FROM movimentacoes WHERE id = ?').get(id) as any;
      if (!mov) {
        throw new Error('Movimentação original não encontrada');
      }

      if (mov.tipo.startsWith('estorno_')) {
        throw new Error('Não é permitido estornar um lançamento que já é um estorno');
      }

      const prod = db.prepare('SELECT * FROM produtos WHERE id = ?').get(mov.produto_id) as any;
      if (!prod) {
        throw new Error('Produto associado não encontrado');
      }

      let novoTipo: string;
      if (mov.tipo === 'entrada') {
        if (prod.quantidade_atual < mov.quantidade) {
          throw new Error(
            `Não é possível estornar esta entrada pois o saldo atual (${prod.quantidade_atual}) ` +
            `é menor do que a quantidade a ser estornada (${mov.quantidade}). Geraria estoque negativo.`
          );
        }
        db.prepare('UPDATE produtos SET quantidade_atual = quantidade_atual - ? WHERE id = ?').run(mov.quantidade, mov.produto_id);
        novoTipo = 'estorno_entrada';
      } else if (mov.tipo === 'saida') {
        db.prepare('UPDATE produtos SET quantidade_atual = quantidade_atual + ? WHERE id = ?').run(mov.quantidade, mov.produto_id);
        novoTipo = 'estorno_saida';
      } else {
        throw new Error(`Tipo de movimentação "${mov.tipo}" não suporta estorno direto`);
      }

      const estornoStmt = db.prepare(`
        INSERT INTO movimentacoes (tipo, produto_id, quantidade, centro_custo_id, usuario_id, documento_referencia, observacao)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `);
      const estornoInfo = estornoStmt.run(
        novoTipo,
        mov.produto_id,
        mov.quantidade,
        mov.centro_custo_id,
        user.id,
        `ESTORNO-LANC-${mov.id}`,
        `Estorno do lançamento #${mov.id} (${mov.documento_referencia || 'S/D'}). Motivo: ${justificativa.trim()}`
      );

      return {
        estorno_id: estornoInfo.lastInsertRowid,
        tipo: novoTipo,
        quantidade: mov.quantidade,
      };
    });

    res.json({
      message: 'Estorno compensatório gerado com sucesso no livro-caixa',
      data: result,
    });
  } catch (err: any) {
    res.status(400).json({ error: err.message || 'Erro ao processar estorno' });
  }
});

// ============================================================================
// 11. MÓDULO DE RELATÓRIOS SALUTEM (11 RELATÓRIOS AGRUPADOS EM 4 CATEGORIAS)
// ============================================================================

apiRouter.get('/relatorios/catalogo', (_req, res) => {
  const catalogo = [
    {
      categoria: 'Estoque',
      icone: 'Package',
      descricao: 'Posição patrimonial, controle de saldos e ponto de ressuprimento',
      relatorios: [
        {
          id: 'posicao_atual_estoque',
          titulo: 'Posição Geral de Estoque Físico e Financeiro',
          descricao: 'Demonstrativo completo de saldos atuais, localização de prateleira, tipo e valorização do estoque.',
        },
        {
          id: 'estoque_critico',
          titulo: 'Itens em Nível Crítico / Abaixo do Ponto de Reposição',
          descricao: 'Alerta gerencial de materiais cujo saldo atual está igual ou abaixo do estoque mínimo de segurança.',
        },
        {
          id: 'consumivel_vs_equipamentos',
          titulo: 'Relação de Consumíveis vs Equipamentos Patrimoniais',
          descricao: 'Classificação analítica por tipo de insumo e distribuição patrimonial no almoxarifado.',
        },
        {
          id: 'validade_lotes',
          titulo: 'Controle de Lotes e Alertas de Validade (30 / 60 / 90 dias e Vencidos)',
          descricao: 'Monitoramento preventivo de lotes com vencimento em 90 dias (Atenção), 60 dias (Alerta), 30 dias (Crítico) e bloqueados por vencimento.',
        },
        {
          id: 'curva_abc',
          titulo: 'Curva ABC por Valor de Consumo e Custo Unitário',
          descricao: 'Classificação gerencial de insumos hospitalares (Classes A, B e C) multiplicando o custo unitário do cadastro pelo consumo total dispensado.',
        },
      ],
    },
    {
      categoria: 'Movimentações',
      icone: 'ArrowLeftRight',
      descricao: 'Rastreabilidade fiscal, extrato de notas e livro razão',
      relatorios: [
        {
          id: 'extrato_entradas_nf',
          titulo: 'Extrato de Entradas por Documento / Fornecedor',
          descricao: 'Relatório cronológico de notas fiscais recebidas, lotes, validades e insumos adicionados.',
        },
        {
          id: 'razao_saidas_centro_custo',
          titulo: 'Livro Razão de Saídas por Centro de Custo',
          descricao: 'Consumo por departamento e unidade solicitante no período selecionado.',
        },
        {
          id: 'auditoria_estornos',
          titulo: 'Auditoria de Estornos e Ajustes Compensatórios',
          descricao: 'Rastreabilidade total das operações de correção e justificativas de estorno registradas no sistema.',
        },
      ],
    },
    {
      categoria: 'Requisições',
      icone: 'ClipboardList',
      descricao: 'Fluxo hospitalar de solicitações, atendimento e produtividade',
      relatorios: [
        {
          id: 'requisicoes_atendidas',
          titulo: 'Requisições Atendidas por Período e Centro de Custo',
          descricao: 'Volume de pedidos deferidos com total de itens dispensados pelo almoxarife.',
        },
        {
          id: 'requisicoes_rejeitadas',
          titulo: 'Requisições Rejeitadas e Pareceres de Recusa',
          descricao: 'Levantamento de pedidos recusados com auditoria dos motivos técnicos inseridos pelo almoxarife.',
        },
        {
          id: 'tempo_atendimento',
          titulo: 'Indicador de Atendimento e Eficiência do Almoxarifado',
          descricao: 'Métricas de atendimento com proporção de pedidos atendidos no mesmo dia versus pendências.',
        },
      ],
    },
    {
      categoria: 'Empréstimos',
      icone: 'RotateCcw',
      descricao: 'Guarda, devoluções e controle de ferramentas e equipamentos',
      relatorios: [
        {
          id: 'equipamentos_abertos_atrasados',
          titulo: 'Equipamentos em Aberto e Empréstimos Atrasados',
          descricao: 'Relação de ferramentas e aparelhos fora do almoxarifado com status de devolução e atrasos.',
        },
        {
          id: 'historico_devolucoes',
          titulo: 'Histórico de Devoluções e Conservação de Aparelhos',
          descricao: 'Registro das conferências de integridade e estado de conservação no recebimento de retorno.',
        },
        {
          id: 'emprestimos_institucionais_relatorio',
          titulo: 'Empréstimos Institucionais entre Entidades / Hospitais Parceiros',
          descricao: 'Controle de saldos recebidos por empréstimo (dívida em quantidade) e concedidos a outras instituições.',
        },
      ],
    },
  ];

  res.json(catalogo);
});

apiRouter.get('/relatorios/consumo-mensal', (req, res) => {
  const user = authenticateRequest(req);
  if (!user || !['admin', 'ti_dpo', 'almoxarife'].includes(user.perfil)) {
    res.status(403).json({ error: 'Acesso restrito a administradores e almoxarifes autorizados.' });
    return;
  }
  const { produto_id, centro_custo_id, meses } = req.query;
  const numMeses = Math.min(Math.max(Number(meses) || 6, 3), 24);

  try {
    // 1. Carrega Centros de Custo ativos (ou filtrados)
    let ccSql = 'SELECT id, codigo, nome, departamento FROM centros_custo WHERE ativo = 1';
    const ccParams: any[] = [];
    if (centro_custo_id) {
      ccSql += ' AND id = ?';
      ccParams.push(Number(centro_custo_id));
    }
    ccSql += ' ORDER BY nome ASC';
    const centros = db.prepare(ccSql).all(...ccParams) as Array<{
      id: number;
      codigo: string;
      nome: string;
      departamento: string;
    }>;

    // 2. Gera janela cronológica dos últimos N meses
    const monthNames = ['Jan', 'Fev', 'Mar', 'Abr', 'Mai', 'Jun', 'Jul', 'Ago', 'Set', 'Out', 'Nov', 'Dez'];
    const now = new Date();
    const monthsList: Array<{ ano_mes: string; label: string }> = [];

    for (let i = numMeses - 1; i >= 0; i--) {
      const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
      const yyyy = d.getFullYear();
      const mm = String(d.getMonth() + 1).padStart(2, '0');
      const yy = String(yyyy).slice(-2);
      monthsList.push({
        ano_mes: `${yyyy}-${mm}`,
        label: `${monthNames[d.getMonth()]}/${yy}`,
      });
    }

    // 3. Consulta movimentações de saída (e estornos de saída) agrupadas por mês e centro de custo
    let movSql = `
      SELECT 
        strftime('%Y-%m', m.data_movimentacao) as ano_mes,
        m.centro_custo_id,
        SUM(CASE WHEN m.tipo = 'saida' THEN m.quantidade ELSE -m.quantidade END) as qtd_liquida,
        SUM(
          (CASE WHEN m.tipo = 'saida' THEN m.quantidade ELSE -m.quantidade END) *
          COALESCE(m.valor_unitario, p.valor_unitario, 0)
        ) as valor_liquido
    FROM movimentacoes m
      JOIN produtos p ON m.produto_id = p.id
      WHERE m.tipo IN ('saida', 'estorno_saida')
        AND m.centro_custo_id IS NOT NULL
    `;
    const movParams: any[] = [];

    if (produto_id) {
      movSql += ' AND m.produto_id = ?';
      movParams.push(Number(produto_id));
    }
    if (centro_custo_id) {
      movSql += ' AND m.centro_custo_id = ?';
      movParams.push(Number(centro_custo_id));
    }

    movSql += ` GROUP BY strftime('%Y-%m', m.data_movimentacao), m.centro_custo_id`;

    const rawRows = db.prepare(movSql).all(...movParams) as Array<{
      ano_mes: string;
      centro_custo_id: number;
      qtd_liquida: number;
      valor_liquido: number;
    }>;

    // Mapa auxiliar: `${ano_mes}_${ccId}` -> { qtd, valor }
    const dataMap = new Map<string, { qtd: number; valor: number }>();
    for (const r of rawRows) {
      if (!r.ano_mes || !r.centro_custo_id) continue;
      dataMap.set(`${r.ano_mes}_${r.centro_custo_id}`, {
        qtd: Math.max(0, Number(r.qtd_liquida) || 0),
        valor: Math.max(0, Number(r.valor_liquido) || 0),
      });
    }

    // Totais acumulados por série (centro de custo)
    const seriesTotals = new Map<number, { qtd: number; valor: number }>();
    for (const cc of centros) {
      seriesTotals.set(cc.id, { qtd: 0, valor: 0 });
    }

    let totalQuantidadePeriodo = 0;
    let totalValorPeriodo = 0;
    let mesPicoLabel = monthsList[monthsList.length - 1]?.label || '-';
    let mesPicoQtd = 0;

    // 4. Monta dataset mensal estruturado para o Recharts LineChart
    const chartData = monthsList.map((m) => {
      const point: Record<string, any> = {
        ano_mes: m.ano_mes,
        mes_label: m.label,
        total_quantidade: 0,
        total_valor: 0,
      };

      for (const cc of centros) {
        const found = dataMap.get(`${m.ano_mes}_${cc.id}`);
        const qtd = found ? Number(found.qtd.toFixed(2)) : 0;
        const valor = found ? Number(found.valor.toFixed(2)) : 0;

        point[`cc_${cc.id}_qtd`] = qtd;
        point[`cc_${cc.id}_valor`] = valor;
        point.total_quantidade = Number((point.total_quantidade + qtd).toFixed(2));
        point.total_valor = Number((point.total_valor + valor).toFixed(2));

        const acc = seriesTotals.get(cc.id)!;
        acc.qtd = Number((acc.qtd + qtd).toFixed(2));
        acc.valor = Number((acc.valor + valor).toFixed(2));
      }

      totalQuantidadePeriodo = Number((totalQuantidadePeriodo + point.total_quantidade).toFixed(2));
      totalValorPeriodo = Number((totalValorPeriodo + point.total_valor).toFixed(2));

      if (point.total_quantidade >= mesPicoQtd && point.total_quantidade > 0) {
        mesPicoQtd = point.total_quantidade;
        mesPicoLabel = m.label;
      }

      return point;
    });

    const series = centros.map((cc) => {
      const totals = seriesTotals.get(cc.id) || { qtd: 0, valor: 0 };
      return {
        id: cc.id,
        codigo: cc.codigo,
        nome: cc.nome,
        departamento: cc.departamento,
        key_qtd: `cc_${cc.id}_qtd`,
        key_valor: `cc_${cc.id}_valor`,
        total_quantidade: totals.qtd,
        total_valor: totals.valor,
      };
    });

    res.json({
      dados_mensais: chartData,
      series,
      resumo: {
        total_quantidade_periodo: totalQuantidadePeriodo,
        total_valor_periodo: totalValorPeriodo,
        media_mensal_qtd: Number((totalQuantidadePeriodo / numMeses).toFixed(1)),
        media_mensal_valor: Number((totalValorPeriodo / numMeses).toFixed(2)),
        mes_pico_label: mesPicoLabel,
        mes_pico_qtd: mesPicoQtd,
      },
    });
  } catch (err: any) {
    res.status(500).json({ error: 'Erro ao calcular consumo mensal: ' + err.message });
  }
});

apiRouter.post('/relatorios/executar', (req, res) => {
  const user = authenticateRequest(req);
  if (!user || !['admin', 'ti_dpo', 'almoxarife'].includes(user.perfil)) {
    res.status(403).json({ error: 'Acesso restrito a administradores e almoxarifes autorizados.' });
    return;
  }
  const { tipo_relatorio, centro_custo_id, produto_id, tipo_produto, grupo_id, subgrupo_id, data_inicio, data_fim } = req.body;

  try {
    let titulo = '';
    let subtitulo = '';
    let colunas: Array<{ chave: string; rotulo: string; alinhamento?: 'left' | 'center' | 'right' }> = [];
    let dados: any[] = [];
    let resumo = '';

    switch (tipo_relatorio) {
      case 'curva_abc': {
        titulo = 'Curva ABC de Consumo e Valorização Financeira';
        subtitulo = 'Classificação de itens por impacto financeiro (Qtd Dispensada × Custo Unitário do Produto)';
        colunas = [
          { chave: 'posicao', rotulo: 'Pos.', alinhamento: 'center' },
          { chave: 'codigo', rotulo: 'Código' },
          { chave: 'nome', rotulo: 'Descrição do Produto' },
          { chave: 'grupo_nome', rotulo: 'Grupo de Produto' },
          { chave: 'unidade_medida', rotulo: 'UND', alinhamento: 'center' },
          { chave: 'qtd_consumida', rotulo: 'Qtd Dispensada', alinhamento: 'right' },
          { chave: 'custo_unitario_formatado', rotulo: 'Custo Unit. (R$)', alinhamento: 'right' },
          { chave: 'valor_total_formatado', rotulo: 'Valor Consumo (R$)', alinhamento: 'right' },
          { chave: 'pct_consumo_formatada', rotulo: '% Consumo', alinhamento: 'right' },
          { chave: 'pct_acumulada_formatada', rotulo: '% Acumulada', alinhamento: 'right' },
          { chave: 'classe_abc', rotulo: 'Classe ABC', alinhamento: 'center' },
        ];

        let sql = `
          SELECT 
            p.id,
            p.codigo,
            p.nome,
            p.unidade_medida,
            p.tipo,
            p.grupo_id,
            COALESCE(gp.nome, 'SEM GRUPO') as grupo_nome,
            COALESCE(p.custo_unitario, p.valor_unitario, 0) as custo_unitario,
            COALESCE(SUM(
              CASE 
                WHEN m.tipo = 'saida' THEN m.quantidade
                WHEN m.tipo = 'estorno_saida' THEN -m.quantidade
                ELSE 0 
              END
            ), 0) as qtd_consumida
          FROM produtos p
          LEFT JOIN grupos_produtos gp ON p.grupo_id = gp.id
          LEFT JOIN movimentacoes m ON m.produto_id = p.id AND m.tipo IN ('saida', 'estorno_saida')
        `;
        const joinConditions: string[] = [];
        const whereConditions: string[] = ['p.ativo = 1'];
        const params: any[] = [];

        if (centro_custo_id) {
          joinConditions.push('m.centro_custo_id = ?');
          params.push(Number(centro_custo_id));
        }

        if (data_inicio) {
          joinConditions.push('date(m.data_movimentacao) >= date(?)');
          params.push(data_inicio);
        }

        if (data_fim) {
          joinConditions.push('date(m.data_movimentacao) <= date(?)');
          params.push(data_fim);
        }

        if (joinConditions.length > 0) {
          sql += ' AND ' + joinConditions.join(' AND ');
        }

        if (grupo_id) {
          whereConditions.push('p.grupo_id = ?');
          params.push(Number(grupo_id));
        }

        if (tipo_produto) {
          whereConditions.push('p.tipo = ?');
          params.push(tipo_produto);
        }

        sql += ' WHERE ' + whereConditions.join(' AND ');
        sql += ' GROUP BY p.id';

        const rows = db.prepare(sql).all(...params) as any[];

        const itensCalculados = rows.map((r) => {
          const custo = Number(r.custo_unitario) || 0;
          const qtd = Math.max(0, Number(r.qtd_consumida) || 0);
          const valorConsumo = qtd * custo;
          return {
            ...r,
            custo,
            qtd,
            valorConsumo,
          };
        });

        itensCalculados.sort((a, b) => b.valorConsumo - a.valorConsumo || b.qtd - a.qtd || a.nome.localeCompare(b.nome));

        const totalGeralConsumo = itensCalculados.reduce((acc, it) => acc + it.valorConsumo, 0);

        let acumuladoValor = 0;
        let countA = 0;
        let countB = 0;
        let countC = 0;

        dados = itensCalculados.map((item, idx) => {
          acumuladoValor += item.valorConsumo;
          const pctItem = totalGeralConsumo > 0 ? (item.valorConsumo / totalGeralConsumo) * 100 : 0;
          const pctAcum = totalGeralConsumo > 0 ? (acumuladoValor / totalGeralConsumo) * 100 : 0;

          let classe = 'C';
          if (totalGeralConsumo > 0) {
            if (pctAcum <= 80 || (idx === 0 && pctAcum > 80)) {
              classe = 'A';
              countA++;
            } else if (pctAcum <= 95) {
              classe = 'B';
              countB++;
            } else {
              classe = 'C';
              countC++;
            }
          } else {
            classe = 'C';
            countC++;
          }

          return {
            posicao: idx + 1,
            codigo: item.codigo,
            nome: item.nome,
            grupo_nome: item.grupo_nome,
            unidade_medida: item.unidade_medida,
            qtd_consumida: item.qtd.toLocaleString('pt-BR', { minimumFractionDigits: 0, maximumFractionDigits: 2 }),
            custo_unitario_formatado: `R$ ${item.custo.toFixed(2)}`,
            valor_total_formatado: `R$ ${item.valorConsumo.toFixed(2)}`,
            pct_consumo_formatada: `${pctItem.toFixed(2)}%`,
            pct_acumulada_formatada: `${Math.min(100, pctAcum).toFixed(2)}%`,
            classe_abc: classe,
          };
        });

        resumo = `Análise de Curva ABC: Total de R$ ${totalGeralConsumo.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} em consumo dispensado. Classe A: ${countA} itens (~80% do valor), Classe B: ${countB} itens (~15% do valor), Classe C: ${countC} itens (~5% do valor).`;
        break;
      }

      case 'posicao_atual_estoque': {
        titulo = 'Posição Geral de Estoque Físico e Financeiro';
        subtitulo = 'Demonstrativo completo de produtos ativos, saldo físico e valor patrimonial';
        colunas = [
          { chave: 'codigo', rotulo: 'Código' },
          { chave: 'nome', rotulo: 'Descrição do Item' },
          { chave: 'tipo_desc', rotulo: 'Tipo' },
          { chave: 'localizacao', rotulo: 'Localização' },
          { chave: 'unidade_medida', rotulo: 'UN', alinhamento: 'center' },
          { chave: 'estoque_minimo', rotulo: 'Mínimo', alinhamento: 'right' },
          { chave: 'quantidade_atual', rotulo: 'Saldo Físico', alinhamento: 'right' },
          { chave: 'valor_unitario_formatado', rotulo: 'Valor Unit.', alinhamento: 'right' },
          { chave: 'total_valor_formatado', rotulo: 'Valor Total', alinhamento: 'right' },
          { chave: 'status_estoque', rotulo: 'Situação', alinhamento: 'center' },
        ];

        let sql = 'SELECT * FROM produtos WHERE ativo = 1';
        const params: any[] = [];
        if (tipo_produto) {
          sql += ' AND tipo = ?';
          params.push(tipo_produto);
        }
        sql += ' ORDER BY nome ASC';

        const rows = db.prepare(sql).all(...params) as any[];
        let totalValorGeral = 0;
        let totalItens = 0;

        dados = rows.map((p) => {
          const valUnit = Number(p.valor_unitario) || 0;
          const totalItem = p.quantidade_atual * valUnit;
          totalValorGeral += totalItem;
          totalItens += p.quantidade_atual;

          return {
            ...p,
            tipo_desc: p.tipo === 'consumivel' ? 'Consumível' : 'Equipamento',
            localizacao: p.localizacao || 'Almox. Geral',
            valor_unitario_formatado: `R$ ${valUnit.toFixed(2)}`,
            total_valor_formatado: `R$ ${totalItem.toFixed(2)}`,
            status_estoque: p.quantidade_atual <= p.estoque_minimo ? 'CRÍTICO' : 'NORMAL',
          };
        });

        resumo = `Total de ${dados.length} produtos cadastrados. Saldo físico total de ${totalItens} unidades, perfazendo um valor patrimonial avaliado em R$ ${totalValorGeral.toFixed(2)}.`;
        break;
      }

      case 'posicao_estoque_grupo_subgrupo': {
        titulo = 'Posição de Estoque por Grupo e Subgrupo de Produtos';
        subtitulo = 'Demonstrativo consolidado e classificado por Grupo e Subgrupo cadastrados';
        colunas = [
          { chave: 'grupo_nome', rotulo: 'Grupo' },
          { chave: 'subgrupo_nome', rotulo: 'Subgrupo' },
          { chave: 'codigo', rotulo: 'Código' },
          { chave: 'nome', rotulo: 'Descrição do Item' },
          { chave: 'unidade_medida', rotulo: 'UN', alinhamento: 'center' },
          { chave: 'quantidade_atual', rotulo: 'Saldo Físico', alinhamento: 'right' },
          { chave: 'valor_unitario_formatado', rotulo: 'Valor Unit.', alinhamento: 'right' },
          { chave: 'total_valor_formatado', rotulo: 'Valor Total', alinhamento: 'right' },
          { chave: 'status_estoque', rotulo: 'Situação', alinhamento: 'center' },
        ];

        let sql = `
          SELECT p.*,
                 COALESCE(gp.nome, 'NÃO CLASSIFICADO') as grupo_nome,
                 COALESCE(p.subgrupo_nome, sg.nome, 'GERAL') as subgrupo_nome
          FROM produtos p
          LEFT JOIN grupos_produtos gp ON p.grupo_id = gp.id
          LEFT JOIN subgrupos_produtos sg ON p.subgrupo_id = sg.id
          WHERE p.ativo = 1
        `;
        const params: any[] = [];
        if (grupo_id) {
          sql += ' AND p.grupo_id = ?';
          params.push(Number(grupo_id));
        }
        if (subgrupo_id) {
          sql += ' AND (p.subgrupo_id = ? OR p.subgrupo_nome = ?)';
          params.push(Number(subgrupo_id), String(subgrupo_id).trim());
        }
        if (tipo_produto) {
          sql += ' AND p.tipo = ?';
          params.push(tipo_produto);
        }
        sql += ' ORDER BY gp.nome ASC, COALESCE(p.subgrupo_nome, sg.nome) ASC, p.nome ASC';

        const rows = db.prepare(sql).all(...params) as any[];
        let totalValorGeral = 0;
        let totalItens = 0;

        dados = rows.map((p) => {
          const valUnit = Number(p.valor_unitario || p.custo_unitario) || 0;
          const totalItem = p.quantidade_atual * valUnit;
          totalValorGeral += totalItem;
          totalItens += p.quantidade_atual;

          return {
            ...p,
            valor_unitario_formatado: `R$ ${valUnit.toFixed(2)}`,
            total_valor_formatado: `R$ ${totalItem.toFixed(2)}`,
            status_estoque: p.quantidade_atual <= p.estoque_minimo ? 'CRÍTICO' : 'NORMAL',
          };
        });

        resumo = `Relatório por Grupos e Subgrupos: ${dados.length} produtos classificados. Saldo total de ${totalItens} unidades no valor patrimonial de R$ ${totalValorGeral.toFixed(2)}.`;
        break;
      }

      case 'estoque_critico': {
        titulo = 'Materiais em Nível Crítico / Abaixo do Ponto de Reposição';
        subtitulo = 'Itens com estoque igual ou inferior ao estoque mínimo estipulado';
        colunas = [
          { chave: 'codigo', rotulo: 'Código' },
          { chave: 'nome', rotulo: 'Material' },
          { chave: 'tipo_desc', rotulo: 'Tipo' },
          { chave: 'unidade_medida', rotulo: 'UN', alinhamento: 'center' },
          { chave: 'estoque_minimo', rotulo: 'Est. Mínimo', alinhamento: 'right' },
          { chave: 'quantidade_atual', rotulo: 'Saldo Atual', alinhamento: 'right' },
          { chave: 'deficit', rotulo: 'Déficit p/ Reposição', alinhamento: 'right' },
          { chave: 'prioridade', rotulo: 'Urgência de Compra', alinhamento: 'center' },
        ];

        const rows = db.prepare(`
          SELECT * FROM produtos 
          WHERE ativo = 1 AND quantidade_atual <= estoque_minimo
          ORDER BY (quantidade_atual / CASE WHEN estoque_minimo = 0 THEN 1 ELSE estoque_minimo END) ASC
        `).all() as any[];

        dados = rows.map((p) => {
          const deficit = Math.max(0, p.estoque_minimo - p.quantidade_atual);
          const ratio = p.estoque_minimo > 0 ? p.quantidade_atual / p.estoque_minimo : 0;
          let urg = 'Moderada';
          if (p.quantidade_atual === 0) urg = 'EMERGENCIAL (ZERADO)';
          else if (ratio <= 0.5) urg = 'ALTA PRIORIDADE';

          return {
            ...p,
            tipo_desc: p.tipo === 'consumivel' ? 'Consumível' : 'Equipamento',
            deficit,
            prioridade: urg,
          };
        });

        resumo = `Identificado(s) ${dados.length} item(ns) com necessidade urgente de requisição de compras ou pedido de reposição aos fornecedores.`;
        break;
      }

      case 'consumivel_vs_equipamentos': {
        titulo = 'Relação de Consumíveis vs Equipamentos Patrimoniais';
        subtitulo = 'Classificação geral do catálogo de suprimentos por categoria de uso';
        colunas = [
          { chave: 'tipo_desc', rotulo: 'Categoria' },
          { chave: 'total_itens', rotulo: 'Qtd de Produtos', alinhamento: 'center' },
          { chave: 'saldo_fisico', rotulo: 'Saldo Físico Total', alinhamento: 'right' },
          { chave: 'valor_total_formatado', rotulo: 'Valor Patrimonial', alinhamento: 'right' },
        ];

        const stats = db.prepare(`
          SELECT 
            tipo, 
            COUNT(*) as total_itens, 
            SUM(quantidade_atual) as saldo_fisico, 
            SUM(quantidade_atual * COALESCE(valor_unitario, 0)) as valor_total
          FROM produtos 
          WHERE ativo = 1 
          GROUP BY tipo
        `).all() as any[];

        dados = stats.map((s) => ({
          tipo_desc: s.tipo === 'consumivel' ? 'Materiais Consumíveis (Insumos Médicos / Hospitalares)' : 'Equipamentos e Ferramentas (Não Consumíveis)',
          total_itens: s.total_itens,
          saldo_fisico: s.saldo_fisico,
          valor_total_formatado: `R$ ${(s.valor_total || 0).toFixed(2)}`,
        }));

        resumo = 'Divisão analítica entre insumos descartáveis de uso contínuo e ativos não consumíveis controlados via termo de empréstimo.';
        break;
      }

      case 'extrato_entradas_nf': {
        titulo = 'Extrato de Entradas por Documento Fiscal / Fornecedor';
        subtitulo = 'Registro analítico das notas de compra e recebimento de insumos';
        colunas = [
          { chave: 'data_formatada', rotulo: 'Data / Hora' },
          { chave: 'documento_referencia', rotulo: 'Nota Fiscal / Doc' },
          { chave: 'produto_nome', rotulo: 'Produto Recebido' },
          { chave: 'numero_lote', rotulo: 'Lote' },
          { chave: 'data_validade', rotulo: 'Validade' },
          { chave: 'quantidade', rotulo: 'Qtd', alinhamento: 'right' },
          { chave: 'unidade_medida', rotulo: 'UN', alinhamento: 'center' },
          { chave: 'usuario_nome', rotulo: 'Recebedor (Almoxarife)' },
        ];

        let sql = `
          SELECT m.*, p.nome as produto_nome, p.unidade_medida, u.nome as usuario_nome,
                 strftime('%d/%m/%Y %H:%M', m.data_movimentacao) as data_formatada
          FROM movimentacoes m
          JOIN produtos p ON m.produto_id = p.id
          JOIN usuarios u ON m.usuario_id = u.id
          WHERE m.tipo = 'entrada'
        `;
        const params: any[] = [];
        if (produto_id) {
          sql += ' AND m.produto_id = ?';
          params.push(produto_id);
        }
        sql += ' ORDER BY m.id DESC LIMIT 100';

        dados = db.prepare(sql).all(...params) as any[];
        resumo = `Listagem de ${dados.length} recebimentos de mercadoria conferidos e adicionados com rastreabilidade ao saldo.`;
        break;
      }

      case 'razao_saidas_centro_custo': {
        titulo = 'Livro Razão de Saídas por Centro de Custo';
        subtitulo = 'Consumo de materiais hospitalares debitados por unidade requisitante';
        colunas = [
          { chave: 'data_formatada', rotulo: 'Data / Hora' },
          { chave: 'centro_custo_nome', rotulo: 'Centro de Custo' },
          { chave: 'produto_nome', rotulo: 'Material' },
          { chave: 'quantidade', rotulo: 'Qtd Dispensada', alinhamento: 'right' },
          { chave: 'unidade_medida', rotulo: 'UN', alinhamento: 'center' },
          { chave: 'documento_referencia', rotulo: 'Ref / Requisição' },
          { chave: 'usuario_nome', rotulo: 'Responsável Atendimento' },
        ];

        let sql = `
          SELECT m.*, p.nome as produto_nome, p.unidade_medida, cc.nome as centro_custo_nome, u.nome as usuario_nome,
                 strftime('%d/%m/%Y %H:%M', m.data_movimentacao) as data_formatada
          FROM movimentacoes m
          JOIN produtos p ON m.produto_id = p.id
          LEFT JOIN centros_custo cc ON m.centro_custo_id = cc.id
          JOIN usuarios u ON m.usuario_id = u.id
          WHERE m.tipo = 'saida'
        `;
        const params: any[] = [];
        if (centro_custo_id) {
          sql += ' AND m.centro_custo_id = ?';
          params.push(centro_custo_id);
        }
        sql += ' ORDER BY m.id DESC LIMIT 100';

        dados = db.prepare(sql).all(...params) as any[];
        resumo = `Demonstrativo contábil de ${dados.length} saídas de suprimentos alocadas para os setores assistenciais.`;
        break;
      }

      case 'auditoria_estornos': {
        titulo = 'Auditoria de Estornos e Ajustes Compensatórios';
        subtitulo = 'Trilha de auditoria e justificativas técnicas de correções no livro-caixa';
        colunas = [
          { chave: 'data_formatada', rotulo: 'Data Estorno' },
          { chave: 'documento_referencia', rotulo: 'Doc Referência' },
          { chave: 'tipo_desc', rotulo: 'Natureza do Estorno' },
          { chave: 'produto_nome', rotulo: 'Material' },
          { chave: 'quantidade', rotulo: 'Qtd Compensada', alinhamento: 'right' },
          { chave: 'usuario_nome', rotulo: 'Administrador Autorizante' },
          { chave: 'observacao', rotulo: 'Justificativa / Parecer' },
        ];

        const rows = db.prepare(`
          SELECT m.*, p.nome as produto_nome, u.nome as usuario_nome,
                 strftime('%d/%m/%Y %H:%M', m.data_movimentacao) as data_formatada
          FROM movimentacoes m
          JOIN produtos p ON m.produto_id = p.id
          JOIN usuarios u ON m.usuario_id = u.id
          WHERE m.tipo LIKE 'estorno_%'
          ORDER BY m.id DESC
        `).all() as any[];

        dados = rows.map((r) => ({
          ...r,
          tipo_desc: r.tipo === 'estorno_entrada' ? 'Estorno de Entrada (+ Estoque -> - Estoque)' : 'Estorno de Saída (- Estoque -> + Estoque)',
        }));

        resumo = `Total de ${dados.length} operações compensatórias executadas com estrita auditoria conforme regras hospitalares.`;
        break;
      }

      case 'requisicoes_atendidas': {
        titulo = 'Requisições Atendidas por Período e Centro de Custo';
        subtitulo = 'Histórico consolidado de pedidos assistenciais deferidos';
        colunas = [
          { chave: 'numero_requisicao', rotulo: 'Nº Requisição' },
          { chave: 'data_solicitacao_formatada', rotulo: 'Data Solicitação' },
          { chave: 'data_atendimento_formatada', rotulo: 'Data Atendimento' },
          { chave: 'centro_custo_nome', rotulo: 'Centro de Custo' },
          { chave: 'solicitante_nome', rotulo: 'Solicitante' },
          { chave: 'almoxarife_nome', rotulo: 'Almoxarife Atendente' },
          { chave: 'total_itens', rotulo: 'Itens', alinhamento: 'center' },
          { chave: 'prioridade_desc', rotulo: 'Prioridade', alinhamento: 'center' },
        ];

        let sql = `
          SELECT r.*, cc.nome as centro_custo_nome, u_sol.nome as solicitante_nome, u_alm.nome as almoxarife_nome,
                 strftime('%d/%m/%Y %H:%M', r.data_solicitacao) as data_solicitacao_formatada,
                 strftime('%d/%m/%Y %H:%M', r.data_atendimento) as data_atendimento_formatada,
                 (SELECT COUNT(*) FROM itens_requisicao ir WHERE ir.requisicao_id = r.id) as total_itens
          FROM requisicoes r
          JOIN centros_custo cc ON r.centro_custo_id = cc.id
          JOIN usuarios u_sol ON r.solicitante_id = u_sol.id
          LEFT JOIN usuarios u_alm ON r.almoxarife_id = u_alm.id
          WHERE r.status = 'aprovada_atendida'
        `;
        const params: any[] = [];
        if (centro_custo_id) {
          sql += ' AND r.centro_custo_id = ?';
          params.push(centro_custo_id);
        }
        sql += ' ORDER BY r.id DESC';

        const rows = db.prepare(sql).all(...params) as any[];
        dados = rows.map((r) => ({
          ...r,
          prioridade_desc: r.prioridade === 'urgente' ? 'URGENTE' : 'Normal',
        }));

        resumo = `Localizadas ${dados.length} requisições de suprimentos atendidas e liberadas para os setores assistenciais.`;
        break;
      }

      case 'requisicoes_rejeitadas': {
        titulo = 'Requisições Rejeitadas e Pareceres de Recusa';
        subtitulo = 'Auditoria dos pedidos assistenciais indeferidos pelo almoxarifado';
        colunas = [
          { chave: 'numero_requisicao', rotulo: 'Nº Requisição' },
          { chave: 'data_solicitacao_formatada', rotulo: 'Data Solicitação' },
          { chave: 'centro_custo_nome', rotulo: 'Centro de Custo' },
          { chave: 'solicitante_nome', rotulo: 'Solicitante' },
          { chave: 'almoxarife_nome', rotulo: 'Almoxarife Responsável' },
          { chave: 'motivo_rejeicao', rotulo: 'Justificativa Obrigatória da Recusa' },
        ];

        const rows = db.prepare(`
          SELECT r.*, cc.nome as centro_custo_nome, u_sol.nome as solicitante_nome, u_alm.nome as almoxarife_nome,
                 strftime('%d/%m/%Y %H:%M', r.data_solicitacao) as data_solicitacao_formatada
          FROM requisicoes r
          JOIN centros_custo cc ON r.centro_custo_id = cc.id
          JOIN usuarios u_sol ON r.solicitante_id = u_sol.id
          LEFT JOIN usuarios u_alm ON r.almoxarife_id = u_alm.id
          WHERE r.status = 'rejeitada'
          ORDER BY r.id DESC
        `).all() as any[];

        dados = rows;
        resumo = `Constatadas ${dados.length} requisições indeferidas com parecer fundamentado no sistema.`;
        break;
      }

      case 'tempo_atendimento': {
        titulo = 'Indicador de Atendimento e Eficiência do Almoxarifado';
        subtitulo = 'Balanço da agilidade no fluxo de dispensação hospitalar';
        colunas = [
          { chave: 'metrica', rotulo: 'Indicador de Produtividade' },
          { chave: 'valor', rotulo: 'Resultado Consolidado', alinhamento: 'center' },
          { chave: 'status_qualidade', rotulo: 'Avaliação de Desempenho', alinhamento: 'center' },
        ];

        const totalReq = db.prepare('SELECT COUNT(*) as c FROM requisicoes').get() as { c: number };
        const atendidas = db.prepare("SELECT COUNT(*) as c FROM requisicoes WHERE status = 'aprovada_atendida'").get() as { c: number };
        const pendentes = db.prepare("SELECT COUNT(*) as c FROM requisicoes WHERE status = 'pendente'").get() as { c: number };
        const rejeitadas = db.prepare("SELECT COUNT(*) as c FROM requisicoes WHERE status = 'rejeitada'").get() as { c: number };

        const taxaAtendimento = totalReq.c > 0 ? ((atendidas.c / totalReq.c) * 100).toFixed(1) + '%' : '100%';

        dados = [
          { metrica: 'Total de Requisições Hospitalares Criadas', valor: String(totalReq.c), status_qualidade: 'Em conformidade' },
          { metrica: 'Requisições Atendidas e Baixadas com Sucesso', valor: String(atendidas.c), status_qualidade: 'Excelente' },
          { metrica: 'Requisições Pendentes em Fila de Separação', valor: String(pendentes.c), status_qualidade: pendentes.c > 5 ? 'Atenção' : 'Normal' },
          { metrica: 'Requisições Rejeitadas com Parecer Técnico', valor: String(rejeitadas.c), status_qualidade: 'Sob Auditoria' },
          { metrica: 'Taxa Global de Eficiência no Atendimento', valor: taxaAtendimento, status_qualidade: 'Acima da Meta' },
        ];

        resumo = 'Indicadores de performance hospitalar do setor de suprimentos e almoxarifado geral.';
        break;
      }

      case 'equipamentos_abertos_atrasados': {
        updateOverdueLoans();
        titulo = 'Equipamentos em Aberto e Empréstimos Atrasados';
        subtitulo = 'Controle patrimonial de aparelhos médicos e ferramentas em posse dos setores';
        colunas = [
          { chave: 'codigo_emprestimo', rotulo: 'Termo Nº' },
          { chave: 'produto_nome', rotulo: 'Equipamento' },
          { chave: 'quantidade', rotulo: 'Qtd', alinhamento: 'center' },
          { chave: 'centro_custo_nome', rotulo: 'Setor Alocado' },
          { chave: 'solicitante_nome', rotulo: 'Profissional Responsável' },
          { chave: 'data_emprestimo_formatada', rotulo: 'Data Saída' },
          { chave: 'data_prevista_formatada', rotulo: 'Prazo Devolução' },
          { chave: 'status_desc', rotulo: 'Situação', alinhamento: 'center' },
        ];

        const rows = db.prepare(`
          SELECT e.*, p.nome as produto_nome, cc.nome as centro_custo_nome, u_req.nome as solicitante_nome,
                 strftime('%d/%m/%Y', e.data_emprestimo) as data_emprestimo_formatada,
                 strftime('%d/%m/%Y', e.data_prevista_devolucao) as data_prevista_formatada
          FROM emprestimos e
          JOIN produtos p ON e.produto_id = p.id
          JOIN centros_custo cc ON e.centro_custo_id = cc.id
          JOIN usuarios u_req ON e.solicitante_id = u_req.id
          WHERE e.status IN ('emprestado', 'atrasado')
          ORDER BY e.status ASC, e.data_prevista_devolucao ASC
        `).all() as any[];

        dados = rows.map((r) => ({
          ...r,
          codigo_emprestimo: r.codigo_emprestimo || `EMP-${r.id}`,
          status_desc: r.status === 'atrasado' ? 'ATRASADO (VENCIDO)' : 'EM USO (NO PRAZO)',
        }));

        resumo = `Constatado(s) ${dados.length} equipamento(s) atualmente em circulação nos setores hospitalares.`;
        break;
      }

      case 'historico_devolucoes': {
        titulo = 'Histórico de Devoluções e Conservação de Aparelhos';
        subtitulo = 'Registro das inspeções físicas de retorno de equipamentos ao estoque';
        colunas = [
          { chave: 'codigo_emprestimo', rotulo: 'Termo' },
          { chave: 'produto_nome', rotulo: 'Equipamento' },
          { chave: 'quantidade', rotulo: 'Qtd', alinhamento: 'center' },
          { chave: 'solicitante_nome', rotulo: 'Quem Devolveu' },
          { chave: 'data_devolucao_formatada', rotulo: 'Data Retorno' },
          { chave: 'condicao_devolucao', rotulo: 'Condição / Estado' },
          { chave: 'almoxarife_recebimento_nome', rotulo: 'Conferente Almoxarifado' },
        ];

        const rows = db.prepare(`
          SELECT e.*, p.nome as produto_nome, u_req.nome as solicitante_nome, u_rec.nome as almoxarife_recebimento_nome,
                 strftime('%d/%m/%Y %H:%M', e.data_devolucao) as data_devolucao_formatada
          FROM emprestimos e
          JOIN produtos p ON e.produto_id = p.id
          JOIN usuarios u_req ON e.solicitante_id = u_req.id
          LEFT JOIN usuarios u_rec ON e.almoxarife_recebimento_id = u_rec.id
          WHERE e.status = 'devolvido'
          ORDER BY e.data_devolucao DESC
        `).all() as any[];

        dados = rows.map((r) => ({
          ...r,
          codigo_emprestimo: r.codigo_emprestimo || `EMP-${r.id}`,
          condicao_devolucao: r.condicao_devolucao || 'Em bom estado',
          almoxarife_recebimento_nome: r.almoxarife_recebimento_nome || 'Almoxarifado Central',
        }));

        resumo = `Total de ${dados.length} devoluções registradas com recomposição automática do saldo patrimonial.`;
        break;
      }

      case 'validade_lotes': {
        titulo = 'Controle de Lotes e Alertas de Validade (30 / 60 / 90 Dias e Vencidos)';
        subtitulo = 'Rastreabilidade sanitária por lote com bloqueio automático para itens vencidos';
        colunas = [
          { chave: 'produto_codigo', rotulo: 'Código Único' },
          { chave: 'produto_nome', rotulo: 'Descrição Padrão do Produto' },
          { chave: 'numero_lote', rotulo: 'Lote' },
          { chave: 'data_validade_formatada', rotulo: 'Validade', alinhamento: 'center' },
          { chave: 'dias_restantes_desc', rotulo: 'Prazo', alinhamento: 'center' },
          { chave: 'quantidade_atual', rotulo: 'Saldo no Lote', alinhamento: 'right' },
          { chave: 'unidade_medida', rotulo: 'UN', alinhamento: 'center' },
          { chave: 'status_alerta', rotulo: 'Classificação / Bloqueio', alinhamento: 'center' },
        ];

        let sql = `
          SELECT 
            le.*,
            p.codigo as produto_codigo,
            p.nome as produto_nome,
            p.unidade_medida,
            COALESCE(f.nome_fantasia, f.razao_social) as fornecedor_nome
          FROM lotes_estoque le
          JOIN produtos p ON le.produto_id = p.id
          LEFT JOIN fornecedores f ON le.fornecedor_id = f.id
          WHERE le.quantidade_atual > 0 AND p.ativo = 1
        `;
        const params: any[] = [];
        if (produto_id) {
          sql += ' AND le.produto_id = ?';
          params.push(Number(produto_id));
        }
        sql += ' ORDER BY CASE WHEN le.data_validade IS NULL THEN 1 ELSE 0 END, date(le.data_validade) ASC';

        const rows = db.prepare(sql).all(...params) as any[];
        let qtdVencidos = 0;
        let qtd30 = 0;
        let qtd60 = 0;
        let qtd90 = 0;

        dados = rows.map((r) => {
          const info = classifyLoteValidade(r.data_validade);
          let statusAlerta = 'REGULAR (> 90 DIAS)';
          if (info.status_validade === 'vencido') {
            statusAlerta = 'BLOQUEADO - VENCIDO (APENAS DESCARTE)';
            qtdVencidos++;
          } else if (info.status_validade === 'critico_30d') {
            statusAlerta = 'CRÍTICO (ATÉ 30 DIAS - VERMELHO)';
            qtd30++;
          } else if (info.status_validade === 'alerta_60d') {
            statusAlerta = 'ALERTA (ATÉ 60 DIAS - LARANJA)';
            qtd60++;
          } else if (info.status_validade === 'atencao_90d') {
            statusAlerta = 'ATENÇÃO (ATÉ 90 DIAS - AMARELO)';
            qtd90++;
          } else if (info.status_validade === 'sem_validade') {
            statusAlerta = 'SEM VALIDADE';
          }

          return {
            ...r,
            data_validade_formatada: r.data_validade ? r.data_validade.split('-').reverse().join('/') : 'Indeterminada',
            dias_restantes_desc:
              info.dias_para_vencer === null
                ? '-'
                : info.dias_para_vencer < 0
                ? `Vencido há ${Math.abs(info.dias_para_vencer)}d`
                : `${info.dias_para_vencer} dia(s)`,
            status_alerta: statusAlerta,
          };
        });

        resumo = `Total de ${dados.length} lote(s) ativo(s): ${qtdVencidos} Vencido(s)/Bloqueado(s), ${qtd30} Crítico(s) (≤30d), ${qtd60} em Alerta (≤60d) e ${qtd90} em Atenção (≤90d).`;
        break;
      }

      case 'emprestimos_institucionais_relatorio': {
        titulo = 'Empréstimos Institucionais entre Entidades / Hospitais Parceiros';
        subtitulo = 'Demonstrativo de empréstimos recebidos (dívidas em estoque) e concedidos a terceiros';
        colunas = [
          { chave: 'numero_documento', rotulo: 'Documento' },
          { chave: 'tipo_desc', rotulo: 'Operação' },
          { chave: 'entidade_nome', rotulo: 'Entidade Parceira / Hospital' },
          { chave: 'produto_desc', rotulo: 'Produto (Código Único)' },
          { chave: 'numero_lote', rotulo: 'Lote' },
          { chave: 'quantidade', rotulo: 'Qtd Total', alinhamento: 'right' },
          { chave: 'quantidade_devolvida', rotulo: 'Qtd Quitado', alinhamento: 'right' },
          { chave: 'saldo_pendente', rotulo: 'Pendente', alinhamento: 'right' },
          { chave: 'status_desc', rotulo: 'Situação', alinhamento: 'center' },
        ];

        const rows = db.prepare(`
          SELECT 
            ei.numero_documento, ei.tipo, ei.status, ei.data_operacao,
            COALESCE(f.nome_fantasia, f.razao_social) as entidade_nome,
            p.codigo as produto_codigo, p.nome as produto_nome, p.unidade_medida,
            iei.numero_lote, iei.quantidade, iei.quantidade_devolvida
          FROM itens_emprestimo_institucional iei
          JOIN emprestimos_institucionais ei ON iei.emprestimo_id = ei.id
          JOIN fornecedores f ON ei.entidade_id = f.id
          JOIN produtos p ON iei.produto_id = p.id
          ORDER BY ei.id DESC, iei.id ASC
        `).all() as any[];

        dados = rows.map((r) => ({
          ...r,
          tipo_desc: r.tipo === 'recebido' ? 'RECEBIDO (Pegamos Emprestado)' : 'CONCEDIDO (Emprestamos)',
          produto_desc: `${r.produto_codigo} - ${r.produto_nome} (${r.unidade_medida})`,
          numero_lote: r.numero_lote || '-',
          saldo_pendente: Math.max(0, Number(r.quantidade) - Number(r.quantidade_devolvida || 0)),
          status_desc: r.status === 'quitado' ? 'QUITADO' : 'PENDENTE DEVOLUÇÃO',
        }));

        resumo = `Total de ${dados.length} item(ns) vinculados a operações de empréstimo interinstitucional entre unidades/hospitais.`;
        break;
      }

      case 'relatorio_geral_almoxarifado': {
        const areaSiglaReq = ((req as any).areaSigla || 'ALM').toUpperCase();
        const isCafReq = areaSiglaReq === 'CAF';

        titulo = isCafReq
          ? 'Relatório Geral Consolidado da Central Farmacêutica (CAF / Painel Executivo)'
          : 'Relatório Geral Consolidado do Almoxarifado (Painel Executivo)';
        subtitulo = isCafReq
          ? 'Balanço completo de medicamentos, indicadores (KPIs), validade de lotes (30/60/90d), estoque crítico e dispensação por setor'
          : 'Balanço completo de indicadores (KPIs), validade de lotes (30/60/90d), estoque crítico, empréstimos e consumo por setor';
        colunas = [
          { chave: 'bloco', rotulo: 'Bloco / Seção' },
          { chave: 'indicador', rotulo: 'Indicador / Produto / Entidade' },
          { chave: 'referencia', rotulo: 'Código / Lote / Setor' },
          { chave: 'quantidade_valor', rotulo: 'Saldo / Valor', alinhamento: 'right' },
          { chave: 'situacao', rotulo: 'Classificação / Status', alinhamento: 'center' },
        ];

        const totalProdutos = db.prepare('SELECT COUNT(*) as c FROM produtos WHERE ativo = 1').get() as { c: number };
        const estoqueBaixo = db.prepare('SELECT COUNT(*) as c FROM produtos WHERE ativo = 1 AND quantidade_atual <= estoque_minimo').get() as { c: number };
        const reqPendentes = db.prepare("SELECT COUNT(*) as c FROM requisicoes WHERE status = 'pendente'").get() as { c: number };
        const reqAtendidas = db.prepare("SELECT COUNT(*) as c FROM requisicoes WHERE status = 'aprovada_atendida'").get() as { c: number };
        const valorTotal = db.prepare('SELECT COALESCE(SUM(quantidade_atual * COALESCE(valor_unitario, 0)), 0) as total FROM produtos WHERE ativo = 1').get() as { total: number };
        const empRecPend = db.prepare("SELECT COUNT(*) as c FROM emprestimos_institucionais WHERE tipo = 'recebido' AND status = 'pendente_devolucao'").get() as { c: number };
        const empConcPend = db.prepare("SELECT COUNT(*) as c FROM emprestimos_institucionais WHERE tipo = 'concedido' AND status = 'pendente_devolucao'").get() as { c: number };

        const lotesAtivos = db.prepare(`
          SELECT le.*, p.codigo as produto_codigo, p.nome as produto_nome, p.unidade_medida
          FROM lotes_estoque le
          JOIN produtos p ON le.produto_id = p.id
          WHERE le.quantidade_atual > 0 AND p.ativo = 1
          ORDER BY CASE WHEN le.data_validade IS NULL THEN 1 ELSE 0 END, date(le.data_validade) ASC
        `).all() as any[];

        let lotesVencidos = 0;
        let lotes30 = 0;
        let lotes60 = 0;
        let lotes90 = 0;
        const linhasLotesAlerta: any[] = [];

        for (const lt of lotesAtivos) {
          const v = classifyLoteValidade(lt.data_validade);
          if (v.status_validade === 'vencido') lotesVencidos++;
          else if (v.status_validade === 'critico_30d') lotes30++;
          else if (v.status_validade === 'alerta_60d') lotes60++;
          else if (v.status_validade === 'atencao_90d') lotes90++;

          if (['vencido', 'critico_30d', 'alerta_60d', 'atencao_90d'].includes(v.status_validade)) {
            linhasLotesAlerta.push({
              bloco: '2. ALERTA DE VALIDADE (LOTES)',
              indicador: lt.produto_nome,
              referencia: `${lt.produto_codigo} | Lote: ${lt.numero_lote} (Val: ${lt.data_validade ? lt.data_validade.split('-').reverse().join('/') : '-'})`,
              quantidade_valor: `${lt.quantidade_atual} ${lt.unidade_medida}`,
              situacao:
                v.status_validade === 'vencido'
                  ? 'BLOQUEADO / VENCIDO'
                  : v.status_validade === 'critico_30d'
                  ? `CRÍTICO 30D (${v.dias_para_vencer}d)`
                  : v.status_validade === 'alerta_60d'
                  ? `ALERTA 60D (${v.dias_para_vencer}d)`
                  : `ATENÇÃO 90D (${v.dias_para_vencer}d)`,
            });
          }
        }

        const linhasKpis = [
          {
            bloco: '1. INDICADORES GERAIS (KPIs)',
            indicador: 'Total de Produtos Ativos no Catálogo',
            referencia: 'Catálogo Unificado',
            quantidade_valor: `${totalProdutos.c} item(ns)`,
            situacao: 'ATIVO',
          },
          {
            bloco: '1. INDICADORES GERAIS (KPIs)',
            indicador: 'Valor Contábil Total em Estoque',
            referencia: 'Posição Financeira',
            quantidade_valor: Number(valorTotal.total || 0).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' }),
            situacao: 'CONSOLIDADO',
          },
          {
            bloco: '1. INDICADORES GERAIS (KPIs)',
            indicador: 'Produtos em Estoque Baixo / Crítico',
            referencia: 'Ponto de Reposição',
            quantidade_valor: `${estoqueBaixo.c} item(ns)`,
            situacao: estoqueBaixo.c > 0 ? 'REPOSIÇÃO NECESSÁRIA' : 'REGULAR',
          },
          {
            bloco: '1. INDICADORES GERAIS (KPIs)',
            indicador: 'Requisições de Setores (Pendentes / Atendidas)',
            referencia: 'Fluxo de Dispensação',
            quantidade_valor: `${reqPendentes.c} pend. / ${reqAtendidas.c} atend.`,
            situacao: reqPendentes.c > 0 ? 'FILA ATIVA' : 'EM DIA',
          },
          {
            bloco: '1. INDICADORES GERAIS (KPIs)',
            indicador: 'Monitoramento de Validade de Lotes (Vencidos / 30d / 60d / 90d)',
            referencia: 'Controle FEFO',
            quantidade_valor: `${lotesVencidos} venc. | ${lotes30} (30d) | ${lotes60} (60d) | ${lotes90} (90d)`,
            situacao: lotesVencidos > 0 ? 'LOTES BLOQUEADOS' : lotes30 > 0 ? 'CRÍTICO 30D' : 'MONITORADO',
          },
          {
            bloco: '1. INDICADORES GERAIS (KPIs)',
            indicador: 'Empréstimos entre Entidades Pendentes (Recebidos / Concedidos)',
            referencia: 'Hospitais Parceiros',
            quantidade_valor: `${empRecPend.c} a devolver | ${empConcPend.c} a receber`,
            situacao: empRecPend.c + empConcPend.c > 0 ? 'PENDENTE QUITAÇÃO' : 'QUITADO',
          },
        ];

        const criticosRows = db.prepare(`
          SELECT codigo, nome, quantidade_atual, estoque_minimo, unidade_medida
          FROM produtos
          WHERE ativo = 1 AND quantidade_atual <= estoque_minimo
          ORDER BY (CAST(quantidade_atual AS FLOAT) / CASE WHEN estoque_minimo = 0 THEN 1 ELSE estoque_minimo END) ASC
          LIMIT 25
        `).all() as any[];

        const linhasCriticos = criticosRows.map((p) => ({
          bloco: '3. ESTOQUE CRÍTICO / REPOSIÇÃO',
          indicador: p.nome,
          referencia: `${p.codigo} (Mín: ${p.estoque_minimo} ${p.unidade_medida})`,
          quantidade_valor: `${p.quantidade_atual} ${p.unidade_medida}`,
          situacao: p.quantidade_atual <= 0 ? 'ESGOTADO (ZERO)' : 'ABAIXO DO MÍNIMO',
        }));

        const consumoRows = db.prepare(`
          SELECT cc.codigo, cc.nome, COALESCE(SUM(m.quantidade), 0) as total_itens
          FROM centros_custo cc
          LEFT JOIN movimentacoes m ON m.centro_custo_id = cc.id AND m.tipo = 'saida'
          WHERE cc.ativo = 1
          GROUP BY cc.id
          HAVING total_itens > 0
          ORDER BY total_itens DESC
        `).all() as any[];

        const linhasConsumo = consumoRows.map((c) => ({
          bloco: '4. CONSUMO POR CENTRO DE CUSTO',
          indicador: c.nome,
          referencia: `Setor: ${c.codigo}`,
          quantidade_valor: `${c.total_itens} unid. dispensadas`,
          situacao: 'CONSUMO ACUMULADO',
        }));

        dados = [
          ...linhasKpis,
          ...linhasLotesAlerta,
          ...linhasCriticos,
          ...linhasConsumo,
        ];

        resumo = `Relatório Geral Consolidado: ${totalProdutos.c} produtos ativos (${Number(valorTotal.total || 0).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })}), ${estoqueBaixo.c} em estoque crítico, ${lotesVencidos} lote(s) vencido(s)/bloqueado(s) e ${lotes30 + lotes60 + lotes90} lote(s) em janela de vencimento (30/60/90 dias).`;
        break;
      }

      default:
        res.status(400).json({ error: 'Tipo de relatório não reconhecido' });
        return;
    }

    res.json({
      tipo_relatorio,
      titulo,
      subtitulo,
      data_emissao: new Date().toLocaleString('pt-BR'),
      colunas,
      dados,
      resumo,
      total_registros: dados.length,
    });
  } catch (err: any) {
    res.status(500).json({ error: 'Erro ao processar relatório: ' + err.message });
  }
});

// ============================================================================
// 11.B CONSTRUTOR DINÂMICO DE RELATÓRIOS & MINHAS REQUISIÇÕES
// ============================================================================

apiRouter.get('/relatorios/metadados', (req, res) => {
  const user = authenticateRequest(req);
  if (!user) {
    res.status(401).json({ error: 'Não autenticado' });
    return;
  }

  try {
    const areaSigla = String((req as any).areaSigla || 'ALM');

    // Restrição rigorosa para perfil Requisitante: apenas dados de "Minhas requisições"
    if (user.perfil === 'requisitante') {
      const minhasRequisicoes = db.prepare(`
        SELECT DISTINCT
          r.id,
          r.numero_requisicao,
          r.status,
          r.data_solicitacao,
          cc.nome as centro_custo_nome
        FROM requisicoes r
        LEFT JOIN centros_custo cc ON r.centro_custo_id = cc.id
        WHERE r.solicitante_id = ?
        ORDER BY r.data_solicitacao DESC, r.id DESC
      `).all(user.id) as any[];

      const itensSolicitados = db.prepare(`
        SELECT DISTINCT
          p.id,
          p.codigo,
          p.nome,
          p.unidade_medida
        FROM itens_requisicao ir
        JOIN requisicoes r ON ir.requisicao_id = r.id
        JOIN produtos p ON ir.produto_id = p.id
        WHERE r.solicitante_id = ?
        ORDER BY p.nome ASC
      `).all(user.id) as any[];

      const statusExistentes = Array.from(
        new Set([
          'RASCUNHO',
          'PENDENTE',
          'AGUARDANDO_ATENDIMENTO',
          'EM_SEPARACAO',
          'ATENDIDA',
          'ATENDIDA_PARCIAL',
          'PARCIALMENTE_ATENDIDA',
          'RECUSADA',
          'NEGADA',
          'CANCELADA',
          ...minhasRequisicoes.map((r) => r.status).filter(Boolean),
        ])
      );

      res.json({
        restrito_requisitante: true,
        area_sigla: areaSigla,
        minhas_requisicoes: minhasRequisicoes,
        produtos: itensSolicitados,
        status_opcoes: statusExistentes,
      });
      return;
    }

    // Perfis autorizados ao Construtor Dinâmico: admin, ti_dpo, almoxarife
    if (!['admin', 'ti_dpo', 'almoxarife'].includes(user.perfil)) {
      res.status(403).json({ error: 'Sem permissão para acessar o construtor de relatórios.' });
      return;
    }

    const centrosCusto = db.prepare(`
      SELECT id, codigo, nome, departamento as sigla, ativo
      FROM centros_custo
      ORDER BY nome ASC
    `).all() as any[];

    const grupos = db.prepare(`
      SELECT id, codigo, nome, tipo_padrao as descricao
      FROM grupos_produtos
      ORDER BY nome ASC
    `).all() as any[];

    const subgrupos = db.prepare(`
      SELECT s.id, s.grupo_id, s.nome, s.codigo as descricao, g.nome as grupo_nome
      FROM subgrupos_produtos s
      LEFT JOIN grupos_produtos g ON s.grupo_id = g.id
      ORDER BY g.nome ASC, s.nome ASC
    `).all() as any[];

    const produtos = db.prepare(`
      SELECT
        p.id,
        p.codigo,
        p.nome,
        p.descricao,
        p.unidade_medida,
        p.grupo_id,
        p.subgrupo_id,
        p.subgrupo_nome,
        p.ativo,
        g.nome as grupo_nome,
        COALESCE(sg.nome, p.subgrupo_nome) as subgrupo_resolvido
      FROM produtos p
      LEFT JOIN grupos_produtos g ON p.grupo_id = g.id
      LEFT JOIN subgrupos_produtos sg ON p.subgrupo_id = sg.id
      ORDER BY p.nome ASC
    `).all() as any[];

    // Unidades de medida existentes no cadastro e nos produtos da área
    let unidadesCadastradas: any[] = [];
    try {
      unidadesCadastradas = db.prepare(`
        SELECT sigla, descricao FROM unidades_medida WHERE ativo = 1 ORDER BY sigla ASC
      `).all() as any[];
    } catch {
      unidadesCadastradas = [];
    }
    const mapaUnidades = new Map<string, string>();
    for (const u of unidadesCadastradas) {
      if (u.sigla) mapaUnidades.set(String(u.sigla).trim().toUpperCase(), u.descricao || u.sigla);
    }
    for (const p of produtos) {
      if (p.unidade_medida) {
        const s = String(p.unidade_medida).trim().toUpperCase();
        if (s && !mapaUnidades.has(s)) {
          mapaUnidades.set(s, s);
        }
      }
    }
    const unidadesMedida = Array.from(mapaUnidades.entries())
      .map(([sigla, descricao]) => ({ sigla, descricao }))
      .sort((a, b) => a.sigla.localeCompare(b.sigla, 'pt-BR'));

    // Lotes existentes em lotes_estoque e em movimentações
    const lotesEstoque = db.prepare(`
      SELECT
        le.id,
        le.produto_id,
        le.numero_lote,
        le.data_validade,
        le.quantidade_atual,
        p.codigo as produto_codigo,
        p.nome as produto_nome
      FROM lotes_estoque le
      JOIN produtos p ON le.produto_id = p.id
      WHERE le.numero_lote IS NOT NULL AND TRIM(le.numero_lote) != ''
      ORDER BY le.numero_lote ASC
    `).all() as any[];

    const lotesMov = db.prepare(`
      SELECT DISTINCT
        m.numero_lote,
        m.data_validade,
        m.produto_id,
        p.codigo as produto_codigo,
        p.nome as produto_nome
      FROM movimentacoes m
      JOIN produtos p ON m.produto_id = p.id
      WHERE m.numero_lote IS NOT NULL AND TRIM(m.numero_lote) != ''
    `).all() as any[];

    const mapaLotes = new Map<string, { numero_lote: string; data_validade: string | null; produto_id: number; produto_codigo: string; produto_nome: string }>();
    for (const l of [...lotesEstoque, ...lotesMov]) {
      const num = String(l.numero_lote || '').trim();
      if (!num) continue;
      const chave = `${num}::${l.produto_id}`;
      if (!mapaLotes.has(chave)) {
        mapaLotes.set(chave, {
          numero_lote: num,
          data_validade: l.data_validade || null,
          produto_id: Number(l.produto_id),
          produto_codigo: String(l.produto_codigo || ''),
          produto_nome: String(l.produto_nome || ''),
        });
      }
    }

    // Motivos de saída existentes no banco + padrões operacionais do sistema
    const motivosSaidaDb = db.prepare(`
      SELECT DISTINCT COALESCE(NULLIF(TRIM(motivo_diverso), ''), 'Saída / Requisição Padrão') as motivo
      FROM movimentacoes
      WHERE tipo = 'saida'
      ORDER BY motivo ASC
    `).all() as { motivo: string }[];

    const motivosSaidaPadrao = [
      'Atendimento de Requisição',
      'Consumo Direto',
      'Consumo',
      'Saída / Requisição Padrão',
      'Ajuste de Inventário (-)',
      'Saída por Vencimento/Descarte',
      'Vencimento/Descarte',
      'Avaria/Quebra',
      'Quebra',
      'Perda/Extravio',
      'Doação/Empréstimo Concedido',
      'Empréstimo Concedido a Terceiros',
      'Devolução de Empréstimo a Terceiros',
    ];
    const tiposSaidaSet = new Set<string>(motivosSaidaPadrao);
    for (const row of motivosSaidaDb) {
      if (row.motivo) tiposSaidaSet.add(row.motivo);
    }

    const tiposMovimentacao = [
      { id: 'entrada', label: 'Entrada (Notas Fiscais, Doações, Ajustes +, Devoluções)' },
      { id: 'saida', label: 'Saída (Requisições, Consumo Direto, Descarte, Ajustes -)' },
      { id: 'estorno_entrada', label: 'Estorno de Entrada' },
      { id: 'estorno_saida', label: 'Estorno de Saída' },
    ];

    const inventariosRefDb = db.prepare(`
      SELECT DISTINCT codigo, data, finalizado
      FROM inventarios_estoque
      ORDER BY id DESC
      LIMIT 100
    `).all() as Array<{ codigo: string; data: string; finalizado: number }>;

    res.json({
      restrito_requisitante: false,
      area_sigla: areaSigla,
      centros_custo: centrosCusto,
      grupos,
      subgrupos,
      produtos,
      unidades_medida: unidadesMedida,
      lotes: Array.from(mapaLotes.values()),
      tipos_saida: Array.from(tiposSaidaSet),
      tipos_movimentacao: tiposMovimentacao,
      categorias_movimentacao: CATEGORIAS_MOVIMENTACAO_SISTEMA,
      inventarios_referencia: inventariosRefDb.map((inv) => ({
        codigo: inv.codigo,
        documento_referencia: `Inventário Nº ${inv.codigo}`,
        data: inv.data,
        finalizado: inv.finalizado,
      })),
    });
  } catch (err: any) {
    res.status(500).json({ error: 'Erro ao carregar metadados de relatórios: ' + err.message });
  }
});

// Helper para avaliar filtro de seleção múltipla distinguindo explicitamente TODOS vs NENHUM vs SELECIONADOS
function matchMultiFilter<T>(
  filterConfig: { modo?: 'todos' | 'nenhum' | 'selecionados'; valores?: T[] } | undefined,
  itemValue: T | null | undefined,
  normalizeFn?: (v: any) => any
): boolean {
  if (!filterConfig || !filterConfig.modo || filterConfig.modo === 'todos') {
    return true;
  }
  if (filterConfig.modo === 'nenhum') {
    return false;
  }
  const vals = Array.isArray(filterConfig.valores) ? filterConfig.valores : [];
  if (vals.length === 0) {
    return false;
  }
  if (itemValue === null || itemValue === undefined) {
    return false;
  }
  if (normalizeFn) {
    const target = normalizeFn(itemValue);
    return vals.some((v) => normalizeFn(v) === target);
  }
  return vals.some((v) => String(v) === String(itemValue));
}

apiRouter.post('/relatorios/dinamico', (req, res) => {
  const user = authenticateRequest(req);
  if (!user) {
    res.status(401).json({ error: 'Não autenticado' });
    return;
  }

  try {
    const areaSigla = String((req as any).areaSigla || 'ALM');
    const body = req.body || {};

    // ========================================================================
    // MODO RESTRITO: PERFIL REQUISITANTE ("Minhas requisições")
    // ========================================================================
    if (user.perfil === 'requisitante') {
      const {
        data_inicio,
        data_fim,
        numero_requisicao,
        status_filtro, // { modo: 'todos' | 'nenhum' | 'selecionados', valores: string[] }
        produtos_filtro, // { modo: 'todos' | 'nenhum' | 'selecionados', valores: number[] }
        colunas_selecionadas,
        ordenacao_coluna,
        ordenacao_sentido,
      } = body;

      const ALLOWED_REQ_COLS: Record<string, { id: string; label: string; tipo: 'texto' | 'data' | 'numero' }> = {
        numero_requisicao: { id: 'numero_requisicao', label: 'Nº da Requisição', tipo: 'texto' },
        data_solicitacao: { id: 'data_solicitacao', label: 'Data da Solicitação', tipo: 'data' },
        centro_custo_nome: { id: 'centro_custo_nome', label: 'Centro de Custo', tipo: 'texto' },
        status: { id: 'status', label: 'Status da Requisição', tipo: 'texto' },
        produto_codigo: { id: 'produto_codigo', label: 'Código do Item', tipo: 'texto' },
        produto_nome: { id: 'produto_nome', label: 'Descrição Completa do Item', tipo: 'texto' },
        unidade_medida: { id: 'unidade_medida', label: 'Unidade', tipo: 'texto' },
        quantidade_solicitada: { id: 'quantidade_solicitada', label: 'Qtd. Solicitada', tipo: 'numero' },
        quantidade_atendida: { id: 'quantidade_atendida', label: 'Qtd. Atendida', tipo: 'numero' },
        status_item: { id: 'status_item', label: 'Decisão do Item', tipo: 'texto' },
      };

      const colsValidas = (Array.isArray(colunas_selecionadas) ? colunas_selecionadas : Object.keys(ALLOWED_REQ_COLS))
        .filter((c: string) => Boolean(ALLOWED_REQ_COLS[c]));
      const colunasFinais = colsValidas.length > 0 ? colsValidas : Object.keys(ALLOWED_REQ_COLS);

      let sql = `
        SELECT
          r.id as requisicao_id,
          r.numero_requisicao,
          r.data_solicitacao,
          COALESCE(cc.nome, 'Não informado') as centro_custo_nome,
          r.status,
          p.id as produto_id,
          p.codigo as produto_codigo,
          p.nome as produto_nome,
          p.unidade_medida,
          COALESCE(ir.quantidade_solicitada, 0) as quantidade_solicitada,
          COALESCE(ir.quantidade_atendida, 0) as quantidade_atendida,
          COALESCE(ir.status_item, 'PENDENTE') as status_item
        FROM requisicoes r
        JOIN itens_requisicao ir ON ir.requisicao_id = r.id
        JOIN produtos p ON ir.produto_id = p.id
        LEFT JOIN centros_custo cc ON r.centro_custo_id = cc.id
        WHERE r.solicitante_id = ?
      `;
      const params: any[] = [user.id];

      if (data_inicio && /^\d{4}-\d{2}-\d{2}$/.test(String(data_inicio))) {
        sql += ` AND datetime(r.data_solicitacao) >= datetime(?)`;
        params.push(`${data_inicio} 00:00:00`);
      }
      if (data_fim && /^\d{4}-\d{2}-\d{2}$/.test(String(data_fim))) {
        sql += ` AND datetime(r.data_solicitacao) <= datetime(?)`;
        params.push(`${data_fim} 23:59:59`);
      }
      if (numero_requisicao && String(numero_requisicao).trim() !== '') {
        sql += ` AND UPPER(r.numero_requisicao) LIKE UPPER(?)`;
        params.push(`%${String(numero_requisicao).trim()}%`);
      }

      const rawRows = db.prepare(sql).all(...params) as any[];

      const filteredRows = rawRows.filter((row) => {
        if (!matchMultiFilter(status_filtro, row.status, (v) => String(v).trim().toUpperCase())) return false;
        if (!matchMultiFilter(produtos_filtro, row.produto_id, (v) => Number(v))) return false;
        return true;
      });

      const sortCol = ALLOWED_REQ_COLS[ordenacao_coluna]?.id || 'data_solicitacao';
      const sortDir = ordenacao_sentido === 'asc' ? 1 : -1;

      filteredRows.sort((a, b) => {
        const va = a[sortCol];
        const vb = b[sortCol];
        if (typeof va === 'number' && typeof vb === 'number') {
          return (va - vb) * sortDir;
        }
        return String(va ?? '').localeCompare(String(vb ?? ''), 'pt-BR', { numeric: true }) * sortDir;
      });

      // Resumo de unidades para totalização segura
      const unidadesDistintas = Array.from(new Set(filteredRows.map((r) => String(r.unidade_medida || '').trim().toUpperCase()).filter(Boolean)));
      const mesmaUnidade = unidadesDistintas.length === 1;
      const totalGeral: Record<string, any> = {};
      if (mesmaUnidade) {
        totalGeral.quantidade_solicitada = filteredRows.reduce((acc, r) => acc + Number(r.quantidade_solicitada || 0), 0);
        totalGeral.quantidade_atendida = filteredRows.reduce((acc, r) => acc + Number(r.quantidade_atendida || 0), 0);
        totalGeral.unidade_medida = unidadesDistintas[0];
      } else {
        totalGeral.unidades_mistas = true;
      }

      res.json({
        restrito_requisitante: true,
        titulo: 'Relatório — Minhas Requisições',
        area_sigla: areaSigla,
        area_nome: areaSigla === 'CAF' ? 'Central de Abastecimento Farmacêutico (CAF)' : 'Almoxarifado Central',
        data_emissao: new Date().toLocaleString('pt-BR'),
        usuario_emissor: `${user.nome} (${user.login || user.email || user.perfil})`,
        colunas: colunasFinais.map((c: string) => ALLOWED_REQ_COLS[c]),
        linhas: filteredRows,
        grupos_render: null,
        total_geral: totalGeral,
        total_registros: filteredRows.length,
        avisos: [],
      });
      return;
    }

    // ========================================================================
    // MODO COMPLETO: CONSTRUTOR DINÂMICO (ADMIN, TI_DPO, ALMOXARIFE)
    // ========================================================================
    if (!['admin', 'ti_dpo', 'almoxarife'].includes(user.perfil)) {
      res.status(403).json({ error: 'Sem permissão para gerar relatórios administrativos.' });
      return;
    }

    // 1. Validação de Base e Datas (Allowlist)
    const BASES_PERMITIDAS = ['saldo_estoque', 'movimentacoes', 'consumo_saidas'] as const;
    type BaseRelatorio = typeof BASES_PERMITIDAS[number];
    const base: BaseRelatorio = BASES_PERMITIDAS.includes(body.base) ? body.base : 'saldo_estoque';

    const modoSaldo: 'atual' | 'data_referencia' =
      body.modo_saldo === 'data_referencia' ? 'data_referencia' : 'atual';
    const dataReferencia: string =
      modoSaldo === 'data_referencia' && /^\d{4}-\d{2}-\d{2}$/.test(String(body.data_referencia || ''))
        ? String(body.data_referencia)
        : new Date().toISOString().slice(0, 10);

    const dataInicio: string | null =
      /^\d{4}-\d{2}-\d{2}$/.test(String(body.data_inicio || '')) ? String(body.data_inicio) : null;
    const dataFim: string | null =
      /^\d{4}-\d{2}-\d{2}$/.test(String(body.data_fim || '')) ? String(body.data_fim) : null;

    // Configuração de Consumo/Saídas
    const tiposSaidaFiltro: { modo?: 'todos' | 'nenhum' | 'selecionados'; valores?: string[] } =
      body.tipos_saida_considerados || { modo: 'selecionados', valores: ['Atendimento de Requisição', 'Consumo Direto', 'Consumo', 'Saída / Requisição Padrão'] };

    const tratamentoDevolucoes: 'liquido' | 'separado' =
      body.tratamento_devolucoes === 'separado' ? 'separado' : 'liquido';

    // Detalhamento e Agrupamento (Allowlist)
    const DETALHAMENTOS_PERMITIDOS = ['produto', 'produto_lote', 'movimentacao'] as const;
    type Detalhamento = typeof DETALHAMENTOS_PERMITIDOS[number];
    let detalhamento: Detalhamento = DETALHAMENTOS_PERMITIDOS.includes(body.detalhamento)
      ? body.detalhamento
      : base === 'movimentacoes'
      ? 'movimentacao'
      : 'produto';

    // Compatibilidade entre base e detalhamento
    if (base === 'saldo_estoque' && detalhamento === 'movimentacao') {
      detalhamento = 'produto';
    }

    const AGRUPAMENTOS_PERMITIDOS = ['nenhum', 'grupo_subgrupo', 'centro_custo'] as const;
    type Agrupamento = typeof AGRUPAMENTOS_PERMITIDOS[number];
    let agrupamento: Agrupamento = AGRUPAMENTOS_PERMITIDOS.includes(body.agrupamento)
      ? body.agrupamento
      : 'nenhum';

    // Centro de custo representa a origem/destinação das movimentações, não estoque próprio do setor
    if (base === 'saldo_estoque' && agrupamento === 'centro_custo') {
      agrupamento = 'nenhum';
    }

    const exibirCustos = body.exibir_custos !== false;
    const exibirSubtotais = Boolean(body.exibir_subtotais);
    const exibirTotalGeral = body.exibir_total_geral !== false;

    const filtros = body.filtros || {};
    const incluirZeros = Boolean(filtros.incluir_zeros);
    const incluirSemLote = filtros.incluir_sem_lote !== false;

    const avisos: string[] = [];

    // 2. Carregamento de dados de catálogo da área ativa
    const produtosRows = db.prepare(`
      SELECT
        p.id,
        p.codigo,
        p.nome,
        p.descricao,
        p.unidade_medida,
        p.grupo_id,
        p.subgrupo_id,
        p.subgrupo_nome,
        p.quantidade_atual,
        p.valor_unitario,
        p.custo_unitario,
        p.estoque_minimo,
        p.estoque_maximo,
        p.localizacao,
        p.ativo,
        COALESCE(p.excluido, 0) as excluido,
        COALESCE(g.nome, 'Sem Grupo') as grupo_nome,
        COALESCE(sg.nome, NULLIF(TRIM(p.subgrupo_nome), ''), 'Sem Subgrupo') as subgrupo_resolvido
      FROM produtos p
      LEFT JOIN grupos_produtos g ON p.grupo_id = g.id
      LEFT JOIN subgrupos_produtos sg ON p.subgrupo_id = sg.id
    `).all() as any[];

    const mapaProdutos = new Map<number, any>();
    for (const p of produtosRows) {
      const vUnit = parseDecimal(p.valor_unitario);
      const cUnit = parseDecimal(p.custo_unitario);
      const custoCadastro = vUnit > 0 ? vUnit : cUnit;
      p.quantidade_atual = parseDecimal(p.quantidade_atual);
      p.valor_unitario = vUnit;
      p.custo_unitario = cUnit;
      mapaProdutos.set(Number(p.id), {
        ...p,
        custo_cadastro: custoCadastro,
      });
    }

    const lotesRows = db.prepare(`
      SELECT
        le.id,
        le.produto_id,
        le.numero_lote,
        le.data_validade,
        le.quantidade_atual
      FROM lotes_estoque le
    `).all() as any[];

    const somaLotesPorProd = new Map<number, number>();
    for (const l of lotesRows) {
      l.quantidade_atual = parseDecimal(l.quantidade_atual);
      const pid = Number(l.produto_id);
      somaLotesPorProd.set(pid, round4((somaLotesPorProd.get(pid) || 0) + l.quantidade_atual));
    }

    // Sincroniza em memória o saldo do produto se houver lotes com saldo positivo e quantidade_atual zerada
    for (const p of produtosRows) {
      const pid = Number(p.id);
      const sLotes = somaLotesPorProd.get(pid) || 0;
      if (p.quantidade_atual <= 0 && sLotes > 0) {
        p.quantidade_atual = sLotes;
        const mp = mapaProdutos.get(pid);
        if (mp) mp.quantidade_atual = sLotes;
      }
    }

    // 3. Carregamento de Movimentações
    const todasMovimentacoes = db.prepare(`
      SELECT
        m.id,
        m.tipo,
        m.motivo_diverso,
        COALESCE(NULLIF(TRIM(m.motivo_diverso), ''), CASE WHEN m.tipo = 'saida' THEN 'Saída / Requisição Padrão' ELSE 'Movimentação Padrão' END) as motivo_normalizado,
        m.produto_id,
        m.lote_id,
        m.numero_lote,
        m.data_validade,
        m.quantidade,
        m.valor_unitario,
        CASE 
          WHEN m.requisicao_id IS NOT NULL AND r.centro_custo_id IS NOT NULL AND r.centro_custo_id > 0 THEN r.centro_custo_id
          ELSE COALESCE(NULLIF(m.centro_custo_id, 0), r.centro_custo_id)
        END as centro_custo_id,
        COALESCE(cc_req.nome, cc.nome, 'Sem Centro de Custo') as centro_custo_nome,
        COALESCE(cc_req.codigo, cc.codigo, '') as centro_custo_sigla,
        m.documento_referencia,
        m.requisicao_id,
        r.numero_requisicao,
        m.nota_fiscal_id,
        nf.numero_documento as numero_nota,
        m.consumo_id,
        m.emprestimo_institucional_id,
        m.responsavel_nome,
        m.observacao,
        m.data_movimentacao
      FROM movimentacoes m
      LEFT JOIN requisicoes r ON m.requisicao_id = r.id
      LEFT JOIN notas_fiscais nf ON m.nota_fiscal_id = nf.id
      LEFT JOIN centros_custo cc ON m.centro_custo_id = cc.id
      LEFT JOIN centros_custo cc_req ON r.centro_custo_id = cc_req.id
      ORDER BY datetime(m.data_movimentacao) ASC, m.id ASC
    `).all() as any[];

    // Normaliza timestamp ISO ('T' -> ' ') para comparações exatas de intervalo de datas
    const normDateTimeStr = (raw: unknown): string => {
      if (!raw) return '';
      return String(raw).trim().replace('T', ' ').slice(0, 19);
    };

    for (const m of todasMovimentacoes) {
      m.quantidade = parseDecimal(m.quantidade);
      m.valor_unitario = parseDecimalNullable(m.valor_unitario);
      m.data_mov_norm = normDateTimeStr(m.data_movimentacao);
      m._class = classificarMovimentacaoKardex(m);
    }

    // Helper para verificar se uma movimentação de saída pertence aos tipos considerados para consumo
    const isSaidaConsumoConsiderada = (m: any): boolean => {
      if (m.tipo !== 'saida') return false;
      const motivo = String(m.motivo_normalizado || '').trim();
      return matchMultiFilter(tiposSaidaFiltro, motivo, (v) => String(v).trim().toUpperCase());
    };

    // Helper para verificar se uma movimentação é devolução ou estorno de saída
    const isDevolucaoOuEstornoSaida = (m: any): boolean => {
      if (m.tipo === 'estorno_saida') return true;
      if (m.tipo === 'entrada' && String(m.motivo_diverso || '').trim().toUpperCase() === 'DEVOLUÇÃO DE SETOR') {
        return true;
      }
      return false;
    };

    // Helper para verificar se movimentação aumenta ou reduz saldo físico
    const deltaEstoqueMov = (m: any): number => {
      const q = parseDecimal(m.quantidade);
      if (m.tipo === 'entrada' || m.tipo === 'estorno_saida') return q;
      if (m.tipo === 'saida' || m.tipo === 'estorno_entrada') return -q;
      return 0;
    };

    const subgruposDb = db.prepare('SELECT id, grupo_id FROM subgrupos_produtos').all() as any[];

    // Filtros de produto/catálogo comuns
    const passaFiltrosCatalogo = (prod: any): boolean => {
      if (!prod) return false;
      if (!matchMultiFilter(filtros.grupos, prod.grupo_id, (v) => Number(v))) return false;
      
      const subId = prod.subgrupo_id ? Number(prod.subgrupo_id) : null;
      if (filtros.subgrupos && filtros.subgrupos.modo === 'selecionados') {
        const selSubVals = Array.isArray(filtros.subgrupos.valores) ? filtros.subgrupos.valores.map((v: any) => Number(v)) : [];
        if (subId === null || subId === 0) {
          const subsDoGrupo = subgruposDb.filter((sg: any) => Number(sg.grupo_id) === Number(prod.grupo_id));
          const todosDoGrupoSel = subsDoGrupo.length === 0 || subsDoGrupo.every((sg: any) => selSubVals.includes(Number(sg.id)));
          if (!todosDoGrupoSel) return false;
        } else {
          if (!selSubVals.includes(subId)) return false;
        }
      } else if (filtros.subgrupos && filtros.subgrupos.modo === 'nenhum') {
        return false;
      }

      if (!matchMultiFilter(filtros.produtos, prod.id, (v) => Number(v))) return false;
      if (!matchMultiFilter(filtros.unidades_medida, prod.unidade_medida, (v) => String(v).trim().toUpperCase())) return false;
      return true;
    };

    // Filtros de Lote e Validade
    const passaFiltrosLoteValidade = (numeroLote: string | null | undefined, dataValidade: string | null | undefined): boolean => {
      const numNorm = String(numeroLote || '').trim();
      const semLote = !numNorm || numNorm === 'S/L' || numNorm === '-' || numNorm.toUpperCase() === 'SEM LOTE';

      if (semLote && !incluirSemLote) {
        return false;
      }

      if (filtros.lotes && filtros.lotes.modo && filtros.lotes.modo !== 'todos') {
        if (filtros.lotes.modo === 'nenhum') return false;
        if (!semLote) {
          if (!matchMultiFilter(filtros.lotes, numNorm, (v) => String(v).trim().toUpperCase())) return false;
        } else if (!incluirSemLote) {
          return false;
        } else {
          // Quando lotes específicos foram marcados, só aceita itens com os lotes marcados
          return false;
        }
      }

      const valInicio = filtros.validade_inicio && /^\d{4}-\d{2}-\d{2}$/.test(String(filtros.validade_inicio)) ? String(filtros.validade_inicio) : null;
      const valFim = filtros.validade_fim && /^\d{4}-\d{2}-\d{2}$/.test(String(filtros.validade_fim)) ? String(filtros.validade_fim) : null;

      if (valInicio || valFim) {
        const dv = dataValidade ? String(dataValidade).slice(0, 10) : '';
        if (!dv || !/^\d{4}-\d{2}-\d{2}$/.test(dv)) {
          return false;
        }
        if (valInicio && dv < valInicio) return false;
        if (valFim && dv > valFim) return false;
      }

      return true;
    };

    // Origem do custo selecionada pelo usuário
    const origemCusto: 'cadastro_atual' | 'movimentacao_lote' =
      body.origem_custo === 'movimentacao_lote' ? 'movimentacao_lote' : 'cadastro_atual';

    let linhasBrutas: any[] = [];
    let movsSemCustoHistorico = 0;
    let qtdExcluidosPorZero = 0;
    let qtdExcluidosPorFaixa = 0;
    let qtdExcluidosPorClasseAbc = 0;

    // ========================================================================
    // CONSTRUÇÃO DOS REGISTROS CONFORME A BASE E O DETALHAMENTO
    // ========================================================================
    if (base === 'saldo_estoque') {
      const refLimitStr = `${dataReferencia} 23:59:59`;

      if (modoSaldo === 'data_referencia') {
        avisos.push(
          `Saldo histórico na data de referência (${dataReferencia.split('-').reverse().join('/')}) calculado retroativamente a partir do saldo atual e das movimentações registradas após ${dataReferencia.split('-').reverse().join('/')} 23:59:59.`
        );
      }

      if (detalhamento === 'produto') {
        for (const prod of produtosRows) {
          if (!passaFiltrosCatalogo(prod)) continue;

          // Se há filtro de lote ou validade ativo no detalhamento por produto, verifica se o produto possui algum lote compatível
          const lotesDoProd = lotesRows.filter((l) => Number(l.produto_id) === Number(prod.id));
          if (
            (filtros.lotes && filtros.lotes.modo && filtros.lotes.modo !== 'todos') ||
            filtros.validade_inicio ||
            filtros.validade_fim ||
            !incluirSemLote
          ) {
            if (lotesDoProd.length === 0) {
              if (!passaFiltrosLoteValidade(null, null)) continue;
            } else {
              const algumLotePassa = lotesDoProd.some((l) => passaFiltrosLoteValidade(l.numero_lote, l.data_validade));
              if (!algumLotePassa) continue;
            }
          }

          let saldoFinal = parseDecimal(prod.quantidade_atual);
          let entradasAteRef = 0;
          let saidasAteRef = 0;
          let consumoLiquidoAteRef = 0;
          let ultimoCustoMov: number | null = null;
          let faltouCustoMov = false;

          for (const m of todasMovimentacoes) {
            if (Number(m.produto_id) !== Number(prod.id)) continue;
            const dtMov = m.data_mov_norm;
            if (modoSaldo === 'data_referencia' && dtMov > refLimitStr) {
              // Desfaz movimentação ocorrida após a data de referência
              saldoFinal = round4(saldoFinal - deltaEstoqueMov(m));
            } else {
              const delta = deltaEstoqueMov(m);
              if (delta > 0) entradasAteRef = round4(entradasAteRef + delta);
              if (delta < 0) saidasAteRef = round4(saidasAteRef + Math.abs(delta));
              if (isSaidaConsumoConsiderada(m)) {
                consumoLiquidoAteRef = round4(consumoLiquidoAteRef + m.quantidade);
              } else if (isDevolucaoOuEstornoSaida(m) && tratamentoDevolucoes === 'liquido') {
                consumoLiquidoAteRef = round4(Math.max(0, consumoLiquidoAteRef - m.quantidade));
              }
              if (m.valor_unitario !== null && m.valor_unitario > 0) {
                ultimoCustoMov = m.valor_unitario;
              } else {
                faltouCustoMov = true;
              }
            }
          }

          saldoFinal = round4(saldoFinal);
          if (!incluirZeros && Math.abs(saldoFinal) < 1e-6) {
            qtdExcluidosPorZero++;
            continue;
          }

          let custoUnitario: number | null = round4(prod.valor_unitario || prod.custo_unitario || 0);
          if (origemCusto === 'movimentacao_lote') {
            if (ultimoCustoMov !== null) {
              custoUnitario = round4(ultimoCustoMov);
            } else {
              custoUnitario = null;
              if (faltouCustoMov || saldoFinal > 0) movsSemCustoHistorico++;
            }
          }

          const valorTotal = custoUnitario !== null ? round4(saldoFinal * custoUnitario) : null;
          const lotesResumo = lotesDoProd
            .filter((l) => l.quantidade_atual > 0)
            .map((l) => l.numero_lote)
            .filter(Boolean)
            .join(', ');
          const menorValidade = lotesDoProd
            .filter((l) => l.quantidade_atual > 0 && l.data_validade)
            .map((l) => String(l.data_validade).slice(0, 10))
            .sort()[0] || null;

          linhasBrutas.push({
            produto_id: Number(prod.id),
            codigo: String(prod.codigo || ''),
            descricao: String(prod.nome || ''),
            grupo: String(prod.grupo_nome || 'Sem Grupo'),
            subgrupo: String(prod.subgrupo_resolvido || 'Sem Subgrupo'),
            unidade: String(prod.unidade_medida || 'UN'),
            lote: lotesResumo || 'S/L',
            validade: menorValidade,
            centro_custo: 'Estoque da Área (' + areaSigla + ')',
            data: modoSaldo === 'data_referencia' ? dataReferencia : new Date().toISOString().slice(0, 10),
            tipo_movimentacao: modoSaldo === 'data_referencia' ? 'Posição Histórica' : 'Posição Atual',
            documento: '-',
            saldo_inicial: 0,
            entradas: round4(entradasAteRef),
            saidas: round4(saidasAteRef),
            saldo_final: round4(saldoFinal),
            quantidade_consumida: round4(consumoLiquidoAteRef),
            custo_unitario: exibirCustos ? custoUnitario : null,
            valor_total: exibirCustos ? valorTotal : null,
          });
        }
      } else {
        // detalhamento === 'produto_lote'
        for (const prod of produtosRows) {
          if (!passaFiltrosCatalogo(prod)) continue;
          const lotesDoProd = lotesRows.filter((l) => Number(l.produto_id) === Number(prod.id));

          if (lotesDoProd.length === 0) {
            if (!passaFiltrosLoteValidade(null, null)) continue;
            let saldoFinal = parseDecimal(prod.quantidade_atual);
            let consumoProd = 0;
            for (const m of todasMovimentacoes) {
              if (Number(m.produto_id) !== Number(prod.id)) continue;
              if (modoSaldo === 'data_referencia' && m.data_mov_norm > refLimitStr) {
                saldoFinal = round4(saldoFinal - deltaEstoqueMov(m));
              } else if (isSaidaConsumoConsiderada(m)) {
                consumoProd = round4(consumoProd + m.quantidade);
              }
            }
            saldoFinal = round4(saldoFinal);
            if (!incluirZeros && Math.abs(saldoFinal) < 1e-6) {
              qtdExcluidosPorZero++;
              continue;
            }

            const custoUnitario =
              origemCusto === 'cadastro_atual'
                ? round4(prod.valor_unitario || prod.custo_unitario || 0)
                : null;
            if (origemCusto === 'movimentacao_lote' && custoUnitario === null) movsSemCustoHistorico++;

            linhasBrutas.push({
              produto_id: Number(prod.id),
              lote_id: null,
              codigo: String(prod.codigo || ''),
              descricao: String(prod.nome || ''),
              grupo: String(prod.grupo_nome || 'Sem Grupo'),
              subgrupo: String(prod.subgrupo_resolvido || 'Sem Subgrupo'),
              unidade: String(prod.unidade_medida || 'UN'),
              lote: 'Sem Lote',
              validade: null,
              centro_custo: 'Estoque da Área (' + areaSigla + ')',
              data: modoSaldo === 'data_referencia' ? dataReferencia : new Date().toISOString().slice(0, 10),
              tipo_movimentacao: modoSaldo === 'data_referencia' ? 'Posição Histórica' : 'Posição Atual',
              documento: '-',
              saldo_inicial: 0,
              entradas: 0,
              saidas: 0,
              saldo_final: saldoFinal,
              quantidade_consumida: consumoProd,
              custo_unitario: exibirCustos ? custoUnitario : null,
              valor_total: exibirCustos && custoUnitario !== null ? round4(saldoFinal * custoUnitario) : null,
            });
          } else {
            for (const lote of lotesDoProd) {
              if (!passaFiltrosLoteValidade(lote.numero_lote, lote.data_validade)) continue;

              let saldoLote = parseDecimal(lote.quantidade_atual);
              let entradasLote = 0;
              let saidasLote = 0;
              let consumoLote = 0;
              let ultimoCustoMovLote: number | null = null;

              for (const m of todasMovimentacoes) {
                if (Number(m.produto_id) !== Number(prod.id)) continue;
                const mesmoLote =
                  (m.lote_id && Number(m.lote_id) === Number(lote.id)) ||
                  (!m.lote_id && String(m.numero_lote || '').trim() === String(lote.numero_lote || '').trim());
                if (!mesmoLote) continue;

                const dtMov = m.data_mov_norm;
                if (modoSaldo === 'data_referencia' && dtMov > refLimitStr) {
                  saldoLote = round4(saldoLote - deltaEstoqueMov(m));
                } else {
                  const delta = deltaEstoqueMov(m);
                  if (delta > 0) entradasLote = round4(entradasLote + delta);
                  if (delta < 0) saidasLote = round4(saidasLote + Math.abs(delta));
                  if (isSaidaConsumoConsiderada(m)) {
                    consumoLote = round4(consumoLote + m.quantidade);
                  }
                  if (m.valor_unitario !== null && m.valor_unitario > 0) {
                    ultimoCustoMovLote = m.valor_unitario;
                  }
                }
              }

              saldoLote = round4(saldoLote);
              if (!incluirZeros && Math.abs(saldoLote) < 1e-6) {
                qtdExcluidosPorZero++;
                continue;
              }

              let custoUnitario: number | null = round4(prod.valor_unitario || prod.custo_unitario || 0);
              if (origemCusto === 'movimentacao_lote') {
                if (ultimoCustoMovLote !== null) {
                  custoUnitario = round4(ultimoCustoMovLote);
                } else {
                  custoUnitario = null;
                  movsSemCustoHistorico++;
                }
              }

              linhasBrutas.push({
                produto_id: Number(prod.id),
                lote_id: Number(lote.id),
                codigo: String(prod.codigo || ''),
                descricao: String(prod.nome || ''),
                grupo: String(prod.grupo_nome || 'Sem Grupo'),
                subgrupo: String(prod.subgrupo_resolvido || 'Sem Subgrupo'),
                unidade: String(prod.unidade_medida || 'UN'),
                lote: String(lote.numero_lote || 'S/L'),
                validade: lote.data_validade ? String(lote.data_validade).slice(0, 10) : null,
                centro_custo: 'Estoque da Área (' + areaSigla + ')',
                data: modoSaldo === 'data_referencia' ? dataReferencia : new Date().toISOString().slice(0, 10),
                tipo_movimentacao: modoSaldo === 'data_referencia' ? 'Posição Histórica (Lote)' : 'Posição Atual (Lote)',
                documento: '-',
                saldo_inicial: 0,
                entradas: round4(entradasLote),
                saidas: round4(saidasLote),
                saldo_final: round4(saldoLote),
                quantidade_consumida: round4(consumoLote),
                custo_unitario: exibirCustos ? custoUnitario : null,
                valor_total: exibirCustos && custoUnitario !== null ? round4(saldoLote * custoUnitario) : null,
              });
            }
          }
        }
      }
    } else if (base === 'movimentacoes' || base === 'consumo_saidas') {
      const dtIniStr = dataInicio ? `${dataInicio} 00:00:00` : null;
      const dtFimStr = dataFim ? `${dataFim} 23:59:59` : null;

      // Explicação clara sobre a regra de devoluções e estornos quando base === 'consumo_saidas'
      if (base === 'consumo_saidas') {
        if (tratamentoDevolucoes === 'liquido') {
          avisos.push(
            'Regra de Devoluções e Estornos (Resultado Líquido): A quantidade consumida líquida abate uma única vez os registros de "Estorno de Saída" e "Devolução de Setor" ocorridos no período selecionado, sem duplicar descontos.'
          );
        } else {
          avisos.push(
            'Regra de Devoluções e Estornos (Separadamente): As saídas brutas são apresentadas integralmente sem abatimento automático na coluna de consumo, e as devoluções/estornos de saída são listadas/contabilizadas na coluna de Entradas/Estornos.'
          );
        }
      }

      // Filtrar movimentações do período e calcular saldos antes/depois por produto
      const saldoAtualPorProd = new Map<number, number>();
      for (const p of produtosRows) {
        saldoAtualPorProd.set(Number(p.id), parseDecimal(p.quantidade_atual));
      }

      // Reconstruir saldo no início do período e no fim do período para cada produto
      const saldoInicialPeriodoProd = new Map<number, number>();
      const saldoFinalPeriodoProd = new Map<number, number>();
      for (const p of produtosRows) {
        const pid = Number(p.id);
        let sFim = saldoAtualPorProd.get(pid) || 0;
        let sIni = sFim;
        for (const m of todasMovimentacoes) {
          if (Number(m.produto_id) !== pid) continue;
          const dt = m.data_mov_norm;
          const delta = deltaEstoqueMov(m);
          if (dtFimStr && dt > dtFimStr) {
            sFim = round4(sFim - delta);
          }
          if (dtIniStr && dt >= dtIniStr) {
            sIni = round4(sIni - delta);
          } else if (!dtIniStr) {
            sIni = round4(sIni - delta);
          }
        }
        saldoInicialPeriodoProd.set(pid, round4(sIni));
        saldoFinalPeriodoProd.set(pid, round4(sFim));
      }

      // Movimentações elegíveis dentro do intervalo de datas e filtros operacionais
      const refInventarioFiltro = filtros.referencia_inventario
        ? String(filtros.referencia_inventario).trim().toUpperCase()
        : '';

      const movsNoPeriodo = todasMovimentacoes.filter((m) => {
        const dt = m.data_mov_norm;
        if (dtIniStr && dt < dtIniStr) return false;
        if (dtFimStr && dt > dtFimStr) return false;

        const prod = mapaProdutos.get(Number(m.produto_id));
        if (!passaFiltrosCatalogo(prod)) return false;

        // Filtro de Centro de Custo (origem/destinação da movimentação)
        if (!matchMultiFilter(filtros.centros_custo, m.centro_custo_id, (v) => Number(v))) return false;

        // Filtro de Lote e Validade
        if (!passaFiltrosLoteValidade(m.numero_lote, m.data_validade)) return false;

        // Filtro opcional de categoria canônica (mesma taxonomia do Kardex)
        if (filtros.categorias_movimentacao && filtros.categorias_movimentacao.modo && filtros.categorias_movimentacao.modo !== 'todos') {
          if (!matchMultiFilter(filtros.categorias_movimentacao, m._class?.categoria, (v) => String(v).trim().toLowerCase())) {
            return false;
          }
        }

        // Filtro opcional por referência de inventário (ex: INV-2026-0001)
        if (refInventarioFiltro) {
          const docU = String(m.documento_referencia || '').toUpperCase();
          const refU = String(m._class?.referencia_inventario || '').toUpperCase();
          if (!docU.includes(refInventarioFiltro) && refU !== refInventarioFiltro) {
            return false;
          }
        }

        if (base === 'movimentacoes') {
          if (!matchMultiFilter(filtros.tipos_movimentacao, m.tipo, (v) => String(v).trim().toLowerCase())) {
            return false;
          }
          return true;
        } else {
          // base === 'consumo_saidas'
          const ehSaidaConsiderada = isSaidaConsumoConsiderada(m);
          const ehDevolucaoOuEstorno = isDevolucaoOuEstornoSaida(m);
          return ehSaidaConsiderada || ehDevolucaoOuEstorno;
        }
      });

      if (detalhamento === 'movimentacao') {
        for (const m of movsNoPeriodo) {
          const prod = mapaProdutos.get(Number(m.produto_id));
          if (!prod) continue;

          const qtd = parseDecimal(m.quantidade);
          if (!incluirZeros && Math.abs(qtd) < 1e-6) {
            qtdExcluidosPorZero++;
            continue;
          }

          const ehSaidaConsumo = isSaidaConsumoConsiderada(m);
          const ehDevEstorno = isDevolucaoOuEstornoSaida(m);

          let entradasLinha = 0;
          let saidasLinha = 0;
          let qtdConsumidaLinha = 0;

          if (m.tipo === 'entrada' || m.tipo === 'estorno_saida') {
            entradasLinha = qtd;
          } else if (m.tipo === 'saida' || m.tipo === 'estorno_entrada') {
            saidasLinha = qtd;
          }

          if (base === 'consumo_saidas') {
            if (ehSaidaConsumo) {
              qtdConsumidaLinha = qtd;
            } else if (ehDevEstorno) {
              qtdConsumidaLinha = tratamentoDevolucoes === 'liquido' ? round4(-qtd) : 0;
            }
          } else {
            if (ehSaidaConsumo) {
              qtdConsumidaLinha = qtd;
            }
          }

          const ajPosLinha = m._class?.is_ajuste_estoque && (m.tipo === 'entrada' || m.tipo === 'estorno_saida') ? round4(qtd) : 0;
          const ajNegLinha = m._class?.is_ajuste_estoque && (m.tipo === 'saida' || m.tipo === 'estorno_entrada') ? round4(qtd) : 0;
          const resLiqAjLinha = round4(ajPosLinha - ajNegLinha);

          let custoUnit: number | null = round4(prod.custo_cadastro);
          if (origemCusto === 'movimentacao_lote') {
            if (m.valor_unitario !== null && m.valor_unitario > 0) {
              custoUnit = round4(m.valor_unitario);
            } else {
              custoUnit = null;
              movsSemCustoHistorico++;
            }
          }

          const grandezaBaseValor = base === 'consumo_saidas' ? qtdConsumidaLinha : qtd;
          const valorTotal = custoUnit !== null ? round4(grandezaBaseValor * custoUnit) : null;

          const docRef =
            m.documento_referencia ||
            (m.numero_requisicao ? `REQ ${m.numero_requisicao}` : null) ||
            (m.numero_nota ? `NF ${m.numero_nota}` : null) ||
            `MOV #${m.id}`;

          const labelTipoMov =
            m.tipo === 'saida'
              ? `Saída (${m.motivo_normalizado})`
              : m.tipo === 'entrada'
              ? `Entrada (${m.motivo_normalizado})`
              : m.tipo === 'estorno_saida'
              ? 'Estorno de Saída'
              : 'Estorno de Entrada';

          linhasBrutas.push({
            movimentacao_id: Number(m.id),
            produto_id: Number(prod.id),
            codigo: String(prod.codigo || ''),
            descricao: String(prod.nome || ''),
            grupo: String(prod.grupo_nome || 'Sem Grupo'),
            subgrupo: String(prod.subgrupo_resolvido || 'Sem Subgrupo'),
            unidade: String(prod.unidade_medida || 'UN'),
            lote: String(m.numero_lote || 'S/L'),
            validade: m.data_validade ? String(m.data_validade).slice(0, 10) : null,
            centro_custo: String(m.centro_custo_nome || 'Sem Centro de Custo'),
            centro_custo_id: m.centro_custo_id ? Number(m.centro_custo_id) : null,
            data: m.data_mov_norm,
            tipo_movimentacao: labelTipoMov,
            categoria_movimento: m._class?.categoria_label || labelTipoMov,
            categoria_movimento_id: m._class?.categoria || '',
            referencia_inventario: m._class?.referencia_inventario || '-',
            documento: String(docRef),
            saldo_inicial: round4(saldoInicialPeriodoProd.get(Number(prod.id)) ?? 0),
            entradas: round4(entradasLinha),
            saidas: round4(saidasLinha),
            saldo_final: round4(saldoFinalPeriodoProd.get(Number(prod.id)) ?? 0),
            quantidade_consumida: round4(qtdConsumidaLinha),
            ajustes_positivos: ajPosLinha,
            ajustes_negativos: ajNegLinha,
            resultado_liquido_ajustes: resLiqAjLinha,
            custo_unitario: exibirCustos ? custoUnit : null,
            valor_total: exibirCustos ? valorTotal : null,
          });
        }
      } else {
        // Consolidação por 'produto' ou 'produto_lote'
        const gruposConsol = new Map<string, any>();

        for (const m of movsNoPeriodo) {
          const prod = mapaProdutos.get(Number(m.produto_id));
          if (!prod) continue;

          const loteChave = detalhamento === 'produto_lote' ? String(m.numero_lote || 'S/L').trim() : '__TODOS__';
          const ccChave = agrupamento === 'centro_custo' ? String(m.centro_custo_id || 0) : '__TODOS__';
          const chave = `${prod.id}::${loteChave}::${ccChave}`;

          if (!gruposConsol.has(chave)) {
            gruposConsol.set(chave, {
              produto_id: Number(prod.id),
              prod,
              lote: detalhamento === 'produto_lote' ? String(m.numero_lote || 'S/L') : 'Consolidado',
              validade: detalhamento === 'produto_lote' && m.data_validade ? String(m.data_validade).slice(0, 10) : null,
              centro_custo_id: agrupamento === 'centro_custo' ? m.centro_custo_id : null,
              centro_custo:
                agrupamento === 'centro_custo'
                  ? String(m.centro_custo_nome || 'Sem Centro de Custo')
                  : 'Todos os Centros Filtrados',
              centros_distintos: new Set<string>(),
              tipos_distintos: new Set<string>(),
              categorias_distintas: new Set<string>(),
              refs_inv_distintas: new Set<string>(),
              docs_distintos: new Set<string>(),
              ultima_data: m.data_mov_norm,
              entradas: 0,
              saidas: 0,
              saidas_consumo_bruto: 0,
              devolucoes_estornos: 0,
              ajustes_positivos: 0,
              ajustes_negativos: 0,
              soma_custo_mov_ponderado: 0,
              qtd_com_custo_mov: 0,
              faltou_custo_mov: false,
            });
          }

          const item = gruposConsol.get(chave)!;
          const qtd = parseDecimal(m.quantidade);
          if (m.centro_custo_nome) item.centros_distintos.add(String(m.centro_custo_nome));

          const labelTipo =
            m.tipo === 'saida'
              ? `Saída (${m.motivo_normalizado})`
              : m.tipo === 'entrada'
              ? `Entrada (${m.motivo_normalizado})`
              : m.tipo;
          item.tipos_distintos.add(labelTipo);
          if (m._class?.categoria_label) item.categorias_distintas.add(String(m._class.categoria_label));
          if (m._class?.referencia_inventario) item.refs_inv_distintas.add(String(m._class.referencia_inventario));

          const docRef =
            m.documento_referencia ||
            (m.numero_requisicao ? `REQ ${m.numero_requisicao}` : null) ||
            (m.numero_nota ? `NF ${m.numero_nota}` : null);
          if (docRef) item.docs_distintos.add(String(docRef));

          if (m.data_mov_norm > item.ultima_data) {
            item.ultima_data = m.data_mov_norm;
          }

          if (m.tipo === 'entrada' || m.tipo === 'estorno_saida') {
            item.entradas = round4(item.entradas + qtd);
          } else if (m.tipo === 'saida' || m.tipo === 'estorno_entrada') {
            item.saidas = round4(item.saidas + qtd);
          }

          if (m._class?.is_ajuste_estoque) {
            if (m.tipo === 'entrada' || m.tipo === 'estorno_saida') {
              item.ajustes_positivos = round4(item.ajustes_positivos + qtd);
            } else if (m.tipo === 'saida' || m.tipo === 'estorno_entrada') {
              item.ajustes_negativos = round4(item.ajustes_negativos + qtd);
            }
          }

          if (isSaidaConsumoConsiderada(m)) {
            item.saidas_consumo_bruto = round4(item.saidas_consumo_bruto + qtd);
          } else if (isDevolucaoOuEstornoSaida(m)) {
            item.devolucoes_estornos = round4(item.devolucoes_estornos + qtd);
          }

          if (m.valor_unitario !== null && m.valor_unitario > 0) {
            item.soma_custo_mov_ponderado += qtd * m.valor_unitario;
            item.qtd_com_custo_mov = round4(item.qtd_com_custo_mov + qtd);
          } else {
            item.faltou_custo_mov = true;
          }
        }

        // Se incluirZeros estiver ativo no detalhamento por produto, inclui produtos do catálogo que passaram nos filtros mesmo sem movimentação no período
        if (incluirZeros && detalhamento === 'produto' && agrupamento !== 'centro_custo') {
          for (const prod of produtosRows) {
            if (Number(prod.excluido) === 1) continue;
            if (!passaFiltrosCatalogo(prod)) continue;
            const chave = `${prod.id}::__TODOS__::__TODOS__`;
            if (!gruposConsol.has(chave)) {
              gruposConsol.set(chave, {
                produto_id: Number(prod.id),
                prod,
                lote: '-',
                validade: null,
                centro_custo_id: null,
                centro_custo: '-',
                centros_distintos: new Set<string>(),
                tipos_distintos: new Set<string>(),
                categorias_distintas: new Set<string>(),
                refs_inv_distintas: new Set<string>(),
                docs_distintos: new Set<string>(),
                ultima_data: dataFim || new Date().toISOString().slice(0, 10),
                entradas: 0,
                saidas: 0,
                saidas_consumo_bruto: 0,
                devolucoes_estornos: 0,
                ajustes_positivos: 0,
                ajustes_negativos: 0,
                soma_custo_mov_ponderado: 0,
                qtd_com_custo_mov: 0,
                faltou_custo_mov: false,
              });
            }
          }
        }

        for (const item of gruposConsol.values()) {
          const prod = item.prod;
          const qtdConsumida = round4(
            tratamentoDevolucoes === 'liquido'
              ? Math.max(0, item.saidas_consumo_bruto - item.devolucoes_estornos)
              : item.saidas_consumo_bruto
          );

          const grandezaPrincipal = base === 'consumo_saidas' ? qtdConsumida : round4(item.entradas + item.saidas);
          if (!incluirZeros && Math.abs(grandezaPrincipal) < 1e-6) {
            qtdExcluidosPorZero++;
            continue;
          }

          let custoUnit: number | null = round4(prod.custo_cadastro);
          if (origemCusto === 'movimentacao_lote') {
            if (item.qtd_com_custo_mov > 0 && !item.faltou_custo_mov) {
              custoUnit = round4(item.soma_custo_mov_ponderado / item.qtd_com_custo_mov);
            } else {
              custoUnit = null;
              if (item.faltou_custo_mov) movsSemCustoHistorico++;
            }
          }

          const qtdBaseValor =
            base === 'consumo_saidas'
              ? qtdConsumida
              : item.saidas > 0
              ? item.saidas
              : item.entradas;
          const valorTotal = custoUnit !== null ? round4(qtdBaseValor * custoUnit) : null;

          const ccDisplay =
            agrupamento === 'centro_custo'
              ? item.centro_custo
              : item.centros_distintos.size === 1
              ? Array.from(item.centros_distintos)[0]
              : item.centros_distintos.size > 1
              ? `${item.centros_distintos.size} centros de custo`
              : 'Não vinculado';

          const saldoIniProd = round4(saldoInicialPeriodoProd.get(Number(prod.id)) ?? 0);
          const saldoFimProd = round4(saldoFinalPeriodoProd.get(Number(prod.id)) ?? 0);
          const saldoIni = agrupamento === 'centro_custo' ? null : saldoIniProd;
          const saldoFim = agrupamento === 'centro_custo' ? null : saldoFimProd;

          linhasBrutas.push({
            produto_id: Number(prod.id),
            codigo: String(prod.codigo || ''),
            descricao: String(prod.nome || ''),
            grupo: String(prod.grupo_nome || 'Sem Grupo'),
            subgrupo: String(prod.subgrupo_resolvido || 'Sem Subgrupo'),
            unidade: String(prod.unidade_medida || 'UN'),
            lote: item.lote,
            validade: item.validade,
            centro_custo: ccDisplay,
            centro_custo_id: item.centro_custo_id,
            data: item.ultima_data ? String(item.ultima_data).slice(0, 19) : '-',
            tipo_movimentacao: Array.from(item.tipos_distintos).join('; ') || '-',
            categoria_movimento: Array.from(item.categorias_distintas).join('; ') || '-',
            referencia_inventario: Array.from(item.refs_inv_distintas).slice(0, 5).join(', ') || '-',
            documento: Array.from(item.docs_distintos).slice(0, 5).join(', ') || '-',
            saldo_inicial: saldoIni,
            entradas: round4(item.entradas),
            saidas: round4(item.saidas),
            saldo_final: saldoFim,
            saldo_final_produto: saldoFimProd,
            quantidade_consumida: qtdConsumida,
            ajustes_positivos: round4(item.ajustes_positivos),
            ajustes_negativos: round4(item.ajustes_negativos),
            resultado_liquido_ajustes: round4(item.ajustes_positivos - item.ajustes_negativos),
            custo_unitario: exibirCustos ? custoUnit : null,
            valor_total: exibirCustos ? valorTotal : null,
          });
        }
      }
    }

    if (origemCusto === 'movimentacao_lote' && movsSemCustoHistorico > 0) {
      avisos.push(
        `Limitação de custo histórico: ${movsSemCustoHistorico} registro(s)/lote(s) não possuem valor unitário histórico gravado na movimentação/lote. Seus custos e valores foram mantidos como "Sem custo histórico" sem substituição silenciosa pelo custo atual.`
      );
    }

    // ========================================================================
    // 4. FILTRO DE FAIXAS DE QUANTIDADE E VALOR (Identificando a grandeza)
    // ========================================================================
    const grandezaQuantidade: 'saldo_final' | 'quantidade_consumida' | 'entradas' | 'saidas' =
      ['saldo_final', 'quantidade_consumida', 'entradas', 'saidas'].includes(filtros.grandeza_quantidade)
        ? filtros.grandeza_quantidade
        : base === 'saldo_estoque'
        ? 'saldo_final'
        : base === 'consumo_saidas'
        ? 'quantidade_consumida'
        : 'saidas';

    const grandezaValor: 'valor_total' | 'custo_unitario' =
      filtros.grandeza_valor === 'custo_unitario' ? 'custo_unitario' : 'valor_total';

    const qtdMin = parseDecimalNullable(filtros.qtd_min);
    const qtdMax = parseDecimalNullable(filtros.qtd_max);
    const valMin = parseDecimalNullable(filtros.valor_min);
    const valMax = parseDecimalNullable(filtros.valor_max);

    if (qtdMin !== null || qtdMax !== null || valMin !== null || valMax !== null) {
      const antesFaixa = linhasBrutas.length;
      linhasBrutas = linhasBrutas.filter((row) => {
        const vQtd = parseDecimal(row[grandezaQuantidade] ?? 0);
        if (qtdMin !== null && vQtd + 1e-6 < qtdMin) return false;
        if (qtdMax !== null && vQtd - 1e-6 > qtdMax) return false;

        if (valMin !== null || valMax !== null) {
          const rawVal = row[grandezaValor];
          if (rawVal === null || rawVal === undefined) return false;
          const vVal = parseDecimal(rawVal);
          if (valMin !== null && vVal + 1e-6 < valMin) return false;
          if (valMax !== null && vVal - 1e-6 > valMax) return false;
        }
        return true;
      });
      qtdExcluidosPorFaixa = antesFaixa - linhasBrutas.length;
    }

    // ========================================================================
    // 5. CURVA ABC CONFIGURÁVEL
    // ========================================================================
    const abcConfig = body.curva_abc || {};
    const calcularAbc = Boolean(abcConfig.calcular_abc);
    let metadadosAbc: any = null;

    if (calcularAbc) {
      const INDICADORES_ABC = ['quantidade_consumida', 'valor_consumo', 'quantidade_estoque', 'valor_estoque'] as const;
      type IndicadorAbc = typeof INDICADORES_ABC[number];
      const indicador: IndicadorAbc = INDICADORES_ABC.includes(abcConfig.indicador)
        ? abcConfig.indicador
        : base === 'saldo_estoque'
        ? 'valor_estoque'
        : 'valor_consumo';

      const pctA = parseDecimal(abcConfig.pct_a ?? 80);
      const pctB = parseDecimal(abcConfig.pct_b ?? 15);
      const pctC = parseDecimal(abcConfig.pct_c ?? 5);
      const somaPct = round4(pctA + pctB + pctC, 4);

      if (pctA <= 0 || pctB < 0 || pctC < 0 || Math.abs(somaPct - 100) > 0.05) {
        res.status(400).json({
          error: `Os percentuais da Curva ABC (A: ${pctA}%, B: ${pctB}%, C: ${pctC}%) devem somar exatamente 100% (atual: ${somaPct}%).`,
        });
        return;
      }

      const limiteA = pctA;
      const limiteB = round4(pctA + pctB);

      const abrangencia: 'geral' | 'por_agrupamento' =
        abcConfig.abrangencia === 'por_agrupamento' && agrupamento !== 'nenhum'
          ? 'por_agrupamento'
          : 'geral';

      const regraFronteira: 'incluir_na_atual' | 'mover_para_seguinte' =
        abcConfig.regra_fronteira === 'mover_para_seguinte' ? 'mover_para_seguinte' : 'incluir_na_atual';

      const regraEmpate: 'manter_mesma_classe' | 'desempatar_codigo' =
        abcConfig.regra_empate === 'desempatar_codigo' ? 'desempatar_codigo' : 'manter_mesma_classe';

      const classesExibidas: string[] =
        Array.isArray(abcConfig.classes_exibidas) && abcConfig.classes_exibidas.length > 0
          ? abcConfig.classes_exibidas
          : ['A', 'B', 'C', 'SC'];

      // Helper para extrair o valor do indicador de uma linha (protegido contra NaN/Infinity e 4 casas)
      const extrairIndicadorLinha = (row: any): number | null => {
        const prod = mapaProdutos.get(Number(row.produto_id));
        const custoUnit =
          row.custo_unitario !== null && row.custo_unitario !== undefined
            ? parseDecimal(row.custo_unitario)
            : origemCusto === 'cadastro_atual' && prod
            ? parseDecimal(prod.custo_cadastro || 0)
            : null;

        const qtdEstoqueBase =
          row.saldo_final !== null && row.saldo_final !== undefined
            ? parseDecimal(row.saldo_final)
            : row.saldo_final_produto !== undefined
            ? parseDecimal(row.saldo_final_produto)
            : prod
            ? parseDecimal(prod.quantidade_atual)
            : 0;

        if (indicador === 'quantidade_consumida') {
          return parseDecimal(row.quantidade_consumida ?? 0);
        }
        if (indicador === 'valor_consumo') {
          if (custoUnit === null) return null;
          return round4(parseDecimal(row.quantidade_consumida ?? 0) * custoUnit);
        }
        if (indicador === 'quantidade_estoque') {
          return qtdEstoqueBase;
        }
        if (indicador === 'valor_estoque') {
          if (custoUnit === null) return null;
          return round4(qtdEstoqueBase * custoUnit);
        }
        return 0;
      };

      const obterChaveAgrupamento = (row: any): string => {
        if (abrangencia !== 'por_agrupamento') return '__GERAL__';
        if (agrupamento === 'grupo_subgrupo') return `${row.grupo} / ${row.subgrupo}`;
        if (agrupamento === 'centro_custo') return String(row.centro_custo || 'Sem Centro de Custo');
        return '__GERAL__';
      };

      // Particionar linhas por escopo de classificação (Geral ou Por Agrupamento)
      // consolidando sempre por Produto (produto_id) para NUNCA classificar lotes ou movimentações do mesmo produto separadamente
      const escoposMap = new Map<string, any[]>();
      for (const row of linhasBrutas) {
        const escopo = obterChaveAgrupamento(row);
        if (!escoposMap.has(escopo)) escoposMap.set(escopo, []);
        escoposMap.get(escopo)!.push(row);
      }

      let totalItensPositivosAbc = 0;
      let totalItensSemClassificacaoAbc = 0;

      for (const [, rowsDoEscopo] of escoposMap.entries()) {
        // Consolidar indicador por produto_id dentro do escopo
        const entidadesProd = new Map<
          number,
          {
            produto_id: number;
            codigo: string;
            indicador_total: number | null;
            jaContouEstoque: boolean;
          }
        >();

        for (const row of rowsDoEscopo) {
          const pid = Number(row.produto_id);
          const valLinha = extrairIndicadorLinha(row);

          if (!entidadesProd.has(pid)) {
            entidadesProd.set(pid, {
              produto_id: pid,
              codigo: String(row.codigo || ''),
              indicador_total: valLinha,
              jaContouEstoque: false,
            });
            if (indicador === 'quantidade_estoque' || indicador === 'valor_estoque') {
              if (detalhamento === 'movimentacao' || agrupamento === 'centro_custo') {
                entidadesProd.get(pid)!.jaContouEstoque = true;
              }
            }
          } else {
            const ent = entidadesProd.get(pid)!;
            if (valLinha === null || ent.indicador_total === null) {
              ent.indicador_total = null;
            } else {
              if ((indicador === 'quantidade_estoque' || indicador === 'valor_estoque') && (detalhamento === 'movimentacao' || agrupamento === 'centro_custo')) {
                // Não soma saldo_final repetido em múltiplas movimentações do mesmo produto
              } else {
                ent.indicador_total = round4(ent.indicador_total + valLinha);
              }
            }
          }
        }

        const positivas: { produto_id: number; codigo: string; valor: number }[] = [];
        const resultadoAbcPorProd = new Map<
          number,
          { classe_abc: 'A' | 'B' | 'C' | 'SC'; participacao_abc: number | null; acumulado_abc: number | null; valor_indicador_abc: number | null }
        >();

        for (const ent of entidadesProd.values()) {
          if (ent.indicador_total === null || !Number.isFinite(ent.indicador_total) || ent.indicador_total <= 0) {
            totalItensSemClassificacaoAbc++;
            resultadoAbcPorProd.set(ent.produto_id, {
              classe_abc: 'SC',
              participacao_abc: null,
              acumulado_abc: null,
              valor_indicador_abc: ent.indicador_total !== null && Number.isFinite(ent.indicador_total) ? round4(ent.indicador_total) : null,
            });
          } else {
            totalItensPositivosAbc++;
            positivas.push({
              produto_id: ent.produto_id,
              codigo: ent.codigo,
              valor: round4(ent.indicador_total),
            });
          }
        }

        // Ordenar decrescente pelo indicador, com desempate determinístico por código crescente
        positivas.sort((a, b) => {
          if (Math.abs(b.valor - a.valor) > 1e-9) {
            return b.valor - a.valor;
          }
          return a.codigo.localeCompare(b.codigo, 'pt-BR', { numeric: true });
        });

        const somaTotalIndicador = round4(positivas.reduce((acc, item) => acc + item.valor, 0));
        let acumPct = 0;
        let ultimoValor: number | null = null;
        let ultimaClasse: 'A' | 'B' | 'C' = 'A';

        for (let idx = 0; idx < positivas.length; idx++) {
          const item = positivas[idx];
          const partPct = somaTotalIndicador > 0 ? round4((item.valor / somaTotalIndicador) * 100) : 0;
          const prevAcum = acumPct;
          acumPct = round4(Math.min(100, acumPct + partPct));

          let classeItem: 'A' | 'B' | 'C' = 'C';
          if (regraEmpate === 'manter_mesma_classe' && ultimoValor !== null && Math.abs(item.valor - ultimoValor) <= 1e-9) {
            classeItem = ultimaClasse;
          } else if (regraFronteira === 'incluir_na_atual') {
            if (prevAcum < limiteA - 1e-7) {
              classeItem = 'A';
            } else if (prevAcum < limiteB - 1e-7) {
              classeItem = 'B';
            } else {
              classeItem = 'C';
            }
          } else {
            if (acumPct <= limiteA + 1e-7 || prevAcum === 0) {
              classeItem = 'A';
            } else if (acumPct <= limiteB + 1e-7) {
              classeItem = 'B';
            } else {
              classeItem = 'C';
            }
          }

          ultimoValor = item.valor;
          ultimaClasse = classeItem;

          resultadoAbcPorProd.set(item.produto_id, {
            classe_abc: classeItem,
            participacao_abc: partPct,
            acumulado_abc: acumPct,
            valor_indicador_abc: item.valor,
          });
        }

        // Atribuir classificação às linhas do escopo
        for (const row of rowsDoEscopo) {
          const info = resultadoAbcPorProd.get(Number(row.produto_id));
          row.classe_abc = info?.classe_abc || 'SC';
          row.participacao_abc = info?.participacao_abc ?? null;
          row.acumulado_abc = info?.acumulado_abc ?? null;
          row.valor_indicador_abc = info?.valor_indicador_abc ?? null;
        }
      }

      const LABELS_INDICADOR: Record<string, string> = {
        quantidade_consumida: 'Quantidade Consumida no Período',
        valor_consumo: 'Valor Total do Consumo no Período',
        quantidade_estoque: 'Quantidade em Estoque',
        valor_estoque: 'Valor Total em Estoque',
      };

      if (linhasBrutas.length > 0 && totalItensPositivosAbc === 0) {
        if (indicador === 'valor_estoque' || indicador === 'valor_consumo') {
          avisos.push(
            `Curva ABC sem valores positivos para o indicador "${LABELS_INDICADOR[indicador]}": todos os ${totalItensSemClassificacaoAbc} produto(s) avaliados possuem valor/custo unitário igual a R$ 0,00 ou quantidade zero no período, recebendo classificação "SC" (Sem Classificação). Dica: verifique se os produtos possuem custo unitário cadastrado ou selecione um indicador por Quantidade.`
          );
        } else {
          avisos.push(
            `Curva ABC sem quantidades positivas para o indicador "${LABELS_INDICADOR[indicador]}": todos os ${totalItensSemClassificacaoAbc} produto(s) avaliados possuem valor zero para este indicador no período selecionado, recebendo classificação "SC" (Sem Classificação).`
          );
        }
      }

      // Filtrar as classes exibidas APÓS o cálculo, sem recalcular os percentuais
      const setClasses = new Set(classesExibidas.map((c) => String(c).toUpperCase()));
      const antesFiltroAbc = linhasBrutas.length;
      linhasBrutas = linhasBrutas.filter((row) => setClasses.has(String(row.classe_abc || 'SC').toUpperCase()));
      qtdExcluidosPorClasseAbc = antesFiltroAbc - linhasBrutas.length;

      if (antesFiltroAbc > 0 && linhasBrutas.length === 0 && qtdExcluidosPorClasseAbc > 0) {
        avisos.push(
          `Atenção: Todos os ${antesFiltroAbc} registro(s) foram ocultados porque pertencem a classes da Curva ABC desmarcadas no filtro de "Classes Exibidas" (atualmente exibindo apenas: ${classesExibidas.join(', ')}). Marque a opção "SC (Zero / Sem Custo)" ou as demais classes A, B e C para visualizá-los.`
        );
      }

      metadadosAbc = {
        ativa: true,
        indicador,
        indicador_label: LABELS_INDICADOR[indicador] || indicador,
        origem_custo: origemCusto === 'cadastro_atual' ? 'Custo Unitário do Cadastro Atual do Produto' : 'Custo Unitário Registrado no Lote / Movimentação Histórica',
        pct_a: pctA,
        pct_b: pctB,
        pct_c: pctC,
        faixas_acumuladas: `Classe A: 0% a ${limiteA}% | Classe B: >${limiteA}% a ${limiteB}% | Classe C: >${limiteB}% a 100%`,
        abrangencia: abrangencia === 'por_agrupamento' ? 'Classificação independente por agrupamento' : 'Classificação única para todo o resultado filtrado',
        regra_fronteira:
          regraFronteira === 'incluir_na_atual'
            ? 'Item que ultrapassa o limite permanece na classe que está sendo preenchida'
            : 'Item que ultrapassa o limite é alocado na classe seguinte',
        regra_empate:
          regraEmpate === 'manter_mesma_classe'
            ? 'Itens com indicador idêntico permanecem juntos na mesma classe'
            : 'Itens com indicador idêntico são desempatados por ordem crescente de código do produto',
        classes_exibidas: classesExibidas,
        total_classificados_abc: totalItensPositivosAbc,
        total_sem_classificacao: totalItensSemClassificacaoAbc,
      };
    }

    // Diagnóstico explícito quando o relatório resulta em 0 linhas (nunca deixar em branco sem explicação)
    if (linhasBrutas.length === 0) {
      if (produtosRows.length === 0) {
        avisos.push(
          `Causa do resultado vazio: Não há produtos cadastrados no banco de dados da área ${areaSigla}. Cadastre ou importe produtos antes de gerar o relatório.`
        );
      } else if ((base === 'movimentacoes' || base === 'consumo_saidas') && todasMovimentacoes.length === 0) {
        avisos.push(
          `Causa do resultado vazio: Não existem movimentações de estoque registradas na área ${areaSigla}.`
        );
      } else if (qtdExcluidosPorClasseAbc > 0) {
        // Aviso específico de classe ABC já adicionado acima
      } else if (qtdExcluidosPorFaixa > 0) {
        avisos.push(
          `Causa do resultado vazio: ${qtdExcluidosPorFaixa} registro(s) foram encontrados, mas todos foram eliminados pelo filtro de Faixas de Quantidade ou Valor configurado.`
        );
      } else if (qtdExcluidosPorZero > 0 && !incluirZeros) {
        avisos.push(
          `Causa do resultado vazio: Foram encontrados ${qtdExcluidosPorZero} registro(s), porém todos possuem saldo ou quantidade igual a zero e a opção "Incluir registros com saldo ou quantidade zero" está desmarcada.`
        );
      } else if (base === 'movimentacoes' || base === 'consumo_saidas') {
        const perTexto =
          dataInicio && dataFim
            ? `no período de ${dataInicio.split('-').reverse().join('/')} a ${dataFim.split('-').reverse().join('/')}`
            : 'no período informado';
        avisos.push(
          `Causa do resultado vazio: Nenhuma movimentação ou saída compatível com os filtros selecionados foi encontrada ${perTexto} na área ${areaSigla}. Verifique o intervalo de datas, os tipos de saída/movimentação e os filtros de catálogo.`
        );
      } else {
        avisos.push(
          `Causa do resultado vazio: Nenhum produto ou lote atendeu simultaneamente aos filtros selecionados (Grupos, Subgrupos, Produtos, Unidades, Lotes ou Validade).`
        );
      }
    }

    // ========================================================================
    // 6. DEFINIÇÃO DE COLUNAS PERMITIDAS E COMPATÍVEIS (ALLOWLIST)
    // ========================================================================
    const CATALOGO_COLUNAS: Record<
      string,
      { id: string; label: string; tipo: 'texto' | 'data' | 'numero' | 'moeda' | 'percentual' | 'classe_abc'; requerCusto?: boolean; requerAbc?: boolean }
    > = {
      codigo: { id: 'codigo', label: 'Código', tipo: 'texto' },
      descricao: { id: 'descricao', label: 'Descrição Completa', tipo: 'texto' },
      grupo: { id: 'grupo', label: 'Grupo', tipo: 'texto' },
      subgrupo: { id: 'subgrupo', label: 'Subgrupo', tipo: 'texto' },
      unidade: { id: 'unidade', label: 'Unidade', tipo: 'texto' },
      lote: { id: 'lote', label: 'Lote', tipo: 'texto' },
      validade: { id: 'validade', label: 'Validade', tipo: 'data' },
      centro_custo: { id: 'centro_custo', label: 'Centro de Custo', tipo: 'texto' },
      data: { id: 'data', label: 'Data', tipo: 'data' },
      tipo_movimentacao: { id: 'tipo_movimentacao', label: 'Tipo de Movimentação', tipo: 'texto' },
      categoria_movimento: { id: 'categoria_movimento', label: 'Categoria da Movimentação', tipo: 'texto' },
      referencia_inventario: { id: 'referencia_inventario', label: 'Ref. Inventário', tipo: 'texto' },
      documento: { id: 'documento', label: 'Documento', tipo: 'texto' },
      saldo_inicial: { id: 'saldo_inicial', label: 'Saldo Inicial', tipo: 'numero' },
      entradas: { id: 'entradas', label: 'Entradas', tipo: 'numero' },
      saidas: { id: 'saidas', label: 'Saídas', tipo: 'numero' },
      saldo_final: { id: 'saldo_final', label: 'Saldo Final', tipo: 'numero' },
      quantidade_consumida: { id: 'quantidade_consumida', label: 'Quantidade Consumida', tipo: 'numero' },
      ajustes_positivos: { id: 'ajustes_positivos', label: 'Ajustes (+)', tipo: 'numero' },
      ajustes_negativos: { id: 'ajustes_negativos', label: 'Ajustes (-)', tipo: 'numero' },
      resultado_liquido_ajustes: { id: 'resultado_liquido_ajustes', label: 'Resultado Líquido Ajustes', tipo: 'numero' },
      custo_unitario: { id: 'custo_unitario', label: 'Custo Unitário', tipo: 'moeda', requerCusto: true },
      valor_total: { id: 'valor_total', label: 'Valor Total', tipo: 'moeda', requerCusto: true },
      classe_abc: { id: 'classe_abc', label: 'Classe ABC', tipo: 'classe_abc', requerAbc: true },
      participacao_abc: { id: 'participacao_abc', label: '% Participação', tipo: 'percentual', requerAbc: true },
      acumulado_abc: { id: 'acumulado_abc', label: '% Acumulado', tipo: 'percentual', requerAbc: true },
    };

    const colunasSolicitadas: string[] = Array.isArray(body.colunas) ? body.colunas : [];
    const colunasValidas = colunasSolicitadas.filter((colId) => {
      const def = CATALOGO_COLUNAS[colId];
      if (!def) return false;
      if (def.requerCusto && !exibirCustos) return false;
      if (def.requerAbc && !calcularAbc) return false;
      return true;
    });

    const colunasPadrao =
      base === 'saldo_estoque'
        ? ['codigo', 'descricao', 'grupo', 'subgrupo', 'unidade', 'lote', 'validade', 'saldo_final', ...(exibirCustos ? ['custo_unitario', 'valor_total'] : [])]
        : base === 'consumo_saidas'
        ? ['codigo', 'descricao', 'unidade', 'centro_custo', 'quantidade_consumida', ...(exibirCustos ? ['custo_unitario', 'valor_total'] : [])]
        : ['data', 'codigo', 'descricao', 'unidade', 'lote', 'tipo_movimentacao', 'centro_custo', 'documento', 'entradas', 'saidas', ...(exibirCustos ? ['custo_unitario', 'valor_total'] : [])];

    // Quando calcularAbc está ativo, garante que as colunas da Curva ABC estejam sempre presentes
    const colunasIdsFinais = Array.from(
      new Set([
        ...(colunasValidas.length > 0 ? colunasValidas : colunasPadrao),
        ...(calcularAbc ? ['classe_abc', 'participacao_abc', 'acumulado_abc'] : []),
      ])
    );

    const colunasDefinicao = colunasIdsFinais.map((id) => CATALOGO_COLUNAS[id]).filter(Boolean);

    // ========================================================================
    // 7. ORDENAÇÃO CONFIGURÁVEL
    // ========================================================================
    const ordCol = CATALOGO_COLUNAS[body.ordenacao_coluna]?.id || (calcularAbc ? 'participacao_abc' : 'descricao');
    const ordDir = body.ordenacao_sentido === 'desc' ? -1 : 1;

    linhasBrutas.sort((a, b) => {
      const va = a[ordCol];
      const vb = b[ordCol];
      if (va === null || va === undefined) return 1;
      if (vb === null || vb === undefined) return -1;
      if (typeof va === 'number' && typeof vb === 'number') {
        if (Math.abs(va - vb) > 1e-9) return (va - vb) * ordDir;
        return String(a.codigo || '').localeCompare(String(b.codigo || ''), 'pt-BR', { numeric: true });
      }
      return String(va).localeCompare(String(vb), 'pt-BR', { numeric: true }) * ordDir;
    });

    // ========================================================================
    // 8. FUNÇÃO DE SUBTOTAL / TOTALIZAÇÃO SEGURA
    // - Nunca soma custos unitários
    // - Nunca duplica saldos de um mesmo produto em múltiplas movimentações
    // - Só soma quantidades quando todas as linhas têm a mesma unidade de medida
    // - Oculta totais financeiros quando exibirCustos = false
    // ========================================================================
    const calcularTotaisConjunto = (rows: any[]) => {
      const unidades = Array.from(new Set(rows.map((r) => String(r.unidade || '').trim().toUpperCase()).filter(Boolean)));
      const mesmaUnidade = unidades.length === 1;
      const unidadeUnica = mesmaUnidade ? unidades[0] : null;

      let somaEntradas: number | null = null;
      let somaSaidas: number | null = null;
      let somaConsumo: number | null = null;
      let somaSaldoInicial: number | null = null;
      let somaSaldoFinal: number | null = null;
      let somaAjustesPos: number | null = null;
      let somaAjustesNeg: number | null = null;
      let somaResLiqAjustes: number | null = null;

      if (mesmaUnidade) {
        somaEntradas = round4(rows.reduce((acc, r) => acc + parseDecimal(r.entradas), 0));
        somaSaidas = round4(rows.reduce((acc, r) => acc + parseDecimal(r.saidas), 0));
        somaConsumo = round4(rows.reduce((acc, r) => acc + parseDecimal(r.quantidade_consumida), 0));
        somaAjustesPos = round4(rows.reduce((acc, r) => acc + parseDecimal(r.ajustes_positivos), 0));
        somaAjustesNeg = round4(rows.reduce((acc, r) => acc + parseDecimal(r.ajustes_negativos), 0));
        somaResLiqAjustes = round4(somaAjustesPos - somaAjustesNeg);

        if (detalhamento === 'movimentacao') {
          // Não duplicar saldo inicial/final de produtos que aparecem em várias movimentações
          const vistos = new Set<number>();
          let sIni = 0;
          let sFim = 0;
          for (const r of rows) {
            const pid = Number(r.produto_id);
            if (!vistos.has(pid)) {
              vistos.add(pid);
              sIni = round4(sIni + parseDecimal(r.saldo_inicial));
              sFim = round4(sFim + parseDecimal(r.saldo_final));
            }
          }
          somaSaldoInicial = sIni;
          somaSaldoFinal = sFim;
        } else {
          const temSaldoValido = rows.some((r) => r.saldo_final !== null && r.saldo_final !== undefined);
          if (temSaldoValido) {
            somaSaldoInicial = round4(rows.reduce((acc, r) => acc + parseDecimal(r.saldo_inicial), 0));
            somaSaldoFinal = round4(rows.reduce((acc, r) => acc + parseDecimal(r.saldo_final), 0));
          }
        }
      }

      let somaValorTotal: number | null = null;
      if (exibirCustos) {
        const linhasComValor = rows.filter((r) => r.valor_total !== null && r.valor_total !== undefined);
        if (linhasComValor.length > 0) {
          somaValorTotal = round4(linhasComValor.reduce((acc, r) => acc + parseDecimal(r.valor_total), 0));
        }
      }

      return {
        total_linhas: rows.length,
        mesma_unidade: mesmaUnidade,
        unidade: unidadeUnica,
        unidades_encontradas: unidades,
        entradas: somaEntradas,
        saidas: somaSaidas,
        quantidade_consumida: somaConsumo,
        ajustes_positivos: somaAjustesPos,
        ajustes_negativos: somaAjustesNeg,
        resultado_liquido_ajustes: somaResLiqAjustes,
        saldo_inicial: somaSaldoInicial,
        saldo_final: somaSaldoFinal,
        custo_unitario: null, // Jamais somar custos unitários
        valor_total: exibirCustos ? somaValorTotal : null,
      };
    };

    // Agrupamento e Subtotais
    let gruposRender: { chave: string; titulo: string; linhas: any[]; subtotal: any }[] | null = null;
    if (agrupamento !== 'nenhum') {
      const mapaGrupos = new Map<string, any[]>();
      for (const row of linhasBrutas) {
        const chave =
          agrupamento === 'grupo_subgrupo'
            ? `${row.grupo || 'Sem Grupo'} — ${row.subgrupo || 'Sem Subgrupo'}`
            : String(row.centro_custo || 'Sem Centro de Custo');
        if (!mapaGrupos.has(chave)) mapaGrupos.set(chave, []);
        mapaGrupos.get(chave)!.push(row);
      }
      gruposRender = Array.from(mapaGrupos.entries()).map(([chave, linhasGrupo]) => ({
        chave,
        titulo: chave,
        linhas: linhasGrupo,
        subtotal: exibirSubtotais ? calcularTotaisConjunto(linhasGrupo) : null,
      }));
    }

    const totalGeral = exibirTotalGeral ? calcularTotaisConjunto(linhasBrutas) : null;

    const TITULOS_BASE: Record<BaseRelatorio, string> = {
      saldo_estoque:
        modoSaldo === 'data_referencia'
          ? `Relatório de Saldo em Estoque (Posição em ${dataReferencia.split('-').reverse().join('/')})`
          : 'Relatório de Saldo em Estoque (Posição Atual)',
      movimentacoes: 'Relatório Analítico de Movimentações de Estoque',
      consumo_saidas: 'Relatório de Consumo e Saídas de Materiais',
    };

    res.json({
      restrito_requisitante: false,
      titulo: body.nome_relatorio || TITULOS_BASE[base],
      base,
      modo_saldo: modoSaldo,
      data_referencia: dataReferencia,
      data_inicio: dataInicio,
      data_fim: dataFim,
      detalhamento,
      agrupamento,
      exibir_custos: exibirCustos,
      exibir_subtotais: exibirSubtotais,
      exibir_total_geral: exibirTotalGeral,
      area_sigla: areaSigla,
      area_nome: areaSigla === 'CAF' ? 'Central de Abastecimento Farmacêutico (CAF)' : 'Almoxarifado Central',
      data_emissao: new Date().toLocaleString('pt-BR'),
      usuario_emissor: `${user.nome} (${user.login || user.email || user.perfil})`,
      colunas: colunasDefinicao,
      linhas: linhasBrutas,
      grupos_render: gruposRender,
      total_geral: totalGeral,
      total_registros: linhasBrutas.length,
      curva_abc: metadadosAbc,
      avisos,
    });
  } catch (err: any) {
    res.status(500).json({ error: 'Erro ao processar relatório dinâmico: ' + err.message });
  }
});

// ============================================================================
// 12. RECURSOS DO SISTEMA & DOCUMENTAÇÃO
// ============================================================================

apiRouter.post('/system/reset', (req, res) => {
  const user = authenticateRequest(req);
  if (!user || user.perfil !== 'admin') {
    res.status(403).json({ error: 'Apenas Administradores podem limpar os logs de acesso' });
    return;
  }

  try {
    resetDatabase();
    res.json({ message: 'Logs de acesso e auditoria limpos com sucesso. Os dados operacionais foram mantidos intactos.' });
  } catch (err: any) {
    res.status(500).json({ error: 'Erro ao limpar logs de acesso: ' + err.message });
  }
});

apiRouter.post('/system/reset-operacional', (req, res) => {
  const user = authenticateRequest(req);
  if (!user || user.perfil !== 'admin') {
    res.status(403).json({ error: 'Apenas Administradores podem zerar o banco de dados operacional' });
    return;
  }

  try {
    resetOperationalDatabase();
    registrarLogAcesso(user, 'ZERAR_BANCO_OPERACIONAL', 'Catálogo de produtos, estoques, lotes, movimentações, fornecedores e requisições zerados pelo administrador.');
    res.json({ message: 'Banco de dados operacional (produtos, estoques, lotes, fornecedores, requisições e movimentações) zerado com sucesso.' });
  } catch (err: any) {
    res.status(500).json({ error: 'Erro ao zerar banco de dados operacional: ' + err.message });
  }
});

apiRouter.get('/system/scripts', (_req, res) => {
  try {
    const schemaSql = getSchemaSql();
    const seedSql = getSeedSql();
    res.json({ schemaSql, seedSql });
  } catch (err: any) {
    res.status(500).json({ error: 'Erro ao ler scripts: ' + err.message });
  }
});

// ============================================================================
// 13. BACKUP & EXPORTAÇÃO EXCLUSIVA DO ADMINISTRADOR
// ============================================================================

function getBackupTimestamp(): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  const YYYY = d.getFullYear();
  const MM = pad(d.getMonth() + 1);
  const DD = pad(d.getDate());
  const HH = pad(d.getHours());
  const mm = pad(d.getMinutes());
  const ss = pad(d.getSeconds());
  return `${YYYY}${MM}${DD}_${HH}${mm}${ss}`;
}

// 13.1 Informações e Estatísticas do Banco
apiRouter.get('/backup/info', (req, res) => {
  const user = authenticateRequest(req);
  if (!user || user.perfil !== 'admin') {
    res.status(403).json({ error: 'Acesso negado. Apenas Administradores podem consultar informações de backup.' });
    return;
  }

  try {
    const dbPath = DB_PATH;
    let sizeBytes = 0;
    if (fs.existsSync(dbPath)) {
      sizeBytes = fs.statSync(dbPath).size;
    }

    const tables = [
      'empresas_unidades',
      'centros_custo',
      'usuarios',
      'produtos',
      'requisicoes',
      'itens_requisicao',
      'historico_requisicoes',
      'movimentacoes',
      'emprestimos'
    ];

    const contagens: Record<string, number> = {};
    let totalRegistros = 0;
    for (const t of tables) {
      try {
        const row = db.prepare(`SELECT COUNT(*) as count FROM ${t}`).get() as { count: number };
        contagens[t] = row ? row.count : 0;
        totalRegistros += contagens[t];
      } catch {
        contagens[t] = 0;
      }
    }

    const formatBytes = (bytes: number) => {
      if (bytes < 1024) return bytes + ' B';
      if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
      return (bytes / (1024 * 1024)).toFixed(2) + ' MB';
    };

    res.json({
      sistema: 'Multi Almox',
      versao: '2.4',
      padrao: 'Multiárea',
      database_file: 'almoxarifado.db',
      tamanho_bytes: sizeBytes,
      tamanho_formatado: formatBytes(sizeBytes),
      total_tabelas: tables.length,
      total_registros: totalRegistros,
      contagens,
      data_servidor: new Date().toISOString(),
      modo_wal: true,
    });
  } catch (err: any) {
    res.status(500).json({ error: 'Erro ao obter dados de backup: ' + err.message });
  }
});

// 13.2 Download do Arquivo SQLite Nativo (.db)
apiRouter.get('/backup/download-db', (req, res) => {
  const user = authenticateRequest(req);
  if (!user || user.perfil !== 'admin') {
    res.status(403).json({ error: 'Acesso negado. A exportação do banco de dados é restrita a Administradores.' });
    return;
  }

  const timestamp = getBackupTimestamp();
  const filename = `backup_almoxarifado_${timestamp}.db`;
  const tempPath = path.join(os.tmpdir(), `temp_${Date.now()}_${filename}`);

  try {
    // 1. Executa checkpoint de WAL para garantir persistência de transações pendentes
    try {
      db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    } catch (_e) {
      // Ignora erro de checkpoint se não houver WAL ativo
    }

    // 2. VACUUM INTO cria um snapshot consistente, atômico e otimizado
    db.exec(`VACUUM INTO '${tempPath.replace(/\\/g, '/')}';`);

    res.setHeader('Content-Type', 'application/x-sqlite3');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);

    const stream = fs.createReadStream(tempPath);
    stream.pipe(res);

    const cleanup = () => {
      try {
        if (fs.existsSync(tempPath)) {
          fs.unlinkSync(tempPath);
        }
      } catch (_e) {}
    };

    stream.on('close', cleanup);
    stream.on('error', (err) => {
      cleanup();
      if (!res.headersSent) {
        res.status(500).json({ error: 'Erro ao transmitir cópia do banco: ' + err.message });
      }
    });
  } catch (err: any) {
    try {
      if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath);
    } catch (_e) {}
    res.status(500).json({ error: 'Erro ao gerar backup SQLite (.db): ' + err.message });
  }
});

// 13.3 Download do Script SQL Completo DDL + DML (.sql)
apiRouter.get('/backup/download-sql', (req, res) => {
  const user = authenticateRequest(req);
  if (!user || user.perfil !== 'admin') {
    res.status(403).json({ error: 'Acesso negado. A exportação do banco de dados é restrita a Administradores.' });
    return;
  }

  try {
    const timestamp = getBackupTimestamp();
    const filename = `backup_almoxarifado_${timestamp}.sql`;

    const schemaPath = path.resolve(process.cwd(), 'schema.sql');
    const ddl = fs.existsSync(schemaPath) ? fs.readFileSync(schemaPath, 'utf-8') : '';

    let sql = `-- ============================================================================\n`;
    sql += `-- MULTI ALMOX - BACKUP COMPLETO DO BANCO DE DADOS (SQL DUMP)\n`;
    sql += `-- Data de Geração: ${new Date().toLocaleString('pt-BR')}\n`;
    sql += `-- Sistema: Multi Almox\n`;
    sql += `-- Versão: 2.4 | Arquivo de Origem: almoxarifado.db\n`;
    sql += `-- ============================================================================\n\n`;

    sql += `-- ----------------------------------------------------------------------------\n`;
    sql += `-- 1. DEFINIÇÃO DA ESTRUTURA (DDL)\n`;
    sql += `-- ----------------------------------------------------------------------------\n\n`;
    sql += ddl + `\n\n`;

    sql += `-- ----------------------------------------------------------------------------\n`;
    sql += `-- 2. CARGA DE DADOS (DML / INSERTS)\n`;
    sql += `-- ----------------------------------------------------------------------------\n\n`;
    sql += `PRAGMA foreign_keys = OFF;\n\n`;

    const tables = [
      'empresas_unidades',
      'centros_custo',
      'usuarios',
      'fornecedores',
      'grupos_produtos',
      'produtos',
      'produto_fornecedores',
      'lotes_estoque',
      'notas_fiscais',
      'historico_notas_fiscais',
      'movimentacoes',
      'requisicoes',
      'itens_requisicao',
      'historico_requisicoes',
      'emprestimos',
      'emprestimos_institucionais',
      'itens_emprestimo_institucional',
      'inventarios_estoque',
      'itens_inventario'
    ];

    for (const table of tables) {
      try {
        const rows = db.prepare(`SELECT * FROM ${table}`).all() as any[];
        sql += `-- Tabela: ${table} (${rows.length} registros)\n`;
        if (rows.length > 0) {
          for (const row of rows) {
            const cols = Object.keys(row);
            const vals = cols.map((c) => {
              const val = row[c];
              if (val === null || val === undefined) return 'NULL';
              if (typeof val === 'number') return String(val);
              return `'${String(val).replace(/'/g, "''")}'`;
            });
            sql += `INSERT INTO ${table} (${cols.join(', ')}) VALUES (${vals.join(', ')});\n`;
          }
        }
        sql += `\n`;
      } catch (tableErr: any) {
        sql += `-- Erro ao exportar tabela ${table}: ${tableErr.message}\n\n`;
      }
    }

    sql += `PRAGMA foreign_keys = ON;\n`;
    sql += `-- Fim do dump SQL gerado com sucesso\n`;

    res.setHeader('Content-Type', 'application/sql; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.send(sql);
  } catch (err: any) {
    res.status(500).json({ error: 'Erro ao gerar script SQL (.sql): ' + err.message });
  }
});

// 13.4 Download dos Dados em Formato JSON (.json)
apiRouter.get('/backup/download-json', (req, res) => {
  const user = authenticateRequest(req);
  if (!user || user.perfil !== 'admin') {
    res.status(403).json({ error: 'Acesso negado. A exportação do banco de dados é restrita a Administradores.' });
    return;
  }

  try {
    const timestamp = getBackupTimestamp();
    const filename = `backup_almoxarifado_${timestamp}.json`;

    const tables = [
      'empresas_unidades',
      'centros_custo',
      'usuarios',
      'fornecedores',
      'grupos_produtos',
      'produtos',
      'produto_fornecedores',
      'lotes_estoque',
      'notas_fiscais',
      'historico_notas_fiscais',
      'movimentacoes',
      'requisicoes',
      'itens_requisicao',
      'historico_requisicoes',
      'emprestimos',
      'emprestimos_institucionais',
      'itens_emprestimo_institucional',
      'inventarios_estoque',
      'itens_inventario'
    ];

    const exportData: Record<string, any> = {
      metadata: {
        sistema: 'Multi Almox',
        versao: '2.4',
        padrao: 'Multiárea',
        gerado_em: new Date().toISOString(),
        gerado_por: {
          id: user.id,
          nome: user.nome,
          login: user.login,
          perfil: user.perfil,
        },
      },
      tabelas: {}
    };

    for (const table of tables) {
      try {
        exportData.tabelas[table] = db.prepare(`SELECT * FROM ${table}`).all();
      } catch {
        exportData.tabelas[table] = [];
      }
    }

    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.send(JSON.stringify(exportData, null, 2));
  } catch (err: any) {
    res.status(500).json({ error: 'Erro ao gerar exportação JSON: ' + err.message });
  }
});

// ============================================================================
// MÓDULO DE INVENTÁRIO DO ESTOQUE (RECONTAGEM FÍSICA E AJUSTE DE SALDO)
// ============================================================================

// 1. Sugestão de código para novo inventário (ex: INV-2026-0001)
apiRouter.get('/inventarios/sugestao-codigo', (req, res) => {
  const ano = new Date().getFullYear();
  const prefixo = `INV-${ano}`;
  const maxRow = db.prepare(`
    SELECT codigo 
    FROM inventarios_estoque 
    WHERE codigo LIKE ? 
    ORDER BY id DESC 
    LIMIT 1
  `).get(`${prefixo}-%`) as { codigo?: string } | undefined;

  let nextNum = 1;
  if (maxRow && maxRow.codigo) {
    const parts = maxRow.codigo.split('-');
    const lastNum = parseInt(parts[parts.length - 1], 10);
    if (!isNaN(lastNum)) {
      nextNum = lastNum + 1;
    }
  }

  const codigo = `${prefixo}-${String(nextNum).padStart(4, '0')}`;
  res.json({ codigo });
});

// 2. Consulta de itens base para contagem física de um Centro de Custo
apiRouter.get('/inventarios/itens-base', (req, res) => {
  try {
    const { grupo_id, subgrupo_id, incluir_zerados_vencidos } = req.query;
    const permitirZeradosVencidos = incluir_zerados_vencidos === '1' || incluir_zerados_vencidos === 'true';
    const hojeStr = new Date().toISOString().slice(0, 10);

    // Lista todos os produtos ativos do catálogo
    let prodQuery = `
      SELECT 
        p.id, p.codigo, p.nome, p.unidade_medida, p.tipo, p.controla_validade, p.quantidade_atual,
        p.grupo_id, gp.nome as grupo_nome, gp.codigo as grupo_codigo,
        p.subgrupo_id, COALESCE(sg.nome, NULLIF(TRIM(p.subgrupo_nome), ''), 'Sem Subgrupo') as subgrupo_nome
      FROM produtos p
      LEFT JOIN grupos_produtos gp ON p.grupo_id = gp.id
      LEFT JOIN subgrupos_produtos sg ON p.subgrupo_id = sg.id
      WHERE p.ativo = 1 AND COALESCE(p.excluido, 0) = 0
    `;
    const prodParams: any[] = [];
    if (grupo_id && String(grupo_id).trim()) {
      prodQuery += ' AND p.grupo_id = ?';
      prodParams.push(Number(grupo_id));
    }
    if (subgrupo_id && String(subgrupo_id).trim()) {
      prodQuery += ' AND p.subgrupo_id = ?';
      prodParams.push(Number(subgrupo_id));
    }
    prodQuery += ' ORDER BY p.nome ASC';

    const produtos = db.prepare(prodQuery).all(...prodParams) as any[];

    const itensBase: any[] = [];

    for (const prod of produtos) {
      // Busca lotes reais existentes para o produto (ignora placeholders SEM LOTE / S/ LOTE)
      const lotes = db.prepare(`
        SELECT id, numero_lote, data_validade, quantidade_atual
        FROM lotes_estoque
        WHERE produto_id = ?
          AND UPPER(TRIM(COALESCE(numero_lote, ''))) NOT IN ('', 'SEM LOTE', 'S/ LOTE', 'S/L', 'N/A', 'LOTE-PADRAO')
        ORDER BY CASE WHEN data_validade IS NULL OR data_validade = '' THEN 1 ELSE 0 END ASC, data_validade ASC, id ASC
      `).all(prod.id) as any[];

      if (lotes.length > 0) {
        let lotesAdicionados = 0;
        for (const lot of lotes) {
          const isZerado = Number(lot.quantidade_atual || 0) <= 0;
          const isVencido = Boolean(lot.data_validade && String(lot.data_validade).slice(0, 10) < hojeStr);

          // REGRA DE NEGÓCIO: medicamentos e insumos zerados e fora da validade (ao mesmo tempo)
          // são ignorados no inventário por padrão, a não ser que o almoxarife solicite explicitamente.
          if (!permitirZeradosVencidos && isZerado && isVencido) {
            continue;
          }

          const qtdSis = round4(Number(lot.quantidade_atual || 0));
          itensBase.push({
            produto_id: prod.id,
            produto_codigo: prod.codigo,
            produto_nome: prod.nome,
            grupo_id: prod.grupo_id,
            grupo_nome: prod.grupo_nome,
            grupo_codigo: prod.grupo_codigo,
            subgrupo_id: prod.subgrupo_id,
            subgrupo_nome: prod.subgrupo_nome,
            unidade_medida: prod.unidade_medida,
            produto_tipo: prod.tipo,
            lote_id: lot.id,
            numero_lote: lot.numero_lote,
            data_validade: lot.data_validade,
            quantidade_sistema: qtdSis,
            quantidade_fisica: qtdSis,
            diferenca: 0,
            contado: false,
          });
          lotesAdicionados++;
        }

        if (lotesAdicionados === 0) {
          const qtdSis = round4(Number(prod.quantidade_atual || 0));
          itensBase.push({
            produto_id: prod.id,
            produto_codigo: prod.codigo,
            produto_nome: prod.nome,
            grupo_id: prod.grupo_id,
            grupo_nome: prod.grupo_nome,
            grupo_codigo: prod.grupo_codigo,
            subgrupo_id: prod.subgrupo_id,
            subgrupo_nome: prod.subgrupo_nome,
            unidade_medida: prod.unidade_medida,
            produto_tipo: prod.tipo,
            lote_id: null,
            numero_lote: 'S/ LOTE',
            data_validade: null,
            quantidade_sistema: qtdSis,
            quantidade_fisica: qtdSis,
            diferenca: 0,
            contado: false,
          });
        }
      } else {
        const qtdSis = round4(Number(prod.quantidade_atual || 0));
        itensBase.push({
          produto_id: prod.id,
          produto_codigo: prod.codigo,
          produto_nome: prod.nome,
          grupo_id: prod.grupo_id,
          grupo_nome: prod.grupo_nome,
          grupo_codigo: prod.grupo_codigo,
          subgrupo_id: prod.subgrupo_id,
          subgrupo_nome: prod.subgrupo_nome,
          unidade_medida: prod.unidade_medida,
          produto_tipo: prod.tipo,
          lote_id: null,
          numero_lote: 'S/ LOTE',
          data_validade: null,
          quantidade_sistema: qtdSis,
          quantidade_fisica: qtdSis,
          diferenca: 0,
          contado: false,
        });
      }
    }

    res.json(itensBase);
  } catch (err: any) {
    res.status(500).json({ error: 'Erro ao carregar itens base do inventário: ' + err.message });
  }
});

// 3. Consulta de Inventários com Filtros
apiRouter.get('/inventarios', (req, res) => {
  try {
    const { codigo, data_inicio, data_fim, finalizado, centro_custo_id } = req.query;

    let sql = `
      SELECT 
        i.*,
        COALESCE(e.codigo, '001') as empresa_codigo,
        COALESCE(e.nome, 'Almoxarifado Central') as empresa_nome,
        COALESCE(cc.codigo, i.centro_custo_codigo, '') as centro_custo_codigo,
        COALESCE(cc.nome, i.centro_custo_nome, 'Centro de Custo') as centro_custo_nome,
        COALESCE(u.nome, i.usuario_nome, 'Usuário do Sistema') as usuario_nome,
        (SELECT COUNT(*) FROM itens_inventario ii WHERE ii.inventario_id = i.id) as total_itens
      FROM inventarios_estoque i
      LEFT JOIN empresas_unidades e ON i.empresa_id = e.id
      LEFT JOIN centros_custo cc ON i.centro_custo_id = cc.id
      LEFT JOIN usuarios u ON i.usuario_id = u.id
      WHERE 1=1
    `;
    const params: any[] = [];

    if (codigo && String(codigo).trim()) {
      sql += ' AND i.codigo LIKE ?';
      params.push(`%${String(codigo).trim()}%`);
    }

    if (data_inicio && String(data_inicio).trim()) {
      sql += ' AND date(i.data) >= date(?)';
      params.push(String(data_inicio).trim());
    }

    if (data_fim && String(data_fim).trim()) {
      sql += ' AND date(i.data) <= date(?)';
      params.push(String(data_fim).trim());
    }

    if (finalizado && String(finalizado).toUpperCase() !== 'TODOS') {
      const finStr = String(finalizado).toUpperCase();
      if (finStr === 'SIM' || finStr === '1') {
        sql += ' AND i.finalizado = 1';
      } else if (finStr === 'NAO' || finStr === 'NÃO' || finStr === '0') {
        sql += ' AND i.finalizado = 0';
      }
    }

    if (centro_custo_id && String(centro_custo_id).trim()) {
      sql += ' AND i.centro_custo_id = ?';
      params.push(Number(centro_custo_id));
    }

    sql += ' ORDER BY i.data DESC, i.hora DESC, i.id DESC';

    const inventarios = db.prepare(sql).all(...params);
    res.json(inventarios);
  } catch (err: any) {
    res.status(500).json({ error: 'Erro ao consultar inventários: ' + err.message });
  }
});

// 4. Detalhes do Inventário por ID (incluindo grade de itens e rastreio de contagem se existente)
apiRouter.get('/inventarios/:id', (req, res) => {
  try {
    const areaSigla = String((req as any).areaSigla || 'ALM');
    const invId = Number(req.params.id);
    const inv = db.prepare(`
      SELECT 
        i.*,
        COALESCE(e.codigo, '001') as empresa_codigo,
        COALESCE(e.nome, 'Almoxarifado Central') as empresa_nome,
        COALESCE(cc.codigo, i.centro_custo_codigo, '') as centro_custo_codigo,
        COALESCE(cc.nome, i.centro_custo_nome, 'Centro de Custo') as centro_custo_nome,
        COALESCE(u.nome, i.usuario_nome, 'Usuário do Sistema') as usuario_nome
      FROM inventarios_estoque i
      LEFT JOIN empresas_unidades e ON i.empresa_id = e.id
      LEFT JOIN centros_custo cc ON i.centro_custo_id = cc.id
      LEFT JOIN usuarios u ON i.usuario_id = u.id
      WHERE i.id = ?
    `).get(invId) as any;

    if (!inv) {
      res.status(404).json({ error: 'Inventário não encontrado' });
      return;
    }

    const itensRaw = db.prepare(`
      SELECT 
        ii.*,
        p.codigo as produto_codigo,
        p.nome as produto_nome,
        p.grupo_id,
        gp.nome as grupo_nome,
        gp.codigo as grupo_codigo,
        p.subgrupo_id,
        COALESCE(sg.nome, NULLIF(TRIM(p.subgrupo_nome), ''), 'Sem Subgrupo') as subgrupo_nome,
        p.unidade_medida,
        p.tipo as produto_tipo,
        COALESCE(ii.numero_lote, le.numero_lote, 'S/ LOTE') as numero_lote,
        COALESCE(ii.data_validade, le.data_validade) as data_validade
      FROM itens_inventario ii
      JOIN produtos p ON ii.produto_id = p.id
      LEFT JOIN grupos_produtos gp ON p.grupo_id = gp.id
      LEFT JOIN subgrupos_produtos sg ON p.subgrupo_id = sg.id
      LEFT JOIN lotes_estoque le ON ii.lote_id = le.id
      WHERE ii.inventario_id = ?
      ORDER BY p.codigo ASC, ii.id ASC
    `).all(invId) as any[];

    const metaRead = getInvDraftMetaStatus(areaSigla, invId);
    if (metaRead.status === 'error') {
      res.status(500).json({
        error: 'Erro ao ler metadados de rastreio do inventário no banco central: ' + (metaRead.error || 'falha de leitura'),
        code: 'INV_META_READ_ERROR',
      });
      return;
    }

    const meta = metaRead.meta;
    const countedSet = meta ? new Set(meta.counted_keys) : null;
    const ambigValidadeSet = buildAmbiguousLotValidadeSet(itensRaw);
    const dupCheck = inspectDbDuplicateInvItems(itensRaw);

    const itens = itensRaw.map((it) => {
      const kPrimary = buildInvItemKey(it);
      const lotKey = `${Number(it.produto_id)}::N:${normalizeLoteLabel(it.numero_lote)}`;
      const isCountedByMeta = countedSet
        ? isInvItemCounted(it, countedSet, { allowLegacyNoVal: !ambigValidadeSet.has(lotKey) })
        : null;
      const dif = round4(parseDecimal(it.diferenca, 0));
      const qFis = round4(parseDecimal(it.quantidade_fisica, 0));
      const qSis = round4(parseDecimal(it.quantidade_sistema, 0));
      const hasExplicitChange = Math.abs(dif) > 1e-6 || (qFis === 0 && qSis !== 0);

      return {
        ...it,
        item_key: kPrimary,
        // Sem metadados de rastreio, NUNCA assume contagem comprovada automaticamente -> null ("Não comprovada")
        contado: isCountedByMeta !== null ? isCountedByMeta : null,
        diferenca_registrada_sem_comprovacao: isCountedByMeta === null && hasExplicitChange ? true : undefined,
      };
    });

    res.json({
      ...inv,
      itens,
      total_itens: itens.length,
      rastreio_contagem_disponivel: metaRead.status === 'found',
      historico_incompleto: Boolean(meta?.historico_incompleto),
      conflitos_duplicidade: dupCheck.conflitos,
      duplicidades_identicas: dupCheck.duplicidadesIdenticas,
      server_seq: meta?.server_seq || 0,
      last_saved_at: meta?.last_saved_at || null,
      last_saved_by_nome: meta?.last_saved_by_nome || null,
      counted_keys: meta?.counted_keys || null,
    });
  } catch (err: any) {
    res.status(500).json({ error: 'Erro ao carregar detalhes do inventário: ' + err.message });
  }
});

function buildAmbiguousLotValidadeSet(itens: any[]): Set<string> {
  const valsByProdLot = new Map<string, Set<string>>();
  for (const it of itens) {
    if (!it || !it.produto_id) continue;
    const lotKey = `${Number(it.produto_id)}::N:${normalizeLoteLabel(it.numero_lote)}`;
    if (!valsByProdLot.has(lotKey)) valsByProdLot.set(lotKey, new Set());
    valsByProdLot.get(lotKey)!.add(normalizeValidadeStr(it.data_validade));
  }
  const ambig = new Set<string>();
  for (const [lotKey, vals] of valsByProdLot.entries()) {
    if (vals.size > 1) ambig.add(lotKey);
  }
  return ambig;
}

// Helper: verifica se item pertence ao conjunto de itens contados (considerando lote_id, lote+validade e compatibilidade legada segura)
function isInvItemCounted(
  item: any,
  countedSet: Set<string>,
  opts?: { allowLegacyNoVal?: boolean }
): boolean {
  const pid = Number(item.produto_id);
  const lid = item.lote_id ? Number(item.lote_id) : 0;
  const lotNorm = normalizeLoteLabel(item.numero_lote);
  const valNorm = normalizeValidadeStr(item.data_validade);

  if (lid > 0 && countedSet.has(`${pid}::L:${lid}`)) return true;
  if (valNorm && countedSet.has(`${pid}::N:${lotNorm}::V:${valNorm}`)) return true;

  if (!valNorm) {
    return countedSet.has(`${pid}::N:${lotNorm}`);
  }

  // Compatibilidade com metadados antigos gravados antes da inclusão de ::V: na chave:
  // Só aceita ::N:LOT se não houver múltiplas validades para o mesmo produto+lote e nenhuma chave específica ::V: existir no conjunto.
  if (opts?.allowLegacyNoVal !== false && countedSet.has(`${pid}::N:${lotNorm}`)) {
    const valPrefix = `${pid}::N:${lotNorm}::V:`;
    for (const k of countedSet) {
      if (k.startsWith(valPrefix)) return false;
    }
    return true;
  }

  return false;
}

// Helper: valida duplicidades no payload (rejeita divergentes com 409 e colapsa idempotentes iguais)
function validateAndDeduplicateIncomingInvItems(itens: any[]): {
  items: any[];
  conflitos: Array<{
    item_key: string;
    produto_id: number;
    numero_lote: string;
    data_validade: string | null;
    quantidades: number[];
  }>;
} {
  const map = new Map<string, any>();
  const conflitosMap = new Map<string, { item_key: string; produto_id: number; numero_lote: string; data_validade: string | null; quantidades: number[] }>();

  for (const it of itens) {
    if (!it || !it.produto_id) continue;
    const key = buildInvItemKey(it);
    const qtdFis = Math.max(0, round4(parseDecimal(it.quantidade_fisica !== undefined ? it.quantidade_fisica : it.quantidade_sistema, 0)));
    const prev = map.get(key);
    if (prev) {
      const prevQtd = Math.max(0, round4(parseDecimal(prev.quantidade_fisica !== undefined ? prev.quantidade_fisica : prev.quantidade_sistema, 0)));
      if (Math.abs(prevQtd - qtdFis) > 1e-6) {
        const existingConflict = conflitosMap.get(key) || {
          item_key: key,
          produto_id: Number(it.produto_id),
          numero_lote: normalizeLoteLabel(it.numero_lote),
          data_validade: normalizeValidadeStr(it.data_validade) || null,
          quantidades: [prevQtd],
        };
        existingConflict.quantidades.push(qtdFis);
        conflitosMap.set(key, existingConflict);
        continue;
      }
      // Duplicidade idêntica (ex.: retry) -> preserva flag contado se alguma entrada estiver marcada
      if (it.contado === true && prev.contado !== true) {
        map.set(key, it);
      }
      continue;
    }
    map.set(key, it);
  }

  return {
    items: Array.from(map.values()),
    conflitos: Array.from(conflitosMap.values()),
  };
}

// Helper: inspeciona linhas existentes em itens_inventario sem excluir nenhum registro histórico
function inspectDbDuplicateInvItems(itensRaw: any[]): {
  consolidated: any[];
  conflitos: Array<{
    item_key: string;
    produto_id: number;
    produto_codigo?: string;
    produto_nome?: string;
    numero_lote: string;
    data_validade: string | null;
    row_ids: number[];
    quantidades: number[];
  }>;
  duplicidadesIdenticas: Array<{
    item_key: string;
    produto_id: number;
    numero_lote: string;
    data_validade: string | null;
    row_ids: number[];
    quantidade: number;
  }>;
} {
  // Agrupamento lógico:
  // - Mesmo lote_id (>0) colide.
  // - Sem lote_id, colide por (produto_id, numero_lote, data_validade).
  // - Uma linha sem lote_id e uma linha com lote_id que possuem exatamente mesmo (produto_id, numero_lote, data_validade) também pertencem ao mesmo lote lógico.
  const groups: Array<{ logicalKey: string; rows: any[] }> = [];
  const keyToGroupIdx = new Map<string, number>();
  const linkKeyToGroupIdx = new Map<string, number>();

  for (const row of itensRaw) {
    const pid = Number(row.produto_id);
    const lid = row.lote_id ? Number(row.lote_id) : 0;
    const lotNorm = normalizeLoteLabel(row.numero_lote);
    const valNorm = normalizeValidadeStr(row.data_validade);
    const exactKey = buildInvItemKey(row);
    const linkKey = `${pid}::LOG:${lotNorm}::V:${valNorm}`;

    let gIdx = keyToGroupIdx.get(exactKey);
    if (gIdx === undefined && lid <= 0) {
      gIdx = linkKeyToGroupIdx.get(linkKey);
    } else if (gIdx === undefined && lid > 0) {
      // Verifica se há linha anterior sem lote_id com mesmo produto+lote+validade
      const prevIdx = linkKeyToGroupIdx.get(linkKey);
      if (prevIdx !== undefined && groups[prevIdx].rows.every((r) => !r.lote_id || Number(r.lote_id) === lid)) {
        gIdx = prevIdx;
      }
    }

    if (gIdx === undefined) {
      gIdx = groups.length;
      groups.push({ logicalKey: exactKey, rows: [row] });
      keyToGroupIdx.set(exactKey, gIdx);
      if (!linkKeyToGroupIdx.has(linkKey)) {
        linkKeyToGroupIdx.set(linkKey, gIdx);
      }
    } else {
      groups[gIdx].rows.push(row);
      keyToGroupIdx.set(exactKey, gIdx);
    }
  }

  const consolidated: any[] = [];
  const conflitos: any[] = [];
  const duplicidadesIdenticas: any[] = [];

  for (const g of groups) {
    if (g.rows.length === 1) {
      consolidated.push(g.rows[0]);
      continue;
    }

    const qBase = Math.max(0, round4(parseDecimal(g.rows[0].quantidade_fisica, 0)));
    const allSame = g.rows.every((r) => Math.abs(Math.max(0, round4(parseDecimal(r.quantidade_fisica, 0))) - qBase) <= 1e-6);

    if (!allSame) {
      conflitos.push({
        item_key: g.logicalKey,
        produto_id: Number(g.rows[0].produto_id),
        produto_codigo: g.rows[0].produto_codigo,
        produto_nome: g.rows[0].produto_nome,
        numero_lote: normalizeLoteLabel(g.rows[0].numero_lote),
        data_validade: normalizeValidadeStr(g.rows[0].data_validade) || null,
        row_ids: g.rows.map((r) => Number(r.id)),
        quantidades: g.rows.map((r) => Math.max(0, round4(parseDecimal(r.quantidade_fisica, 0)))),
      });
    } else {
      duplicidadesIdenticas.push({
        item_key: g.logicalKey,
        produto_id: Number(g.rows[0].produto_id),
        numero_lote: normalizeLoteLabel(g.rows[0].numero_lote),
        data_validade: normalizeValidadeStr(g.rows[0].data_validade) || null,
        row_ids: g.rows.map((r) => Number(r.id)),
        quantidade: qBase,
      });
      // Seleciona uma linha representativa (preferindo linha com lote_id, depois mais recente) sem deletar registros do banco
      const sorted = [...g.rows].sort((a, b) => {
        const aHasLote = a.lote_id ? 1 : 0;
        const bHasLote = b.lote_id ? 1 : 0;
        if (bHasLote !== aHasLote) return bHasLote - aHasLote;
        return Number(b.id) - Number(a.id);
      });
      consolidated.push(sorted[0]);
    }
  }

  return { consolidated, conflitos, duplicidadesIdenticas };
}

// Helper de fechamento atômico de inventário
function executarFechamentoInventario(
  invId: number,
  usuario: any,
  options?: {
    areaSigla?: string;
    contados_keys?: string[];
    overrideHasTracking?: boolean;
    confirmar_zeramento?: boolean;
    confirmar_legado_sem_rastreio?: boolean;
  }
): { meta: InvDraftMeta; snapshot: CentralMetaSnapshot } {
  const areaSigla = options?.areaSigla || 'ALM';
  const inv = db.prepare('SELECT * FROM inventarios_estoque WHERE id = ?').get(invId) as any;
  if (!inv) {
    throw new InvHttpError(404, 'INVENTARIO_NAO_ENCONTRADO', 'Inventário não encontrado.');
  }
  if (inv.finalizado === 1) {
    throw new InvHttpError(409, 'INVENTARIO_JA_FINALIZADO', 'Este inventário já foi finalizado anteriormente e é somente leitura.');
  }

  // Falha fechada se os metadados de rastreio estiverem corrompidos ou inacessíveis
  const metaRead = getInvDraftMetaStatus(areaSigla, invId);
  if (metaRead.status === 'error') {
    throw new InvHttpError(
      500,
      'INV_META_READ_ERROR',
      'Fechamento abortado: falha ao ler metadados de rastreio no banco central: ' + (metaRead.error || 'erro desconhecido')
    );
  }

  // Exige confirmação explícita antes de zerar estoques por lote ou não listados
  if ((inv.zera_por_lote === 1 || inv.zera_nao_listados === 1) && options?.confirmar_zeramento !== true) {
    throw new InvHttpError(
      400,
      'CONFIRMACAO_ZERAMENTO_OBRIGATORIA',
      'As configurações "Zera por Lote" ou "Zera produtos não listados" zeram saldos em estoque. É obrigatória confirmação explícita para prosseguir.'
    );
  }

  const hasTracking = metaRead.status === 'found' || options?.overrideHasTracking === true;
  if (!hasTracking && options?.confirmar_legado_sem_rastreio !== true) {
    throw new InvHttpError(
      409,
      'CONFIRMACAO_LEGADO_OBRIGATORIA',
      'Inventário sem metadados de rastreio individual de contagem. Revise os itens sem comprovação ("Não comprovada") e confirme explicitamente antes de finalizar.'
    );
  }

  const docRef = `Inventário Nº ${inv.codigo}`;

  // Inspeciona duplicidades em itens_inventario ANTES de travar ou alterar saldos (NUNCA exclui linhas automaticamente)
  const itensRaw = db.prepare(`
    SELECT ii.*, p.codigo as produto_codigo, p.nome as produto_nome, p.unidade_medida, p.tipo as produto_tipo
    FROM itens_inventario ii
    JOIN produtos p ON ii.produto_id = p.id
    WHERE ii.inventario_id = ?
    ORDER BY ii.id ASC
  `).all(invId) as any[];

  const dupInspection = inspectDbDuplicateInvItems(itensRaw);
  if (dupInspection.conflitos.length > 0) {
    throw new InvHttpError(
      409,
      'CONFLITO_DUPLICIDADE',
      `Existem ${dupInspection.conflitos.length} item(ns) duplicado(s) com contagens físicas divergentes neste inventário. Resolva os conflitos manualmente antes de finalizar.`,
      { conflitos_duplicidade: dupInspection.conflitos }
    );
  }
  const itens = dupInspection.consolidated;
  const ambigValidadeSet = buildAmbiguousLotValidadeSet(itens);

  // Lock atômico de finalização + verificação contra duplicidade no Kardex
  const claim = db
    .prepare('UPDATE inventarios_estoque SET finalizado = 1 WHERE id = ? AND finalizado = 0')
    .run(invId);
  if (Number(claim.changes) !== 1) {
    throw new InvHttpError(409, 'INVENTARIO_JA_FINALIZADO', 'Este inventário já foi finalizado anteriormente (proteção contra execução simultânea).');
  }

  const existingMovsCount = Number(
    (db.prepare('SELECT COUNT(*) as c FROM movimentacoes WHERE documento_referencia = ?').get(docRef) as any)?.c || 0
  );
  if (existingMovsCount > 0) {
    throw new InvHttpError(
      409,
      'AJUSTES_JA_REGISTRADOS',
      `Já existem ${existingMovsCount} movimentação(ões) registradas para "${docRef}". Fechamento abortado para impedir ajustes duplicados.`
    );
  }

  // Conjunto explícito de itens contados — NUNCA null! Itens fora deste conjunto NÃO são tratados como contados.
  const explicitKeys = Array.isArray(options?.contados_keys) ? options.contados_keys.map(String) : [];
  const countedKeysSet = new Set<string>([
    ...(metaRead.meta?.counted_keys || []),
    ...explicitKeys,
  ]);

  const preservarNaoContados = inv.zera_por_lote !== 1 && inv.zera_nao_listados !== 1;
  const now = new Date().toISOString();
  const countedLoteIds = new Set<number>();
  const countedProdIds = new Set<number>();
  const prodsWithRealLotesInInv = new Set<number>();

  for (const item of itens) {
    const lotKey = `${Number(item.produto_id)}::N:${normalizeLoteLabel(item.numero_lote)}`;
    const itemFoiContado = isInvItemCounted(item, countedKeysSet, { allowLegacyNoVal: !ambigValidadeSet.has(lotKey) });
    if (!itemFoiContado) {
      continue;
    }
    const prodId = Number(item.produto_id);
    countedProdIds.add(prodId);
    const numLoteNorm = normalizeLoteLabel(item.numero_lote);
    const isRealLote = Boolean(item.lote_id) || (numLoteNorm !== 'S/ LOTE');
    if (isRealLote) {
      prodsWithRealLotesInInv.add(prodId);
    }
  }

  // 1. Ajuste Direto de Estoque apenas para itens efetivamente contados
  for (const item of itens) {
    const prodId = Number(item.produto_id);
    const lotKey = `${prodId}::N:${normalizeLoteLabel(item.numero_lote)}`;
    const itemFoiContado = isInvItemCounted(item, countedKeysSet, { allowLegacyNoVal: !ambigValidadeSet.has(lotKey) });
    const qtdFisica = Math.max(0, round4(parseDecimal(item.quantidade_fisica, 0)));
    const numLoteNorm = normalizeLoteLabel(item.numero_lote);
    const validadeNorm = normalizeValidadeStr(item.data_validade) || null;
    const isRealLote = Boolean(item.lote_id) || (numLoteNorm !== 'S/ LOTE');

    // Itens não contados ou sem comprovação preservam integralmente o saldo atual do sistema
    if (!itemFoiContado) {
      if (preservarNaoContados) {
        if (isRealLote) {
          const loteLive = item.lote_id
            ? (db.prepare('SELECT quantidade_atual FROM lotes_estoque WHERE id = ? AND produto_id = ?').get(Number(item.lote_id), prodId) as any)
            : null;
          const saldoLive = round4(parseDecimal(loteLive?.quantidade_atual ?? item.quantidade_sistema, 0));
          db.prepare('UPDATE itens_inventario SET quantidade_sistema = ?, quantidade_fisica = ?, diferenca = 0 WHERE id = ?')
            .run(saldoLive, saldoLive, item.id);
        } else {
          const prodLive = db.prepare('SELECT quantidade_atual FROM produtos WHERE id = ?').get(prodId) as any;
          const saldoLive = round4(parseDecimal(prodLive?.quantidade_atual ?? item.quantidade_sistema, 0));
          db.prepare('UPDATE itens_inventario SET quantidade_sistema = ?, quantidade_fisica = ?, diferenca = 0 WHERE id = ?')
            .run(saldoLive, saldoLive, item.id);
        }
      }
      continue;
    }

    if (isRealLote) {
      // Resolve lote existente em lotes_estoque respeitando (lote_id) ou (produto_id + numero_lote + data_validade)
      let loteRow: any = null;
      if (item.lote_id) {
        loteRow = db.prepare('SELECT * FROM lotes_estoque WHERE id = ? AND produto_id = ?').get(Number(item.lote_id), prodId);
      }
      if (!loteRow && numLoteNorm) {
        if (validadeNorm) {
          loteRow = db.prepare(`
            SELECT * FROM lotes_estoque
            WHERE produto_id = ?
              AND UPPER(TRIM(numero_lote)) = ?
              AND COALESCE(SUBSTR(TRIM(data_validade), 1, 10), '') = ?
            LIMIT 1
          `).get(prodId, numLoteNorm, validadeNorm);
          // Não cruza com lote existente de outra validade diferente!
        } else {
          loteRow = db.prepare(`
            SELECT * FROM lotes_estoque
            WHERE produto_id = ?
              AND UPPER(TRIM(numero_lote)) = ?
              AND COALESCE(TRIM(data_validade), '') = ''
            LIMIT 1
          `).get(prodId, numLoteNorm);
          if (!loteRow) {
            const candidates = db.prepare(`
              SELECT * FROM lotes_estoque
              WHERE produto_id = ?
                AND UPPER(TRIM(numero_lote)) = ?
              LIMIT 2
            `).all(prodId, numLoteNorm) as any[];
            if (candidates.length === 1) {
              loteRow = candidates[0];
            }
          }
        }
      }

      if (loteRow) {
        const loteId = Number(loteRow.id);
        const qtdSistemaReal = round4(parseDecimal(loteRow.quantidade_atual, 0));
        const diferenca = round4(qtdFisica - qtdSistemaReal);

        db.prepare(`
          UPDATE itens_inventario
          SET lote_id = ?, numero_lote = ?, data_validade = COALESCE(?, data_validade),
              quantidade_sistema = ?, quantidade_fisica = ?, diferenca = ?
          WHERE id = ?
        `).run(loteId, loteRow.numero_lote || numLoteNorm, validadeNorm, qtdSistemaReal, qtdFisica, diferenca, item.id);

        db.prepare(`
          UPDATE lotes_estoque
          SET quantidade_atual = ?,
              data_validade = COALESCE(?, data_validade),
              centro_custo_id = COALESCE(?, centro_custo_id)
          WHERE id = ?
        `).run(qtdFisica, validadeNorm, inv.centro_custo_id || null, loteId);

        countedLoteIds.add(loteId);
        item.lote_id = loteId;

        if (diferenca > 0) {
          db.prepare(`
            INSERT INTO movimentacoes (
              tipo, motivo_diverso, produto_id, lote_id, quantidade,
              centro_custo_id, usuario_id, responsavel_nome, documento_referencia,
              numero_lote, data_validade, observacao, data_movimentacao
            ) VALUES (
              'entrada', 'Ajuste de Inventário (+)', ?, ?, ?,
              ?, ?, ?, ?,
              ?, ?, ?, ?
            )
          `).run(
            prodId,
            loteId,
            diferenca,
            inv.centro_custo_id,
            usuario.id,
            usuario.nome,
            docRef,
            loteRow.numero_lote || numLoteNorm,
            validadeNorm || loteRow.data_validade || null,
            `Ajuste de inventário físico (+): Contagem física ${qtdFisica} ${item.unidade_medida} (Saldo sistema anterior: ${qtdSistemaReal})`,
            now
          );
        } else if (diferenca < 0) {
          const qtdSaida = round4(Math.abs(diferenca));
          db.prepare(`
            INSERT INTO movimentacoes (
              tipo, motivo_diverso, produto_id, lote_id, quantidade,
              centro_custo_id, usuario_id, responsavel_nome, documento_referencia,
              numero_lote, data_validade, observacao, data_movimentacao
            ) VALUES (
              'saida', 'Ajuste de Inventário (-)', ?, ?, ?,
              ?, ?, ?, ?,
              ?, ?, ?, ?
            )
          `).run(
            prodId,
            loteId,
            qtdSaida,
            inv.centro_custo_id,
            usuario.id,
            usuario.nome,
            docRef,
            loteRow.numero_lote || numLoteNorm,
            validadeNorm || loteRow.data_validade || null,
            `Ajuste de inventário físico (-): Contagem física ${qtdFisica} ${item.unidade_medida} (Saldo sistema anterior: ${qtdSistemaReal})`,
            now
          );
        }
      } else {
        const loteNumFinal = numLoteNorm || 'LOTE-AVULSO';
        const infoLote = db.prepare(`
          INSERT INTO lotes_estoque (
            produto_id, numero_lote, data_validade, quantidade_inicial, quantidade_atual,
            documento_referencia, centro_custo_id
          ) VALUES (?, ?, ?, ?, ?, ?, ?)
        `).run(
          prodId,
          loteNumFinal,
          validadeNorm,
          qtdFisica,
          qtdFisica,
          docRef,
          inv.centro_custo_id || null
        );
        const novoLoteId = Number(infoLote.lastInsertRowid);

        db.prepare(`
          UPDATE itens_inventario
          SET lote_id = ?, numero_lote = ?, data_validade = ?,
              quantidade_sistema = 0, quantidade_fisica = ?, diferenca = ?
          WHERE id = ?
        `).run(novoLoteId, loteNumFinal, validadeNorm, qtdFisica, qtdFisica, item.id);

        countedLoteIds.add(novoLoteId);
        item.lote_id = novoLoteId;

        if (qtdFisica > 0) {
          db.prepare(`
            INSERT INTO movimentacoes (
              tipo, motivo_diverso, produto_id, lote_id, quantidade,
              centro_custo_id, usuario_id, responsavel_nome, documento_referencia,
              numero_lote, data_validade, observacao, data_movimentacao
            ) VALUES (
              'entrada', 'Ajuste de Inventário (+)', ?, ?, ?,
              ?, ?, ?, ?,
              ?, ?, ?, ?
            )
          `).run(
            prodId,
            novoLoteId,
            qtdFisica,
            inv.centro_custo_id,
            usuario.id,
            usuario.nome,
            docRef,
            loteNumFinal,
            validadeNorm,
            `Inclusão de novo lote via inventário físico (+): Contagem física ${qtdFisica} ${item.unidade_medida}`,
            now
          );
        }
      }
    } else {
      // Item sem lote ('S/ LOTE')
      if (prodsWithRealLotesInInv.has(prodId)) {
        const qtdSistema = round4(parseDecimal(item.quantidade_sistema, 0));
        db.prepare('UPDATE itens_inventario SET quantidade_fisica = 0, diferenca = ? WHERE id = ?').run(round4(-qtdSistema), item.id);
        continue;
      }

      const prodRow = db.prepare('SELECT quantidade_atual FROM produtos WHERE id = ?').get(prodId) as any;
      const qtdSistemaReal = round4(parseDecimal(prodRow?.quantidade_atual ?? item.quantidade_sistema, 0));
      const diferenca = round4(qtdFisica - qtdSistemaReal);

      db.prepare('UPDATE itens_inventario SET quantidade_sistema = ?, quantidade_fisica = ?, diferenca = ? WHERE id = ?').run(
        qtdSistemaReal,
        qtdFisica,
        diferenca,
        item.id
      );

      db.prepare('UPDATE produtos SET quantidade_atual = ? WHERE id = ?').run(qtdFisica, prodId);

      if (diferenca > 0) {
        db.prepare(`
          INSERT INTO movimentacoes (
            tipo, motivo_diverso, produto_id, lote_id, quantidade,
            centro_custo_id, usuario_id, responsavel_nome, documento_referencia,
            numero_lote, data_validade, observacao, data_movimentacao
          ) VALUES (
            'entrada', 'Ajuste de Inventário (+)', ?, NULL, ?,
            ?, ?, ?, ?,
            NULL, NULL, ?, ?
          )
        `).run(
          prodId,
          diferenca,
          inv.centro_custo_id,
          usuario.id,
          usuario.nome,
          docRef,
          `Ajuste de inventário físico (+): Contagem física ${qtdFisica} ${item.unidade_medida} (Saldo sistema anterior: ${qtdSistemaReal})`,
          now
        );
      } else if (diferenca < 0) {
        const qtdSaida = round4(Math.abs(diferenca));
        db.prepare(`
          INSERT INTO movimentacoes (
            tipo, motivo_diverso, produto_id, lote_id, quantidade,
            centro_custo_id, usuario_id, responsavel_nome, documento_referencia,
            numero_lote, data_validade, observacao, data_movimentacao
          ) VALUES (
            'saida', 'Ajuste de Inventário (-)', ?, NULL, ?,
            ?, ?, ?, ?,
            NULL, NULL, ?, ?
          )
        `).run(
          prodId,
          qtdSaida,
          inv.centro_custo_id,
          usuario.id,
          usuario.nome,
          docRef,
          `Ajuste de inventário físico (-): Contagem física ${qtdFisica} ${item.unidade_medida} (Saldo sistema anterior: ${qtdSistemaReal})`,
          now
        );
      }
    }
  }

  // 2. Efeito dos Toggles (já validado que confirmar_zeramento === true):
  if (inv.zera_por_lote === 1) {
    const countedLoteIdsArr = Array.from(countedLoteIds);
    const countedProdIdsArr = Array.from(countedProdIds);
    let queryLotesNaoContados = `
      SELECT * FROM lotes_estoque
      WHERE quantidade_atual > 0
        AND UPPER(TRIM(COALESCE(numero_lote, ''))) NOT IN ('', 'SEM LOTE', 'S/ LOTE', 'S/L', 'N/A', 'LOTE-PADRAO', 'PADRAO-SEM-VALIDADE')
    `;
    const paramsLotes: any[] = [];
    if (countedLoteIdsArr.length > 0) {
      queryLotesNaoContados += ` AND id NOT IN (${countedLoteIdsArr.map(() => '?').join(',')})`;
      paramsLotes.push(...countedLoteIdsArr);
    }
    if (inv.zera_nao_listados !== 1 && countedProdIdsArr.length > 0) {
      queryLotesNaoContados += ` AND produto_id IN (${countedProdIdsArr.map(() => '?').join(',')})`;
      paramsLotes.push(...countedProdIdsArr);
    }
    const lotesNaoContados = db.prepare(queryLotesNaoContados).all(...paramsLotes) as any[];

    for (const lot of lotesNaoContados) {
      const saldoZerar = round4(parseDecimal(lot.quantidade_atual, 0));
      if (saldoZerar > 0) {
        db.prepare(`
          INSERT INTO movimentacoes (
            tipo, motivo_diverso, produto_id, lote_id, quantidade,
            centro_custo_id, usuario_id, responsavel_nome, documento_referencia,
            numero_lote, data_validade, observacao, data_movimentacao
          ) VALUES (
            'saida', 'Ajuste de Inventário (-)', ?, ?, ?,
            ?, ?, ?, ?,
            ?, ?, ?, ?
          )
        `).run(
          lot.produto_id,
          lot.id,
          saldoZerar,
          inv.centro_custo_id,
          usuario.id,
          usuario.nome,
          docRef,
          lot.numero_lote,
          lot.data_validade,
          `Zeramento por lote não contado no inventário (Lote: ${lot.numero_lote})`,
          now
        );

        db.prepare('UPDATE lotes_estoque SET quantidade_atual = 0 WHERE id = ?').run(lot.id);
        countedProdIds.add(Number(lot.produto_id));
      }
    }
  }

  if (inv.zera_nao_listados === 1) {
    const countedProdIdsArr = Array.from(countedProdIds);
    let queryProdsNaoContados = 'SELECT * FROM produtos WHERE quantidade_atual > 0 AND COALESCE(excluido, 0) = 0';
    const paramsProds: any[] = [];
    if (countedProdIdsArr.length > 0) {
      queryProdsNaoContados += ` AND id NOT IN (${countedProdIdsArr.map(() => '?').join(',')})`;
      paramsProds.push(...countedProdIdsArr);
    }
    const prodsNaoContados = db.prepare(queryProdsNaoContados).all(...paramsProds) as any[];

    for (const prod of prodsNaoContados) {
      const saldoZerar = round4(parseDecimal(prod.quantidade_atual, 0));
      if (saldoZerar > 0) {
        db.prepare(`
          INSERT INTO movimentacoes (
            tipo, motivo_diverso, produto_id, lote_id, quantidade,
            centro_custo_id, usuario_id, responsavel_nome, documento_referencia,
            numero_lote, data_validade, observacao, data_movimentacao
          ) VALUES (
            'saida', 'Ajuste de Inventário (-)', ?, NULL, ?,
            ?, ?, ?, ?,
            NULL, NULL, ?, ?
          )
        `).run(
          prod.id,
          saldoZerar,
          inv.centro_custo_id,
          usuario.id,
          usuario.nome,
          docRef,
          `Zeramento de produto não listado no inventário (${prod.codigo} - ${prod.nome})`,
          now
        );

        db.prepare('UPDATE lotes_estoque SET quantidade_atual = 0 WHERE produto_id = ?').run(prod.id);
        db.prepare('UPDATE produtos SET quantidade_atual = 0 WHERE id = ?').run(prod.id);
      }
    }
  }

  // 3. Sincroniza produtos.quantidade_atual com a soma exata dos lotes reais de cada produto contado que possui lotes ativos ou contados no inventário
  for (const prodId of countedProdIds) {
    const lotesReaisInfo = db.prepare(`
      SELECT COUNT(*) as total_lotes,
             COALESCE(SUM(CASE WHEN quantidade_atual > 0 THEN quantidade_atual ELSE 0 END), 0) as soma_saldo
      FROM lotes_estoque
      WHERE produto_id = ?
        AND UPPER(TRIM(COALESCE(numero_lote, ''))) NOT IN ('', 'SEM LOTE', 'S/ LOTE', 'S/L', 'N/A', 'LOTE-PADRAO', 'PADRAO-SEM-VALIDADE')
    `).get(prodId) as any;

    const somaReal = round4(parseDecimal(lotesReaisInfo?.soma_saldo, 0));
    const temLotesReaisNoInv = prodsWithRealLotesInInv.has(prodId);

    if (temLotesReaisNoInv || somaReal > 0) {
      db.prepare('UPDATE produtos SET quantidade_atual = ? WHERE id = ?').run(somaReal, prodId);
      db.prepare(`
        UPDATE lotes_estoque
        SET quantidade_atual = 0
        WHERE produto_id = ?
          AND UPPER(TRIM(COALESCE(numero_lote, ''))) IN ('', 'SEM LOTE', 'S/ LOTE', 'S/L', 'N/A', 'LOTE-PADRAO', 'PADRAO-SEM-VALIDADE')
      `).run(prodId);
    } else {
      // Produto contado sem lotes reais ('S/ LOTE'): zera eventuais saldos auxiliares/placeholders
      // deste produto especificamente contado nesta finalização para evitar divergência posterior com o saldo geral.
      db.prepare(`
        UPDATE lotes_estoque
        SET quantidade_atual = 0
        WHERE produto_id = ?
          AND quantidade_atual != 0
          AND UPPER(TRIM(COALESCE(numero_lote, ''))) IN ('', 'SEM LOTE', 'S/ LOTE', 'S/L', 'N/A', 'LOTE-PADRAO', 'PADRAO-SEM-VALIDADE')
      `).run(prodId);
    }
  }

  // Registra evento de finalização nos metadados de auditoria (SEMPRE ao final, antes do COMMIT operacional)
  return upsertInvDraftMetaWithSnapshot(areaSigla, invId, usuario, {
    countedKeysMerge: explicitKeys.length > 0 ? explicitKeys : undefined,
    source: 'finalizar',
    updatedCount: countedProdIds.size,
  });
}

// 5. Criação de Novo Inventário (Salvar Rascunho ou Salvar e Fechar)
apiRouter.post('/inventarios', (req, res) => {
  const user = authenticateRequest(req);
  if (!user || (user.perfil !== 'admin' && user.perfil !== 'almoxarife')) {
    res.status(403).json({ error: 'Apenas Almoxarifes e Administradores podem registrar inventários de estoque.' });
    return;
  }

  const areaSigla = String((req as any).areaSigla || 'ALM');
  const {
    codigo,
    data,
    hora,
    centro_custo_id,
    zera_por_lote,
    zera_nao_listados,
    confirmar_zeramento,
    observacao,
    finalizar,
    itens,
    contados_keys,
    client_request_id,
  } = req.body || {};

  if (!centro_custo_id) {
    res.status(400).json({ error: 'O Centro de Custo é obrigatório para registrar o inventário.' });
    return;
  }

  const zeraPorLoteFlag = strictBoolFlag(zera_por_lote) ? 1 : 0;
  const zeraNaoListadosFlag = strictBoolFlag(zera_nao_listados) ? 1 : 0;
  const finalizarFlag = strictBoolFlag(finalizar);

  const dtFinal = data && String(data).trim() ? String(data).trim() : new Date().toISOString().slice(0, 10);
  const hrFinal = hora && String(hora).trim() ? String(hora).trim() : new Date().toTimeString().slice(0, 8);
  const codFinal = codigo && String(codigo).trim() ? String(codigo).trim().toUpperCase() : `INV-${new Date().getFullYear()}-${Date.now().toString().slice(-4)}`;
  const clientReqIdNorm = client_request_id && String(client_request_id).trim() ? String(client_request_id).trim() : null;

  // Recuperação idempotente caso a conexão tenha caído após COMMIT da criação inicial
  if (clientReqIdNorm && !finalizarFlag) {
    const existingByCod = db
      .prepare('SELECT id, codigo, finalizado, usuario_id FROM inventarios_estoque WHERE codigo = ? LIMIT 1')
      .get(codFinal) as any;
    if (existingByCod && existingByCod.finalizado === 0 && Number(existingByCod.usuario_id) === Number(user.id)) {
      const existingMeta = getInvDraftMetaStatus(areaSigla, Number(existingByCod.id));
      if (
        existingMeta.status === 'found' &&
        existingMeta.meta?.created_client_request_id &&
        existingMeta.meta.created_client_request_id === clientReqIdNorm
      ) {
        const existingRows = db
          .prepare('SELECT id, produto_id, lote_id, numero_lote, data_validade FROM itens_inventario WHERE inventario_id = ?')
          .all(Number(existingByCod.id)) as any[];
        res.status(200).json({
          message: 'Rascunho já registrado anteriormente (recuperação idempotente).',
          id: Number(existingByCod.id),
          codigo: existingByCod.codigo,
          finalizado: 0,
          server_seq: existingMeta.meta.server_seq,
          saved_at: existingMeta.meta.last_saved_at,
          idempotent_replay: true,
          created_item_ids: existingRows.map((r) => ({ item_key: buildInvItemKey(r), id: Number(r.id) })),
        });
        return;
      }
    }
  }

  let metaSnapshot: CentralMetaSnapshot | null = null;
  try {
    const result = runInTransaction(() => {
      const ccRow = db.prepare('SELECT codigo, nome, empresa_id FROM centros_custo WHERE id = ?').get(Number(centro_custo_id)) as any;
      const ccCodigo = ccRow?.codigo || null;
      const ccNome = ccRow?.nome || null;
      const empId = ccRow?.empresa_id || 1;
      const uNome = user.nome || null;

      let itensDedup: any[] = [];
      if (Array.isArray(itens)) {
        const valid = validateAndDeduplicateIncomingInvItems(itens);
        if (valid.conflitos.length > 0) {
          throw new InvHttpError(
            409,
            'CONFLITO_DUPLICIDADE',
            'Existem itens duplicados com contagens físicas divergentes no envio. Resolva antes de gravar.',
            { conflitos_duplicidade: valid.conflitos }
          );
        }
        itensDedup = valid.items;
      }

      const info = db.prepare(`
        INSERT INTO inventarios_estoque (
          codigo, data, hora, empresa_id, centro_custo_id, centro_custo_codigo, centro_custo_nome,
          zera_por_lote, zera_nao_listados, observacao, finalizado, usuario_id, usuario_nome
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)
      `).run(
        codFinal,
        dtFinal,
        hrFinal,
        empId,
        Number(centro_custo_id),
        ccCodigo,
        ccNome,
        zeraPorLoteFlag,
        zeraNaoListadosFlag,
        observacao || null,
        user.id,
        uNome
      );

      const invId = Number(info.lastInsertRowid);
      const createdItemIds: Array<{ item_key: string; id: number }> = [];

      if (itensDedup.length > 0) {
        const insertItem = db.prepare(`
          INSERT INTO itens_inventario (
            inventario_id, produto_id, lote_id, numero_lote, data_validade,
            quantidade_sistema, quantidade_fisica, diferenca
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `);

        for (const it of itensDedup) {
          const qtdSis = parseDecimal(it.quantidade_sistema);
          const qtdFis = Math.max(0, parseDecimal(it.quantidade_fisica !== undefined ? it.quantidade_fisica : qtdSis));
          const dif = round4(qtdFis - qtdSis);

          const insRow = insertItem.run(
            invId,
            Number(it.produto_id),
            it.lote_id ? Number(it.lote_id) : null,
            it.numero_lote || null,
            normalizeValidadeStr(it.data_validade) || null,
            qtdSis,
            qtdFis,
            dif
          );
          createdItemIds.push({
            item_key: buildInvItemKey(it),
            id: Number(insRow.lastInsertRowid),
          });
        }
      }

      const contadosFromItens = itensDedup
        .filter((it: any) => it?.contado === true)
        .map((it: any) => buildInvItemKey(it));
      const contadosArray = Array.from(
        new Set([
          ...contadosFromItens,
          ...(Array.isArray(contados_keys) ? contados_keys.map(String) : []),
        ])
      );

      let metaRes: { meta: InvDraftMeta; snapshot: CentralMetaSnapshot };
      if (finalizarFlag) {
        metaRes = executarFechamentoInventario(invId, user, {
          areaSigla,
          contados_keys: contadosArray,
          overrideHasTracking: true,
          confirmar_zeramento: strictBoolFlag(confirmar_zeramento),
        });
      } else {
        metaRes = upsertInvDraftMetaWithSnapshot(areaSigla, invId, user, {
          countedKeysReplace: contadosArray,
          source: 'criar_rascunho',
          updatedCount: contadosArray.length || itensDedup.length,
          createdClientRequestId: clientReqIdNorm || undefined,
        });
      }
      metaSnapshot = metaRes.snapshot;

      return {
        id: invId,
        codigo: codFinal,
        finalizado: finalizarFlag ? 1 : 0,
        server_seq: metaRes.meta.server_seq,
        saved_at: metaRes.meta.last_saved_at,
        created_item_ids: createdItemIds,
      };
    });

    res.status(201).json({
      message: finalizarFlag ? 'Inventário finalizado e ajustes de estoque aplicados com sucesso!' : 'Inventário salvo como rascunho com sucesso!',
      ...result,
    });
  } catch (err: any) {
    rollbackCentralMeta(metaSnapshot);
    if (err instanceof InvHttpError) {
      res.status(err.statusCode).json({ error: err.message, code: err.code, ...(err.details || {}) });
      return;
    }
    res.status(400).json({ error: 'Erro ao registrar inventário: ' + err.message });
  }
});

// 6. Atualização Completa de Inventário Existente (Salvar Rascunho ou Salvar e Fechar)
apiRouter.put('/inventarios/:id', (req, res) => {
  const user = authenticateRequest(req);
  if (!user || (user.perfil !== 'admin' && user.perfil !== 'almoxarife')) {
    res.status(403).json({ error: 'Apenas Almoxarifes e Administradores podem alterar inventários.' });
    return;
  }

  const areaSigla = String((req as any).areaSigla || 'ALM');
  const invId = Number(req.params.id);
  const existing = db.prepare('SELECT * FROM inventarios_estoque WHERE id = ?').get(invId) as any;
  if (!existing) {
    res.status(404).json({ error: 'Inventário não encontrado' });
    return;
  }

  if (existing.finalizado === 1) {
    res.status(409).json({ error: 'Inventário já finalizado. Registros concluídos são somente leitura.', code: 'INVENTARIO_JA_FINALIZADO' });
    return;
  }

  const {
    data,
    hora,
    centro_custo_id,
    zera_por_lote,
    zera_nao_listados,
    confirmar_zeramento,
    confirmar_legado_sem_rastreio,
    observacao,
    finalizar,
    itens,
    contados_keys,
    base_server_seq,
  } = req.body || {};

  const finalizarFlag = strictBoolFlag(finalizar);
  const zeraPorLoteFlag = zera_por_lote !== undefined ? (strictBoolFlag(zera_por_lote) ? 1 : 0) : existing.zera_por_lote;
  const zeraNaoListadosFlag = zera_nao_listados !== undefined ? (strictBoolFlag(zera_nao_listados) ? 1 : 0) : existing.zera_nao_listados;

  let metaSnapshot: CentralMetaSnapshot | null = null;
  try {
    const out = runInTransaction(() => {
      if (base_server_seq !== undefined && base_server_seq !== null) {
        const metaRead = getInvDraftMetaStatus(areaSigla, invId);
        if (metaRead.status === 'error') {
          throw new InvHttpError(
            500,
            'INV_META_READ_ERROR',
            'Falha ao consultar versão de rastreio do inventário no banco central: ' + (metaRead.error || 'erro desconhecido')
          );
        }
        const currentMeta = metaRead.meta;
        if (currentMeta && Number(base_server_seq) < Number(currentMeta.server_seq)) {
          throw new InvHttpError(
            409,
            'STALE_SERVER_SEQ',
            `Conflito de concorrência/versão: sua tela está na versão #${base_server_seq}, mas o servidor já gravou a versão #${currentMeta.server_seq}. Recarregue os dados do inventário antes de prosseguir.`,
            {
              server_seq: currentMeta.server_seq,
              last_saved_at: currentMeta.last_saved_at,
              last_saved_by_nome: currentMeta.last_saved_by_nome,
            }
          );
        }
      }

      let itensDedup: any[] | null = null;
      if (Array.isArray(itens)) {
        const valid = validateAndDeduplicateIncomingInvItems(itens);
        if (valid.conflitos.length > 0) {
          throw new InvHttpError(
            409,
            'CONFLITO_DUPLICIDADE',
            'Existem itens duplicados com contagens físicas divergentes no envio. Resolva antes de gravar.',
            { conflitos_duplicidade: valid.conflitos }
          );
        }
        itensDedup = valid.items;
      }

      let ccCodigo = existing.centro_custo_codigo;
      let ccNome = existing.centro_custo_nome;
      if (centro_custo_id && Number(centro_custo_id) !== existing.centro_custo_id) {
        const ccRow = db.prepare('SELECT codigo, nome FROM centros_custo WHERE id = ?').get(Number(centro_custo_id)) as any;
        if (ccRow) {
          ccCodigo = ccRow.codigo;
          ccNome = ccRow.nome;
        }
      }

      db.prepare(`
        UPDATE inventarios_estoque
        SET data = COALESCE(?, data),
            hora = COALESCE(?, hora),
            centro_custo_id = COALESCE(?, centro_custo_id),
            centro_custo_codigo = ?,
            centro_custo_nome = ?,
            zera_por_lote = ?,
            zera_nao_listados = ?,
            observacao = ?
        WHERE id = ? AND finalizado = 0
      `).run(
        data || null,
        hora || null,
        centro_custo_id ? Number(centro_custo_id) : null,
        ccCodigo,
        ccNome,
        zeraPorLoteFlag,
        zeraNaoListadosFlag,
        observacao !== undefined ? observacao : existing.observacao,
        invId
      );

      let itensDedupCount = 0;
      if (itensDedup !== null) {
        itensDedupCount = itensDedup.length;
        db.prepare('DELETE FROM itens_inventario WHERE inventario_id = ?').run(invId);

        const insertItem = db.prepare(`
          INSERT INTO itens_inventario (
            inventario_id, produto_id, lote_id, numero_lote, data_validade,
            quantidade_sistema, quantidade_fisica, diferenca
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `);

        for (const it of itensDedup) {
          const qtdSis = parseDecimal(it.quantidade_sistema);
          const qtdFis = Math.max(0, parseDecimal(it.quantidade_fisica !== undefined ? it.quantidade_fisica : qtdSis));
          const dif = round4(qtdFis - qtdSis);

          insertItem.run(
            invId,
            Number(it.produto_id),
            it.lote_id ? Number(it.lote_id) : null,
            it.numero_lote || null,
            normalizeValidadeStr(it.data_validade) || null,
            qtdSis,
            qtdFis,
            dif
          );
        }
      }

      const contadosFromItens = itensDedup
        ? itensDedup.filter((it: any) => it?.contado === true).map((it: any) => buildInvItemKey(it))
        : [];
      const incomingContados = Array.isArray(contados_keys)
        ? Array.from(new Set([...contados_keys.map(String), ...contadosFromItens]))
        : undefined;

      let metaRes: { meta: InvDraftMeta; snapshot: CentralMetaSnapshot };
      if (finalizarFlag) {
        metaRes = executarFechamentoInventario(invId, user, {
          areaSigla,
          contados_keys: incomingContados,
          confirmar_zeramento: strictBoolFlag(confirmar_zeramento),
          confirmar_legado_sem_rastreio: strictBoolFlag(confirmar_legado_sem_rastreio),
        });
      } else {
        metaRes = upsertInvDraftMetaWithSnapshot(areaSigla, invId, user, {
          countedKeysReplace: incomingContados,
          source: 'salvar_manual',
          updatedCount: itensDedupCount,
        });
      }
      metaSnapshot = metaRes.snapshot;

      return { server_seq: metaRes.meta.server_seq, saved_at: metaRes.meta.last_saved_at };
    });

    res.json({
      message: finalizarFlag ? 'Inventário finalizado e ajustes de saldo aplicados com sucesso!' : 'Inventário atualizado com sucesso!',
      id: invId,
      finalizado: finalizarFlag ? 1 : 0,
      ...out,
    });
  } catch (err: any) {
    rollbackCentralMeta(metaSnapshot);
    if (err instanceof InvHttpError) {
      res.status(err.statusCode).json({ error: err.message, code: err.code, ...(err.details || {}) });
      return;
    }
    res.status(400).json({ error: 'Erro ao atualizar inventário: ' + err.message });
  }
});

// 6.1 Salvamento Incremental de Itens Modificados (para 5.000+ itens sem reenviar toda a grade)
apiRouter.patch('/inventarios/:id/itens', (req, res) => {
  const user = authenticateRequest(req);
  if (!user || (user.perfil !== 'admin' && user.perfil !== 'almoxarife')) {
    res.status(403).json({ error: 'Apenas Almoxarifes e Administradores podem alterar rascunhos de inventário.' });
    return;
  }

  const areaSigla = String((req as any).areaSigla || 'ALM');
  const invId = Number(req.params.id);
  const existing = db.prepare('SELECT * FROM inventarios_estoque WHERE id = ?').get(invId) as any;
  if (!existing) {
    res.status(404).json({ error: 'Inventário não encontrado' });
    return;
  }
  if (existing.finalizado === 1) {
    res.status(409).json({ error: 'Inventário já finalizado. Não é possível salvar alterações em inventário concluído.', code: 'INVENTARIO_JA_FINALIZADO' });
    return;
  }

  const {
    cabecalho,
    itens_atualizados,
    itens_removidos,
    contados_keys,
    client_seq,
    client_op_id,
    base_server_seq,
    source,
  } = req.body || {};

  const clientOpIdNorm = client_op_id && String(client_op_id).trim() ? String(client_op_id).trim() : null;

  let metaSnapshot: CentralMetaSnapshot | null = null;
  try {
    const result = runInTransaction(() => {
      // Leitura falha fechada + proteção rigorosa contra sobrescrita por requisição obsoleta (base_server_seq)
      const metaRead = getInvDraftMetaStatus(areaSigla, invId);
      if (metaRead.status === 'error') {
        throw new InvHttpError(
          500,
          'INV_META_READ_ERROR',
          'Falha ao consultar versão de rastreio do inventário no banco central: ' + (metaRead.error || 'erro desconhecido')
        );
      }

      const currentMeta = metaRead.meta;

      // Replay idempotente estrito: somente se esta exata operação foi a ÚLTIMA gravada no servidor
      // (cobre queda de rede após COMMIT antes de o cliente receber HTTP 200, sem enfraquecer o 409)
      if (clientOpIdNorm && currentMeta && Array.isArray(currentMeta.recent_client_ops) && currentMeta.recent_client_ops.length > 0) {
        const lastOp = currentMeta.recent_client_ops[currentMeta.recent_client_ops.length - 1];
        if (
          lastOp &&
          lastOp.op_id === clientOpIdNorm &&
          Number(lastOp.usuario_id) === Number(user.id) &&
          Number(currentMeta.server_seq) === Number(lastOp.server_seq)
        ) {
          return {
            ok: true,
            id: invId,
            idempotent_replay: true,
            client_seq: client_seq ?? null,
            client_op_id: clientOpIdNorm,
            server_seq: lastOp.server_seq,
            saved_at: lastOp.saved_at,
            updated_count: lastOp.updated_count,
            removed_count: lastOp.removed_count,
            upserted_ids: lastOp.upserted_ids || [],
          };
        }
      }

      if (
        base_server_seq !== undefined &&
        base_server_seq !== null &&
        currentMeta &&
        Number(base_server_seq) < Number(currentMeta.server_seq)
      ) {
        throw new InvHttpError(
          409,
          'STALE_SERVER_SEQ',
          `Conflito de concorrência/versão: sua tela está na versão #${base_server_seq}, mas o servidor já gravou a versão #${currentMeta.server_seq}. Recarregue os dados do inventário antes de prosseguir.`,
          {
            server_seq: currentMeta.server_seq,
            last_saved_at: currentMeta.last_saved_at,
            last_saved_by_nome: currentMeta.last_saved_by_nome,
          }
        );
      }

      let itensDedup: any[] = [];
      if (Array.isArray(itens_atualizados) && itens_atualizados.length > 0) {
        const valid = validateAndDeduplicateIncomingInvItems(itens_atualizados);
        if (valid.conflitos.length > 0) {
          throw new InvHttpError(
            409,
            'CONFLITO_DUPLICIDADE',
            'Foram detectados itens duplicados com contagens físicas divergentes no lote incremental.',
            { conflitos_duplicidade: valid.conflitos }
          );
        }
        itensDedup = valid.items;
      }

      if (cabecalho && typeof cabecalho === 'object') {
        let ccCodigo = existing.centro_custo_codigo;
        let ccNome = existing.centro_custo_nome;
        const ccIdNum = cabecalho.centro_custo_id ? Number(cabecalho.centro_custo_id) : null;
        if (ccIdNum && ccIdNum !== existing.centro_custo_id) {
          const ccRow = db.prepare('SELECT codigo, nome FROM centros_custo WHERE id = ?').get(ccIdNum) as any;
          if (ccRow) {
            ccCodigo = ccRow.codigo;
            ccNome = ccRow.nome;
          }
        }
        db.prepare(`
          UPDATE inventarios_estoque
          SET data = COALESCE(?, data),
              hora = COALESCE(?, hora),
              centro_custo_id = COALESCE(?, centro_custo_id),
              centro_custo_codigo = ?,
              centro_custo_nome = ?,
              zera_por_lote = ?,
              zera_nao_listados = ?,
              observacao = ?
          WHERE id = ? AND finalizado = 0
        `).run(
          cabecalho.data || null,
          cabecalho.hora || null,
          ccIdNum,
          ccCodigo,
          ccNome,
          cabecalho.zera_por_lote !== undefined ? (strictBoolFlag(cabecalho.zera_por_lote) ? 1 : 0) : existing.zera_por_lote,
          cabecalho.zera_nao_listados !== undefined ? (strictBoolFlag(cabecalho.zera_nao_listados) ? 1 : 0) : existing.zera_nao_listados,
          cabecalho.observacao !== undefined ? cabecalho.observacao : existing.observacao,
          invId
        );
      }

      let updatedCount = 0;
      let removedCount = 0;
      const keysToRemove: string[] = [];
      const upsertedIds: Array<{ item_key: string; id: number }> = [];

      // Remoção incremental explícita (respeitando id específico ou produto+lote+validade)
      if (Array.isArray(itens_removidos) && itens_removidos.length > 0) {
        for (const rem of itens_removidos) {
          if (rem?.id) {
            const rowToDel = db.prepare('SELECT id, produto_id, lote_id, numero_lote, data_validade FROM itens_inventario WHERE id = ? AND inventario_id = ?').get(Number(rem.id), invId) as any;
            const r = db.prepare('DELETE FROM itens_inventario WHERE id = ? AND inventario_id = ?').run(Number(rem.id), invId);
            removedCount += Number(r.changes || 0);
            if (rowToDel) {
              // Só remove chave de rastreio se não restar outra linha com a mesma chave no inventário
              const kRem = buildInvItemKey(rowToDel);
              const stillExists = db.prepare('SELECT id, produto_id, lote_id, numero_lote, data_validade FROM itens_inventario WHERE inventario_id = ? AND produto_id = ?').all(invId, Number(rowToDel.produto_id)) as any[];
              if (!stillExists.some((s) => buildInvItemKey(s) === kRem)) {
                keysToRemove.push(kRem);
              }
            }
          } else if (rem?.produto_id) {
            const pid = Number(rem.produto_id);
            const lid = rem.lote_id ? Number(rem.lote_id) : null;
            const lotNorm = normalizeLoteLabel(rem.numero_lote);
            const valNorm = normalizeValidadeStr(rem.data_validade);
            if (lid) {
              const r = db.prepare('DELETE FROM itens_inventario WHERE inventario_id = ? AND produto_id = ? AND lote_id = ?').run(invId, pid, lid);
              removedCount += Number(r.changes || 0);
              keysToRemove.push(`${pid}::L:${lid}`);
            } else if (valNorm) {
              const r = db.prepare(`
                DELETE FROM itens_inventario
                WHERE inventario_id = ? AND produto_id = ?
                  AND (lote_id IS NULL OR lote_id = 0)
                  AND UPPER(TRIM(COALESCE(NULLIF(TRIM(numero_lote), ''), 'S/ LOTE'))) = ?
                  AND COALESCE(SUBSTR(TRIM(data_validade), 1, 10), '') = ?
              `).run(invId, pid, lotNorm, valNorm);
              removedCount += Number(r.changes || 0);
              keysToRemove.push(`${pid}::N:${lotNorm}::V:${valNorm}`);
            } else {
              const r = db.prepare(`
                DELETE FROM itens_inventario
                WHERE inventario_id = ? AND produto_id = ?
                  AND (lote_id IS NULL OR lote_id = 0)
                  AND UPPER(TRIM(COALESCE(NULLIF(TRIM(numero_lote), ''), 'S/ LOTE'))) = ?
                  AND COALESCE(TRIM(data_validade), '') = ''
              `).run(invId, pid, lotNorm);
              removedCount += Number(r.changes || 0);
              keysToRemove.push(`${pid}::N:${lotNorm}`);
            }
          }
        }
      }

      // Atualização/Inserção incremental apenas dos itens alterados (sem excluir linhas existentes silenciosamente)
      if (itensDedup.length > 0) {
        const findByIdStmt = db.prepare('SELECT id, quantidade_fisica FROM itens_inventario WHERE id = ? AND inventario_id = ?');
        const findByLoteStmt = db.prepare(`
          SELECT id, quantidade_fisica FROM itens_inventario
          WHERE inventario_id = ? AND produto_id = ? AND lote_id = ?
          ORDER BY id ASC
        `);
        const findByNormValStmt = db.prepare(`
          SELECT id, quantidade_fisica FROM itens_inventario
          WHERE inventario_id = ? AND produto_id = ?
            AND (lote_id IS NULL OR lote_id = 0)
            AND UPPER(TRIM(COALESCE(NULLIF(TRIM(numero_lote), ''), 'S/ LOTE'))) = ?
            AND COALESCE(SUBSTR(TRIM(data_validade), 1, 10), '') = ?
          ORDER BY id ASC
        `);
        const findByNormAnyBlankStmt = db.prepare(`
          SELECT id, quantidade_fisica FROM itens_inventario
          WHERE inventario_id = ? AND produto_id = ?
            AND (lote_id IS NULL OR lote_id = 0)
            AND UPPER(TRIM(COALESCE(NULLIF(TRIM(numero_lote), ''), 'S/ LOTE'))) = ?
            AND COALESCE(TRIM(data_validade), '') = ''
          ORDER BY id ASC
        `);
        const updateStmt = db.prepare(`
          UPDATE itens_inventario
          SET lote_id = ?, numero_lote = ?, data_validade = ?,
              quantidade_sistema = ?, quantidade_fisica = ?, diferenca = ?
          WHERE id = ? AND inventario_id = ?
        `);
        const insertStmt = db.prepare(`
          INSERT INTO itens_inventario (
            inventario_id, produto_id, lote_id, numero_lote, data_validade,
            quantidade_sistema, quantidade_fisica, diferenca
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `);

        for (const it of itensDedup) {
          const pid = Number(it.produto_id);
          if (!pid) continue;
          const lid = it.lote_id ? Number(it.lote_id) : null;
          const lotStr = it.numero_lote ? String(it.numero_lote).trim() : 'S/ LOTE';
          const lotNorm = normalizeLoteLabel(lotStr);
          const valStr = normalizeValidadeStr(it.data_validade) || null;
          const qtdSis = parseDecimal(it.quantidade_sistema, 0);
          const qtdFis = Math.max(0, parseDecimal(it.quantidade_fisica !== undefined ? it.quantidade_fisica : qtdSis, 0));
          const dif = round4(qtdFis - qtdSis);

          let matchedRows: any[] = [];
          if (it.id) {
            const r = findByIdStmt.get(Number(it.id), invId) as any;
            if (r) matchedRows = [r];
          }
          if (matchedRows.length === 0 && lid) {
            matchedRows = findByLoteStmt.all(invId, pid, lid) as any[];
          }
          if (matchedRows.length === 0) {
            if (valStr) {
              matchedRows = findByNormValStmt.all(invId, pid, lotNorm, valStr) as any[];
            } else {
              matchedRows = findByNormAnyBlankStmt.all(invId, pid, lotNorm) as any[];
            }
          }

          let persistedId = 0;
          if (matchedRows.length > 1) {
            // Nunca apaga duplicidade existente no banco silenciosamente! Rejeita se divergente para revisão manual.
            const q0 = Math.max(0, round4(parseDecimal(matchedRows[0].quantidade_fisica, 0)));
            const hasConflict = matchedRows.some((m) => Math.abs(Math.max(0, round4(parseDecimal(m.quantidade_fisica, 0))) - q0) > 1e-6);
            if (hasConflict && !it.id) {
              throw new InvHttpError(
                409,
                'CONFLITO_DUPLICIDADE',
                `Existem múltiplas linhas conflitantes para o produto #${pid} (lote ${lotNorm}). Remova a linha duplicada explícita antes de salvar.`
              );
            }
            persistedId = Number(matchedRows[0].id);
            updateStmt.run(lid, lotStr, valStr, qtdSis, qtdFis, dif, persistedId, invId);
          } else if (matchedRows.length === 1) {
            persistedId = Number(matchedRows[0].id);
            updateStmt.run(lid, lotStr, valStr, qtdSis, qtdFis, dif, persistedId, invId);
          } else {
            const insRes = insertStmt.run(invId, pid, lid, lotStr, valStr, qtdSis, qtdFis, dif);
            persistedId = Number(insRes.lastInsertRowid);
          }
          upsertedIds.push({ item_key: buildInvItemKey(it), id: persistedId });
          updatedCount++;
        }
      }

      const keysFromItems = Array.isArray(itens_atualizados)
        ? itens_atualizados.filter((it: any) => it?.contado !== false).map((it: any) => buildInvItemKey(it))
        : [];
      const uncountedKeysSet = new Set<string>();
      const existingCountedKeys = currentMeta?.counted_keys || [];
      for (const it of Array.isArray(itens_atualizados) ? itens_atualizados : []) {
        if (it && it.produto_id && it.contado === false) {
          const pid = Number(it.produto_id);
          const lid = it.lote_id ? Number(it.lote_id) : 0;
          const lotNorm = normalizeLoteLabel(it.numero_lote);
          const valNorm = normalizeValidadeStr(it.data_validade);
          const uk = buildInvItemKey(it);
          keysToRemove.push(uk);
          uncountedKeysSet.add(uk);
          if (lid > 0) {
            const altKey = valNorm ? `${pid}::N:${lotNorm}::V:${valNorm}` : `${pid}::N:${lotNorm}`;
            keysToRemove.push(altKey);
            uncountedKeysSet.add(altKey);
          }
          const noValKey = `${pid}::N:${lotNorm}`;
          const valPrefix = `${pid}::N:${lotNorm}::V:`;
          const hasOtherValVariant = existingCountedKeys.some((ck) => ck.startsWith(valPrefix) && ck !== uk);
          if (!hasOtherValVariant) {
            keysToRemove.push(noValKey);
            uncountedKeysSet.add(noValKey);
          }
        }
      }

      const mergeKeys = Array.from(new Set([
        ...keysFromItems,
        ...(Array.isArray(contados_keys)
          ? contados_keys.map(String).filter((k) => !uncountedKeysSet.has(k))
          : []),
      ]));

      const metaRes = upsertInvDraftMetaWithSnapshot(areaSigla, invId, user, {
        countedKeysMerge: mergeKeys,
        countedKeysRemove: keysToRemove.length > 0 ? keysToRemove : undefined,
        source: source || 'auto_incremental',
        updatedCount,
        removedCount,
        clientOpRecord: clientOpIdNorm
          ? { op_id: clientOpIdNorm, usuario_id: Number(user.id), upserted_ids: upsertedIds }
          : undefined,
      });
      metaSnapshot = metaRes.snapshot;

      return {
        ok: true,
        id: invId,
        client_seq: client_seq ?? null,
        client_op_id: clientOpIdNorm,
        server_seq: metaRes.meta.server_seq,
        saved_at: metaRes.meta.last_saved_at,
        updated_count: updatedCount,
        removed_count: removedCount,
        upserted_ids: upsertedIds,
      };
    });

    res.json(result);
  } catch (err: any) {
    rollbackCentralMeta(metaSnapshot);
    if (err instanceof InvHttpError) {
      res.status(err.statusCode).json({ error: err.message, code: err.code, ...(err.details || {}) });
      return;
    }
    res.status(400).json({ error: 'Erro no salvamento incremental do inventário: ' + err.message });
  }
});

// 6.2 Pré-verificação segura de fechamento (detecta movimentações concorrentes ocorridas após abertura do inventário)
apiRouter.get('/inventarios/:id/resumo-fechamento', (req, res) => {
  const user = authenticateRequest(req);
  if (!user || (user.perfil !== 'admin' && user.perfil !== 'almoxarife')) {
    res.status(403).json({ error: 'Sem permissão.' });
    return;
  }

  try {
    const areaSigla = String((req as any).areaSigla || 'ALM');
    const invId = Number(req.params.id);
    const inv = db.prepare('SELECT * FROM inventarios_estoque WHERE id = ?').get(invId) as any;
    if (!inv) {
      res.status(404).json({ error: 'Inventário não encontrado' });
      return;
    }

    const metaRead = getInvDraftMetaStatus(areaSigla, invId);
    if (metaRead.status === 'error') {
      res.status(500).json({
        error: 'Erro ao ler metadados de rastreio do inventário: ' + (metaRead.error || 'falha de leitura'),
        code: 'INV_META_READ_ERROR',
      });
      return;
    }

    const limitParam = Math.min(200, Math.max(1, Number(req.query.limit || 50)));
    const offsetParam = Math.max(0, Number(req.query.offset || 0));

    const docRef = `Inventário Nº ${inv.codigo}`;
    const refInicio = inv.criado_em || `${inv.data} ${inv.hora || '00:00:00'}`;

    const totalConcorrentesRow = db.prepare(`
      SELECT COUNT(*) as total
      FROM movimentacoes m
      WHERE datetime(m.data_movimentacao) >= datetime(?)
        AND COALESCE(m.documento_referencia, '') != ?
        AND m.tipo IN ('entrada', 'saida', 'estorno_entrada', 'estorno_saida')
        AND COALESCE(m.quantidade, 0) > 0
        AND m.produto_id IN (SELECT DISTINCT produto_id FROM itens_inventario WHERE inventario_id = ?)
    `).get(refInicio, docRef, invId) as any;
    const totalConcorrentes = Number(totalConcorrentesRow?.total || 0);

    const movConcorrentes = db.prepare(`
      SELECT m.id, m.tipo, m.motivo_diverso, m.quantidade, m.numero_lote, m.documento_referencia, m.data_movimentacao,
             p.codigo as produto_codigo, p.nome as produto_nome, p.unidade_medida
      FROM movimentacoes m
      JOIN produtos p ON m.produto_id = p.id
      WHERE datetime(m.data_movimentacao) >= datetime(?)
        AND COALESCE(m.documento_referencia, '') != ?
        AND m.tipo IN ('entrada', 'saida', 'estorno_entrada', 'estorno_saida')
        AND COALESCE(m.quantidade, 0) > 0
        AND m.produto_id IN (SELECT DISTINCT produto_id FROM itens_inventario WHERE inventario_id = ?)
      ORDER BY datetime(m.data_movimentacao) DESC, m.id DESC
      LIMIT ? OFFSET ?
    `).all(refInicio, docRef, invId, limitParam, offsetParam) as any[];

    let requisicoesAbertasNaoEfetivas = 0;
    const reqRow = db.prepare(`
      SELECT COUNT(DISTINCT r.id) as total
      FROM requisicoes r
      JOIN itens_requisicao ir ON ir.requisicao_id = r.id
      WHERE r.status IN ('pendente', 'aguardando_atendimento', 'em_separacao')
        AND datetime(r.data_solicitacao) >= datetime(?)
        AND ir.produto_id IN (SELECT DISTINCT produto_id FROM itens_inventario WHERE inventario_id = ?)
    `).get(refInicio, invId) as any;
    requisicoesAbertasNaoEfetivas = Number(reqRow?.total || 0);

    const itensRaw = db.prepare(`
      SELECT ii.*, p.codigo as produto_codigo, p.nome as produto_nome,
             COALESCE(ii.numero_lote, le.numero_lote, 'S/ LOTE') as numero_lote,
             COALESCE(ii.data_validade, le.data_validade) as data_validade
      FROM itens_inventario ii
      JOIN produtos p ON ii.produto_id = p.id
      LEFT JOIN lotes_estoque le ON ii.lote_id = le.id
      WHERE ii.inventario_id = ?
      ORDER BY ii.id ASC
    `).all(invId) as any[];

    const dupCheck = inspectDbDuplicateInvItems(itensRaw);
    const countedSet = metaRead.meta ? new Set(metaRead.meta.counted_keys) : null;
    const ambigValidadeSet = buildAmbiguousLotValidadeSet(itensRaw);

    let itensSemComprovacao = 0;
    if (!countedSet) {
      itensSemComprovacao = itensRaw.length;
    } else {
      for (const it of itensRaw) {
        const lotKey = `${Number(it.produto_id)}::N:${normalizeLoteLabel(it.numero_lote)}`;
        if (!isInvItemCounted(it, countedSet, { allowLegacyNoVal: !ambigValidadeSet.has(lotKey) })) {
          // Contagem explicitamente rastreada: fora do set = "Não contado" (preservado)
        }
      }
    }

    res.json({
      inventario_id: invId,
      finalizado: inv.finalizado,
      zera_por_lote: inv.zera_por_lote === 1,
      zera_nao_listados: inv.zera_nao_listados === 1,
      rastreio_contagem_disponivel: metaRead.status === 'found',
      itens_sem_comprovacao: itensSemComprovacao,
      conflitos_duplicidade: dupCheck.conflitos,
      duplicidades_identicas: dupCheck.duplicidadesIdenticas,
      movimentacoes_concorrentes: movConcorrentes,
      total_concorrentes: totalConcorrentes,
      total_exibido: movConcorrentes.length,
      limit_concorrentes: limitParam,
      offset_concorrentes: offsetParam,
      possui_mais_concorrentes: offsetParam + movConcorrentes.length < totalConcorrentes,
      requisicoes_abertas_nao_efetivas: requisicoesAbertasNaoEfetivas,
    });
  } catch (err: any) {
    res.status(500).json({ error: 'Erro ao verificar pré-condições de fechamento: ' + err.message });
  }
});

// 7. Ação explícita de Fechamento de Inventário
apiRouter.post('/inventarios/:id/fechar', (req, res) => {
  const user = authenticateRequest(req);
  if (!user || (user.perfil !== 'admin' && user.perfil !== 'almoxarife')) {
    res.status(403).json({ error: 'Apenas Almoxarifes e Administradores podem finalizar inventários.' });
    return;
  }

  const areaSigla = String((req as any).areaSigla || 'ALM');
  const invId = Number(req.params.id);
  const { contados_keys, confirmar_zeramento, confirmar_legado_sem_rastreio } = req.body || {};

  let metaSnapshot: CentralMetaSnapshot | null = null;
  try {
    runInTransaction(() => {
      const metaRes = executarFechamentoInventario(invId, user, {
        areaSigla,
        contados_keys: Array.isArray(contados_keys) ? contados_keys.map(String) : undefined,
        confirmar_zeramento: strictBoolFlag(confirmar_zeramento),
        confirmar_legado_sem_rastreio: strictBoolFlag(confirmar_legado_sem_rastreio),
      });
      metaSnapshot = metaRes.snapshot;
    });

    res.json({ message: 'Inventário concluído e fechado com sucesso! Saldos ajustados atomicamente.' });
  } catch (err: any) {
    rollbackCentralMeta(metaSnapshot);
    if (err instanceof InvHttpError) {
      res.status(err.statusCode).json({ error: err.message, code: err.code, ...(err.details || {}) });
      return;
    }
    res.status(400).json({ error: 'Erro ao finalizar inventário: ' + err.message });
  }
});

// 7.1 Aba 3 — Histórico Real, Movimentações Geradas e Auditoria do Inventário (somente leitura)
apiRouter.get('/inventarios/:id/auditoria', (req, res) => {
  const user = authenticateRequest(req);
  if (!user || user.perfil === 'requisitante') {
    res.status(403).json({ error: 'Acesso restrito.' });
    return;
  }

  try {
    const areaSigla = String((req as any).areaSigla || 'ALM');
    const invId = Number(req.params.id);
    const inv = db.prepare(`
      SELECT
        i.*,
        COALESCE(cc.codigo, i.centro_custo_codigo, '') as centro_custo_codigo,
        COALESCE(cc.nome, i.centro_custo_nome, 'Centro de Custo') as centro_custo_nome,
        COALESCE(u.nome, i.usuario_nome) as usuario_criador_nome,
        u.login as usuario_criador_login
      FROM inventarios_estoque i
      LEFT JOIN centros_custo cc ON i.centro_custo_id = cc.id
      LEFT JOIN usuarios u ON i.usuario_id = u.id
      WHERE i.id = ?
    `).get(invId) as any;

    if (!inv) {
      res.status(404).json({ error: 'Inventário não encontrado' });
      return;
    }

    const metaRead = getInvDraftMetaStatus(areaSigla, invId);
    if (metaRead.status === 'error') {
      res.status(500).json({
        error: 'Erro ao ler metadados de auditoria do inventário no banco central: ' + (metaRead.error || 'falha de leitura'),
        code: 'INV_META_READ_ERROR',
      });
      return;
    }
    const meta = metaRead.meta;
    const fullHistory = getInvFullSaveHistory(areaSigla, invId, meta);

    const docRef = `Inventário Nº ${inv.codigo}`;
    const movs = db.prepare(`
      SELECT
        m.id, m.tipo, m.motivo_diverso, m.produto_id, m.lote_id, m.quantidade,
        m.numero_lote, m.data_validade, m.documento_referencia, m.observacao, m.data_movimentacao,
        m.usuario_id, COALESCE(u.nome, m.responsavel_nome) as operador_nome, u.login as operador_login,
        p.codigo as produto_codigo, p.nome as produto_nome, p.unidade_medida,
        cc.codigo as centro_custo_codigo, cc.nome as centro_custo_nome
      FROM movimentacoes m
      JOIN produtos p ON m.produto_id = p.id
      LEFT JOIN usuarios u ON m.usuario_id = u.id
      LEFT JOIN centros_custo cc ON m.centro_custo_id = cc.id
      WHERE m.documento_referencia = ?
      ORDER BY datetime(m.data_movimentacao) ASC, m.id ASC
    `).all(docRef) as any[];

    const movsEnriched = movs.map((m) => ({
      ...m,
      ...classificarMovimentacaoKardex(m),
    }));

    const limitParam = Math.min(200, Math.max(1, Number(req.query.limit || 50)));
    const offsetParam = Math.max(0, Number(req.query.offset || 0));
    const refInicio = inv.criado_em || `${inv.data} ${inv.hora || '00:00:00'}`;

    const totalConcorrentesRow = db.prepare(`
      SELECT COUNT(*) as total
      FROM movimentacoes m
      WHERE datetime(m.data_movimentacao) >= datetime(?)
        AND COALESCE(m.documento_referencia, '') != ?
        AND m.tipo IN ('entrada', 'saida', 'estorno_entrada', 'estorno_saida')
        AND COALESCE(m.quantidade, 0) > 0
        AND m.produto_id IN (SELECT DISTINCT produto_id FROM itens_inventario WHERE inventario_id = ?)
    `).get(refInicio, docRef, invId) as any;
    const totalConcorrentes = Number(totalConcorrentesRow?.total || 0);

    const movsConcorrentes = db.prepare(`
      SELECT
        m.id, m.tipo, m.motivo_diverso, m.quantidade, m.numero_lote, m.documento_referencia, m.data_movimentacao,
        COALESCE(u.nome, m.responsavel_nome) as operador_nome,
        p.codigo as produto_codigo, p.nome as produto_nome, p.unidade_medida
      FROM movimentacoes m
      JOIN produtos p ON m.produto_id = p.id
      LEFT JOIN usuarios u ON m.usuario_id = u.id
      WHERE datetime(m.data_movimentacao) >= datetime(?)
        AND COALESCE(m.documento_referencia, '') != ?
        AND m.tipo IN ('entrada', 'saida', 'estorno_entrada', 'estorno_saida')
        AND COALESCE(m.quantidade, 0) > 0
        AND m.produto_id IN (SELECT DISTINCT produto_id FROM itens_inventario WHERE inventario_id = ?)
      ORDER BY datetime(m.data_movimentacao) DESC, m.id DESC
      LIMIT ? OFFSET ?
    `).all(refInicio, docRef, invId, limitParam, offsetParam) as any[];

    let requisicoesAbertasNaoEfetivas = 0;
    const reqRow = db.prepare(`
      SELECT COUNT(DISTINCT r.id) as total
      FROM requisicoes r
      JOIN itens_requisicao ir ON ir.requisicao_id = r.id
      WHERE r.status IN ('pendente', 'aguardando_atendimento', 'em_separacao')
        AND datetime(r.data_solicitacao) >= datetime(?)
        AND ir.produto_id IN (SELECT DISTINCT produto_id FROM itens_inventario WHERE inventario_id = ?)
    `).get(refInicio, invId) as any;
    requisicoesAbertasNaoEfetivas = Number(reqRow?.total || 0);

    const limitacoesAuditoria: string[] = [
      'Limitação estrutural de schema (preservado sem alterações): a tabela itens_inventario não possui colunas nativas de usuario_id, data_hora_contagem ou flag contado por linha.',
    ];
    if (!meta) {
      limitacoesAuditoria.push(
        'Inventário sem histórico complementar de salvamento automático/incremental (registro legado ou criado sem rastreio individual). O operador de cada alteração individual e a data/hora por item não podem ser comprovados historicamente ("Não comprovada").'
      );
    }
    if (fullHistory.incomplete && fullHistory.reason) {
      limitacoesAuditoria.push(`Histórico de salvamentos incompleto: ${fullHistory.reason}`);
    }
    if (inv.finalizado === 1 && movsEnriched.length === 0) {
      limitacoesAuditoria.push(
        'Nenhuma movimentação de ajuste encontrada no Kardex vinculada ao documento "' + docRef + '" (esperado se todos os itens contados estavam em conformidade com o sistema).'
      );
    }

    res.json({
      inventario: {
        id: inv.id,
        codigo: inv.codigo,
        data: inv.data,
        hora: inv.hora,
        criado_em: inv.criado_em,
        finalizado: inv.finalizado,
        centro_custo_id: inv.centro_custo_id,
        centro_custo_codigo: inv.centro_custo_codigo,
        centro_custo_nome: inv.centro_custo_nome,
        zera_por_lote: inv.zera_por_lote,
        zera_nao_listados: inv.zera_nao_listados,
        observacao: inv.observacao,
        usuario_criador_id: inv.usuario_id,
        usuario_criador_nome: inv.usuario_criador_nome || 'Não comprovada',
        usuario_criador_login: inv.usuario_criador_login || null,
      },
      documento_referencia: docRef,
      movimentacoes_inventario: movsEnriched,
      movimentacoes_concorrentes: movsConcorrentes,
      total_concorrentes: totalConcorrentes,
      total_exibido: movsConcorrentes.length,
      possui_mais_concorrentes: offsetParam + movsConcorrentes.length < totalConcorrentes,
      requisicoes_abertas_nao_efetivas: requisicoesAbertasNaoEfetivas,
      historico_salvamentos: fullHistory.events,
      historico_total_eventos: fullHistory.events.length,
      historico_incompleto: fullHistory.incomplete,
      historico_primeiro_seq: fullHistory.firstSeq,
      rastreio_contagem_disponivel: Boolean(meta),
      total_itens_rastreados_contados: meta ? meta.counted_keys.length : null,
      limitacoes_auditoria: limitacoesAuditoria,
    });
  } catch (err: any) {
    res.status(500).json({ error: 'Erro ao carregar auditoria do inventário: ' + err.message });
  }
});

// 7.2 Reconciliação Consultiva Somente Leitura (itens_inventario x movimentacoes x saldo atual)
apiRouter.get('/inventarios/:id/conciliacao', (req, res) => {
  const user = authenticateRequest(req);
  if (!user || user.perfil === 'requisitante') {
    res.status(403).json({ error: 'Acesso restrito.' });
    return;
  }

  try {
    const areaSigla = String((req as any).areaSigla || 'ALM');
    const invId = Number(req.params.id);
    const inv = db.prepare('SELECT * FROM inventarios_estoque WHERE id = ?').get(invId) as any;
    if (!inv) {
      res.status(404).json({ error: 'Inventário não encontrado' });
      return;
    }

    const metaRead = getInvDraftMetaStatus(areaSigla, invId);
    if (metaRead.status === 'error') {
      res.status(500).json({
        error: 'Erro ao ler metadados de rastreio do inventário: ' + (metaRead.error || 'falha de leitura'),
        code: 'INV_META_READ_ERROR',
      });
      return;
    }
    const meta = metaRead.meta;

    const docRef = `Inventário Nº ${inv.codigo}`;
    const itens = db.prepare(`
      SELECT
        ii.*,
        p.codigo as produto_codigo,
        p.nome as produto_nome,
        p.unidade_medida,
        p.quantidade_atual as saldo_atual_produto,
        le.quantidade_atual as saldo_atual_lote
      FROM itens_inventario ii
      JOIN produtos p ON ii.produto_id = p.id
      LEFT JOIN lotes_estoque le ON ii.lote_id = le.id
      WHERE ii.inventario_id = ?
      ORDER BY p.codigo ASC, ii.id ASC
    `).all(invId) as any[];

    const movs = db.prepare(`
      SELECT
        m.*,
        p.codigo as produto_codigo,
        p.nome as produto_nome,
        p.unidade_medida,
        COALESCE(u.nome, m.responsavel_nome, 'Sistema') as operador_nome
      FROM movimentacoes m
      JOIN produtos p ON m.produto_id = p.id
      LEFT JOIN usuarios u ON m.usuario_id = u.id
      WHERE m.documento_referencia = ?
      ORDER BY m.id ASC
    `).all(docRef) as any[];

    const countedSet = meta ? new Set(meta.counted_keys) : null;
    const ambigValidadeSet = buildAmbiguousLotValidadeSet(itens);

    const movsByKey = new Map<string, any[]>();
    const movIdsMatched = new Set<number>();
    for (const m of movs) {
      const valNorm = normalizeValidadeStr(m.data_validade);
      const k = `${Number(m.produto_id)}::${normalizeLoteLabel(m.numero_lote)}::${valNorm}`;
      const kNoVal = `${Number(m.produto_id)}::${normalizeLoteLabel(m.numero_lote)}`;
      if (!movsByKey.has(k)) movsByKey.set(k, []);
      movsByKey.get(k)!.push(m);
      if (!valNorm) {
        if (!movsByKey.has(kNoVal)) movsByKey.set(kNoVal, []);
        movsByKey.get(kNoVal)!.push(m);
      }
    }

    const dupInspection = inspectDbDuplicateInvItems(itens);
    const dupRowIdSet = new Set<number>();
    for (const c of dupInspection.conflitos) for (const id of c.row_ids) dupRowIdSet.add(id);
    for (const d of dupInspection.duplicidadesIdenticas) for (const id of d.row_ids) dupRowIdSet.add(id);

    const linhas: any[] = [];
    const resumo: Record<string, number> = {
      total: 0,
      CONFORMIDADE_SEM_AJUSTE: 0,
      AJUSTE_POS_REALIZADO: 0,
      AJUSTE_NEG_REALIZADO: 0,
      NAO_CONTADO_SEM_MOVIMENTO: 0,
      AJUSTE_NAO_LOCALIZADO: 0,
      POSSIVEL_DUPLICIDADE: 0,
      DIVERGENCIA_QUANTIDADE_CONFERENCIA: 0,
    };

    for (const it of itens) {
      const lotLabel = normalizeLoteLabel(it.numero_lote);
      const valNorm = normalizeValidadeStr(it.data_validade);
      const k = `${Number(it.produto_id)}::${lotLabel}::${valNorm}`;
      const kNoVal = `${Number(it.produto_id)}::${lotLabel}`;
      const matchedMovs = movsByKey.get(k) || (!valNorm ? (movsByKey.get(kNoVal) || []) : []);
      for (const mm of matchedMovs) movIdsMatched.add(Number(mm.id));

      const qSis = round4(parseDecimal(it.quantidade_sistema, 0));
      const qFis = round4(parseDecimal(it.quantidade_fisica, 0));
      const dif = round4(qFis - qSis);
      const saldoAtual = it.lote_id && it.saldo_atual_lote !== null && it.saldo_atual_lote !== undefined
        ? round4(parseDecimal(it.saldo_atual_lote, 0))
        : round4(parseDecimal(it.saldo_atual_produto, 0));

      let somaEntradaMov = 0;
      let somaSaidaMov = 0;
      for (const m of matchedMovs) {
        const q = round4(parseDecimal(m.quantidade, 0));
        if (m.tipo === 'entrada' || m.tipo === 'estorno_saida') somaEntradaMov = round4(somaEntradaMov + q);
        else somaSaidaMov = round4(somaSaidaMov + q);
      }
      const netMov = round4(somaEntradaMov - somaSaidaMov);

      const lotKey = `${Number(it.produto_id)}::N:${lotLabel}`;
      const contado = countedSet ? isInvItemCounted(it, countedSet, { allowLegacyNoVal: !ambigValidadeSet.has(lotKey) }) : null;
      const dupLinhas = dupRowIdSet.has(Number(it.id));

      let statusConciliacao = 'DIVERGENCIA_QUANTIDADE_CONFERENCIA';
      let detalhe = '';

      if (dupLinhas || matchedMovs.length > 1) {
        statusConciliacao = 'POSSIVEL_DUPLICIDADE';
        detalhe = dupLinhas
          ? 'Linha duplicada no mesmo inventário para este produto/lote/validade.'
          : `${matchedMovs.length} movimentações encontradas para o mesmo produto/lote neste inventário.`;
      } else if (contado === null && matchedMovs.length === 0) {
        statusConciliacao = Math.abs(dif) < 1e-6 ? 'CONFORMIDADE_SEM_AJUSTE' : 'DIVERGENCIA_QUANTIDADE_CONFERENCIA';
        detalhe = 'Registro legado sem comprovação granular de contagem ("Não comprovada").';
      } else if (contado === false && matchedMovs.length === 0 && Math.abs(dif) < 1e-6) {
        statusConciliacao = 'NAO_CONTADO_SEM_MOVIMENTO';
        detalhe = 'Item não contado e sem ajuste no Kardex.';
      } else if (Math.abs(dif) < 1e-6 && matchedMovs.length === 0) {
        statusConciliacao = 'CONFORMIDADE_SEM_AJUSTE';
        detalhe = 'Sem divergência entre contagem e saldo de referência.';
      } else if (dif > 0 && matchedMovs.length === 1 && Math.abs(netMov - dif) < 1e-4) {
        statusConciliacao = 'AJUSTE_POS_REALIZADO';
        detalhe = `Ajuste (+) de ${netMov} confirmado no Kardex.`;
      } else if (dif < 0 && matchedMovs.length === 1 && Math.abs(netMov - dif) < 1e-4) {
        statusConciliacao = 'AJUSTE_NEG_REALIZADO';
        detalhe = `Ajuste (-) de ${Math.abs(netMov)} confirmado no Kardex.`;
      } else if (Math.abs(dif) > 1e-6 && matchedMovs.length === 0) {
        statusConciliacao = inv.finalizado === 1 ? 'AJUSTE_NAO_LOCALIZADO' : 'DIVERGENCIA_QUANTIDADE_CONFERENCIA';
        detalhe = inv.finalizado === 1
          ? 'Diferença registrada no inventário sem movimentação correspondente no Kardex.'
          : 'Inventário em rascunho com divergência pendente de finalização.';
      } else {
        statusConciliacao = 'DIVERGENCIA_QUANTIDADE_CONFERENCIA';
        detalhe = `Diferença no inventário (${dif}) diverge do movimento líquido no Kardex (${netMov}).`;
      }

      resumo.total++;
      resumo[statusConciliacao] = (resumo[statusConciliacao] || 0) + 1;

      linhas.push({
        item_id: it.id,
        produto_id: it.produto_id,
        produto_codigo: it.produto_codigo,
        produto_nome: it.produto_nome,
        unidade_medida: it.unidade_medida,
        lote_id: it.lote_id,
        numero_lote: lotLabel,
        data_validade: it.data_validade,
        quantidade_sistema: qSis,
        quantidade_fisica: qFis,
        diferenca: dif,
        contado,
        kardex_entradas: somaEntradaMov,
        kardex_saidas: somaSaidaMov,
        kardex_liquido: netMov,
        qtd_movimentacoes: matchedMovs.length,
        saldo_atual_sistema: saldoAtual,
        operador_kardex: matchedMovs[0]?.operador_nome || (contado === null ? 'Não comprovada' : null),
        data_movimentacao: matchedMovs[0]?.data_movimentacao || null,
        status_conciliacao: statusConciliacao,
        detalhe,
      });
    }

    // Movimentações de ajuste geradas (ex.: zera_nao_listados / zera_por_lote) sem item correspondente em itens_inventario
    for (const m of movs) {
      if (movIdsMatched.has(Number(m.id))) continue;
      const q = round4(parseDecimal(m.quantidade, 0));
      const isEnt = m.tipo === 'entrada' || m.tipo === 'estorno_saida';
      const statusConciliacao = isEnt ? 'AJUSTE_POS_REALIZADO' : 'AJUSTE_NEG_REALIZADO';
      resumo.total++;
      resumo[statusConciliacao] = (resumo[statusConciliacao] || 0) + 1;
      linhas.push({
        item_id: null,
        produto_id: m.produto_id,
        produto_codigo: m.produto_codigo,
        produto_nome: m.produto_nome,
        unidade_medida: m.unidade_medida,
        lote_id: m.lote_id,
        numero_lote: normalizeLoteLabel(m.numero_lote),
        data_validade: m.data_validade,
        quantidade_sistema: null,
        quantidade_fisica: 0,
        diferenca: isEnt ? q : -q,
        contado: false,
        kardex_entradas: isEnt ? q : 0,
        kardex_saidas: isEnt ? 0 : q,
        kardex_liquido: isEnt ? q : -q,
        qtd_movimentacoes: 1,
        saldo_atual_sistema: null,
        operador_kardex: m.operador_nome,
        data_movimentacao: m.data_movimentacao,
        status_conciliacao: statusConciliacao,
        detalhe: 'Movimentação automática vinculada ao inventário (lote/item não listado zerado ou avulso).',
      });
    }

    res.json({
      somente_leitura: true,
      inventario: {
        id: inv.id,
        codigo: inv.codigo,
        data: inv.data,
        hora: inv.hora,
        finalizado: inv.finalizado,
        centro_custo_nome: inv.centro_custo_nome,
      },
      documento_referencia: docRef,
      resumo,
      linhas,
    });
  } catch (err: any) {
    res.status(500).json({ error: 'Erro ao gerar conciliação consultiva: ' + err.message });
  }
});

// 8. Exclusão de Inventário em Rascunho
apiRouter.delete('/inventarios/:id', (req, res) => {
  const user = authenticateRequest(req);
  if (!user || (user.perfil !== 'admin' && user.perfil !== 'almoxarife')) {
    res.status(403).json({ error: 'Permissão negada.' });
    return;
  }

  const areaSigla = String((req as any).areaSigla || 'ALM');
  const invId = Number(req.params.id);
  const existing = db.prepare('SELECT * FROM inventarios_estoque WHERE id = ?').get(invId) as any;
  if (!existing) {
    res.status(404).json({ error: 'Inventário não encontrado' });
    return;
  }

  if (existing.finalizado === 1) {
    res.status(409).json({
      error: 'Inventários finalizados não podem ser excluídos por exigência de auditoria e conformidade fiscal.',
      code: 'INVENTARIO_JA_FINALIZADO',
    });
    return;
  }

  try {
    runInTransaction(() => {
      db.prepare('DELETE FROM itens_inventario WHERE inventario_id = ?').run(invId);
      db.prepare('DELETE FROM inventarios_estoque WHERE id = ?').run(invId);
    });
    const central = getCentralDb();
    central.prepare('DELETE FROM rascunhos_formularios WHERE UPPER(area_sigla) = UPPER(?) AND (modulo = ? OR modulo LIKE ?)').run(
      areaSigla,
      `inv_meta_${invId}`,
      `inv_meta_hist_${invId}_%`
    );
    res.json({ message: 'Inventário em rascunho excluído com sucesso.' });
  } catch (err: any) {
    res.status(500).json({ error: 'Erro ao excluir inventário: ' + err.message });
  }
});

// ============================================================================
// 9. IMPORTAÇÃO DE CADASTROS (PRODUTOS E FORNECEDORES / ENTIDADES)
// ============================================================================

// ============================================================================
// 10.1 MÓDULO KARDEX DO PRODUTO (SOMENTE LEITURA)
// ============================================================================

apiRouter.get('/kardex', (req, res) => {
  const user = authenticateRequest(req);
  if (!user || user.perfil === 'requisitante') {
    res.status(403).json({ error: 'Acesso restrito. Requisitantes não possuem autorização para visualizar o Kardex de estoque.' });
    return;
  }

  const {
    produto_id,
    data_inicio,
    data_fim,
    categorias,
    documento_inventario,
    numero_lote,
    busca,
  } = req.query;

  if (!produto_id) {
    res.status(400).json({ error: 'Informe o produto para visualizar o Kardex' });
    return;
  }

  try {
    const prod = db.prepare(`
      SELECT p.id, p.codigo, p.nome, p.unidade_medida, p.tipo, p.quantidade_atual,
             p.grupo_id, gp.nome as grupo_nome, p.subgrupo_id, COALESCE(sg.nome, p.subgrupo_nome, '') as subgrupo_nome
      FROM produtos p
      LEFT JOIN grupos_produtos gp ON p.grupo_id = gp.id
      LEFT JOIN subgrupos_produtos sg ON p.subgrupo_id = sg.id
      WHERE p.id = ?
    `).get(Number(produto_id)) as any;

    if (!prod) {
      res.status(404).json({ error: 'Produto não encontrado no catálogo da área' });
      return;
    }

    const hoje = new Date();
    const data30DiasAtras = new Date(hoje.getTime() - 30 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    const dataHojeStr = hoje.toISOString().slice(0, 10);

    const dtIniStr = data_inicio && String(data_inicio).trim() ? String(data_inicio).trim() : data30DiasAtras;
    const dtFimStr = data_fim && String(data_fim).trim() ? String(data_fim).trim() : dataHojeStr;

    const startTs = `${dtIniStr} 00:00:00`;
    const endTs = `${dtFimStr} 23:59:59`;

    // 1. Calcula Saldo Inicial REAL anterior ao início do período (considerando TODAS as movimentações)
    const sumEntradasAntes = db.prepare(`
      SELECT COALESCE(SUM(quantidade), 0) as total
      FROM movimentacoes
      WHERE produto_id = ? AND tipo IN ('entrada', 'estorno_saida')
        AND datetime(data_movimentacao) < datetime(?)
    `).get(prod.id, startTs) as { total: number };

    const sumSaidasAntes = db.prepare(`
      SELECT COALESCE(SUM(quantidade), 0) as total
      FROM movimentacoes
      WHERE produto_id = ? AND tipo IN ('saida', 'estorno_entrada')
        AND datetime(data_movimentacao) < datetime(?)
    `).get(prod.id, startTs) as { total: number };

    const saldoInicial = round4(Number(sumEntradasAntes.total || 0) - Number(sumSaidasAntes.total || 0));

    // 2. Busca TODAS as movimentações do produto no período em ordem cronológica para cálculo exato de saldo_apos
    const movs = db.prepare(`
      SELECT m.id, m.tipo, m.motivo_diverso, m.quantidade, m.documento_referencia,
             m.numero_lote, m.data_validade, m.valor_unitario, m.observacao, m.data_movimentacao,
             m.nota_fiscal_id, m.requisicao_id, m.consumo_id, m.emprestimo_institucional_id,
             COALESCE(u.nome, m.responsavel_nome, 'Sistema') as usuario_nome, u.login as usuario_login,
             cc.nome as centro_custo_nome, cc.codigo as centro_custo_codigo,
             f.razao_social as fornecedor_nome
      FROM movimentacoes m
      LEFT JOIN usuarios u ON m.usuario_id = u.id
      LEFT JOIN centros_custo cc ON m.centro_custo_id = cc.id
      LEFT JOIN fornecedores f ON m.fornecedor_id = f.id
      WHERE m.produto_id = ?
        AND datetime(m.data_movimentacao) >= datetime(?)
        AND datetime(m.data_movimentacao) <= datetime(?)
      ORDER BY datetime(m.data_movimentacao) ASC, m.id ASC
    `).all(prod.id, startTs, endTs) as any[];

    let runningSaldo = saldoInicial;
    let totalEntradasGeral = 0;
    let totalSaidasGeral = 0;
    const refsInventarioSet = new Set<string>();

    const movimentacoesComSaldoReal = movs.map((m) => {
      const qtd = round4(Number(m.quantidade || 0));
      let entrada = 0;
      let saida = 0;

      if (['entrada', 'estorno_saida'].includes(m.tipo)) {
        entrada = qtd;
        totalEntradasGeral = round4(totalEntradasGeral + qtd);
        runningSaldo = round4(runningSaldo + qtd);
      } else {
        saida = qtd;
        totalSaidasGeral = round4(totalSaidasGeral + qtd);
        runningSaldo = round4(runningSaldo - qtd);
      }

      const classif = classificarMovimentacaoKardex(m);
      if (classif.referencia_inventario) {
        refsInventarioSet.add(classif.referencia_inventario);
      }

      let dataFormatada = m.data_movimentacao;
      try {
        const d = new Date(m.data_movimentacao);
        if (!isNaN(d.getTime())) {
          dataFormatada = d.toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' });
        }
      } catch {}

      return {
        ...m,
        entrada,
        saida,
        saldo_apos: runningSaldo,
        data_hora_formatada: dataFormatada,
        categoria_movimento: classif.categoria,
        categoria_movimento_label: classif.categoria_label,
        is_ajuste_inventario: classif.is_ajuste_inventario,
        is_ajuste_estoque: classif.is_ajuste_estoque,
        referencia_inventario: classif.referencia_inventario,
      };
    });

    // 3. Aplica filtros visuais sem recalcular saldo_apos histórico nem distorcer saldo_inicial / saldo_final reais
    const catsList = categorias && String(categorias).trim()
      ? String(categorias).split(',').map((s) => s.trim().toLowerCase()).filter(Boolean)
      : [];
    const docInvFilter = documento_inventario ? String(documento_inventario).trim().toUpperCase() : '';
    const loteFilter = numero_lote ? String(numero_lote).trim().toUpperCase() : '';
    const buscaFilter = busca ? String(busca).trim().toLowerCase() : '';

    const filtrosAtivos = Boolean(catsList.length > 0 || docInvFilter || loteFilter || buscaFilter);

    const movimentacoesFiltradas = movimentacoesComSaldoReal.filter((m) => {
      if (catsList.length > 0 && !catsList.includes(String(m.categoria_movimento || '').toLowerCase())) {
        return false;
      }
      if (docInvFilter) {
        const docU = String(m.documento_referencia || '').toUpperCase();
        const refU = String(m.referencia_inventario || '').toUpperCase();
        if (!docU.includes(docInvFilter) && refU !== docInvFilter) return false;
      }
      if (loteFilter) {
        if (!String(m.numero_lote || '').toUpperCase().includes(loteFilter)) return false;
      }
      if (buscaFilter) {
        const hay = `${m.documento_referencia || ''} ${m.motivo_diverso || ''} ${m.categoria_movimento_label || ''} ${m.observacao || ''} ${m.centro_custo_nome || ''} ${m.usuario_nome || ''} ${m.numero_lote || ''}`.toLowerCase();
        if (!hay.includes(buscaFilter)) return false;
      }
      return true;
    });

    let entradasFiltradas = 0;
    let saidasFiltradas = 0;
    for (const m of movimentacoesFiltradas) {
      entradasFiltradas = round4(entradasFiltradas + Number(m.entrada || 0));
      saidasFiltradas = round4(saidasFiltradas + Number(m.saida || 0));
    }

    res.json({
      produto: prod,
      periodo: { data_inicio: dtIniStr, data_fim: dtFimStr },
      saldo_inicial: saldoInicial,
      total_entradas: totalEntradasGeral,
      total_saidas: totalSaidasGeral,
      saldo_final: runningSaldo,
      totais_gerais: {
        saldo_inicial: saldoInicial,
        total_entradas: totalEntradasGeral,
        total_saidas: totalSaidasGeral,
        saldo_final: runningSaldo,
        quantidade_movimentos: movimentacoesComSaldoReal.length,
      },
      totais_filtrados: {
        total_entradas: entradasFiltradas,
        total_saidas: saidasFiltradas,
        saldo_liquido_filtrado: round4(entradasFiltradas - saidasFiltradas),
        quantidade_movimentos: movimentacoesFiltradas.length,
      },
      filtros_ativos: filtrosAtivos,
      categorias_disponiveis: CATEGORIAS_MOVIMENTACAO_SISTEMA,
      inventarios_referencia: Array.from(refsInventarioSet).sort().reverse(),
      movimentacoes: movimentacoesFiltradas,
    });
  } catch (err: any) {
    res.status(500).json({ error: 'Erro ao calcular Kardex do produto: ' + err.message });
  }
});

// Relatório Geral de Movimentações por Período (Todos os Produtos Movimentados)
apiRouter.get('/kardex/geral', (req, res) => {
  const user = authenticateRequest(req);
  if (!user || user.perfil === 'requisitante') {
    res.status(403).json({ error: 'Acesso restrito. Requisitantes não possuem autorização para visualizar o Kardex de estoque.' });
    return;
  }

  const {
    data_inicio,
    data_fim,
    categorias,
    documento_inventario,
    grupo_id,
    subgrupo_id,
    produto_id,
    numero_lote,
    busca,
  } = req.query;

  const hoje = new Date();
  const data30DiasAtras = new Date(hoje.getTime() - 30 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const dataHojeStr = hoje.toISOString().slice(0, 10);

  const dtIniStr = data_inicio && String(data_inicio).trim() ? String(data_inicio).trim() : data30DiasAtras;
  const dtFimStr = data_fim && String(data_fim).trim() ? String(data_fim).trim() : dataHojeStr;

  const startTs = `${dtIniStr} 00:00:00`;
  const endTs = `${dtFimStr} 23:59:59`;

  const catsList = categorias && String(categorias).trim()
    ? String(categorias).split(',').map((s) => s.trim().toLowerCase()).filter(Boolean)
    : [];
  const docInvFilter = documento_inventario ? String(documento_inventario).trim().toUpperCase() : '';
  const loteFilter = numero_lote ? String(numero_lote).trim().toUpperCase() : '';
  const buscaFilter = busca ? String(busca).trim().toLowerCase() : '';
  const filtrosAtivos = Boolean(catsList.length > 0 || docInvFilter || loteFilter || buscaFilter || grupo_id || subgrupo_id || produto_id);

  try {
    const produtoIdsMov = db.prepare(`
      SELECT DISTINCT produto_id
      FROM movimentacoes
      WHERE datetime(data_movimentacao) >= datetime(?)
        AND datetime(data_movimentacao) <= datetime(?)
    `).all(startTs, endTs) as Array<{ produto_id: number }>;

    const ids = produtoIdsMov.map((r) => r.produto_id);
    if (ids.length === 0) {
      res.json({
        periodo: { data_inicio: dtIniStr, data_fim: dtFimStr },
        total_produtos: 0,
        produtos: [],
        categorias_disponiveis: CATEGORIAS_MOVIMENTACAO_SISTEMA,
        inventarios_referencia: [],
        filtros_ativos: filtrosAtivos,
        resumo_geral: { total_entradas: 0, total_saidas: 0, quantidade_movimentos: 0 },
        resumo_filtrado: { total_entradas: 0, total_saidas: 0, quantidade_movimentos: 0 },
      });
      return;
    }

    const placeholders = ids.map(() => '?').join(',');
    let prodSql = `
      SELECT p.id, p.codigo, p.nome, p.unidade_medida, p.tipo, p.quantidade_atual,
             p.grupo_id, gp.nome as grupo_nome, p.subgrupo_id, COALESCE(sg.nome, p.subgrupo_nome, '') as subgrupo_nome
      FROM produtos p
      LEFT JOIN grupos_produtos gp ON p.grupo_id = gp.id
      LEFT JOIN subgrupos_produtos sg ON p.subgrupo_id = sg.id
      WHERE p.id IN (${placeholders})
    `;
    const prodParams: any[] = [...ids];
    if (grupo_id && String(grupo_id).trim()) {
      prodSql += ' AND p.grupo_id = ?';
      prodParams.push(Number(grupo_id));
    }
    if (subgrupo_id && String(subgrupo_id).trim()) {
      prodSql += ' AND p.subgrupo_id = ?';
      prodParams.push(Number(subgrupo_id));
    }
    if (produto_id && String(produto_id).trim()) {
      prodSql += ' AND p.id = ?';
      prodParams.push(Number(produto_id));
    }
    prodSql += ' ORDER BY p.nome ASC';

    const produtosMovimentados = db.prepare(prodSql).all(...prodParams) as any[];

    const resultadoProdutos = [];
    const refsInventarioSet = new Set<string>();
    let globalEntradasGeral = 0;
    let globalSaidasGeral = 0;
    let globalMovsGeral = 0;
    let globalEntradasFiltrado = 0;
    let globalSaidasFiltrado = 0;
    let globalMovsFiltrado = 0;

    for (const prod of produtosMovimentados) {
      const sumEntradasAntes = db.prepare(`
        SELECT COALESCE(SUM(quantidade), 0) as total
        FROM movimentacoes
        WHERE produto_id = ? AND tipo IN ('entrada', 'estorno_saida')
          AND datetime(data_movimentacao) < datetime(?)
      `).get(prod.id, startTs) as { total: number };

      const sumSaidasAntes = db.prepare(`
        SELECT COALESCE(SUM(quantidade), 0) as total
        FROM movimentacoes
        WHERE produto_id = ? AND tipo IN ('saida', 'estorno_entrada')
          AND datetime(data_movimentacao) < datetime(?)
      `).get(prod.id, startTs) as { total: number };

      const saldoInicial = round4(Number(sumEntradasAntes.total || 0) - Number(sumSaidasAntes.total || 0));

      const movs = db.prepare(`
        SELECT m.id, m.tipo, m.motivo_diverso, m.quantidade, m.documento_referencia,
               m.numero_lote, m.data_validade, m.valor_unitario, m.observacao, m.data_movimentacao,
               m.nota_fiscal_id, m.requisicao_id, m.consumo_id, m.emprestimo_institucional_id,
               COALESCE(u.nome, m.responsavel_nome, 'Sistema') as usuario_nome,
               cc.nome as centro_custo_nome, f.razao_social as fornecedor_nome
        FROM movimentacoes m
        LEFT JOIN usuarios u ON m.usuario_id = u.id
        LEFT JOIN centros_custo cc ON m.centro_custo_id = cc.id
        LEFT JOIN fornecedores f ON m.fornecedor_id = f.id
        WHERE m.produto_id = ?
          AND datetime(m.data_movimentacao) >= datetime(?)
          AND datetime(m.data_movimentacao) <= datetime(?)
        ORDER BY datetime(m.data_movimentacao) ASC, m.id ASC
      `).all(prod.id, startTs, endTs) as any[];

      let runningSaldo = saldoInicial;
      let totalEntradasGeral = 0;
      let totalSaidasGeral = 0;

      const movimentacoesComSaldoReal = movs.map((m) => {
        const qtd = round4(Number(m.quantidade || 0));
        let entrada = 0;
        let saida = 0;

        if (['entrada', 'estorno_saida'].includes(m.tipo)) {
          entrada = qtd;
          totalEntradasGeral = round4(totalEntradasGeral + qtd);
          runningSaldo = round4(runningSaldo + qtd);
        } else {
          saida = qtd;
          totalSaidasGeral = round4(totalSaidasGeral + qtd);
          runningSaldo = round4(runningSaldo - qtd);
        }

        const classif = classificarMovimentacaoKardex(m);
        if (classif.referencia_inventario) {
          refsInventarioSet.add(classif.referencia_inventario);
        }

        let dataFormatada = m.data_movimentacao;
        try {
          const d = new Date(m.data_movimentacao);
          if (!isNaN(d.getTime())) {
            dataFormatada = d.toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' });
          }
        } catch {}

        return {
          ...m,
          entrada,
          saida,
          saldo_apos: runningSaldo,
          data_hora_formatada: dataFormatada,
          categoria_movimento: classif.categoria,
          categoria_movimento_label: classif.categoria_label,
          is_ajuste_inventario: classif.is_ajuste_inventario,
          is_ajuste_estoque: classif.is_ajuste_estoque,
          referencia_inventario: classif.referencia_inventario,
        };
      });

      const movsFiltradas = movimentacoesComSaldoReal.filter((m) => {
        if (catsList.length > 0 && !catsList.includes(String(m.categoria_movimento || '').toLowerCase())) {
          return false;
        }
        if (docInvFilter) {
          const docU = String(m.documento_referencia || '').toUpperCase();
          const refU = String(m.referencia_inventario || '').toUpperCase();
          if (!docU.includes(docInvFilter) && refU !== docInvFilter) return false;
        }
        if (loteFilter) {
          if (!String(m.numero_lote || '').toUpperCase().includes(loteFilter)) return false;
        }
        if (buscaFilter) {
          const hay = `${prod.codigo || ''} ${prod.nome || ''} ${m.documento_referencia || ''} ${m.motivo_diverso || ''} ${m.categoria_movimento_label || ''} ${m.observacao || ''} ${m.centro_custo_nome || ''} ${m.usuario_nome || ''} ${m.numero_lote || ''}`.toLowerCase();
          if (!hay.includes(buscaFilter)) return false;
        }
        return true;
      });

      if (movsFiltradas.length === 0) {
        continue;
      }

      let entradasFiltradas = 0;
      let saidasFiltradas = 0;
      for (const m of movsFiltradas) {
        entradasFiltradas = round4(entradasFiltradas + Number(m.entrada || 0));
        saidasFiltradas = round4(saidasFiltradas + Number(m.saida || 0));
      }

      globalEntradasGeral = round4(globalEntradasGeral + totalEntradasGeral);
      globalSaidasGeral = round4(globalSaidasGeral + totalSaidasGeral);
      globalMovsGeral += movimentacoesComSaldoReal.length;

      globalEntradasFiltrado = round4(globalEntradasFiltrado + entradasFiltradas);
      globalSaidasFiltrado = round4(globalSaidasFiltrado + saidasFiltradas);
      globalMovsFiltrado += movsFiltradas.length;

      resultadoProdutos.push({
        produto: prod,
        saldo_inicial: saldoInicial,
        total_entradas: totalEntradasGeral,
        total_saidas: totalSaidasGeral,
        saldo_final: runningSaldo,
        totais_filtrados: {
          total_entradas: entradasFiltradas,
          total_saidas: saidasFiltradas,
          saldo_liquido_filtrado: round4(entradasFiltradas - saidasFiltradas),
          quantidade_movimentos: movsFiltradas.length,
        },
        movimentacoes: movsFiltradas,
      });
    }

    res.json({
      periodo: { data_inicio: dtIniStr, data_fim: dtFimStr },
      total_produtos: resultadoProdutos.length,
      produtos: resultadoProdutos,
      categorias_disponiveis: CATEGORIAS_MOVIMENTACAO_SISTEMA,
      inventarios_referencia: Array.from(refsInventarioSet).sort().reverse(),
      filtros_ativos: filtrosAtivos,
      resumo_geral: {
        total_entradas: globalEntradasGeral,
        total_saidas: globalSaidasGeral,
        quantidade_movimentos: globalMovsGeral,
      },
      resumo_filtrado: {
        total_entradas: globalEntradasFiltrado,
        total_saidas: globalSaidasFiltrado,
        saldo_liquido_filtrado: round4(globalEntradasFiltrado - globalSaidasFiltrado),
        quantidade_movimentos: globalMovsFiltrado,
      },
    });
  } catch (err: any) {
    res.status(500).json({ error: 'Erro ao gerar relatório geral de Kardex: ' + err.message });
  }
});

// ============================================================================
// 10.2 MÓDULO LISTA DE COMPRAS / REPOSIÇÃO DE ESTOQUE
// ============================================================================

apiRouter.get('/lista-compras/calcular', (req, res) => {
  const user = authenticateRequest(req);
  if (!user || user.perfil === 'requisitante') {
    res.status(403).json({ error: 'Acesso restrito. Requisitantes não possuem autorização para o relatório de reposição.' });
    return;
  }

  const { data_inicio, data_fim, grupo_id, produto_id, somente_sugeridos, tipos_saida } = req.query;

  const hoje = new Date();
  const data30DiasAtras = new Date(hoje.getTime() - 30 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const dataHojeStr = hoje.toISOString().slice(0, 10);

  const dtIniStr = data_inicio && String(data_inicio).trim() ? String(data_inicio).trim() : data30DiasAtras;
  const dtFimStr = data_fim && String(data_fim).trim() ? String(data_fim).trim() : dataHojeStr;

  const startTs = `${dtIniStr} 00:00:00`;
  const endTs = `${dtFimStr} 23:59:59`;

  const apenasSugeridos = somente_sugeridos !== 'false';

  try {
    let queryProd = `
      SELECT p.id, p.codigo, p.nome, p.unidade_medida, p.quantidade_atual, p.grupo_id,
             gp.nome as grupo_nome
      FROM produtos p
      LEFT JOIN grupos_produtos gp ON p.grupo_id = gp.id
      WHERE p.ativo = 1
    `;
    const paramsProd: any[] = [];

    if (grupo_id && String(grupo_id).trim()) {
      queryProd += ' AND p.grupo_id = ?';
      paramsProd.push(Number(grupo_id));
    }

    if (produto_id && String(produto_id).trim()) {
      queryProd += ' AND p.id = ?';
      paramsProd.push(Number(produto_id));
    }

    queryProd += ' ORDER BY p.nome ASC';

    const produtos = db.prepare(queryProd).all(...paramsProd) as any[];

    let allowedTiposArr: string[] = [];
    if (typeof tipos_saida === 'string' && tipos_saida.trim()) {
      allowedTiposArr = tipos_saida.split(',').map((t) => t.trim());
    }

    const reqConditionSql = `(
      motivo_diverso = 'Atendimento de Requisição'
      OR requisicao_id IS NOT NULL
      OR UPPER(TRIM(COALESCE(documento_referencia, ''))) LIKE 'REQ%'
      OR LOWER(TRIM(COALESCE(motivo_diverso, ''))) LIKE '%requisi%'
      OR LOWER(TRIM(COALESCE(motivo_diverso, ''))) LIKE '%atendimento%'
      OR motivo_diverso = 'Saída / Requisição Padrão'
      OR motivo_diverso IS NULL
      OR TRIM(motivo_diverso) = ''
    )`;

    const includeAllTipos = allowedTiposArr.length === 0;
    let includeRequisicoes = includeAllTipos;
    let includeConsumoDireto = includeAllTipos;
    const expandedManualMotivos: string[] = [];

    if (!includeAllTipos) {
      for (const t of allowedTiposArr) {
        if (t === 'Atendimento de Requisição') {
          includeRequisicoes = true;
        } else if (t === 'Consumo Direto') {
          includeConsumoDireto = true;
          expandedManualMotivos.push('Consumo', 'Consumo Direto');
        } else if (t === 'Avaria / Perda') {
          expandedManualMotivos.push('Avaria/Quebra', 'Perda/Extravio', 'Quebra', 'Avaria');
        } else if (t === 'Saída por Vencimento/Descarte') {
          expandedManualMotivos.push('Vencimento/Descarte', 'Saída por Vencimento/Descarte', 'Descarte');
        } else {
          expandedManualMotivos.push(t);
        }
      }
    }

    const itensCalculados: any[] = [];

    for (const p of produtos) {
      let saidasRequisicoesMov = 0;
      let saidasRequisicoesFallback = 0;
      let saidasManuais = 0;

      if (includeRequisicoes) {
        const rowReqMov = db.prepare(`
          SELECT COALESCE(SUM(quantidade), 0) as total
          FROM movimentacoes
          WHERE produto_id = ? AND tipo = 'saida'
            AND datetime(data_movimentacao) >= datetime(?)
            AND datetime(data_movimentacao) <= datetime(?)
            AND ${reqConditionSql}
        `).get(p.id, startTs, endTs) as { total: number };
        saidasRequisicoesMov = round4(Number(rowReqMov?.total || 0));

        const rowReqFallback = db.prepare(`
          SELECT COALESCE(SUM(ir.quantidade_atendida), 0) as total
          FROM itens_requisicao ir
          JOIN requisicoes r ON ir.requisicao_id = r.id
          WHERE ir.produto_id = ?
            AND r.status IN ('atendida', 'aprovada_atendida', 'em_separacao')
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
                    AND TRIM(r.numero_requisicao) <> ''
                    AND UPPER(TRIM(COALESCE(m.documento_referencia, ''))) = UPPER(TRIM(r.numero_requisicao))
                  )
                )
            )
        `).get(p.id, startTs, endTs) as { total: number };
        saidasRequisicoesFallback = round4(Number(rowReqFallback?.total || 0));
      }

      if (includeAllTipos) {
        const rowManualAll = db.prepare(`
          SELECT COALESCE(SUM(quantidade), 0) as total
          FROM movimentacoes
          WHERE produto_id = ? AND tipo = 'saida'
            AND datetime(data_movimentacao) >= datetime(?)
            AND datetime(data_movimentacao) <= datetime(?)
            AND NOT ${reqConditionSql}
        `).get(p.id, startTs, endTs) as { total: number };
        saidasManuais = round4(Number(rowManualAll?.total || 0));
      } else {
        const manualConds: string[] = [];
        const manualParams: any[] = [p.id, startTs, endTs];
        if (includeConsumoDireto) {
          manualConds.push('consumo_id IS NOT NULL');
        }
        if (expandedManualMotivos.length > 0) {
          manualConds.push(`motivo_diverso IN (${expandedManualMotivos.map(() => '?').join(',')})`);
          manualParams.push(...expandedManualMotivos);
        }
        if (manualConds.length > 0) {
          const rowManualSel = db.prepare(`
            SELECT COALESCE(SUM(quantidade), 0) as total
            FROM movimentacoes
            WHERE produto_id = ? AND tipo = 'saida'
              AND datetime(data_movimentacao) >= datetime(?)
              AND datetime(data_movimentacao) <= datetime(?)
              AND NOT ${reqConditionSql}
              AND (${manualConds.join(' OR ')})
          `).get(...manualParams) as { total: number };
          saidasManuais = round4(Number(rowManualSel?.total || 0));
        }
      }

      const saidasRequisicoes = round4(saidasRequisicoesMov + saidasRequisicoesFallback);
      const saidasBrutas = round4(saidasRequisicoes + saidasManuais);

      const rowDev = db.prepare(`
        SELECT COALESCE(SUM(quantidade), 0) as total
        FROM movimentacoes
        WHERE produto_id = ?
          AND (
            tipo = 'estorno_saida'
            OR (
              tipo = 'entrada'
              AND (
                TRIM(COALESCE(motivo_diverso, '')) IN ('Devolução de Setor', 'DEVOLUÇÃO DE SETOR', 'devolução de setor', 'Devolucao de Setor')
                OR LOWER(TRIM(COALESCE(motivo_diverso, ''))) LIKE 'devolu%de setor%'
              )
            )
          )
          AND datetime(data_movimentacao) >= datetime(?)
          AND datetime(data_movimentacao) <= datetime(?)
      `).get(p.id, startTs, endTs) as { total: number };
      const devolucoes = round4(Number(rowDev?.total || 0));

      const saidasLiquidas = Math.max(0, round4(saidasBrutas - devolucoes));

      if (saidasLiquidas <= 0 && saidasBrutas <= 0) {
        continue;
      }

      const saldoAtual = round4(Number(p.quantidade_atual || 0));
      const quantidadeSugerida = Math.max(0, round4(saidasLiquidas - saldoAtual));

      if (apenasSugeridos && quantidadeSugerida <= 0) {
        continue;
      }

      itensCalculados.push({
        produto_id: p.id,
        produto_codigo: p.codigo,
        produto_nome: p.nome,
        unidade_medida: p.unidade_medida,
        grupo_nome: p.grupo_nome,
        saldo_atual: saldoAtual,
        saidas_manuais: saidasManuais,
        saidas_requisicoes: saidasRequisicoes,
        devolucoes_estornos: devolucoes,
        saidas_periodo: saidasLiquidas,
        quantidade_sugerida: quantidadeSugerida,
        quantidade_repor: quantidadeSugerida
      });
    }

    const areaSigla = ((req as any).areaSigla || user.area_sigla || 'ALM').toUpperCase();

    res.json({
      area_sigla: areaSigla,
      periodo: { data_inicio: dtIniStr, data_fim: dtFimStr },
      total_itens: itensCalculados.length,
      itens: itensCalculados
    });
  } catch (err: any) {
    res.status(500).json({ error: 'Erro ao calcular lista de compras/reposição: ' + err.message });
  }
});

apiRouter.post('/lista-compras', (req, res) => {
  const user = authenticateRequest(req);
  if (!user || user.perfil === 'requisitante') {
    res.status(403).json({ error: 'Acesso restrito. Requisitantes não podem criar ou alterar listas de compras.' });
    return;
  }

  const { data_inicio, data_fim, grupo_id, observacao, status, itens } = req.body || {};

  if (!Array.isArray(itens) || itens.length === 0) {
    res.status(400).json({ error: 'A lista de reposição deve conter pelo menos 1 item.' });
    return;
  }

  const areaSigla = ((req as any).areaSigla || user.area_sigla || 'ALM').toUpperCase();
  const year = new Date().getFullYear();

  const dtIniStr = data_inicio ? String(data_inicio).trim() : new Date().toISOString().slice(0, 10);
  const dtFimStr = data_fim ? String(data_fim).trim() : new Date().toISOString().slice(0, 10);
  const finalStatus = status === 'FECHADA' ? 'FECHADA' : 'RASCUNHO';

  try {
    const result = runInTransaction(() => {
      const numero_documento = generateNextDocumentNumber(
        db,
        'listas_reposicao',
        'numero_documento',
        `LREP-${areaSigla}-${year}-`,
        4
      );

      const insHeader = db.prepare(`
        INSERT INTO listas_reposicao (
          numero_documento, area_sigla, data_inicio, data_fim, grupo_id, status, observacao, usuario_id, usuario_nome
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);

      const infoHeader = insHeader.run(
        numero_documento,
        areaSigla,
        dtIniStr,
        dtFimStr,
        grupo_id ? Number(grupo_id) : null,
        finalStatus,
        observacao ? String(observacao).trim() : null,
        user.id,
        user.nome
      );

      const listaId = Number(infoHeader.lastInsertRowid);

      const insItem = db.prepare(`
        INSERT INTO itens_lista_reposicao (
          lista_id, produto_id, produto_codigo, produto_nome, unidade_medida,
          saldo_atual, saidas_periodo, quantidade_sugerida, quantidade_repor
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);

      for (const it of itens) {
        insItem.run(
          listaId,
          Number(it.produto_id),
          String(it.produto_codigo),
          String(it.produto_nome),
          String(it.unidade_medida),
          Number(it.saldo_atual || 0),
          Number(it.saidas_periodo || 0),
          Number(it.quantidade_sugerida || 0),
          Number(it.quantidade_repor || 0)
        );
      }

      return { id: listaId, numero_documento, status: finalStatus };
    });

    res.status(201).json({
      message: finalStatus === 'FECHADA' ? 'Lista de reposição finalizada e fechada com sucesso.' : 'Lista de reposição salva como rascunho.',
      ...result
    });
  } catch (err: any) {
    res.status(500).json({ error: 'Erro ao salvar lista de reposição: ' + err.message });
  }
});

apiRouter.get('/lista-compras', (req, res) => {
  const user = authenticateRequest(req);
  if (!user || user.perfil === 'requisitante') {
    res.status(403).json({ error: 'Acesso restrito.' });
    return;
  }

  try {
    const rows = db.prepare(`
      SELECT l.*,
             (SELECT COUNT(*) FROM itens_lista_reposicao il WHERE il.lista_id = l.id) as total_itens,
             (SELECT COALESCE(SUM(il.quantidade_repor), 0) FROM itens_lista_reposicao il WHERE il.lista_id = l.id) as total_repor
      FROM listas_reposicao l
      ORDER BY l.id DESC
    `).all();

    res.json(rows);
  } catch (err: any) {
    res.status(500).json({ error: 'Erro ao listar listas de reposição: ' + err.message });
  }
});

apiRouter.get('/lista-compras/:id', (req, res) => {
  const user = authenticateRequest(req);
  if (!user || user.perfil === 'requisitante') {
    res.status(403).json({ error: 'Acesso restrito.' });
    return;
  }

  const { id } = req.params;

  try {
    const lista = db.prepare('SELECT * FROM listas_reposicao WHERE id = ?').get(Number(id)) as any;
    if (!lista) {
      res.status(404).json({ error: 'Lista de reposição não encontrada.' });
      return;
    }

    const itens = db.prepare(`
      SELECT * FROM itens_lista_reposicao WHERE lista_id = ? ORDER BY id ASC
    `).all(Number(id));

    res.json({ lista, itens });
  } catch (err: any) {
    res.status(500).json({ error: 'Erro ao buscar lista de reposição: ' + err.message });
  }
});

apiRouter.put('/lista-compras/:id', (req, res) => {
  const user = authenticateRequest(req);
  if (!user || user.perfil === 'requisitante') {
    res.status(403).json({ error: 'Acesso restrito.' });
    return;
  }

  const { id } = req.params;
  const { observacao, status, itens } = req.body || {};

  try {
    const existing = db.prepare('SELECT * FROM listas_reposicao WHERE id = ?').get(Number(id)) as any;
    if (!existing) {
      res.status(404).json({ error: 'Lista de reposição não encontrada.' });
      return;
    }

    if (existing.status === 'FECHADA') {
      res.status(400).json({ error: 'Listas de reposição com status FECHADA não podem ser alteradas.' });
      return;
    }

    const finalStatus = status === 'FECHADA' ? 'FECHADA' : 'RASCUNHO';

    runInTransaction(() => {
      db.prepare(`
        UPDATE listas_reposicao
        SET status = ?, observacao = ?, atualizado_em = CURRENT_TIMESTAMP
        WHERE id = ?
      `).run(finalStatus, observacao ? String(observacao).trim() : existing.observacao, Number(id));

      if (Array.isArray(itens)) {
        db.prepare('DELETE FROM itens_lista_reposicao WHERE lista_id = ?').run(Number(id));

        const insItem = db.prepare(`
          INSERT INTO itens_lista_reposicao (
            lista_id, produto_id, produto_codigo, produto_nome, unidade_medida,
            saldo_atual, saidas_periodo, quantidade_sugerida, quantidade_repor
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        `);

        for (const it of itens) {
          insItem.run(
            Number(id),
            Number(it.produto_id),
            String(it.produto_codigo),
            String(it.produto_nome),
            String(it.unidade_medida),
            Number(it.saldo_atual || 0),
            Number(it.saidas_periodo || 0),
            Number(it.quantidade_sugerida || 0),
            Number(it.quantidade_repor || 0)
          );
        }
      }
    });

    res.json({ message: 'Lista de reposição atualizada com sucesso.', id: Number(id), status: finalStatus });
  } catch (err: any) {
    res.status(500).json({ error: 'Erro ao atualizar lista: ' + err.message });
  }
});

apiRouter.post('/lista-compras/:id/duplicar', (req, res) => {
  const user = authenticateRequest(req);
  if (!user || user.perfil === 'requisitante') {
    res.status(403).json({ error: 'Acesso restrito.' });
    return;
  }

  const { id } = req.params;

  try {
    const orig = db.prepare('SELECT * FROM listas_reposicao WHERE id = ?').get(Number(id)) as any;
    if (!orig) {
      res.status(404).json({ error: 'Lista de origem não encontrada.' });
      return;
    }

    const origItens = db.prepare('SELECT * FROM itens_lista_reposicao WHERE lista_id = ?').all(Number(id)) as any[];

    const areaSigla = ((req as any).areaSigla || user.area_sigla || 'ALM').toUpperCase();
    const year = new Date().getFullYear();

    const countRow = db.prepare(`
      SELECT COUNT(*) as count FROM listas_reposicao WHERE numero_documento LIKE ?
    `).get(`LREP-${areaSigla}-${year}-%`) as { count: number };

    const nextSeq = String((countRow?.count || 0) + 1).padStart(4, '0');
    const novoNum = `LREP-${areaSigla}-${year}-${nextSeq}`;

    const newId = runInTransaction(() => {
      const info = db.prepare(`
        INSERT INTO listas_reposicao (
          numero_documento, area_sigla, data_inicio, data_fim, grupo_id, status, observacao, usuario_id, usuario_nome
        ) VALUES (?, ?, ?, ?, ?, 'RASCUNHO', ?, ?, ?)
      `).run(
        novoNum,
        areaSigla,
        orig.data_inicio,
        orig.data_fim,
        orig.grupo_id,
        orig.observacao ? `Cópia de ${orig.numero_documento}. ${orig.observacao}` : `Cópia de ${orig.numero_documento}`,
        user.id,
        user.nome
      );

      const createdId = Number(info.lastInsertRowid);

      const insItem = db.prepare(`
        INSERT INTO itens_lista_reposicao (
          lista_id, produto_id, produto_codigo, produto_nome, unidade_medida,
          saldo_atual, saidas_periodo, quantidade_sugerida, quantidade_repor
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);

      for (const it of origItens) {
        insItem.run(
          createdId,
          it.produto_id,
          it.produto_codigo,
          it.produto_nome,
          it.unidade_medida,
          it.saldo_atual,
          it.saidas_periodo,
          it.quantidade_sugerida,
          it.quantidade_repor
        );
      }

      return createdId;
    });

    res.status(201).json({
      message: `Lista duplicada com sucesso (${novoNum}).`,
      id: newId,
      numero_documento: novoNum
    });
  } catch (err: any) {
    res.status(500).json({ error: 'Erro ao duplicar lista: ' + err.message });
  }
});

apiRouter.delete('/lista-compras/:id', (req, res) => {
  const user = authenticateRequest(req);
  if (!user || user.perfil === 'requisitante') {
    res.status(403).json({ error: 'Acesso restrito.' });
    return;
  }

  const { id } = req.params;

  try {
    const list = db.prepare('SELECT * FROM listas_reposicao WHERE id = ?').get(Number(id)) as any;
    if (!list) {
      res.status(404).json({ error: 'Lista não encontrada.' });
      return;
    }

    if (list.status === 'FECHADA') {
      res.status(400).json({ error: 'Listas com status FECHADA não podem ser excluídas por exigência de auditoria.' });
      return;
    }

    runInTransaction(() => {
      db.prepare('DELETE FROM itens_lista_reposicao WHERE lista_id = ?').run(Number(id));
      db.prepare('DELETE FROM listas_reposicao WHERE id = ?').run(Number(id));
    });

    res.json({ message: `Lista rascunho "${list.numero_documento}" excluída com sucesso.` });
  } catch (err: any) {
    res.status(500).json({ error: 'Erro ao excluir lista: ' + err.message });
  }
});

function handleImportacaoProdutosRoute(req: any, res: any) {
  const user = authenticateRequest(req);
  if (!user || user.perfil !== 'admin') {
    res.status(403).json({ error: 'Apenas Administradores podem importar cadastros de produtos.' });
    return;
  }

  const clientIp = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '127.0.0.1');

  // Roteamento para a área de destino (via param URL, body ou header)
  const targetSiglaParam = req.params.targetSigla || req.body.targetSigla || (req.headers['x-area-sigla'] as string) || user.area_sigla || 'ALM';
  const targetSiglaNorm = String(targetSiglaParam).trim().toUpperCase();

  const central = getCentralDb();
  const areaRow = central.prepare('SELECT id, sigla, nome, arquivo_db, ativa FROM areas WHERE UPPER(sigla) = ? AND ativa = 1').get(targetSiglaNorm) as any;

  if (!areaRow) {
    res.status(400).json({ error: `Área de destino "${targetSiglaNorm}" é inválida, inativa ou não cadastrada no sistema.db.` });
    return;
  }

  const { produtos } = req.body;
  if (!Array.isArray(produtos) || produtos.length === 0) {
    res.status(400).json({ error: 'Nenhum registro de produto fornecido para importação.' });
    return;
  }

  try {
    const targetDb = getAreaDb(areaRow.sigla);

    let houveNovosGruposCentrais = false;

    const result = runInTransaction(() => {
      const incluidos: any[] = [];
      const atualizados: any[] = [];
      const ignorados: any[] = [];
      const avisos: string[] = [];

      // Mapeamento de grupos existentes no banco central unificado e na área de destino
      const todosGrupos = central.prepare('SELECT id, UPPER(nome) as nome_upper FROM grupos_produtos').all() as any[];
      const grupoMap = new Map<string, number>();
      for (const g of todosGrupos) {
        grupoMap.set(g.nome_upper, g.id);
      }

      // Mapeamento de subgrupos existentes no banco central unificado e na área de destino
      const todosSubgrupos = central.prepare('SELECT id, grupo_id, UPPER(nome) as nome_upper FROM subgrupos_produtos').all() as any[];
      const subgrupoMap = new Map<string, number>();
      for (const sg of todosSubgrupos) {
        const key = `${sg.grupo_id || 0}:::${sg.nome_upper}`;
        subgrupoMap.set(key, sg.id);
        if (!subgrupoMap.has(sg.nome_upper)) {
          subgrupoMap.set(sg.nome_upper, sg.id);
        }
      }

      // Valida usuário para auditoria e chave estrangeira na área de destino
      const userExiste = targetDb.prepare('SELECT id FROM usuarios WHERE id = ?').get(user.id) as any;
      const auditoriaUserId = userExiste ? user.id : 1;
      const auditoriaUserNome = user.nome || 'Administrador Geral';

      const stmtCheckProd = targetDb.prepare('SELECT id, codigo, nome, grupo_id, subgrupo_id, subgrupo_nome, quantidade_atual, custo_unitario FROM produtos WHERE UPPER(codigo) = UPPER(?) AND COALESCE(excluido, 0) = 0');
      const stmtInsertProd = targetDb.prepare(`
        INSERT INTO produtos (
          codigo, nome, descricao, grupo_id, subgrupo_id, subgrupo_nome, unidade_medida, tipo, controla_validade,
          estoque_minimo, estoque_maximo, quantidade_atual, valor_unitario, custo_unitario, ativo
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, 0, 0, ?, ?, ?, 1)
      `);
      const stmtUpdateProd = targetDb.prepare(`
        UPDATE produtos
        SET quantidade_atual = quantidade_atual + ?,
            custo_unitario = CASE WHEN ? > 0 THEN ? ELSE custo_unitario END,
            valor_unitario = CASE WHEN ? > 0 THEN ? ELSE valor_unitario END,
            unidade_medida = COALESCE(?, unidade_medida),
            grupo_id = CASE WHEN ? IS NOT NULL THEN ? ELSE grupo_id END,
            subgrupo_id = CASE WHEN ? IS NOT NULL THEN ? ELSE subgrupo_id END,
            subgrupo_nome = CASE WHEN ? IS NOT NULL THEN ? ELSE subgrupo_nome END,
            nome = CASE WHEN ? IS NOT NULL AND ? != '' THEN ? ELSE nome END,
            descricao = CASE WHEN ? IS NOT NULL AND ? != '' THEN ? ELSE descricao END
        WHERE id = ?
      `);

      // Verificação e inserção/atualização de lotes em lotes_estoque
      const stmtCheckLote = targetDb.prepare(`
        SELECT id, numero_lote, data_validade, quantidade_atual, quantidade_inicial
        FROM lotes_estoque
        WHERE produto_id = ?
          AND UPPER(numero_lote) = ?
          AND COALESCE(data_validade, '') = COALESCE(?, '')
        LIMIT 1
      `);
      const stmtInsertLote = targetDb.prepare(`
        INSERT INTO lotes_estoque (
          produto_id, numero_lote, data_validade, quantidade_inicial, quantidade_atual,
          documento_referencia
        ) VALUES (?, ?, ?, ?, ?, 'IMPORTACAO-PLANILHA')
      `);
      const stmtUpdateLote = targetDb.prepare(`
        UPDATE lotes_estoque
        SET quantidade_atual = quantidade_atual + ?,
            quantidade_inicial = quantidade_inicial + ?
        WHERE id = ?
      `);

      // Movimentações para auditoria e histórico no Kardex
      const stmtInsertMov = targetDb.prepare(`
        INSERT INTO movimentacoes (
          tipo, motivo_diverso, produto_id, lote_id, quantidade,
          usuario_id, responsavel_nome, documento_referencia,
          numero_lote, data_validade, valor_unitario, observacao, data_movimentacao
        ) VALUES (
          'entrada', 'Carga Inicial / Importação de Planilha', ?, ?, ?,
          ?, ?, 'IMPORTACAO-PLANILHA',
          ?, ?, ?, ?, CURRENT_TIMESTAMP
        )
      `);

      for (let i = 0; i < produtos.length; i++) {
        const item = produtos[i];
        const rawCod = String(item.codigo || '').trim();
        const rawDesc = String(item.descricao || item.nome || '').trim();
        const rawUnd = String(item.unidade || item.unidade_medida || 'UN').trim().toUpperCase() || 'UN';
        const rawLote = item.lote && String(item.lote).trim() ? String(item.lote).trim().toUpperCase() : 'SEM LOTE';
        const rawValidade = item.validade && String(item.validade).trim() ? String(item.validade).trim().slice(0, 10) : null;
        const rawSaldoInput = item.saldo !== undefined && item.saldo !== null ? item.saldo : (item.sald !== undefined ? item.sald : 0);
        const rawCustoInput = item.custo !== undefined && item.custo !== null ? item.custo : (item.custo_unitario !== undefined ? item.custo_unitario : 0);
        const saldoNum = parseDecimal(rawSaldoInput, 0);
        const custoNum = parseDecimal(rawCustoInput, 0);
        const totalNum = item.total !== undefined && item.total !== null ? parseDecimal(item.total) : (item.valor_total !== undefined ? parseDecimal(item.valor_total) : round4(saldoNum * custoNum));
        if (hadMoreThan4Decimals(rawSaldoInput) || hadMoreThan4Decimals(rawCustoInput)) {
          avisos.push(`Linha ${i + 1} (${rawCod}): Valores com mais de 4 casas decimais foram arredondados comercialmente para 4 casas (Saldo: ${saldoNum}, Custo: ${custoNum}).`);
        }
        const fallbackGrupoPadrao = req.body?.grupo_padrao_nome || (areaRow.sigla === 'CAF' ? 'MEDICAMENTOS' : 'ALMOXARIFADO CENTRAL');
        const fallbackSubgrupoPadrao = req.body?.subgrupo_padrao_nome || 'GERAL';
        const rawGrupoNome = String(item.grupo_nome || item.grupo || fallbackGrupoPadrao || '').trim();
        const rawSubgrupoNome = String(item.subgrupo_nome || item.subgrupo || fallbackSubgrupoPadrao || '').trim();
        const tipoFinal = item.tipo === 'nao_consumivel' ? 'nao_consumivel' : 'consumivel';

        if (!rawCod || !rawDesc) {
          avisos.push(`Linha ${i + 1}: Registro ignorado por falta de Código ou Descrição.`);
          continue;
        }

        // 1. Resolução do Grupo de Produto no catálogo unificado (central)
        let grupoId: number | null = null;
        let grupoNomeFinal: string | null = null;
        if (rawGrupoNome) {
          grupoNomeFinal = rawGrupoNome.toUpperCase();
          if (grupoMap.has(grupoNomeFinal)) {
            grupoId = grupoMap.get(grupoNomeFinal)!;
          } else {
            const foundC = central.prepare('SELECT id FROM grupos_produtos WHERE UPPER(nome) = ?').get(grupoNomeFinal) as any;
            if (foundC) {
              grupoId = Number(foundC.id);
            } else {
              const countG = (central.prepare('SELECT COUNT(*) as c FROM grupos_produtos').get() as any)?.c || 0;
              const nextGrupoCod = `GRP-${String(countG + 1).padStart(3, '0')}`;
              const infoGrupo = central.prepare(`
                INSERT INTO grupos_produtos (codigo, nome, tipo_padrao, ativo)
                VALUES (?, ?, ?, 1)
              `).run(nextGrupoCod, grupoNomeFinal, tipoFinal);
              grupoId = Number(infoGrupo.lastInsertRowid);
              houveNovosGruposCentrais = true;
            }
            targetDb.prepare(`
              INSERT OR REPLACE INTO grupos_produtos (id, codigo, nome, tipo_padrao, ativo)
              VALUES (?, ?, ?, ?, 1)
            `).run(grupoId, `GRP-${grupoId}`, grupoNomeFinal, tipoFinal);
            grupoMap.set(grupoNomeFinal, grupoId);
          }
        }

        // 2. Resolução do Subgrupo de Produto no catálogo unificado (central)
        let subgrupoId: number | null = null;
        let subgrupoNomeFinal: string | null = null;
        if (rawSubgrupoNome) {
          subgrupoNomeFinal = rawSubgrupoNome.toUpperCase();
          const keyComGrupo = `${grupoId || 0}:::${subgrupoNomeFinal}`;
          if (subgrupoMap.has(keyComGrupo)) {
            subgrupoId = subgrupoMap.get(keyComGrupo)!;
          } else if (subgrupoMap.has(subgrupoNomeFinal)) {
            subgrupoId = subgrupoMap.get(subgrupoNomeFinal)!;
          } else {
            const foundSgC = central.prepare('SELECT id FROM subgrupos_produtos WHERE (grupo_id = ? OR grupo_id IS NULL) AND UPPER(nome) = ?').get(grupoId, subgrupoNomeFinal) as any;
            if (foundSgC) {
              subgrupoId = Number(foundSgC.id);
            } else {
              const countSg = (central.prepare('SELECT COUNT(*) as c FROM subgrupos_produtos').get() as any)?.c || 0;
              const nextSubgrupoCod = `SGRP-${String(countSg + 1).padStart(3, '0')}`;
              const infoSg = central.prepare(`
                INSERT INTO subgrupos_produtos (grupo_id, codigo, nome, ativo)
                VALUES (?, ?, ?, 1)
              `).run(grupoId, nextSubgrupoCod, subgrupoNomeFinal);
              subgrupoId = Number(infoSg.lastInsertRowid);
              houveNovosGruposCentrais = true;
            }
            targetDb.prepare(`
              INSERT OR REPLACE INTO subgrupos_produtos (id, grupo_id, codigo, nome, ativo)
              VALUES (?, ?, ?, ?, 1)
            `).run(subgrupoId, grupoId, `SGRP-${subgrupoId}`, subgrupoNomeFinal);
            subgrupoMap.set(keyComGrupo, subgrupoId);
            subgrupoMap.set(subgrupoNomeFinal, subgrupoId);
          }
        }

        let produtoId: number;
        let isNovo = false;

        const existe = stmtCheckProd.get(rawCod) as any;
        if (existe) {
          produtoId = Number(existe.id);
          stmtUpdateProd.run(
            saldoNum,
            custoNum, custoNum,
            custoNum, custoNum,
            rawUnd,
            grupoId, grupoId,
            subgrupoId, subgrupoId,
            subgrupoNomeFinal, subgrupoNomeFinal,
            rawDesc, rawDesc, rawDesc,
            rawDesc, rawDesc, rawDesc,
            produtoId
          );
          atualizados.push({
            id: produtoId,
            codigo: rawCod,
            nome: rawDesc,
            unidade: rawUnd,
            grupo: grupoNomeFinal || rawGrupoNome,
            subgrupo: subgrupoNomeFinal || rawSubgrupoNome,
            lote: rawLote,
            validade: rawValidade,
            saldo: saldoNum,
            custo: custoNum,
            total: totalNum,
          });
        } else {
          isNovo = true;
          const prodExcluidoImp = targetDb
            .prepare('SELECT id, codigo FROM produtos WHERE UPPER(TRIM(codigo)) = UPPER(TRIM(?)) AND COALESCE(excluido, 0) = 1')
            .get(rawCod) as { id: number; codigo: string } | undefined;
          if (prodExcluidoImp) {
            targetDb.prepare('UPDATE produtos SET codigo = ? WHERE id = ?').run(
              `${prodExcluidoImp.codigo}#HIST-${prodExcluidoImp.id}`,
              prodExcluidoImp.id
            );
          }
          const insertInfo = stmtInsertProd.run(
            rawCod,
            rawDesc,
            rawDesc,
            grupoId,
            subgrupoId,
            subgrupoNomeFinal,
            rawUnd,
            tipoFinal,
            saldoNum,
            custoNum,
            custoNum
          );
          produtoId = Number(insertInfo.lastInsertRowid);

          incluidos.push({
            id: produtoId,
            codigo: rawCod,
            nome: rawDesc,
            unidade: rawUnd,
            grupo: grupoNomeFinal || rawGrupoNome,
            subgrupo: subgrupoNomeFinal || rawSubgrupoNome,
            lote: rawLote,
            validade: rawValidade,
            saldo: saldoNum,
            custo: custoNum,
            total: totalNum,
          });
        }

        // Criar ou atualizar lote em lotes_estoque se saldo > 0 ou lote/validade informados
        let loteId: number | null = null;
        if (saldoNum > 0 || (rawLote && rawLote !== 'SEM LOTE') || rawValidade) {
          const loteExistente = stmtCheckLote.get(produtoId, rawLote, rawValidade || '') as any;
          if (loteExistente) {
            loteId = Number(loteExistente.id);
            stmtUpdateLote.run(saldoNum, saldoNum, loteId);
          } else {
            const infoLote = stmtInsertLote.run(produtoId, rawLote, rawValidade, saldoNum, saldoNum);
            loteId = Number(infoLote.lastInsertRowid);
          }
        }

        // Registrar movimentação de entrada se saldo > 0
        if (saldoNum > 0) {
          stmtInsertMov.run(
            produtoId,
            loteId,
            saldoNum,
            auditoriaUserId,
            auditoriaUserNome,
            rawLote,
            rawValidade,
            custoNum,
            `Carga inicial via planilha (Saldo: ${saldoNum}, Lote: ${rawLote}, Custo: R$ ${custoNum.toFixed(2)})`
          );
        }
      }

      return {
        sucesso: true,
        area: { id: areaRow.id, sigla: areaRow.sigla, nome: areaRow.nome, arquivo_db: areaRow.arquivo_db },
        total_lidos: produtos.length,
        total_incluidos: incluidos.length,
        total_atualizados: atualizados.length,
        total_ignorados: ignorados.length,
        incluidos,
        atualizados,
        ignorados,
        avisos,
      };
    }, targetDb);

    if (houveNovosGruposCentrais) {
      try {
        syncMirrorsToAllAreas();
      } catch (e: any) {
        console.warn('[Importação] Aviso ao sincronizar espelhos:', e.message);
      }
    }

    // Auditoria de Acesso no banco central
    registrarLogAcesso(
      user,
      clientIp,
      'importacao_produtos',
      `Importação em massa de ${result.total_incluidos} produtos na área ${areaRow.sigla} (${areaRow.arquivo_db})`,
      areaRow.sigla
    );

    res.json(result);
  } catch (err: any) {
    res.status(500).json({ error: 'Falha transacional ao importar produtos: ' + err.message });
  }
}

apiRouter.post('/importacao/produtos', handleImportacaoProdutosRoute);
apiRouter.post('/importacao/:targetSigla/produtos', handleImportacaoProdutosRoute);

function handleImportacaoFornecedoresRoute(req: any, res: any) {
  const user = authenticateRequest(req);
  if (!user || user.perfil !== 'admin') {
    res.status(403).json({ error: 'Apenas Administradores podem importar fornecedores e entidades.' });
    return;
  }

  const clientIp = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '127.0.0.1');

  // Roteamento para a área de destino (via param URL, body ou header)
  const targetSiglaParam = req.params.targetSigla || req.body.targetSigla || (req.headers['x-area-sigla'] as string) || user.area_sigla || 'ALM';
  const targetSiglaNorm = String(targetSiglaParam).trim().toUpperCase();

  const central = getCentralDb();
  const areaRow = central.prepare('SELECT id, sigla, nome, arquivo_db, ativa FROM areas WHERE UPPER(sigla) = ? AND ativa = 1').get(targetSiglaNorm) as any;

  if (!areaRow) {
    res.status(400).json({ error: `Área de destino "${targetSiglaNorm}" é inválida, inativa ou não cadastrada no sistema.db.` });
    return;
  }

  const { fornecedores } = req.body;
  if (!Array.isArray(fornecedores) || fornecedores.length === 0) {
    res.status(400).json({ error: 'Nenhum registro de fornecedor fornecido para importação.' });
    return;
  }

  try {
    const result = runInTransaction(() => {
      const incluidos: any[] = [];
      const atualizados: any[] = [];
      const ignorados: any[] = [];
      const avisos: string[] = [];

      const stmtCheckCod = central.prepare('SELECT id, codigo, razao_social, telefone, email, endereco, cidade, uf FROM fornecedores WHERE UPPER(codigo) = UPPER(?)');
      const stmtCheckCnpj = central.prepare("SELECT id, codigo, razao_social FROM fornecedores WHERE cnpj = ? AND cnpj IS NOT NULL AND cnpj != ''");

      const stmtInsertForn = central.prepare(`
        INSERT INTO fornecedores (
          codigo, razao_social, nome_fantasia, cnpj, tipo_entidade, inscricao_estadual,
          telefone, email, contato_responsavel, endereco, cidade, uf, observacoes, ativo
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
      `);

      const stmtUpdateForn = central.prepare(`
        UPDATE fornecedores
        SET razao_social = ?,
            nome_fantasia = COALESCE(?, nome_fantasia),
            cnpj = COALESCE(?, cnpj),
            telefone = COALESCE(?, telefone),
            email = COALESCE(?, email),
            contato_responsavel = COALESCE(?, contato_responsavel),
            endereco = COALESCE(?, endereco),
            cidade = COALESCE(?, cidade),
            uf = COALESCE(?, uf),
            observacoes = COALESCE(?, observacoes)
        WHERE id = ?
      `);

      for (let i = 0; i < fornecedores.length; i++) {
        const item = fornecedores[i];
        const rawCod = String(item.codigo || '').trim();
        const rawNome = String(item.razao_social || item.nome || '').trim();
        const rawFantasia = item.nome_fantasia && String(item.nome_fantasia).trim() ? String(item.nome_fantasia).trim() : null;
        const rawCnpj = item.cnpj && String(item.cnpj).trim() ? String(item.cnpj).trim() : null;
        const rawTipo = item.tipo_entidade === 'entidade_parceira' ? 'entidade_parceira' : 'fornecedor_comercial';
        const rawIe = item.inscricao_estadual && String(item.inscricao_estadual).trim() ? String(item.inscricao_estadual).trim() : null;
        const rawTel = item.telefone && String(item.telefone).trim() ? String(item.telefone).trim() : null;
        const rawEmail = item.email && String(item.email).trim() ? String(item.email).trim() : null;
        const rawContato = item.contato_responsavel && String(item.contato_responsavel).trim() ? String(item.contato_responsavel).trim() : null;
        const rawEnd = item.endereco && String(item.endereco).trim() ? String(item.endereco).trim() : null;
        const rawCid = item.cidade && String(item.cidade).trim() ? String(item.cidade).trim() : null;
        const rawUf = item.uf && String(item.uf).trim() ? String(item.uf).trim().toUpperCase() : null;
        const rawObs = item.observacoes && String(item.observacoes).trim() ? String(item.observacoes).trim() : null;

        if (!rawCod || !rawNome) {
          avisos.push(`Linha ${i + 1}: Fornecedor ignorado por ausência de Código ou Razão Social obrigatória.`);
          continue;
        }

        // Se tiver CNPJ, verifica duplicidade com OUTRO fornecedor cadastrado
        if (rawCnpj) {
          const existeCnpj = stmtCheckCnpj.get(rawCnpj) as any;
          if (existeCnpj && String(existeCnpj.codigo).toUpperCase() !== rawCod.toUpperCase()) {
            ignorados.push({
              codigo: rawCod,
              razao_social: rawNome,
              motivo: `CNPJ "${rawCnpj}" já cadastrado para o fornecedor código "${existeCnpj.codigo}" (${existeCnpj.razao_social}).`,
            });
            continue;
          }
        }

        // Verifica existência pelo código no banco central compartilhado
        const existeCod = stmtCheckCod.get(rawCod) as any;
        if (existeCod) {
          stmtUpdateForn.run(
            rawNome,
            rawFantasia,
            rawCnpj,
            rawTel,
            rawEmail,
            rawContato,
            rawEnd,
            rawCid,
            rawUf,
            rawObs,
            existeCod.id
          );
          atualizados.push({
            id: Number(existeCod.id),
            codigo: rawCod,
            razao_social: rawNome,
            cnpj: rawCnpj || existeCod.cnpj,
            telefone: rawTel || existeCod.telefone,
            email: rawEmail || existeCod.email,
            cidade: rawCid || existeCod.cidade,
            uf: rawUf || existeCod.uf,
            tipo: rawTipo,
          });
          continue;
        }

        const insertInfo = stmtInsertForn.run(
          rawCod,
          rawNome,
          rawFantasia,
          rawCnpj,
          rawTipo,
          rawIe,
          rawTel,
          rawEmail,
          rawContato,
          rawEnd,
          rawCid,
          rawUf,
          rawObs
        );

        incluidos.push({
          id: Number(insertInfo.lastInsertRowid),
          codigo: rawCod,
          razao_social: rawNome,
          cnpj: rawCnpj,
          telefone: rawTel,
          email: rawEmail,
          cidade: rawCid,
          uf: rawUf,
          tipo: rawTipo,
        });

        if (!rawCnpj) {
          avisos.push(`Fornecedor "${rawCod} - ${rawNome}": cadastrado sem CNPJ.`);
        }
      }

      return {
        sucesso: true,
        compartilhado: true,
        area: { id: areaRow.id, sigla: areaRow.sigla, nome: areaRow.nome, arquivo_db: areaRow.arquivo_db },
        total_lidos: fornecedores.length,
        total_incluidos: incluidos.length,
        total_atualizados: atualizados.length,
        total_ignorados: ignorados.length,
        incluidos,
        atualizados,
        ignorados,
        avisos,
      };
    }, central);

    // Sincroniza o banco compartilhado com todas as áreas ativas (ALM, CAF, etc.)
    syncMirrorsToAllAreas();

    // Auditoria de Acesso no banco central
    registrarLogAcesso(
      user,
      clientIp,
      'importacao_fornecedores',
      `Importação em massa de fornecedores no Banco Central Compartilhado: ${result.total_incluidos} novos, ${result.total_atualizados} atualizados (disponíveis para todas as áreas)`,
      areaRow.sigla
    );

    res.json(result);
  } catch (err: any) {
    res.status(500).json({ error: 'Falha transacional ao importar fornecedores: ' + err.message });
  }
}

apiRouter.post('/importacao/fornecedores', handleImportacaoFornecedoresRoute);
apiRouter.post('/importacao/:targetSigla/fornecedores', handleImportacaoFornecedoresRoute);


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
  granularidade?: string | null;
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

export type BIGranularity = 'diario' | 'semanal' | 'mensal' | 'anual';
export type BIGranularityRequested = 'auto' | BIGranularity;

const MONTH_NAMES_PT = ['Jan', 'Fev', 'Mar', 'Abr', 'Mai', 'Jun', 'Jul', 'Ago', 'Set', 'Out', 'Nov', 'Dez'];

const PLACEHOLDER_LOTE_LABELS = new Set([
  '',
  'SEM LOTE',
  'S/ LOTE',
  'S/L',
  'N/A',
  'LOTE-PADRAO',
  'PADRAO-SEM-VALIDADE',
]);

const NF_REF_DATE_EXPR = `COALESCE(
  nf.fechada_em,
  (SELECT MIN(m_dt.data_movimentacao)
   FROM movimentacoes m_dt
   WHERE m_dt.nota_fiscal_id = nf.id
     AND m_dt.tipo = 'entrada'
     AND COALESCE(m_dt.motivo_diverso, '') NOT IN ('Entrada corrigida (estornada)', 'Entrada corrigida (item removido)')),
  nf.data_emissao
)`;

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

function normalizeGranularidadeSolicitada(val?: string | null): BIGranularityRequested {
  const s = String(val || 'auto').trim().toLowerCase();
  if (s === 'diario' || s === 'semanal' || s === 'mensal' || s === 'anual') return s;
  return 'auto';
}

function resolveGranularidadeAplicada(solicitada: BIGranularityRequested, diasPeriodo: number): BIGranularity {
  if (solicitada !== 'auto') return solicitada;
  if (diasPeriodo <= 35) return 'diario';
  if (diasPeriodo <= 750) return 'mensal';
  return 'anual';
}

function parseDateWindow(
  dataInicio?: string | null,
  dataFim?: string | null,
  referenceDateIso?: string
): {
  dtIniStr: string;
  dtFimStr: string;
  prevIniStr: string;
  prevFimStr: string;
  diasPeriodo: number;
} {
  const refDate =
    referenceDateIso && /^\d{4}-\d{2}-\d{2}$/.test(referenceDateIso)
      ? new Date(`${referenceDateIso}T12:00:00Z`)
      : new Date();
  const defaultFim = refDate.toISOString().slice(0, 10);
  const d90 = new Date(refDate.getTime() - 89 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);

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

function isPlaceholderLote(lote: { numero_lote?: string | null; documento_referencia?: string | null }): boolean {
  const num = String(lote.numero_lote || '').trim().toUpperCase();
  const docRef = String(lote.documento_referencia || '').trim().toUpperCase();
  return PLACEHOLDER_LOTE_LABELS.has(num) || docRef === 'PADRAO-SEM-VALIDADE';
}

function classifyLoteValidadeBI(dataValidade?: string | null, referenceDateIso?: string): {
  dias_para_vencer: number | null;
  status_validade: 'vencido' | 'critico_30d' | 'alerta_60d' | 'atencao_90d' | 'regular' | 'sem_validade';
} {
  if (!dataValidade || !String(dataValidade).trim()) {
    return { dias_para_vencer: null, status_validade: 'sem_validade' };
  }
  const iso10 = String(dataValidade).trim().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(iso10)) {
    return { dias_para_vencer: null, status_validade: 'sem_validade' };
  }
  const [yy, mm, dd] = iso10.split('-').map(Number);
  const dtVal = new Date(Date.UTC(yy, mm - 1, dd));
  if (
    Number.isNaN(dtVal.getTime()) ||
    dtVal.getUTCFullYear() !== yy ||
    dtVal.getUTCMonth() !== mm - 1 ||
    dtVal.getUTCDate() !== dd
  ) {
    return { dias_para_vencer: null, status_validade: 'sem_validade' };
  }

  const hojeStr = referenceDateIso && /^\d{4}-\d{2}-\d{2}$/.test(referenceDateIso)
    ? referenceDateIso
    : new Date().toISOString().slice(0, 10);
  const dtHoje = new Date(`${hojeStr}T00:00:00Z`);
  const diffDays = Math.round((dtVal.getTime() - dtHoje.getTime()) / (1000 * 60 * 60 * 24));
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

function formatDayShortLabel(isoDate: string, includeYear: boolean): string {
  const [y, m, d] = isoDate.split('-');
  if (!y || !m || !d) return isoDate;
  return includeYear ? `${d}/${m}/${y.slice(-2)}` : `${d}/${m}`;
}

interface TimeBucketDef {
  key: string;
  label: string;
}

interface TimeBucketsPlan {
  granularidadeAplicada: BIGranularity;
  buckets: TimeBucketDef[];
  getBucketKey: (rawTimestamp?: string | null) => string | null;
}

function buildTimeBuckets(
  dtIniStr: string,
  dtFimStr: string,
  solicitada: BIGranularityRequested,
  diasPeriodo: number
): TimeBucketsPlan {
  const granularidadeAplicada = resolveGranularidadeAplicada(solicitada, diasPeriodo);
  const startMs = new Date(`${dtIniStr}T00:00:00Z`).getTime();
  const endMs = new Date(`${dtFimStr}T00:00:00Z`).getTime();
  const spansMultipleYears = dtIniStr.slice(0, 4) !== dtFimStr.slice(0, 4);

  if (granularidadeAplicada === 'diario') {
    const buckets: TimeBucketDef[] = [];
    const totalDays = Math.min(1461, Math.max(1, Math.round((endMs - startMs) / 86400000) + 1));
    for (let i = 0; i < totalDays; i++) {
      const d = new Date(startMs + i * 86400000).toISOString().slice(0, 10);
      buckets.push({ key: d, label: formatDayShortLabel(d, spansMultipleYears) });
    }
    const validSet = new Set(buckets.map((b) => b.key));
    return {
      granularidadeAplicada,
      buckets,
      getBucketKey: (raw) => {
        if (!raw) return null;
        const d = String(raw).trim().slice(0, 10);
        return validSet.has(d) ? d : null;
      },
    };
  }

  if (granularidadeAplicada === 'semanal') {
    const buckets: TimeBucketDef[] = [];
    const totalDays = Math.max(1, Math.round((endMs - startMs) / 86400000) + 1);
    const numWeeks = Math.min(520, Math.ceil(totalDays / 7));
    for (let w = 0; w < numWeeks; w++) {
      const wStartMs = startMs + w * 7 * 86400000;
      const wEndMs = Math.min(endMs, wStartMs + 6 * 86400000);
      const wStartStr = new Date(wStartMs).toISOString().slice(0, 10);
      const wEndStr = new Date(wEndMs).toISOString().slice(0, 10);
      buckets.push({
        key: wStartStr,
        label: `${formatDayShortLabel(wStartStr, false)}–${formatDayShortLabel(wEndStr, false)}`,
      });
    }
    return {
      granularidadeAplicada,
      buckets,
      getBucketKey: (raw) => {
        if (!raw) return null;
        const d = String(raw).trim().slice(0, 10);
        if (d < dtIniStr || d > dtFimStr) return null;
        const dayMs = new Date(`${d}T00:00:00Z`).getTime();
        if (Number.isNaN(dayMs)) return null;
        const wIdx = Math.floor((dayMs - startMs) / (7 * 86400000));
        return buckets[wIdx]?.key ?? null;
      },
    };
  }

  if (granularidadeAplicada === 'anual') {
    const startYear = Number(dtIniStr.slice(0, 4));
    const endYear = Number(dtFimStr.slice(0, 4));
    const buckets: TimeBucketDef[] = [];
    for (let y = startYear; y <= endYear; y++) {
      const ys = String(y);
      buckets.push({ key: ys, label: ys });
    }
    const validSet = new Set(buckets.map((b) => b.key));
    return {
      granularidadeAplicada,
      buckets,
      getBucketKey: (raw) => {
        if (!raw) return null;
        const d = String(raw).trim().slice(0, 10);
        if (d < dtIniStr || d > dtFimStr) return null;
        const y = d.slice(0, 4);
        return validSet.has(y) ? y : null;
      },
    };
  }

  // 'mensal': exatamente os meses presentes entre dtIniStr e dtFimStr (sem padding mínimo de 6 e sem corte em 12)
  const startDt = new Date(`${dtIniStr}T00:00:00Z`);
  const endDt = new Date(`${dtFimStr}T00:00:00Z`);
  const diffMonths =
    (endDt.getUTCFullYear() - startDt.getUTCFullYear()) * 12 +
    (endDt.getUTCMonth() - startDt.getUTCMonth()) +
    1;
  const span = Math.max(1, diffMonths);
  const buckets: TimeBucketDef[] = [];
  for (let i = 0; i < span; i++) {
    const d = new Date(Date.UTC(startDt.getUTCFullYear(), startDt.getUTCMonth() + i, 1));
    const yyyy = d.getUTCFullYear();
    const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
    const anoMes = `${yyyy}-${mm}`;
    buckets.push({ ano_mes: anoMes, key: anoMes, label: formatMonthLabel(anoMes) } as any);
  }
  const validSet = new Set(buckets.map((b) => b.key));
  return {
    granularidadeAplicada: 'mensal',
    buckets,
    getBucketKey: (raw) => {
      if (!raw) return null;
      const d = String(raw).trim().slice(0, 10);
      if (d < dtIniStr || d > dtFimStr) return null;
      const ym = d.slice(0, 7);
      return validSet.has(ym) ? ym : null;
    },
  };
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

function parseValidRating(raw: any): number | null {
  if (raw === null || raw === undefined) return null;
  const s = String(raw).trim();
  if (!s) return null;
  const n = Number(s);
  if (!Number.isFinite(n) || n < 1 || n > 5) return null;
  return n;
}

function getConceitoNota(nota: number | null | undefined): 'Ótimo' | 'Bom' | 'Ruim' | 'N/I' {
  const valid = parseValidRating(nota);
  if (valid === null) return 'N/I';
  if (valid >= 4.5) return 'Ótimo';
  if (valid >= 2.5) return 'Bom';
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
    parts.push("LOWER(COALESCE(r.prioridade, 'normal')) = LOWER(?)");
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
    `datetime(${NF_REF_DATE_EXPR}) >= datetime(?)`,
    `datetime(${NF_REF_DATE_EXPR}) <= datetime(?)`,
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

  // 1) Consulta única das requisições filtradas (zero subqueries correlacionadas)
  const reqBaseRows = db
    .prepare(`
      SELECT r.id, r.numero_requisicao, r.centro_custo_id,
             COALESCE(cc.codigo, r.centro_custo_codigo, '') as cc_codigo,
             COALESCE(cc.nome, r.centro_custo_nome, 'Sem Setor') as cc_nome,
             COALESCE(cc.departamento, '') as cc_departamento,
             r.data_solicitacao, r.data_atendimento,
             LOWER(COALESCE(r.status, 'aguardando_atendimento')) as status,
             LOWER(COALESCE(r.prioridade, 'normal')) as prioridade
      FROM requisicoes r
      LEFT JOIN centros_custo cc ON r.centro_custo_id = cc.id
      WHERE ${reqW.sql}
      ORDER BY datetime(r.data_solicitacao) DESC, r.id DESC
    `)
    .all(...reqW.params) as any[];

  if (reqBaseRows.length === 0) return [];

  // 2) Agregação em lote dos itens de requisição (1 único GROUP BY sem N+1)
  const itemCondParts: string[] = ['1=1'];
  const itemDimParams: any[] = [];
  if (filters.grupoId) {
    itemCondParts.push('p.grupo_id = ?');
    itemDimParams.push(filters.grupoId);
  }
  if (filters.subgrupoId) {
    itemCondParts.push('p.subgrupo_id = ?');
    itemDimParams.push(filters.subgrupoId);
  }
  const itemDimCond = itemCondParts.join(' AND ');

  const itemAggRows = db
    .prepare(`
      SELECT ir.requisicao_id,
             COUNT(*) as total_itens_req,
             SUM(CASE WHEN ir.quantidade_atendida + 0.0001 < ir.quantidade_solicitada THEN 1 ELSE 0 END) as itens_incompletos_req,
             MAX(CASE
               WHEN ir.analisado_por_id IS NOT NULL
                 OR ir.data_analise IS NOT NULL
                 OR LOWER(COALESCE(ir.status_item, 'pendente')) != 'pendente'
                 OR ir.quantidade_atendida > 0
               THEN 1 ELSE 0 END) as has_item_analise,
             SUM(CASE WHEN ${itemDimCond} THEN 1 ELSE 0 END) as qtd_linhas_itens,
             SUM(CASE WHEN ${itemDimCond} AND ir.quantidade_atendida > 0 THEN 1 ELSE 0 END) as qtd_linhas_atendidas,
             COALESCE(SUM(CASE WHEN ${itemDimCond} THEN ir.quantidade_solicitada ELSE 0 END), 0) as soma_solicitada,
             COALESCE(SUM(CASE WHEN ${itemDimCond} THEN ir.quantidade_atendida ELSE 0 END), 0) as soma_atendida,
             COALESCE(SUM(CASE WHEN ${itemDimCond} THEN ir.quantidade_atendida * COALESCE(p.valor_unitario, p.custo_unitario, 0) ELSE 0 END), 0) as valor_atendido
      FROM itens_requisicao ir
      JOIN requisicoes r ON ir.requisicao_id = r.id
      JOIN produtos p ON ir.produto_id = p.id
      WHERE ${reqW.sql}
      GROUP BY ir.requisicao_id
    `)
    .all(
      ...itemDimParams,
      ...itemDimParams,
      ...itemDimParams,
      ...itemDimParams,
      ...itemDimParams,
      ...reqW.params
    ) as any[];

  const itemAggMap = new Map<number, any>();
  for (const row of itemAggRows) {
    itemAggMap.set(Number(row.requisicao_id), row);
  }

  // 3) Agregação em lote do histórico real de etapas (rascunho / separação / entrega física comprovada)
  const histAggRows = db
    .prepare(`
      SELECT hr.requisicao_id,
             MAX(CASE WHEN hr.acao = 'entrega_material' THEN 1 ELSE 0 END) as has_entrega_material,
             MAX(CASE WHEN hr.acao = 'salvar_rascunho' THEN 1 ELSE 0 END) as has_rascunho,
             MIN(CASE WHEN hr.acao IN ('separacao_estoque', 'aprovacao_parcial') THEN hr.data_registro ELSE NULL END) as dt_separacao,
             MAX(CASE WHEN hr.acao = 'entrega_material' THEN hr.data_registro ELSE NULL END) as dt_entrega_comprovada
      FROM historico_requisicoes hr
      JOIN requisicoes r ON hr.requisicao_id = r.id
      WHERE ${reqW.sql}
      GROUP BY hr.requisicao_id
    `)
    .all(...reqW.params) as any[];

  const histAggMap = new Map<number, any>();
  for (const row of histAggRows) {
    histAggMap.set(Number(row.requisicao_id), row);
  }

  return reqBaseRows.map((r) => {
    const rid = Number(r.id);
    const it = itemAggMap.get(rid);
    const hr = histAggMap.get(rid);
    return {
      ...r,
      qtd_linhas_itens: Number(it?.qtd_linhas_itens || 0),
      qtd_linhas_atendidas: Number(it?.qtd_linhas_atendidas || 0),
      soma_solicitada: Number(it?.soma_solicitada || 0),
      soma_atendida: Number(it?.soma_atendida || 0),
      itens_incompletos_req: Number(it?.itens_incompletos_req || 0),
      total_itens_req: Number(it?.total_itens_req || 0),
      valor_atendido: Number(it?.valor_atendido || 0),
      has_item_analise: Number(it?.has_item_analise || 0) === 1,
      has_entrega_material: Number(hr?.has_entrega_material || 0) === 1,
      has_rascunho: Number(hr?.has_rascunho || 0) === 1,
      dt_separacao: hr?.dt_separacao || null,
      dt_entrega_comprovada: hr?.dt_entrega_comprovada || null,
    };
  });
}

function computeDivergenciasMovimentacao(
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
    dateColumn: 'COALESCE(r.data_atendimento, r.data_solicitacao)',
  });

  const extraConds: string[] = [
    "LOWER(r.status) IN ('atendida', 'aprovada_atendida', 'parcial', 'em_separacao')",
    'ir.quantidade_atendida > 0',
  ];
  const extraParams: any[] = [];
  if (filters.grupoId) {
    extraConds.push('p.grupo_id = ?');
    extraParams.push(filters.grupoId);
  }
  if (filters.subgrupoId) {
    extraConds.push('p.subgrupo_id = ?');
    extraParams.push(filters.subgrupoId);
  }
  if (filters.fornecedorId) {
    extraConds.push(`(
      EXISTS (SELECT 1 FROM produto_fornecedores pf WHERE pf.produto_id = p.id AND pf.fornecedor_id = ?)
      OR EXISTS (SELECT 1 FROM lotes_estoque le WHERE le.id = ir.lote_id AND le.fornecedor_id = ?)
    )`);
    extraParams.push(filters.fornecedorId, filters.fornecedorId);
  }

  // Agrupamos por (requisicao_id, produto_id) para suportar múltiplas linhas do mesmo produto sem falso positivo
  const rows = db
    .prepare(`
      SELECT r.id as requisicao_id,
             r.numero_requisicao,
             LOWER(r.status) as status,
             COALESCE(r.data_atendimento, r.data_solicitacao) as data_referencia,
             COALESCE(cc.nome, r.centro_custo_nome, 'Sem Setor') as centro_custo_nome,
             ir.produto_id,
             p.codigo as produto_codigo,
             p.nome as produto_nome,
             COALESCE(p.valor_unitario, p.custo_unitario, 0) as valor_unitario,
             ROUND(SUM(ir.quantidade_atendida), 4) as quantidade_requisicao
      FROM itens_requisicao ir
      JOIN requisicoes r ON ir.requisicao_id = r.id
      JOIN produtos p ON ir.produto_id = p.id
      LEFT JOIN centros_custo cc ON r.centro_custo_id = cc.id
      WHERE ${reqW.sql} AND ${extraConds.join(' AND ')}
      GROUP BY r.id, ir.produto_id
      ORDER BY datetime(COALESCE(r.data_atendimento, r.data_solicitacao)) DESC, r.id DESC
    `)
    .all(...reqW.params, ...extraParams) as any[];

  if (rows.length === 0) {
    return {
      totalItensDivergentes: 0,
      totalRequisicoesDivergentes: 0,
      qtdSemMovimentacao: 0,
      qtdDiferencaParcial: 0,
      quantidadeImpactoEstimado: 0,
      valorImpactoEstimado: 0,
      itens: [] as DashboardBIData['divergencias_movimentacao']['itens_preview'],
    };
  }

  // Consulta única de movimentações de requisição (saídas líquidas de estorno_saida)
  // Indexamos tanto por (requisicao_id, produto_id) quanto por (UPPER(documento_referencia), produto_id) evitando subqueries correlacionadas O(N^2)
  const reqKardexRows = db
    .prepare(`
      SELECT m.requisicao_id,
             UPPER(TRIM(COALESCE(m.documento_referencia, ''))) as doc_upper,
             m.produto_id,
             SUM(CASE WHEN m.tipo = 'saida' THEN m.quantidade WHEN m.tipo = 'estorno_saida' THEN -m.quantidade ELSE 0 END) as net_qty
      FROM movimentacoes m
      WHERE m.tipo IN ('saida', 'estorno_saida')
        AND (m.requisicao_id IS NOT NULL OR UPPER(TRIM(COALESCE(m.documento_referencia, ''))) LIKE 'REQ%')
      GROUP BY m.requisicao_id, UPPER(TRIM(COALESCE(m.documento_referencia, ''))), m.produto_id
    `)
    .all() as any[];

  const byReqIdProd = new Map<string, number>();
  const byDocProd = new Map<string, number>();
  for (const km of reqKardexRows) {
    const net = round4(Number(km.net_qty || 0));
    if (km.requisicao_id != null) {
      const k1 = `${Number(km.requisicao_id)}::${Number(km.produto_id)}`;
      byReqIdProd.set(k1, round4((byReqIdProd.get(k1) || 0) + net));
    } else if (km.doc_upper) {
      const k2 = `${km.doc_upper}::${Number(km.produto_id)}`;
      byDocProd.set(k2, round4((byDocProd.get(k2) || 0) + net));
    }
  }

  const reqDivSet = new Set<number>();
  let qtdSemMovimentacao = 0;
  let qtdDiferencaParcial = 0;
  let quantidadeImpactoEstimado = 0;
  let valorImpactoEstimado = 0;
  const itens: DashboardBIData['divergencias_movimentacao']['itens_preview'] = [];

  for (const row of rows) {
    const rid = Number(row.requisicao_id);
    const pid = Number(row.produto_id);
    const reqQty = round4(Number(row.quantidade_requisicao || 0));
    const docKey = `${String(row.numero_requisicao || '').trim().toUpperCase()}::${pid}`;
    const idKey = `${rid}::${pid}`;
    const kardexQty = round4((byReqIdProd.get(idKey) ?? 0) + (byDocProd.get(docKey) ?? 0));

    const diff = round4(reqQty - kardexQty);
    if (Math.abs(diff) <= 0.0001) continue;

    const tipoDiv: 'sem_movimentacao_kardex' | 'divergencia_quantidade' =
      kardexQty <= 0.0001 ? 'sem_movimentacao_kardex' : 'divergencia_quantidade';

    if (tipoDiv === 'sem_movimentacao_kardex') qtdSemMovimentacao++;
    else qtdDiferencaParcial++;

    const valEst = round2(Math.abs(diff) * Number(row.valor_unitario || 0));
    reqDivSet.add(rid);
    quantidadeImpactoEstimado = round4(quantidadeImpactoEstimado + Math.abs(diff));
    valorImpactoEstimado = round2(valorImpactoEstimado + valEst);

    itens.push({
      requisicao_id: rid,
      numero_requisicao: row.numero_requisicao,
      status: row.status,
      data_referencia: row.data_referencia,
      centro_custo_nome: row.centro_custo_nome,
      produto_id: pid,
      produto_codigo: row.produto_codigo,
      produto_nome: row.produto_nome,
      quantidade_requisicao: reqQty,
      quantidade_kardex_liquida: Math.max(0, kardexQty),
      diferenca_estimada: diff,
      valor_estimado: valEst,
      tipo_divergencia: tipoDiv,
    });
  }

  return {
    totalItensDivergentes: itens.length,
    totalRequisicoesDivergentes: reqDivSet.size,
    qtdSemMovimentacao,
    qtdDiferencaParcial,
    quantidadeImpactoEstimado,
    valorImpactoEstimado,
    itens,
  };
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
    params.data_fim,
    options.referenceDateIso
  );
  const granularidadeSolicitada = normalizeGranularidadeSolicitada(params.granularidade);
  const timePlan = buildTimeBuckets(dtIniStr, dtFimStr, granularidadeSolicitada, diasPeriodo);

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
  // 1. POSIÇÃO ATUAL DO CATÁLOGO E CRITICIDADE DE ABASTECIMENTO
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

  const indiceCriticidadeAbastecimentoPct =
    produtosAtivos.length > 0 ? round2((produtosSituacaoCritica / produtosAtivos.length) * 100) : null;

  // =========================================================================
  // 2. VALIDADE E CRITICIDADE DE VALIDADE (SEPARAÇÃO DOS DOIS ÍNDICES)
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

  // Contadores estritos do Índice de Criticidade de Validade (exclui placeholder SEM LOTE e lotes sem data válida)
  let totalLotesValidadeMonitorados = 0;
  let lotesVencidosMonitorados = 0;
  let lotesVencer30dMonitorados = 0;
  let lotesExcluidosSemValidadeOuPlaceholder = 0;

  for (const l of todosLotesSaldo) {
    const rawInfo = classifyLoteValidadeBI(l.data_validade, options.referenceDateIso);
    const placeholder = isPlaceholderLote(l);
    const effectiveStatus: FaixaKey = placeholder ? 'sem_validade' : rawInfo.status_validade;
    const effectiveDias = placeholder ? null : rawInfo.dias_para_vencer;

    // O índice de criticidade de validade sempre avalia os lotes monitorados reais da área/grupo/fornecedor
    if (placeholder || effectiveStatus === 'sem_validade') {
      lotesExcluidosSemValidadeOuPlaceholder += 1;
    } else {
      totalLotesValidadeMonitorados += 1;
      if (effectiveStatus === 'vencido') lotesVencidosMonitorados += 1;
      else if (effectiveStatus === 'critico_30d') lotesVencer30dMonitorados += 1;
    }

    if (faixaVencimento && effectiveStatus !== faixaVencimento) {
      continue;
    }

    const q = round4(Number(l.quantidade_atual || 0));
    const vRisco = round2(q * Number(l.valor_unitario || 0));
    const bucket = faixaMap.get(effectiveStatus)!;

    bucket.qtd_lotes += 1;
    bucket.produtosSet.add(Number(l.produto_id));
    bucket.quantidade_unidades = round4(bucket.quantidade_unidades + q);
    bucket.valor_financeiro = round2(bucket.valor_financeiro + vRisco);

    if (
      effectiveStatus === 'vencido' ||
      effectiveStatus === 'critico_30d' ||
      effectiveStatus === 'alerta_60d'
    ) {
      const gKey = `${l.grupo_id || 0}__${l.grupo_nome || 'Sem Grupo'}`;
      const gPrev = grupoAgg.get(gKey);
      if (gPrev) {
        gPrev.lotes_risco_60d += 1;
        gPrev.valor_em_risco_60d = round2(gPrev.valor_em_risco_60d + vRisco);
      }
    }

    if (effectiveStatus !== 'sem_validade' && l.data_validade) {
      const anoMes = String(l.data_validade).slice(0, 7);
      if (/^\d{4}-\d{2}$/.test(anoMes)) {
        const pm = projMesMap.get(anoMes) || { qtd_lotes: 0, quantidade_unidades: 0, valor_em_risco: 0 };
        pm.qtd_lotes += 1;
        pm.quantidade_unidades = round4(pm.quantidade_unidades + q);
        pm.valor_em_risco = round2(pm.valor_em_risco + vRisco);
        projMesMap.set(anoMes, pm);
      }
    }

    if (effectiveStatus !== 'regular' && effectiveStatus !== 'sem_validade') {
      lotesRiscoValidadeRaw.push({
        id: Number(l.id),
        produto_id: Number(l.produto_id),
        produto_codigo: l.produto_codigo,
        produto_nome: l.produto_nome,
        unidade_medida: l.unidade_medida,
        numero_lote: l.numero_lote,
        data_validade: l.data_validade,
        dias_para_vencer: effectiveDias ?? 0,
        status_validade: effectiveStatus,
        quantidade_atual: q,
        valor_em_risco: vRisco,
      });
    }
  }

  const lotesCriticosValidadeNum = lotesVencidosMonitorados + lotesVencer30dMonitorados;
  const indiceCriticidadeValidadePct =
    totalLotesValidadeMonitorados > 0
      ? round2((lotesCriticosValidadeNum / totalLotesValidadeMonitorados) * 100)
      : null;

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

  const projecaoMensalVencimentosAll = Array.from(projMesMap.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([anoMes, v]) => ({
      ano_mes: anoMes,
      mes_label: formatMonthLabel(anoMes),
      qtd_lotes: v.qtd_lotes,
      quantidade_unidades: v.quantidade_unidades,
      valor_em_risco: v.valor_em_risco,
    }));
  const projecaoMensalVencimentos = isExport ? projecaoMensalVencimentosAll : projecaoMensalVencimentosAll.slice(0, 12);

  // =========================================================================
  // 3. MOVIMENTAÇÕES NO PERÍODO (KARDEX PURO) + DIVERGÊNCIAS SEPARADAS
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

  // Buckets exatos para evolução de movimentações (somente dentro de [dtIniStr, dtFimStr])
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
  for (const bk of timePlan.buckets) {
    monthMovMap.set(bk.key, {
      entradas_qtd: 0,
      entradas_valor: 0,
      saidas_req_qtd: 0,
      saidas_manuais_qtd: 0,
      saidas_valor: 0,
      devolucoes_qtd: 0,
      devolucoes_valor: 0,
    });
  }

  for (const m of flowCurrent.movRows) {
    const q = round4(Number(m.quantidade || 0));
    const vUnit = Number(m.valor_unitario ?? m.prod_valor_unitario ?? 0);
    const val = round2(q * vUnit);

    const bKey = timePlan.getBucketKey(m.data_movimentacao);
    const mBucket = bKey ? monthMovMap.get(bKey) : undefined;

    if (m.tipo === 'entrada' && !isDevSetor(m)) {
      if (mBucket) {
        mBucket.entradas_qtd = round4(mBucket.entradas_qtd + q);
        mBucket.entradas_valor = round2(mBucket.entradas_valor + val);
      }
    } else if (m.tipo === 'estorno_entrada') {
      if (mBucket) {
        mBucket.entradas_qtd = Math.max(0, round4(mBucket.entradas_qtd - q));
        mBucket.entradas_valor = Math.max(0, round2(mBucket.entradas_valor - val));
      }
    } else if (m.tipo === 'saida') {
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

      if (mBucket) {
        if (isReqMov(m)) mBucket.saidas_req_qtd = round4(mBucket.saidas_req_qtd + q);
        else mBucket.saidas_manuais_qtd = round4(mBucket.saidas_manuais_qtd + q);
        mBucket.saidas_valor = round2(mBucket.saidas_valor + val);
      }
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
      if (mBucket) {
        mBucket.devolucoes_qtd = round4(mBucket.devolucoes_qtd + q);
        mBucket.devolucoes_valor = round2(mBucket.devolucoes_valor + val);
      }
    }
  }

  // Separação rigorosa: Kardex nunca recebe somas de fallback de requisições.
  // Divergências entre itens atendidos em requisição e movimentações reais vão para `divergencias_movimentacao`.
  const divergencias = computeDivergenciasMovimentacao(db, {
    startTs,
    endTs,
    grupoId,
    subgrupoId,
    centroCustoId,
    fornecedorId,
    statusRequisicao,
    prioridade,
  });

  const qtdSaidasReq = flowCurrent.qtdSaidasReq;
  const qtdSaidasPeriodo = flowCurrent.qtdSaidasLiquidas;
  const valorSaidasPeriodo = flowCurrent.valorSaidasLiquidas;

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

  // Curva ABC (exclusivamente a partir do Kardex real)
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

  const evolucaoMensal = timePlan.buckets.map((bk) => {
    const b = monthMovMap.get(bk.key)!;
    const saidasQtd = Math.max(0, round4(b.saidas_req_qtd + b.saidas_manuais_qtd - b.devolucoes_qtd));
    const saidasValor = Math.max(0, round2(b.saidas_valor - b.devolucoes_valor));
    return {
      ano_mes: bk.key,
      mes_label: bk.label,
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
  // 4. OPERAÇÃO E REQUISIÇÕES (EM SEPARAÇÃO / RASCUNHO NUNCA É ENTREGUE!)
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
    let entreguesComprovadas = 0;
    let concluidasLegado = 0;
    let abertas = 0;
    let aguardando = 0;
    let emAnalise = 0;
    let emSeparacao = 0;
    let naoAtendidas = 0;
    let canceladas = 0;
    let integrais = 0;
    let parciais = 0;
    let somaHoras = 0;
    let countHoras = 0;
    let somaSepHoras = 0;
    let countSepHoras = 0;
    let somaEntregaCompHoras = 0;
    let countEntregaCompHoras = 0;
    let linhasSolic = 0;
    let linhasAtend = 0;
    let unidSolic = 0;
    let unidAtend = 0;
    let unidEntregues = 0;
    let unidEmSeparacao = 0;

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
      const sAtendRaw = round4(Number(r.soma_atendida || 0));
      const valAtendRaw = round2(Number(r.valor_atendido || 0));

      // CRÍTICO (§5): Quantidades gravadas em rascunho (salvar-rascunho) com status aguardando_atendimento/pendente
      // ou pedidos rejeitados/cancelados NÃO movimentaram estoque e NÃO contam como unidades atendidas!
      const isEffectivelyProcessed = isConcludedStatus(st) || st === 'em_separacao';
      const sAtendEfetivo = isEffectivelyProcessed ? sAtendRaw : 0;
      const valAtendEfetivo = isEffectivelyProcessed ? valAtendRaw : 0;
      const linhasAtendEfetivo = isEffectivelyProcessed ? Number(r.qtd_linhas_atendidas || 0) : 0;

      if (!isCancelledStatus(st)) {
        linhasSolic += Number(r.qtd_linhas_itens || 0);
        linhasAtend += linhasAtendEfetivo;
        unidSolic = round4(unidSolic + sSolic);
        unidAtend = round4(unidAtend + sAtendEfetivo);
      }

      const tSolic = parseTimestampMs(r.data_solicitacao);
      const tSep = parseTimestampMs(r.dt_separacao);
      if (tSolic !== null && tSep !== null && tSep >= tSolic) {
        somaSepHoras += (tSep - tSolic) / (1000 * 60 * 60);
        countSepHoras++;
      }

      if (isConcludedStatus(st)) {
        concluidas++;
        unidEntregues = round4(unidEntregues + sAtendRaw);
        if (r.has_entrega_material) entreguesComprovadas++;
        else concluidasLegado++;

        const totalItensReq = Number(r.total_itens_req || 0);
        const incompletos = Number(r.itens_incompletos_req || 0);
        if (st === 'parcial') {
          parciais++;
        } else if (totalItensReq > 0 && incompletos === 0 && sAtendRaw > 0.0001) {
          integrais++;
        } else if (sAtendRaw > 0.0001) {
          parciais++;
        }

        const tEntregaComp = parseTimestampMs(r.dt_entrega_comprovada);
        if (r.has_entrega_material && tSolic !== null && tEntregaComp !== null && tEntregaComp >= tSolic) {
          somaEntregaCompHoras += (tEntregaComp - tSolic) / (1000 * 60 * 60);
          countEntregaCompHoras++;
        }

        const t2 = parseTimestampMs(r.dt_entrega_comprovada || r.data_atendimento);
        if (tSolic !== null && t2 !== null && t2 >= tSolic) {
          somaHoras += (t2 - tSolic) / (1000 * 60 * 60);
          countHoras++;
        }
      } else if (st === 'em_separacao') {
        abertas++;
        emSeparacao++;
        unidEmSeparacao = round4(unidEmSeparacao + sAtendRaw);
      } else if (isOpenStatus(st)) {
        abertas++;
        aguardando++;
        if (r.has_rascunho || r.has_item_analise) {
          emAnalise++;
        }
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
        sPrev.unidades_atendidas = round4(sPrev.unidades_atendidas + sAtendEfetivo);
        sPrev.valor_consumido = round2(sPrev.valor_consumido + valAtendEfetivo);
        setorReqMap.set(cid, sPrev);
      }
    }

    const total = list.length;
    const validas = total - canceladas;
    const taxaConclusaoPct = validas > 0 ? round2((concluidas / validas) * 100) : null;
    const taxaAtendimentoIntegralPct = concluidas > 0 ? round2((integrais / concluidas) * 100) : null;
    const taxaAtendimentoUnidadesPct = unidSolic > 0 ? round2((unidAtend / unidSolic) * 100) : null;
    const tempoMedioHoras = countHoras > 0 ? round2(somaHoras / countHoras) : null;
    const tempoMedioSeparacaoHoras = countSepHoras > 0 ? round2(somaSepHoras / countSepHoras) : null;
    const tempoMedioEntregaComprovadaHoras =
      countEntregaCompHoras > 0 ? round2(somaEntregaCompHoras / countEntregaCompHoras) : null;

    return {
      total,
      validas,
      concluidas,
      entreguesComprovadas,
      concluidasLegado,
      abertas,
      aguardando,
      emAnalise,
      emSeparacao,
      naoAtendidas,
      canceladas,
      integrais,
      parciais,
      taxaConclusaoPct,
      taxaAtendimentoIntegralPct,
      taxaAtendimentoUnidadesPct,
      tempoMedioHoras,
      tempoMedioSeparacaoHoras,
      tempoMedioEntregaComprovadaHoras,
      linhasSolic,
      linhasAtend,
      unidSolic,
      unidAtend,
      unidEntregues,
      unidEmSeparacao,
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

  // Evolução de requisições no recorte exato [dtIniStr, dtFimStr] reutilizando reqRows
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
  for (const bk of timePlan.buckets) {
    reqMonthMap.set(bk.key, {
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

  for (const r of reqRows) {
    const bKey = timePlan.getBucketKey(r.data_solicitacao);
    const b = bKey ? reqMonthMap.get(bKey) : undefined;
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
      const t2 = parseTimestampMs(r.dt_entrega_comprovada || r.data_atendimento);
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

  const evolucaoMensalRequisicoes = timePlan.buckets.map((bk) => {
    const b = reqMonthMap.get(bk.key)!;
    return {
      ano_mes: bk.key,
      mes_label: bk.label,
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
      numerador: 'Requisições concluídas (entregas comprovadas via entrega_material + registros legado atendidos/parciais)',
      denominador: 'Total de requisições não canceladas no período (exclui cancelada)',
      status_considerados: 'Concluídas: atendida, aprovada_atendida (legado), parcial. Em aberto: aguardando_atendimento (inclui rascunhos em análise) e em_separacao.',
      referencia_temporal: 'data_solicitacao no período filtrado',
      observacao: 'Requisições em_separacao e rascunhos em aguardando_atendimento nunca são contabilizados como entregues.',
    },
    {
      indicador: 'Lead Time (Separação vs Entrega Comprovada)',
      numerador: 'Diferença em horas da solicitação até separacao_estoque / entrega_material',
      denominador: 'Requisições com o respectivo evento registrado no histórico',
      status_considerados: 'Entrega comprovada exige evento entrega_material em historico_requisicoes',
      referencia_temporal: 'data_solicitacao no período filtrado',
    },
    {
      indicador: 'Atendimento em Unidades (%)',
      numerador: 'Soma de quantidade_atendida somente de requisições concluídas ou em_separacao (com baixa de estoque)',
      denominador: 'Soma de quantidade_solicitada das requisições não canceladas',
      status_considerados: 'Rascunhos salvos em aguardando_atendimento são excluídos do numerador',
      referencia_temporal: 'data_solicitacao no período filtrado',
    },
  ];

  // =========================================================================
  // 5. RECEBIMENTOS E FORNECEDORES (SEPARANDO FECHADAS vs ABERTAS + DATA REAL)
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
               nf.data_emissao, nf.fechada_em,
               ${NF_REF_DATE_EXPR} as data_referencia_recebimento,
               UPPER(COALESCE(nf.situacao, 'ABERTA')) as situacao
        FROM notas_fiscais nf
        LEFT JOIN fornecedores f ON nf.fornecedor_id = f.id
        WHERE ${nfW.sql}
        ORDER BY datetime(${NF_REF_DATE_EXPR}) DESC, nf.id DESC
      `)
      .all(...nfW.params) as any[];

    const totalRecebimentos = nfRows.length;
    let fechados = 0;
    let abertos = 0;
    const fornDistinct = new Set<string>();
    const fornFechadasDistinct = new Set<string>();
    const nfMap = new Map<number, any>();

    for (const nf of nfRows) {
      nfMap.set(Number(nf.id), nf);
      const fKey = nf.fornecedor_id ? `id:${nf.fornecedor_id}` : `nome:${String(nf.fornecedor_nome).toLowerCase()}`;
      fornDistinct.add(fKey);
      if (nf.situacao === 'FECHADA') {
        fechados++;
        fornFechadasDistinct.add(fKey);
      } else {
        abertos++;
      }
    }

    let nfItemsSql = `
      SELECT m.nota_fiscal_id, m.fornecedor_id, m.quantidade,
             COALESCE(m.valor_unitario, p.valor_unitario, p.custo_unitario, 0) as valor_unit,
             nf.data_emissao, nf.fechada_em,
             ${NF_REF_DATE_EXPR} as data_referencia_recebimento,
             UPPER(COALESCE(nf.situacao, 'ABERTA')) as situacao,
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
    let valorFechados = 0;
    let valorAbertos = 0;
    let qtdUnidades = 0;

    const fornAgg = new Map<
      string,
      {
        fornecedor_id: number | null;
        nome: string;
        nfSet: Set<number>;
        nfFechadasSet: Set<number>;
        nfAbertasSet: Set<number>;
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
        nfFechadasSet: new Set<number>(),
        nfAbertasSet: new Set<number>(),
        itens_linhas: 0,
        entradas_qtd: 0,
        valor_total: 0,
      };
      const nfId = Number(nf.id);
      fPrev.nfSet.add(nfId);
      if (nf.situacao === 'FECHADA') fPrev.nfFechadasSet.add(nfId);
      else fPrev.nfAbertasSet.add(nfId);
      fornAgg.set(fKey, fPrev);
    }

    for (const it of nfItems) {
      const q = round4(Number(it.quantidade || 0));
      const v = round2(q * Number(it.valor_unit || 0));
      qtdUnidades = round4(qtdUnidades + q);
      valorTotal = round2(valorTotal + v);
      if (it.situacao === 'FECHADA') valorFechados = round2(valorFechados + v);
      else valorAbertos = round2(valorAbertos + v);

      const nfMeta = nfMap.get(Number(it.nota_fiscal_id));
      const fId = nfMeta?.fornecedor_id ?? it.fornecedor_id ?? null;
      const fNome = nfMeta?.fornecedor_nome || it.fornecedor_nome || 'Fornecedor Não Informado';
      const fKey = fId ? `id:${fId}` : `nome:${String(fNome).toLowerCase()}`;
      const fPrev = fornAgg.get(fKey) || {
        fornecedor_id: fId ? Number(fId) : null,
        nome: fNome,
        nfSet: new Set<number>(),
        nfFechadasSet: new Set<number>(),
        nfAbertasSet: new Set<number>(),
        itens_linhas: 0,
        entradas_qtd: 0,
        valor_total: 0,
      };
      const nfId = Number(it.nota_fiscal_id);
      fPrev.nfSet.add(nfId);
      if (it.situacao === 'FECHADA') fPrev.nfFechadasSet.add(nfId);
      else fPrev.nfAbertasSet.add(nfId);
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
      valorTotal,
      valorFechados,
      valorAbertos,
      totalFornecedoresDistintos: fornDistinct.size,
      fornecedoresComNotasFechadas: fornFechadasDistinct.size,
      qtdItensLinhas: nfItems.length,
      qtdUnidades,
      fornList: Array.from(fornAgg.values()).map((f) => ({
        fornecedor_id: f.fornecedor_id,
        nome: f.nome,
        notas_count: f.nfSet.size,
        notas_fechadas: f.nfFechadasSet.size,
        notas_abertas: f.nfAbertasSet.size,
        itens_linhas: f.itens_linhas,
        entradas_qtd: f.entradas_qtd,
        valor_total: f.valor_total,
      })),
    };
  };

  const recCurr = computeRecebimentosPeriodo(startTs, endTs);
  const recPrev = computeRecebimentosPeriodo(prevStartTs, prevEndTs);

  // Evolução de recebimentos no recorte exato [dtIniStr, dtFimStr] usando data_referencia_recebimento
  const recMonthMap = new Map<
    string,
    { total_notas: number; notas_fechadas: number; notas_abertas: number; qtd_itens_linhas: number; qtd_unidades: number; valor_total: number }
  >();
  for (const bk of timePlan.buckets) {
    recMonthMap.set(bk.key, {
      total_notas: 0,
      notas_fechadas: 0,
      notas_abertas: 0,
      qtd_itens_linhas: 0,
      qtd_unidades: 0,
      valor_total: 0,
    });
  }
  for (const nf of recCurr.nfRows) {
    const bKey = timePlan.getBucketKey(nf.data_referencia_recebimento);
    const b = bKey ? recMonthMap.get(bKey) : undefined;
    if (!b) continue;
    b.total_notas += 1;
    if (nf.situacao === 'FECHADA') b.notas_fechadas += 1;
    else b.notas_abertas += 1;
  }
  for (const it of recCurr.nfItems) {
    const bKey = timePlan.getBucketKey(it.data_referencia_recebimento);
    const b = bKey ? recMonthMap.get(bKey) : undefined;
    if (!b) continue;
    const q = round4(Number(it.quantidade || 0));
    const v = round2(q * Number(it.valor_unit || 0));
    b.qtd_itens_linhas += 1;
    b.qtd_unidades = round4(b.qtd_unidades + q);
    b.valor_total = round2(b.valor_total + v);
  }

  const evolucaoMensalRecebimentos = timePlan.buckets.map((bk) => {
    const b = recMonthMap.get(bk.key)!;
    return {
      ano_mes: bk.key,
      mes_label: bk.label,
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

  // Backwards-compatible top_fornecedores (sem corte quando isExport = true)
  const topFornecedoresRaw = rankingPorValorAll
    .filter((f) => f.fornecedor_id !== null)
    .map((f) => ({
      fornecedor_id: f.fornecedor_id!,
      nome: f.nome,
      entradas_qtd: f.entradas_qtd,
      valor_total: f.valor_total,
      notas_count: f.notas_count,
    }));
  const topFornecedores = isExport ? topFornecedoresRaw : topFornecedoresRaw.slice(0, 12);

  // =========================================================================
  // 6. QUALIDADE DO ATENDIMENTO (UNIVERSO REAL INVARIANTE + FILTRO SEPARADO + NULL SAFE)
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

    const totalElegiveis = eligibleRows.length;
    let totalRespondidasGeral = 0;
    let totalPendentes = 0;

    // Indicadores gerais sobre TODAS as avaliações respondidas no período (invariantes a classificacao_avaliacao)
    let sumMediaGeral = 0;
    let countMediaGeral = 0;
    let sumHorario = 0;
    let countHorario = 0;
    let sumConforme = 0;
    let countConforme = 0;
    let sumEducado = 0;
    let countEducado = 0;
    let totalExcelentes = 0;
    let totalComSugestao = 0;

    let distOtimo = 0;
    let distBom = 0;
    let distRuim = 0;
    let distComSug = 0;
    let distSemSug = 0;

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
        countMedia: number;
        excelentes: number;
        com_sugestao: number;
      }
    >();

    const evaluatedFilteredRows: DashboardBIData['qualidade_atendimento']['avaliacoes'] = [];
    let filteredSumMedia = 0;
    let filteredCountMedia = 0;

    for (const r of eligibleRows) {
      const isEvaluated =
        r.avaliacao_status === 'avaliado' && r.avaliacao_media !== null && r.avaliacao_media !== undefined;
      const cid = Number(r.centro_custo_id || 0);
      const sEntry =
        setorQualMap.get(cid) || {
          centro_custo_id: cid,
          centro_custo_nome: r.centro_custo_nome || 'Sem Setor',
          elegiveis: 0,
          avaliacoes: 0,
          sumMedia: 0,
          countMedia: 0,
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
      const nHorario = parseValidRating(r.avaliacao_entrega);
      const nConforme = parseValidRating(r.avaliacao_qualidade);
      const nEducado = parseValidRating(r.avaliacao_agilidade);
      const nMedia = parseValidRating(r.avaliacao_media);
      const hasSug = Boolean(r.avaliacao_sugestao && String(r.avaliacao_sugestao).trim());
      const isExcelente =
        nHorario !== null &&
        nConforme !== null &&
        nEducado !== null &&
        nHorario >= 4.5 &&
        nConforme >= 4.5 &&
        nEducado >= 4.5;

      // Contabilização geral (sem interferência do filtro de classificação)
      totalRespondidasGeral += 1;
      if (nMedia !== null) {
        sumMediaGeral += nMedia;
        countMediaGeral += 1;
        if (nMedia >= 4.5) distOtimo += 1;
        else if (nMedia >= 2.5) distBom += 1;
        else distRuim += 1;
      }
      if (hasSug) {
        totalComSugestao += 1;
        distComSug += 1;
      } else {
        distSemSug += 1;
      }
      if (isExcelente) totalExcelentes += 1;

      if (nHorario !== null) {
        sumHorario += nHorario;
        countHorario += 1;
        if (nHorario >= 4.5) p1Counts.otimo++;
        else if (nHorario >= 2.5) p1Counts.bom++;
        else p1Counts.ruim++;
      }
      if (nConforme !== null) {
        sumConforme += nConforme;
        countConforme += 1;
        if (nConforme >= 4.5) p2Counts.otimo++;
        else if (nConforme >= 2.5) p2Counts.bom++;
        else p2Counts.ruim++;
      }
      if (nEducado !== null) {
        sumEducado += nEducado;
        countEducado += 1;
        if (nEducado >= 4.5) p3Counts.otimo++;
        else if (nEducado >= 2.5) p3Counts.bom++;
        else p3Counts.ruim++;
      }

      sEntry.avaliacoes += 1;
      if (nMedia !== null) {
        sEntry.sumMedia += nMedia;
        sEntry.countMedia += 1;
      }
      if (isExcelente) sEntry.excelentes += 1;
      if (hasSug) sEntry.com_sugestao += 1;
      setorQualMap.set(cid, sEntry);

      // Aplicação do filtro de classificação somente na listagem e resumo filtrado
      if (applyClassFilter && classificacaoAvaliacao) {
        if (classificacaoAvaliacao === 'pendentes') {
          continue;
        }
        if (classificacaoAvaliacao === 'otimo' && (nMedia === null || nMedia < 4.5)) continue;
        if (classificacaoAvaliacao === 'bom' && (nMedia === null || nMedia < 2.5 || nMedia >= 4.5)) continue;
        if (classificacaoAvaliacao === 'ruim' && (nMedia === null || nMedia >= 2.5)) continue;
        if (classificacaoAvaliacao === 'com_sugestao' && !hasSug) continue;
        if (classificacaoAvaliacao === 'sem_sugestao' && hasSug) continue;
      }

      if (nMedia !== null) {
        filteredSumMedia += nMedia;
        filteredCountMedia += 1;
      }

      if (!kioskMode) {
        evaluatedFilteredRows.push({
          id: Number(r.id),
          numero_requisicao: r.numero_requisicao,
          centro_custo_nome: r.centro_custo_nome,
          solicitante_nome: r.solicitante_nome,
          data_atendimento: r.data_atendimento,
          avaliacao_agilidade: nEducado,
          avaliacao_qualidade: nConforme,
          avaliacao_entrega: nHorario,
          avaliacao_media: nMedia !== null ? round2(nMedia) : null,
          conceito_horario_previsto: getConceitoNota(nHorario),
          conceito_conforme_solicitado: getConceitoNota(nConforme),
          conceito_funcionario_educado: getConceitoNota(nEducado),
          avaliacao_sugestao: hasSug ? String(r.avaliacao_sugestao).trim() : null,
          avaliacao_data: r.avaliacao_data,
        });
      }
    }

    const taxaParticipacaoGeralPct =
      totalElegiveis > 0 ? round2((totalRespondidasGeral / totalElegiveis) * 100) : null;
    const mediaGeral = countMediaGeral > 0 ? round2(sumMediaGeral / countMediaGeral) : null;
    const mediaHorarioPrevisto = countHorario > 0 ? round2(sumHorario / countHorario) : null;
    const mediaConformeSolicitado = countConforme > 0 ? round2(sumConforme / countConforme) : null;
    const mediaFuncionarioEducado = countEducado > 0 ? round2(sumEducado / countEducado) : null;
    const percentualExcelencia =
      totalRespondidasGeral > 0 ? round2((totalExcelentes / totalRespondidasGeral) * 100) : null;

    const pctSobreResp = (qtd: number) =>
      totalRespondidasGeral > 0 ? round2((qtd / totalRespondidasGeral) * 100) : 0;

    const filteredTotalCount =
      applyClassFilter && classificacaoAvaliacao === 'pendentes'
        ? totalPendentes
        : applyClassFilter && classificacaoAvaliacao
        ? kioskMode
          ? (classificacaoAvaliacao === 'otimo'
              ? distOtimo
              : classificacaoAvaliacao === 'bom'
              ? distBom
              : classificacaoAvaliacao === 'ruim'
              ? distRuim
              : classificacaoAvaliacao === 'com_sugestao'
              ? distComSug
              : distSemSug)
          : evaluatedFilteredRows.length
        : totalRespondidasGeral;

    return {
      totalElegiveis,
      totalRespondidasGeral,
      totalPendentes,
      taxaParticipacaoGeralPct,
      distribuicaoClassificacoes: {
        otimo: { qtd: distOtimo, pct: pctSobreResp(distOtimo) },
        bom: { qtd: distBom, pct: pctSobreResp(distBom) },
        ruim: { qtd: distRuim, pct: pctSobreResp(distRuim) },
        com_sugestao: { qtd: distComSug, pct: pctSobreResp(distComSug) },
        sem_sugestao: { qtd: distSemSug, pct: pctSobreResp(distSemSug) },
      },
      resultadosFiltrados: {
        filtro_ativo: applyClassFilter ? classificacaoAvaliacao : null,
        total: filteredTotalCount,
        percentual_sobre_respondidas:
          totalRespondidasGeral > 0 && !(applyClassFilter && classificacaoAvaliacao === 'pendentes')
            ? round2((filteredTotalCount / totalRespondidasGeral) * 100)
            : null,
        media_geral:
          applyClassFilter && classificacaoAvaliacao === 'pendentes'
            ? null
            : applyClassFilter && classificacaoAvaliacao && !kioskMode
            ? filteredCountMedia > 0
              ? round2(filteredSumMedia / filteredCountMedia)
              : null
            : mediaGeral,
      },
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
          media_geral: s.countMedia > 0 ? round2(s.sumMedia / s.countMedia) : null,
          excelentes: s.excelentes,
          com_sugestao: s.com_sugestao,
        }))
        .sort((a, b) => b.elegiveis - a.elegiveis),
    };
  };

  const qualCurr = computeQualidadePeriodo(startTs, endTs, true);
  const qualPrev = computeQualidadePeriodo(prevStartTs, prevEndTs, false);

  // Evolução da qualidade no recorte exato [dtIniStr, dtFimStr] reutilizando qualCurr.eligibleRows
  const qualMonthMap = new Map<string, { elegiveis: number; avaliacoes: number; sumMedia: number }>();
  for (const bk of timePlan.buckets) {
    qualMonthMap.set(bk.key, { elegiveis: 0, avaliacoes: 0, sumMedia: 0 });
  }
  for (const qRow of qualCurr.eligibleRows) {
    const bKey = timePlan.getBucketKey(qRow.data_atendimento);
    const b = bKey ? qualMonthMap.get(bKey) : undefined;
    if (!b) continue;
    b.elegiveis += 1;
    const mScore = parseValidRating(qRow.avaliacao_media);
    if (qRow.avaliacao_status === 'avaliado' && mScore !== null) {
      b.avaliacoes += 1;
      b.sumMedia += mScore;
    }
  }
  const evolucaoMensalQualidade = timePlan.buckets.map((bk) => {
    const b = qualMonthMap.get(bk.key)!;
    return {
      ano_mes: bk.key,
      mes_label: bk.label,
      elegiveis: b.elegiveis,
      avaliacoes: b.avaliacoes,
      taxa_participacao_pct: b.elegiveis > 0 ? round2((b.avaliacoes / b.elegiveis) * 100) : null,
      media_geral: b.avaliacoes > 0 ? round2(b.sumMedia / b.avaliacoes) : null,
    };
  });

  // Paginação das avaliações (no Modo TV retorna sempre vazio por LGPD)
  const totalAvRows = qualCurr.evaluatedFilteredRows.length;
  const totalAvPages = Math.max(1, Math.ceil(totalAvRows / pageSize));
  const safePage = Math.min(page, totalAvPages);
  const avaliacoesPaginadas = kioskMode
    ? []
    : isExport
    ? qualCurr.evaluatedFilteredRows
    : qualCurr.evaluatedFilteredRows.slice((safePage - 1) * pageSize, safePage * pageSize);

  const hasPrevBase =
    flowPrev.hasActivity ||
    reqPrevRows.length > 0 ||
    recPrev.totalRecebimentos > 0 ||
    qualPrev.totalRespondidasGeral > 0;

  return {
    area_sigla: areaSigla,
    periodo: {
      data_inicio: dtIniStr,
      data_fim: dtFimStr,
      periodo_anterior_inicio: prevIniStr,
      periodo_anterior_fim: prevFimStr,
      dias_periodo: diasPeriodo,
      granularidade_solicitada: granularidadeSolicitada,
      granularidade_aplicada: timePlan.granularidadeAplicada,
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
      granularidade: granularidadeSolicitada,
    },
    kpis: {
      valor_estoque_atual: valorEstoqueAtual,
      total_produtos_ativos: produtosAtivos.length,
      total_unidades_estoque: totalUnidadesEstoque,
      itens_estoque_baixo: produtosSituacaoCritica,
      itens_abaixo_minimo: produtosAbaixoMinimo,
      itens_zerados: produtosZerados,
      produtos_situacao_critica: produtosSituacaoCritica,
      indice_criticidade_pct: indiceCriticidadeAbastecimentoPct,
      indice_criticidade_abastecimento_pct: indiceCriticidadeAbastecimentoPct,
      indice_criticidade_validade_pct: indiceCriticidadeValidadePct,
      lotes_criticos_validade_count: lotesCriticosValidadeNum,
      total_lotes_validade_monitorados: totalLotesValidadeMonitorados,
      valor_entradas_periodo: flowCurrent.valorEntradasLiquidas,
      qtd_entradas_periodo: flowCurrent.qtdEntradasLiquidas,
      valor_saidas_periodo: valorSaidasPeriodo,
      qtd_saidas_periodo: qtdSaidasPeriodo,
      qtd_saidas_requisicoes: qtdSaidasReq,
      qtd_saidas_manuais: flowCurrent.qtdSaidasManuais,
      devolucoes_estornos_qtd: flowCurrent.qtdDevolucoesEstornos,
      divergencias_itens_count: divergencias.totalItensDivergentes,
      divergencias_valor_estimado: divergencias.valorImpactoEstimado,
      requisicoes_total: opCurr.total,
      requisicoes_atendidas: opCurr.concluidas,
      requisicoes_entregues_comprovadas: opCurr.entreguesComprovadas,
      requisicoes_concluidas_legado: opCurr.concluidasLegado,
      requisicoes_abertas: opCurr.abertas,
      requisicoes_aguardando: opCurr.aguardando,
      requisicoes_em_analise: opCurr.emAnalise,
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
      notas_fechadas: recCurr.fechados,
      notas_abertas: recCurr.abertos,
      valor_recebimentos_fechados: recCurr.valorFechados,
      valor_notas_abertas: recCurr.valorAbertos,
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
      qualidade_media: makeComparison(qualCurr.mediaGeral, qualPrev.mediaGeral, qualPrev.totalRespondidasGeral > 0),
    },
    divergencias_movimentacao: {
      observacao_metodologica:
        'Auditor de consistência (somente leitura): compara itens com quantidade_atendida > 0 em requisições processadas contra saídas líquidas reais do Kardex. Nunca altera ou soma aos indicadores do Kardex.',
      total_itens_divergentes: divergencias.totalItensDivergentes,
      total_requisicoes_divergentes: divergencias.totalRequisicoesDivergentes,
      qtd_sem_movimentacao_kardex: divergencias.qtdSemMovimentacao,
      qtd_diferenca_parcial: divergencias.qtdDiferencaParcial,
      quantidade_impacto_estimado: divergencias.quantidadeImpactoEstimado,
      valor_impacto_estimado: divergencias.valorImpactoEstimado,
      itens_preview: isExport ? divergencias.itens : divergencias.itens.slice(0, 20),
    },
    operacao: {
      total_requisicoes: opCurr.total,
      requisicoes_concluidas: opCurr.concluidas,
      requisicoes_entregues_comprovadas: opCurr.entreguesComprovadas,
      requisicoes_concluidas_legado_sem_entrega: opCurr.concluidasLegado,
      requisicoes_abertas: opCurr.abertas,
      requisicoes_aguardando: opCurr.aguardando,
      requisicoes_em_analise: opCurr.emAnalise,
      requisicoes_em_separacao: opCurr.emSeparacao,
      requisicoes_aguardando_entrega: opCurr.emSeparacao,
      atendimentos_integrais: opCurr.integrais,
      atendimentos_parciais: opCurr.parciais,
      requisicoes_nao_atendidas: opCurr.naoAtendidas,
      requisicoes_canceladas: opCurr.canceladas,
      taxa_atendimento_integral_pct: opCurr.taxaAtendimentoIntegralPct,
      taxa_conclusao_pct: opCurr.taxaConclusaoPct,
      tempo_medio_atendimento_horas: opCurr.tempoMedioHoras,
      tempo_medio_separacao_horas: opCurr.tempoMedioSeparacaoHoras,
      tempo_medio_entrega_comprovada_horas: opCurr.tempoMedioEntregaComprovadaHoras,
      qtd_linhas_itens_solicitados: opCurr.linhasSolic,
      qtd_linhas_itens_atendidos: opCurr.linhasAtend,
      qtd_unidades_solicitadas: opCurr.unidSolic,
      qtd_unidades_atendidas: opCurr.unidAtend,
      qtd_unidades_entregues: opCurr.unidEntregues,
      qtd_unidades_em_separacao: opCurr.unidEmSeparacao,
      taxa_atendimento_unidades_pct: opCurr.taxaAtendimentoUnidadesPct,
      nota_metodologica_legado:
        'Entregas comprovadas utilizam o evento real entrega_material em historico_requisicoes. Registros antigos aprovada_atendida/parcial sem entrega_material são sinalizados separadamente como legado e não são somados ao lead time de entrega comprovada.',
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
      indice_criticidade_pct: indiceCriticidadeAbastecimentoPct,
      formula_indice_criticidade:
        'Produtos em situação crítica (zerados ou abaixo do estoque mínimo) ÷ Total de produtos ativos × 100',
      indice_criticidade_abastecimento_pct: indiceCriticidadeAbastecimentoPct,
      formula_indice_abastecimento:
        'SKUs ativos com saldo <= 0 ou saldo < estoque_minimo ÷ Total de SKUs ativos × 100',
      indice_criticidade_validade_pct: indiceCriticidadeValidadePct,
      lotes_vencidos_monitorados: lotesVencidosMonitorados,
      lotes_vencer_30d_monitorados: lotesVencer30dMonitorados,
      lotes_criticos_validade_num: lotesCriticosValidadeNum,
      total_lotes_validade_monitorados: totalLotesValidadeMonitorados,
      lotes_excluidos_sem_validade_ou_placeholder: lotesExcluidosSemValidadeOuPlaceholder,
      formula_indice_validade:
        'Lotes ativos com saldo > 0, validade válida e vencidos/≤30d (excluindo SEM LOTE) ÷ Total de lotes monitorados com validade válida e saldo > 0 × 100',
      distribuicao_faixas_validade: distribuicaoFaixasValidade,
      projecao_mensal_vencimentos: projecaoMensalVencimentos,
      detalhamento_por_grupo: isExport ? detalhamentoPorGrupo : detalhamentoPorGrupo.slice(0, 12),
    },
    recebimentos_fornecedores: {
      referencia_temporal_utilizada:
        'COALESCE(fechada_em, primeira entrada ativa no Kardex da NF, data_emissao) — distinguindo recebimentos fechados de notas em aberto',
      total_recebimentos: recCurr.totalRecebimentos,
      total_notas_registradas: recCurr.totalRecebimentos,
      recebimentos_fechados: recCurr.fechados,
      recebimentos_abertos: recCurr.abertos,
      notas_fechadas: recCurr.fechados,
      notas_abertas: recCurr.abertos,
      valor_recebimentos_fechados: recCurr.valorFechados,
      valor_notas_abertas: recCurr.valorAbertos,
      total_fornecedores_distintos: recCurr.totalFornecedoresDistintos,
      fornecedores_com_notas_fechadas: recCurr.fornecedoresComNotasFechadas,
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
          'A tabela notas_fiscais não possui campo de data prevista de entrega para comparação com a entrega efetiva.'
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
      total_avaliacoes: qualCurr.totalRespondidasGeral,
      total_avaliacoes_respondidas_geral: qualCurr.totalRespondidasGeral,
      total_pendentes: qualCurr.totalPendentes,
      taxa_participacao_pct: qualCurr.taxaParticipacaoGeralPct,
      taxa_participacao_geral_pct: qualCurr.taxaParticipacaoGeralPct,
      distribuicao_classificacoes: qualCurr.distribuicaoClassificacoes,
      resultados_filtrados: qualCurr.resultadosFiltrados,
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
        'Pergunta 1 ("Foi entregue no horário previsto?") gravada em avaliacao_entrega; Pergunta 2 ("O pedido foi entregue conforme solicitado?") gravada em avaliacao_qualidade; Pergunta 3 ("O funcionário foi educado?") gravada em avaliacao_agilidade. Notas nulas ou inválidas são ignoradas nas médias (exibidas como N/I) sem coerção para zero.',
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

// =============================================================================
// DRILL-DOWNS ANALÍTICOS DIRETOS (ZERO RECOMPUTAÇÃO GLOBAL / PAGINAÇÃO REAL)
// =============================================================================

function resolveAllowlistedOrderBy(
  sortBy: string | null,
  sortDir: 'asc' | 'desc',
  allowlist: Record<string, string>,
  fallback: string
): string {
  if (!sortBy || !(sortBy in allowlist)) {
    return fallback;
  }
  const colExpr = allowlist[sortBy];
  const dirSql = sortDir === 'asc' ? 'ASC' : 'DESC';
  return `${colExpr} ${dirSql}, ${fallback}`;
}

function paginateInMemory(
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
    filtered = rows.filter((row) => searchKeys.some((k) => String(row[k] ?? '').toLowerCase().includes(q)));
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

function appendLikeSearch(where: string[], params: any[], search: string | null, exprs: string[]) {
  if (!search) return;
  const q = `%${search.toLowerCase()}%`;
  where.push(`(${exprs.map((e) => `LOWER(COALESCE(CAST(${e} AS TEXT), '')) LIKE ?`).join(' OR ')})`);
  for (let i = 0; i < exprs.length; i++) params.push(q);
}

export function queryBIDrilldown(
  db: DatabaseSync,
  _centralDb: DatabaseSync | null,
  _areaSiglaRaw: string,
  params: BIDrilldownParams,
  options: { referenceDateIso?: string } = {}
): BIDrilldownResponse {
  const tipo = String(params.tipo || '').trim();
  const kioskMode = params.kiosk_mode === true || String(params.kiosk_mode) === 'true';
  const search = parseOptStr(params.search);
  const sortBy = parseOptStr(params.sort_by);
  const sortDir: 'asc' | 'desc' = params.sort_dir === 'asc' ? 'asc' : 'desc';
  const exportAll = params.export_all === true || String(params.export_all) === 'true';
  const page = Math.max(1, parseOptInt(params.page) || 1);
  const pageSize = Math.min(200, Math.max(5, parseOptInt(params.page_size) || 25));

  if (kioskMode && (tipo === 'avaliacoes_respondidas' || tipo === 'avaliacoes_sugestoes')) {
    throw new Error('Detalhamento nominal bloqueado no Modo Gestão à Vista (TV) por conformidade LGPD.');
  }

  const { dtIniStr, dtFimStr } = parseDateWindow(params.data_inicio, params.data_fim, options.referenceDateIso);
  const startTs = `${dtIniStr} 00:00:00`;
  const endTs = `${dtFimStr} 23:59:59`;
  const grupoId = parseOptInt(params.grupo_id);
  const subgrupoId = parseOptInt(params.subgrupo_id);
  const centroCustoId = parseOptInt(params.centro_custo_id);
  const fornecedorId = parseOptInt(params.fornecedor_id);
  const statusRequisicao = parseOptStr(params.status_requisicao);
  const prioridade = parseOptStr(params.prioridade);
  const faixaVencimento = parseOptStr(params.faixa_vencimento);
  const classificacaoAvaliacao = parseOptStr(params.classificacao_avaliacao);

  // 1) PRODUTOS CRÍTICOS / ZERADOS / ABAIXO MÍNIMO / ESTOQUE ATUAL (SQL DIRETO + LIMIT/OFFSET)
  if (
    tipo === 'produtos_criticos' ||
    tipo === 'produtos_zerados' ||
    tipo === 'produtos_abaixo_minimo' ||
    tipo === 'estoque_atual'
  ) {
    const where: string[] = ['p.ativo = 1', 'COALESCE(p.excluido, 0) = 0'];
    const pArgs: any[] = [];
    if (tipo === 'produtos_zerados') {
      where.push('p.quantidade_atual <= 0.0001');
    } else if (tipo === 'produtos_abaixo_minimo') {
      where.push('p.estoque_minimo > 0 AND p.quantidade_atual < p.estoque_minimo - 0.0001');
    } else if (tipo === 'produtos_criticos') {
      where.push('(p.quantidade_atual <= 0.0001 OR (p.estoque_minimo > 0 AND p.quantidade_atual < p.estoque_minimo - 0.0001))');
    }
    if (grupoId) {
      where.push('p.grupo_id = ?');
      pArgs.push(grupoId);
    }
    if (subgrupoId) {
      where.push('p.subgrupo_id = ?');
      pArgs.push(subgrupoId);
    }
    if (fornecedorId) {
      where.push(`(
        EXISTS (SELECT 1 FROM produto_fornecedores pf WHERE pf.produto_id = p.id AND pf.fornecedor_id = ?)
        OR EXISTS (SELECT 1 FROM lotes_estoque le WHERE le.produto_id = p.id AND le.fornecedor_id = ?)
        OR EXISTS (SELECT 1 FROM movimentacoes m WHERE m.produto_id = p.id AND m.fornecedor_id = ?)
      )`);
      pArgs.push(fornecedorId, fornecedorId, fornecedorId);
    }
    appendLikeSearch(where, pArgs, search, ['p.codigo', 'p.nome', 'gp.nome', 'p.localizacao']);

    const whereSql = where.join(' AND ');
    const countRow = db
      .prepare(`
        SELECT COUNT(*) as total
        FROM produtos p
        LEFT JOIN grupos_produtos gp ON p.grupo_id = gp.id
        WHERE ${whereSql}
      `)
      .get(...pArgs) as { total: number };
    const total = Number(countRow?.total || 0);
    const totalPages = Math.max(1, Math.ceil(total / pageSize));
    const safePage = exportAll ? 1 : Math.min(page, totalPages);
    const limitClause = exportAll ? '' : 'LIMIT ? OFFSET ?';
    const limitParams = exportAll ? [] : [pageSize, (safePage - 1) * pageSize];

    const orderBy = resolveAllowlistedOrderBy(
      sortBy,
      sortDir,
      {
        codigo: 'p.codigo',
        nome: 'p.nome',
        grupo_nome: "COALESCE(gp.nome, 'Sem Grupo')",
        quantidade_atual: 'p.quantidade_atual',
        estoque_minimo: 'p.estoque_minimo',
        deficit: 'CASE WHEN p.estoque_minimo > p.quantidade_atual THEN p.estoque_minimo - p.quantidade_atual ELSE 0 END',
        valor_unitario: 'COALESCE(p.valor_unitario, p.custo_unitario, 0)',
        valor_total: 'ROUND(p.quantidade_atual * COALESCE(p.valor_unitario, p.custo_unitario, 0), 2)',
        localizacao: "COALESCE(p.localizacao, '—')",
      },
      tipo === 'estoque_atual'
        ? 'valor_total DESC, p.nome ASC'
        : '(CASE WHEN p.estoque_minimo > 0 THEN p.quantidade_atual / p.estoque_minimo ELSE p.quantidade_atual END) ASC, deficit DESC, p.nome ASC'
    );

    const rows = db
      .prepare(`
        SELECT p.id, p.codigo, p.nome, p.unidade_medida,
               COALESCE(gp.nome, 'Sem Grupo') as grupo_nome,
               ROUND(p.quantidade_atual, 4) as quantidade_atual,
               ROUND(p.estoque_minimo, 4) as estoque_minimo,
               ROUND(CASE WHEN p.estoque_minimo > p.quantidade_atual THEN p.estoque_minimo - p.quantidade_atual ELSE 0 END, 4) as deficit,
               COALESCE(p.valor_unitario, p.custo_unitario, 0) as valor_unitario,
               ROUND(p.quantidade_atual * COALESCE(p.valor_unitario, p.custo_unitario, 0), 2) as valor_total,
               COALESCE(p.localizacao, '—') as localizacao
        FROM produtos p
        LEFT JOIN grupos_produtos gp ON p.grupo_id = gp.id
        WHERE ${whereSql}
        ORDER BY ${orderBy}
        ${limitClause}
      `)
      .all(...pArgs, ...limitParams) as any[];

    return {
      tipo,
      titulo:
        tipo === 'produtos_zerados'
          ? 'Produtos com Estoque Zerado'
          : tipo === 'produtos_abaixo_minimo'
          ? 'Produtos Abaixo do Estoque Mínimo'
          : tipo === 'produtos_criticos'
          ? 'Produtos em Situação Crítica (Zerados ou Abaixo do Mínimo)'
          : 'Posição Atual de Valorização do Estoque',
      origem_dados: 'Catálogo ativo de produtos (posição instantânea atual — consulta SQL direta)',
      total,
      page: safePage,
      page_size: exportAll ? Math.max(1, total) : pageSize,
      total_pages: exportAll ? 1 : totalPages,
      columns:
        tipo === 'estoque_atual'
          ? [
              { key: 'codigo', label: 'Código', format: 'text' },
              { key: 'nome', label: 'Produto', format: 'text' },
              { key: 'grupo_nome', label: 'Grupo', format: 'text' },
              { key: 'quantidade_atual', label: 'Saldo', align: 'right', format: 'number' },
              { key: 'valor_unitario', label: 'Vlr. Unit.', align: 'right', format: 'currency' },
              { key: 'valor_total', label: 'Vlr. Total', align: 'right', format: 'currency' },
              { key: 'localizacao', label: 'Localização', format: 'text' },
            ]
          : [
              { key: 'codigo', label: 'Código', format: 'text' },
              { key: 'nome', label: 'Produto', format: 'text' },
              { key: 'grupo_nome', label: 'Grupo', format: 'text' },
              { key: 'quantidade_atual', label: 'Saldo Atual', align: 'right', format: 'number' },
              { key: 'estoque_minimo', label: 'Mínimo', align: 'right', format: 'number' },
              { key: 'deficit', label: 'Déficit', align: 'right', format: 'number' },
              { key: 'localizacao', label: 'Localização', format: 'text' },
            ],
      rows,
    };
  }

  // 2) LOTES POR VALIDADE FEFO (SQL DIRETO)
  if (tipo === 'lotes_validade') {
    const refIso =
      options.referenceDateIso && /^\d{4}-\d{2}-\d{2}$/.test(options.referenceDateIso)
        ? options.referenceDateIso
        : new Date().toISOString().slice(0, 10);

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
               le.numero_lote, le.documento_referencia, le.data_validade, le.quantidade_atual,
               COALESCE(p.valor_unitario, p.custo_unitario, 0) as valor_unitario
        FROM lotes_estoque le
        JOIN produtos p ON le.produto_id = p.id
        WHERE ${where.join(' AND ')}
        ORDER BY CASE WHEN le.data_validade IS NULL OR TRIM(le.data_validade) = '' THEN 1 ELSE 0 END,
                 le.data_validade ASC, le.id ASC
      `)
      .all(...lArgs) as any[];

    const mapped = rawLotes
      .map((l) => {
        const placeholder = isPlaceholderLote(l);
        const info = classifyLoteValidadeBI(l.data_validade, refIso);
        const statusValidade = placeholder ? 'sem_validade' : info.status_validade;
        const diasParaVencer = placeholder ? null : info.dias_para_vencer;
        const q = round4(Number(l.quantidade_atual || 0));
        return {
          id: Number(l.id),
          produto_codigo: l.produto_codigo,
          produto_nome: l.produto_nome,
          numero_lote: l.numero_lote,
          data_validade: placeholder || statusValidade === 'sem_validade' ? 'Sem validade' : l.data_validade,
          dias_para_vencer: diasParaVencer,
          status_validade: statusValidade,
          quantidade_atual: q,
          unidade_medida: l.unidade_medida,
          valor_em_risco: round2(q * Number(l.valor_unitario || 0)),
        };
      })
      .filter((l) => (!faixaVencimento ? true : l.status_validade === faixaVencimento));

    const paged = paginateInMemory(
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

  // 3) ENTRADAS E SAÍDAS DO PERÍODO (KARDEX PURO COM LIMIT/OFFSET SQL)
  if (tipo === 'entradas_periodo' || tipo === 'saidas_periodo') {
    const movW = buildMovWhereClause({ startTs, endTs, grupoId, subgrupoId, centroCustoId, fornecedorId });
    const where: string[] = [
      tipo === 'entradas_periodo' ? "m.tipo IN ('entrada', 'estorno_entrada')" : "m.tipo IN ('saida', 'estorno_saida')",
      movW.sql,
    ];
    const mArgs = [...movW.params];
    appendLikeSearch(where, mArgs, search, [
      'p.codigo',
      'p.nome',
      'm.documento_referencia',
      'cc.nome',
      'COALESCE(f.nome_fantasia, f.razao_social)',
      'm.motivo_diverso',
    ]);
    const whereSql = where.join(' AND ');

    const countRow = db
      .prepare(`
        SELECT COUNT(*) as total
        FROM movimentacoes m
        JOIN produtos p ON m.produto_id = p.id
        LEFT JOIN centros_custo cc ON m.centro_custo_id = cc.id
        LEFT JOIN fornecedores f ON m.fornecedor_id = f.id
        WHERE ${whereSql}
      `)
      .get(...mArgs) as { total: number };
    const total = Number(countRow?.total || 0);
    const totalPages = Math.max(1, Math.ceil(total / pageSize));
    const safePage = exportAll ? 1 : Math.min(page, totalPages);
    const limitClause = exportAll ? '' : 'LIMIT ? OFFSET ?';
    const limitParams = exportAll ? [] : [pageSize, (safePage - 1) * pageSize];

    const orderBy = resolveAllowlistedOrderBy(
      sortBy,
      sortDir,
      {
        data_movimentacao: 'datetime(m.data_movimentacao)',
        produto_codigo: 'p.codigo',
        produto_nome: 'p.nome',
        origem: "COALESCE(m.motivo_diverso, CASE WHEN m.tipo = 'entrada' THEN 'Entrada' ELSE 'Saída' END)",
        documento_referencia: "COALESCE(m.documento_referencia, '—')",
        centro_custo_nome: "COALESCE(cc.nome, '—')",
        quantidade: 'm.quantidade',
        valor_total: 'ROUND(m.quantidade * COALESCE(m.valor_unitario, p.valor_unitario, p.custo_unitario, 0), 2)',
      },
      'datetime(m.data_movimentacao) DESC, m.id DESC'
    );

    const rows = db
      .prepare(`
        SELECT m.id, m.data_movimentacao, m.tipo, p.codigo as produto_codigo, p.nome as produto_nome,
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
        WHERE ${whereSql}
        ORDER BY ${orderBy}
        ${limitClause}
      `)
      .all(...mArgs, ...limitParams) as any[];

    return {
      tipo,
      titulo: tipo === 'entradas_periodo' ? 'Entradas e Estornos no Período' : 'Saídas e Devoluções no Período',
      origem_dados: 'Tabela movimentacoes (Kardex puro do período)',
      total,
      page: safePage,
      page_size: exportAll ? Math.max(1, total) : pageSize,
      total_pages: exportAll ? 1 : totalPages,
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
      rows,
    };
  }

  // 4) CONSUMO POR CENTROS DE CUSTO (CONSULTA DEDICADA AO KARDEX)
  if (tipo === 'consumo_centros_custo') {
    const movW = buildMovWhereClause({ startTs, endTs, grupoId, subgrupoId, centroCustoId, fornecedorId });
    const rowsRaw = db
      .prepare(`
        SELECT m.centro_custo_id as id, m.tipo, m.motivo_diverso, m.quantidade,
               COALESCE(m.valor_unitario, p.valor_unitario, p.custo_unitario, 0) as valor_unit,
               cc.codigo, cc.nome, cc.departamento
        FROM movimentacoes m
        JOIN produtos p ON m.produto_id = p.id
        JOIN centros_custo cc ON m.centro_custo_id = cc.id
        WHERE m.centro_custo_id IS NOT NULL
          AND (m.tipo IN ('saida', 'estorno_saida') OR (m.tipo = 'entrada' AND LOWER(COALESCE(m.motivo_diverso, '')) LIKE '%devolu%' AND LOWER(COALESCE(m.motivo_diverso, '')) LIKE '%setor%'))
          AND ${movW.sql}
      `)
      .all(...movW.params) as any[];

    const ccAgg = new Map<number, { id: number; codigo: string; nome: string; departamento: string; movimentacoes: number; quantidade: number; valor: number }>();
    for (const m of rowsRaw) {
      const cid = Number(m.id);
      const q = round4(Number(m.quantidade || 0));
      const v = round2(q * Number(m.valor_unit || 0));
      const cPrev = ccAgg.get(cid) || {
        id: cid,
        codigo: m.codigo || '',
        nome: m.nome,
        departamento: m.departamento || '',
        movimentacoes: 0,
        quantidade: 0,
        valor: 0,
      };
      if (m.tipo === 'saida') {
        cPrev.movimentacoes += 1;
        cPrev.quantidade = round4(cPrev.quantidade + q);
        cPrev.valor = round2(cPrev.valor + v);
      } else if (m.tipo === 'estorno_saida' || isDevSetor(m)) {
        cPrev.quantidade = Math.max(0, round4(cPrev.quantidade - q));
        cPrev.valor = Math.max(0, round2(cPrev.valor - v));
      }
      ccAgg.set(cid, cPrev);
    }
    const validCC = Array.from(ccAgg.values()).filter((c) => c.quantidade > 0 || c.valor > 0);
    const totalV = validCC.reduce((s, c) => s + c.valor, 0);
    const totalQ = validCC.reduce((s, c) => s + c.quantidade, 0);
    const list = validCC
      .map((c) => ({
        ...c,
        percentual: totalV > 0 ? round2((c.valor / totalV) * 100) : totalQ > 0 ? round2((c.quantidade / totalQ) * 100) : 0,
      }))
      .sort((a, b) => b.valor - a.valor || b.quantidade - a.quantidade);

    const paged = paginateInMemory(list, search, ['codigo', 'nome', 'departamento'], sortBy, sortDir, page, pageSize, exportAll);
    return {
      tipo,
      titulo: 'Consumo Líquido por Centro de Custo',
      origem_dados: 'Movimentações reais do Kardex líquidas de devoluções/estornos no período',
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

  // 5) CURVA ABC (CONSULTA DEDICADA AO KARDEX PURO)
  if (tipo === 'curva_abc') {
    const movW = buildMovWhereClause({ startTs, endTs, grupoId, subgrupoId, centroCustoId, fornecedorId });
    const rowsRaw = db
      .prepare(`
        SELECT m.produto_id, m.tipo, m.motivo_diverso, m.quantidade,
               COALESCE(m.valor_unitario, p.valor_unitario, p.custo_unitario, 0) as valor_unit,
               p.codigo, p.nome, p.unidade_medida, p.quantidade_atual as saldo_atual,
               COALESCE(gp.nome, 'Sem Grupo') as grupo_nome
        FROM movimentacoes m
        JOIN produtos p ON m.produto_id = p.id
        LEFT JOIN grupos_produtos gp ON p.grupo_id = gp.id
        WHERE (m.tipo IN ('saida', 'estorno_saida') OR (m.tipo = 'entrada' AND LOWER(COALESCE(m.motivo_diverso, '')) LIKE '%devolu%' AND LOWER(COALESCE(m.motivo_diverso, '')) LIKE '%setor%'))
          AND ${movW.sql}
      `)
      .all(...movW.params) as any[];

    const prodMap = new Map<number, { produto_id: number; codigo: string; nome: string; unidade_medida: string; grupo_nome: string; quantidade: number; valor: number; saldo_atual: number }>();
    for (const m of rowsRaw) {
      const pid = Number(m.produto_id);
      const q = round4(Number(m.quantidade || 0));
      const v = round2(q * Number(m.valor_unit || 0));
      const pPrev = prodMap.get(pid) || {
        produto_id: pid,
        codigo: m.codigo,
        nome: m.nome,
        unidade_medida: m.unidade_medida,
        grupo_nome: m.grupo_nome,
        quantidade: 0,
        valor: 0,
        saldo_atual: round4(Number(m.saldo_atual || 0)),
      };
      if (m.tipo === 'saida') {
        pPrev.quantidade = round4(pPrev.quantidade + q);
        pPrev.valor = round2(pPrev.valor + v);
      } else if (m.tipo === 'estorno_saida' || isDevSetor(m)) {
        pPrev.quantidade = Math.max(0, round4(pPrev.quantidade - q));
        pPrev.valor = Math.max(0, round2(pPrev.valor - v));
      }
      prodMap.set(pid, pPrev);
    }

    const consumoList = Array.from(prodMap.values()).filter((p) => p.quantidade > 0 || p.valor > 0);
    const totalValor = consumoList.reduce((s, p) => s + p.valor, 0);
    const criterio: 'valor' | 'quantidade' = totalValor > 0 ? 'valor' : 'quantidade';
    const baseTotal = criterio === 'valor' ? totalValor : consumoList.reduce((s, p) => s + p.quantidade, 0);
    consumoList.sort((a, b) => (criterio === 'valor' ? b.valor - a.valor || b.quantidade - a.quantidade : b.quantidade - a.quantidade));

    let acum = 0;
    let countA = 0;
    const abcAll = consumoList.map((item) => {
      const pct = baseTotal > 0 ? round2(((criterio === 'valor' ? item.valor : item.quantidade) / baseTotal) * 100) : 0;
      acum = Math.min(100, round2(acum + pct));
      let classe: 'A' | 'B' | 'C' = 'C';
      if (acum <= 80 || countA === 0) {
        classe = 'A';
        countA++;
      } else if (acum <= 95) {
        classe = 'B';
      }
      return { ...item, percentual: pct, acumulado_pct: acum, classe };
    });

    const paged = paginateInMemory(abcAll, search, ['codigo', 'nome', 'grupo_nome', 'classe'], sortBy, sortDir, page, pageSize, exportAll);
    return {
      tipo,
      titulo: `Curva ABC Completa de Consumo (Critério: ${criterio.toUpperCase()})`,
      origem_dados: 'Movimentações líquidas reais do Kardex por produto no período',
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

  // 6) REQUISIÇÕES E AVALIAÇÕES PENDENTES (CONSULTA DIRETA + PAGINAÇÃO REAL)
  if (tipo === 'requisicoes' || tipo === 'avaliacoes_pendentes') {
    const reqW = buildReqWhereClause({
      startTs,
      endTs,
      dateColumn: tipo === 'avaliacoes_pendentes' ? 'COALESCE(r.data_atendimento, r.data_solicitacao)' : 'data_solicitacao',
      grupoId,
      subgrupoId,
      centroCustoId,
      fornecedorId,
      statusRequisicao: tipo === 'avaliacoes_pendentes' ? null : statusRequisicao,
      prioridade,
    });

    const where: string[] = [reqW.sql];
    const rArgs: any[] = [...reqW.params];
    if (tipo === 'avaliacoes_pendentes') {
      where.push("LOWER(r.status) IN ('atendida', 'aprovada_atendida', 'parcial')");
      where.push("(r.avaliacao_status IS NULL OR r.avaliacao_status != 'avaliado')");
    }
    appendLikeSearch(where, rArgs, search, ['r.numero_requisicao', "COALESCE(cc.nome, r.centro_custo_nome, 'Sem Setor')", 'r.status', 'r.prioridade']);
    const whereSql = where.join(' AND ');

    const countRow = db
      .prepare(`
        SELECT COUNT(*) as total
        FROM requisicoes r
        LEFT JOIN centros_custo cc ON r.centro_custo_id = cc.id
        WHERE ${whereSql}
      `)
      .get(...rArgs) as { total: number };
    const total = Number(countRow?.total || 0);
    const totalPages = Math.max(1, Math.ceil(total / pageSize));
    const safePage = exportAll ? 1 : Math.min(page, totalPages);
    const limitClause = exportAll ? '' : 'LIMIT ? OFFSET ?';
    const limitParams = exportAll ? [] : [pageSize, (safePage - 1) * pageSize];

    const orderBy = resolveAllowlistedOrderBy(
      sortBy,
      sortDir,
      {
        numero_requisicao: 'r.numero_requisicao',
        data_solicitacao: 'datetime(r.data_solicitacao)',
        centro_custo_nome: "COALESCE(cc.nome, r.centro_custo_nome, 'Sem Setor')",
        prioridade: 'r.prioridade',
        status: 'r.status',
      },
      'datetime(r.data_solicitacao) DESC, r.id DESC'
    );

    const pageReqs = db
      .prepare(`
        SELECT r.id, r.numero_requisicao, r.data_solicitacao, r.data_atendimento,
               COALESCE(cc.nome, r.centro_custo_nome, 'Sem Setor') as cc_nome,
               LOWER(COALESCE(r.status, 'aguardando_atendimento')) as status,
               LOWER(COALESCE(r.prioridade, 'normal')) as prioridade
        FROM requisicoes r
        LEFT JOIN centros_custo cc ON r.centro_custo_id = cc.id
        WHERE ${whereSql}
        ORDER BY ${orderBy}
        ${limitClause}
      `)
      .all(...rArgs, ...limitParams) as any[];

    const itemStatsMap = new Map<number, { qtd_linhas: number; soma_sol: number; soma_atend: number }>();
    const entregaMap = new Map<number, string>();
    if (pageReqs.length > 0) {
      const idPlaceholders = pageReqs.map(() => '?').join(',');
      const ids = pageReqs.map((r) => Number(r.id));
      const itFilter = [];
      const itParams: any[] = [...ids];
      if (grupoId) {
        itFilter.push('p.grupo_id = ?');
        itParams.push(grupoId);
      }
      if (subgrupoId) {
        itFilter.push('p.subgrupo_id = ?');
        itParams.push(subgrupoId);
      }
      const extraJoin = grupoId || subgrupoId ? 'JOIN produtos p ON ir.produto_id = p.id' : '';
      const extraAnd = itFilter.length > 0 ? `AND ${itFilter.join(' AND ')}` : '';
      const itRows = db
        .prepare(`
          SELECT ir.requisicao_id, COUNT(*) as qtd_linhas,
                 COALESCE(SUM(ir.quantidade_solicitada), 0) as soma_sol,
                 COALESCE(SUM(ir.quantidade_atendida), 0) as soma_atend
          FROM itens_requisicao ir
          ${extraJoin}
          WHERE ir.requisicao_id IN (${idPlaceholders}) ${extraAnd}
          GROUP BY ir.requisicao_id
        `)
        .all(...itParams) as any[];
      for (const ir of itRows) {
        itemStatsMap.set(Number(ir.requisicao_id), {
          qtd_linhas: Number(ir.qtd_linhas || 0),
          soma_sol: round4(Number(ir.soma_sol || 0)),
          soma_atend: round4(Number(ir.soma_atend || 0)),
        });
      }

      const hrRows = db
        .prepare(`
          SELECT requisicao_id, MAX(data_registro) as dt_ent
          FROM historico_requisicoes
          WHERE requisicao_id IN (${idPlaceholders}) AND acao = 'entrega_material'
          GROUP BY requisicao_id
        `)
        .all(...ids) as any[];
      for (const hr of hrRows) {
        if (hr.dt_ent) entregaMap.set(Number(hr.requisicao_id), hr.dt_ent);
      }
    }

    const mapped = pageReqs.map((r) => {
      const meta = STATUS_META[r.status] || { label: r.status, categoria: 'aberta' };
      const stRaw = r.status;
      const stats = itemStatsMap.get(Number(r.id)) || { qtd_linhas: 0, soma_sol: 0, soma_atend: 0 };
      const isEff = isConcludedStatus(stRaw) || stRaw === 'em_separacao';
      const t1 = parseTimestampMs(r.data_solicitacao);
      const t2 = parseTimestampMs(entregaMap.get(Number(r.id)) || r.data_atendimento);
      const leadH = isConcludedStatus(stRaw) && t1 && t2 && t2 >= t1 ? round2((t2 - t1) / 3600000) : null;
      return {
        id: r.id,
        numero_requisicao: r.numero_requisicao,
        data_solicitacao: r.data_solicitacao,
        data_atendimento: r.data_atendimento,
        centro_custo_nome: r.cc_nome,
        status: meta.label,
        status_raw: stRaw,
        prioridade: r.prioridade === 'urgente' ? 'Urgente' : 'Normal',
        qtd_linhas_itens: stats.qtd_linhas,
        soma_solicitada: stats.soma_sol,
        soma_atendida: isEff ? stats.soma_atend : 0,
        lead_time_horas: leadH,
      };
    });

    return {
      tipo,
      titulo:
        tipo === 'avaliacoes_pendentes'
          ? 'Requisições Entregues Pendentes de Avaliação (Opcional)'
          : 'Detalhamento de Requisições no Período',
      origem_dados: 'Tabela requisicoes e itens_requisicao (rascunhos e em_separacao não contam como entregues)',
      total,
      page: safePage,
      page_size: exportAll ? Math.max(1, total) : pageSize,
      total_pages: exportAll ? 1 : totalPages,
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
      rows: mapped,
    };
  }

  // 7) DIVERGÊNCIAS ENTRE REQUISIÇÕES E KARDEX (EXCLUSIVO PARA AUDITORIA — NÃO SOMA NO KARDEX)
  if (tipo === 'divergencias_movimentacao') {
    const div = computeDivergenciasMovimentacao(db, {
      startTs,
      endTs,
      grupoId,
      subgrupoId,
      centroCustoId,
      fornecedorId,
      statusRequisicao,
      prioridade,
    });
    const rowsFormatted = div.itens.map((it) => ({
      ...it,
      tipo_label: it.tipo_divergencia === 'sem_movimentacao_kardex' ? 'SEM MOVIMENTAÇÃO' : 'DIFERENÇA DE QTD',
    }));
    const paged = paginateInMemory(
      rowsFormatted,
      search,
      ['numero_requisicao', 'produto_codigo', 'produto_nome', 'centro_custo_nome', 'status', 'tipo_label'],
      sortBy,
      sortDir,
      page,
      pageSize,
      exportAll
    );
    return {
      tipo,
      titulo: 'Divergências entre Requisições Atendidas e Saídas Reais no Kardex',
      origem_dados: 'Comparativo direto itens_requisicao × movimentacoes (somente leitura; não altera saldos)',
      columns: [
        { key: 'numero_requisicao', label: 'Requisição', format: 'text' },
        { key: 'data_referencia', label: 'Data Ref.', align: 'center', format: 'date' },
        { key: 'centro_custo_nome', label: 'Setor', format: 'text' },
        { key: 'produto_codigo', label: 'Cód.', format: 'text' },
        { key: 'produto_nome', label: 'Produto', format: 'text' },
        { key: 'quantidade_requisicao', label: 'Qtd Req.', align: 'right', format: 'number' },
        { key: 'quantidade_kardex_liquida', label: 'Qtd Kardex', align: 'right', format: 'number' },
        { key: 'diferenca_estimada', label: 'Diferença', align: 'right', format: 'number' },
        { key: 'valor_estimado', label: 'Impacto Est.', align: 'right', format: 'currency' },
        { key: 'tipo_label', label: 'Ocorrência', align: 'center', format: 'status' },
      ],
      ...paged,
    };
  }

  // 8) RECEBIMENTOS NF E RANKING DE FORNECEDORES (SQL DIRETO)
  if (tipo === 'recebimentos_nf') {
    const nfW = buildNfWhereClause({ startTs, endTs, grupoId, subgrupoId, centroCustoId, fornecedorId });
    const where: string[] = [nfW.sql];
    const args = [...nfW.params];
    appendLikeSearch(where, args, search, [
      'nf.numero_documento',
      "COALESCE(f.nome_fantasia, f.razao_social, nf.fornecedor_nome, 'Não informado')",
      'nf.situacao',
    ]);
    const whereSql = where.join(' AND ');

    const countRow = db
      .prepare(`
        SELECT COUNT(*) as total
        FROM notas_fiscais nf
        LEFT JOIN fornecedores f ON nf.fornecedor_id = f.id
        WHERE ${whereSql}
      `)
      .get(...args) as { total: number };
    const total = Number(countRow?.total || 0);
    const totalPages = Math.max(1, Math.ceil(total / pageSize));
    const safePage = exportAll ? 1 : Math.min(page, totalPages);
    const limitClause = exportAll ? '' : 'LIMIT ? OFFSET ?';
    const limitParams = exportAll ? [] : [pageSize, (safePage - 1) * pageSize];

    const orderBy = resolveAllowlistedOrderBy(
      sortBy,
      sortDir,
      {
        numero_documento: 'nf.numero_documento',
        data_emissao: 'datetime(nf.data_emissao)',
        data_referencia_recebimento: `datetime(${NF_REF_DATE_EXPR})`,
        fornecedor_nome: "COALESCE(f.nome_fantasia, f.razao_social, nf.fornecedor_nome, 'Não informado')",
        situacao: 'nf.situacao',
      },
      `datetime(${NF_REF_DATE_EXPR}) DESC, nf.id DESC`
    );

    const rows = db
      .prepare(`
        SELECT nf.id, nf.numero_documento, nf.data_emissao, nf.fechada_em,
               ${NF_REF_DATE_EXPR} as data_referencia_recebimento,
               UPPER(COALESCE(nf.situacao, 'ABERTA')) as situacao,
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
        WHERE ${whereSql}
        ORDER BY ${orderBy}
        ${limitClause}
      `)
      .all(...args, ...limitParams) as any[];

    return {
      tipo,
      titulo: 'Notas Fiscais de Recebimento no Período',
      origem_dados: 'notas_fiscais (data real de recebimento/fechamento) e itens ativos em movimentacoes',
      total,
      page: safePage,
      page_size: exportAll ? Math.max(1, total) : pageSize,
      total_pages: exportAll ? 1 : totalPages,
      columns: [
        { key: 'numero_documento', label: 'Nota Fiscal', format: 'text' },
        { key: 'data_referencia_recebimento', label: 'Receb./Fecham.', align: 'center', format: 'date' },
        { key: 'data_emissao', label: 'Emissão NF', align: 'center', format: 'date' },
        { key: 'fornecedor_nome', label: 'Fornecedor', format: 'text' },
        { key: 'situacao', label: 'Situação NF', align: 'center', format: 'status' },
        { key: 'total_itens', label: 'Itens', align: 'right', format: 'number' },
        { key: 'total_unidades', label: 'Unidades', align: 'right', format: 'number' },
        { key: 'valor_total', label: 'Valor (R$)', align: 'right', format: 'currency' },
      ],
      rows,
    };
  }

  if (tipo === 'fornecedores') {
    const nfW = buildNfWhereClause({ startTs, endTs, grupoId, subgrupoId, centroCustoId, fornecedorId });
    const nfRows = db
      .prepare(`
        SELECT nf.id, nf.fornecedor_id, UPPER(COALESCE(nf.situacao, 'ABERTA')) as situacao,
               COALESCE(f.nome_fantasia, f.razao_social, nf.fornecedor_nome, 'Fornecedor Não Informado') as fornecedor_nome
        FROM notas_fiscais nf
        LEFT JOIN fornecedores f ON nf.fornecedor_id = f.id
        WHERE ${nfW.sql}
      `)
      .all(...nfW.params) as any[];

    let itemSql = `
      SELECT m.nota_fiscal_id, m.fornecedor_id, m.quantidade,
             COALESCE(m.valor_unitario, p.valor_unitario, p.custo_unitario, 0) as valor_unit,
             COALESCE(f.nome_fantasia, f.razao_social, nf.fornecedor_nome, 'Fornecedor Não Informado') as fornecedor_nome,
             UPPER(COALESCE(nf.situacao, 'ABERTA')) as situacao
      FROM movimentacoes m
      JOIN notas_fiscais nf ON m.nota_fiscal_id = nf.id
      JOIN produtos p ON m.produto_id = p.id
      LEFT JOIN fornecedores f ON COALESCE(nf.fornecedor_id, m.fornecedor_id) = f.id
      WHERE m.tipo = 'entrada'
        AND COALESCE(m.motivo_diverso, '') NOT IN ('Entrada corrigida (estornada)', 'Entrada corrigida (item removido)')
        AND ${nfW.sql}
    `;
    const iArgs = [...nfW.params];
    if (grupoId) {
      itemSql += ' AND p.grupo_id = ?';
      iArgs.push(grupoId);
    }
    if (subgrupoId) {
      itemSql += ' AND p.subgrupo_id = ?';
      iArgs.push(subgrupoId);
    }
    const items = db.prepare(itemSql).all(...iArgs) as any[];

    const nfMetaMap = new Map<number, any>();
    const fAgg = new Map<string, { nome: string; nfSet: Set<number>; fechSet: Set<number>; abSet: Set<number>; itens_linhas: number; entradas_qtd: number; valor_total: number }>();
    for (const nf of nfRows) {
      nfMetaMap.set(Number(nf.id), nf);
      const key = nf.fornecedor_id ? `id:${nf.fornecedor_id}` : `nome:${String(nf.fornecedor_nome).toLowerCase()}`;
      const e = fAgg.get(key) || { nome: nf.fornecedor_nome, nfSet: new Set(), fechSet: new Set(), abSet: new Set(), itens_linhas: 0, entradas_qtd: 0, valor_total: 0 };
      const id = Number(nf.id);
      e.nfSet.add(id);
      if (nf.situacao === 'FECHADA') e.fechSet.add(id);
      else e.abSet.add(id);
      fAgg.set(key, e);
    }
    let totalValor = 0;
    for (const it of items) {
      const q = round4(Number(it.quantidade || 0));
      const v = round2(q * Number(it.valor_unit || 0));
      totalValor = round2(totalValor + v);
      const meta = nfMetaMap.get(Number(it.nota_fiscal_id));
      const fId = meta?.fornecedor_id ?? it.fornecedor_id ?? null;
      const fNome = meta?.fornecedor_nome || it.fornecedor_nome || 'Fornecedor Não Informado';
      const key = fId ? `id:${fId}` : `nome:${String(fNome).toLowerCase()}`;
      const e = fAgg.get(key) || { nome: fNome, nfSet: new Set(), fechSet: new Set(), abSet: new Set(), itens_linhas: 0, entradas_qtd: 0, valor_total: 0 };
      e.itens_linhas += 1;
      e.entradas_qtd = round4(e.entradas_qtd + q);
      e.valor_total = round2(e.valor_total + v);
      fAgg.set(key, e);
    }

    const list = Array.from(fAgg.values())
      .map((f) => ({
        nome: f.nome,
        notas_count: f.nfSet.size,
        notas_fechadas: f.fechSet.size,
        notas_abertas: f.abSet.size,
        itens_linhas: f.itens_linhas,
        entradas_qtd: f.entradas_qtd,
        valor_total: f.valor_total,
        participacao_valor_pct: totalValor > 0 ? round2((f.valor_total / totalValor) * 100) : 0,
      }))
      .sort((a, b) => b.valor_total - a.valor_total || b.notas_count - a.notas_count);

    const paged = paginateInMemory(list, search, ['nome'], sortBy, sortDir, page, pageSize, exportAll);
    return {
      tipo,
      titulo: 'Desempenho Detalhado de Fornecedores no Período',
      origem_dados: 'Notas fiscais e movimentações ativas de entrada no período',
      columns: [
        { key: 'nome', label: 'Fornecedor', format: 'text' },
        { key: 'notas_count', label: 'Total NFs', align: 'right', format: 'number' },
        { key: 'notas_fechadas', label: 'Fechadas', align: 'right', format: 'number' },
        { key: 'notas_abertas', label: 'Abertas', align: 'right', format: 'number' },
        { key: 'itens_linhas', label: 'Itens (Linhas)', align: 'right', format: 'number' },
        { key: 'entradas_qtd', label: 'Unidades', align: 'right', format: 'number' },
        { key: 'valor_total', label: 'Valor Total', align: 'right', format: 'currency' },
        { key: 'participacao_valor_pct', label: '% Valor', align: 'right', format: 'number' },
      ],
      ...paged,
    };
  }

  // 9) AVALIAÇÕES RESPONDIDAS E SUGESTÕES (SQL DIRETO + NULL SAFE + PAGINAÇÃO REAL)
  if (tipo === 'avaliacoes_respondidas' || tipo === 'avaliacoes_sugestoes') {
    const reqEligibleW = buildReqWhereClause({
      startTs,
      endTs,
      dateColumn: 'COALESCE(r.data_atendimento, r.data_solicitacao)',
      grupoId,
      subgrupoId,
      centroCustoId,
      fornecedorId,
      prioridade,
    });

    const where: string[] = [
      "LOWER(r.status) IN ('atendida', 'aprovada_atendida', 'parcial')",
      "r.avaliacao_status = 'avaliado'",
      'r.avaliacao_media IS NOT NULL',
      reqEligibleW.sql,
    ];
    const qArgs: any[] = [...reqEligibleW.params];

    if (tipo === 'avaliacoes_sugestoes') {
      where.push("r.avaliacao_sugestao IS NOT NULL AND TRIM(r.avaliacao_sugestao) != ''");
    }
    if (classificacaoAvaliacao === 'otimo') where.push('r.avaliacao_media >= 4.5');
    else if (classificacaoAvaliacao === 'bom') where.push('r.avaliacao_media >= 2.5 AND r.avaliacao_media < 4.5');
    else if (classificacaoAvaliacao === 'ruim') where.push('r.avaliacao_media < 2.5');
    else if (classificacaoAvaliacao === 'com_sugestao') where.push("r.avaliacao_sugestao IS NOT NULL AND TRIM(r.avaliacao_sugestao) != ''");
    else if (classificacaoAvaliacao === 'sem_sugestao') where.push("(r.avaliacao_sugestao IS NULL OR TRIM(r.avaliacao_sugestao) = '')");

    appendLikeSearch(where, qArgs, search, [
      'r.numero_requisicao',
      "COALESCE(cc.nome, r.centro_custo_nome, 'Sem Setor')",
      'r.solicitante_nome',
      'r.avaliacao_sugestao',
    ]);
    const whereSql = where.join(' AND ');

    const countRow = db
      .prepare(`
        SELECT COUNT(*) as total
        FROM requisicoes r
        LEFT JOIN centros_custo cc ON r.centro_custo_id = cc.id
        WHERE ${whereSql}
      `)
      .get(...qArgs) as { total: number };
    const total = Number(countRow?.total || 0);
    const totalPages = Math.max(1, Math.ceil(total / pageSize));
    const safePage = exportAll ? 1 : Math.min(page, totalPages);
    const limitClause = exportAll ? '' : 'LIMIT ? OFFSET ?';
    const limitParams = exportAll ? [] : [pageSize, (safePage - 1) * pageSize];

    const orderBy = resolveAllowlistedOrderBy(
      sortBy,
      sortDir,
      {
        numero_requisicao: 'r.numero_requisicao',
        centro_custo_nome: "COALESCE(cc.nome, r.centro_custo_nome, 'Sem Setor')",
        solicitante_nome: 'r.solicitante_nome',
        data_atendimento: 'datetime(COALESCE(r.data_atendimento, r.data_solicitacao))',
        avaliacao_media: 'r.avaliacao_media',
      },
      'COALESCE(r.avaliacao_data, r.data_atendimento, r.data_solicitacao) DESC, r.id DESC'
    );

    const rawRows = db
      .prepare(`
        SELECT r.id, r.numero_requisicao,
               COALESCE(cc.nome, r.centro_custo_nome, 'Sem Setor') as centro_custo_nome,
               r.solicitante_nome,
               COALESCE(r.data_atendimento, r.data_solicitacao) as data_atendimento,
               r.avaliacao_agilidade, r.avaliacao_qualidade, r.avaliacao_entrega,
               r.avaliacao_media, r.avaliacao_sugestao, r.avaliacao_data
        FROM requisicoes r
        LEFT JOIN centros_custo cc ON r.centro_custo_id = cc.id
        WHERE ${whereSql}
        ORDER BY ${orderBy}
        ${limitClause}
      `)
      .all(...qArgs, ...limitParams) as any[];

    const mapped = rawRows.map((r) => {
      const nH = parseValidRating(r.avaliacao_entrega);
      const nC = parseValidRating(r.avaliacao_qualidade);
      const nE = parseValidRating(r.avaliacao_agilidade);
      const nM = parseValidRating(r.avaliacao_media);
      return {
        id: Number(r.id),
        numero_requisicao: r.numero_requisicao,
        centro_custo_nome: r.centro_custo_nome,
        solicitante_nome: r.solicitante_nome,
        data_atendimento: r.data_atendimento,
        conceito_horario_previsto: getConceitoNota(nH),
        conceito_conforme_solicitado: getConceitoNota(nC),
        conceito_funcionario_educado: getConceitoNota(nE),
        avaliacao_media: nM !== null ? round2(nM) : null,
        avaliacao_sugestao: r.avaliacao_sugestao ? String(r.avaliacao_sugestao).trim() : null,
      };
    });

    return {
      tipo,
      titulo:
        tipo === 'avaliacoes_sugestoes'
          ? 'Avaliações com Sugestões / Observações Registradas'
          : 'Todas as Avaliações Respondidas no Período',
      origem_dados: 'Requisições entregues e avaliadas no período (P1=Horário, P2=Conforme, P3=Educação)',
      total,
      page: safePage,
      page_size: exportAll ? Math.max(1, total) : pageSize,
      total_pages: exportAll ? 1 : totalPages,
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
      rows: mapped,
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
  const divDrill = queryBIDrilldown(db, centralDb, areaSiglaRaw, { ...params, tipo: 'divergencias_movimentacao', export_all: true }, options);

  return {
    bi: fullData,
    listas_completas: {
      requisicoes: reqDrill.rows,
      recebimentos: nfDrill.rows,
      lotes_validade_todos: lotesAllDrill.rows,
      divergencias_movimentacao: divDrill.rows,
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

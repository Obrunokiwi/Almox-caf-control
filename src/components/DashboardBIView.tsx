import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import {
  ArrowLeft,
  BarChart3,
  RefreshCw,
  FileSpreadsheet,
  FileDown,
  Printer,
  AlertTriangle,
  ArrowUpRight,
  Calendar,
  Filter,
  Package,
  TrendingUp,
  Clock,
  ShieldAlert,
  Building2,
  Truck,
  Layers,
  Monitor,
  ThumbsUp,
  MessageSquare,
  Minimize2,
  Play,
  Pause,
  ChevronLeft,
  ChevronRight,
  Sun,
  Moon,
  Eye,
  Info,
  X,
  Lock,
  CheckCircle2,
} from 'lucide-react';
import {
  ResponsiveContainer,
  ComposedChart,
  BarChart,
  Bar,
  Line,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  Cell,
} from 'recharts';
import * as XLSX from 'xlsx';
import type {
  Usuario,
  EmpresaUnidade,
  CentroCusto,
  GrupoProduto,
  SubgrupoProduto,
  Fornecedor,
  DashboardBIData,
  BIComparacaoMetrica,
} from '../types/index.ts';
import { getAuthHeaders } from '../utils/apiUtils.ts';
import { generateDashboardBIPDF, type BIPdfTabKey } from '../utils/pdfGenerator.ts';
import { useToast } from '../context/ToastContext.tsx';
import { BIDrilldownModal } from './BIDrilldownModal.tsx';

interface DashboardBIViewProps {
  currentUser: Usuario | null;
  activeUnidade?: EmpresaUnidade | null;
  centrosCusto: CentroCusto[];
  onVoltar: () => void;
  onNavigate: (tab: string) => void;
}

type PeriodPreset = '30d' | '90d' | '6m' | '12m' | 'mes_atual' | 'mes_anterior' | 'ano_atual' | 'custom';
type BITab = 'executiva' | 'operacao' | 'criticidade' | 'fornecedores' | 'qualidade';
type GranularidadeOption = 'auto' | 'diario' | 'semanal' | 'mensal' | 'anual';

const GRANULARIDADE_LABELS: Record<'diario' | 'semanal' | 'mensal' | 'anual', string> = {
  diario: 'Diária',
  semanal: 'Semanal',
  mensal: 'Mensal',
  anual: 'Anual',
};

const TAB_CONFIG: Array<{ id: BITab; label: string; shortLabel: string }> = [
  { id: 'executiva', label: '1. Visão Executiva', shortLabel: 'Visão Executiva' },
  { id: 'operacao', label: '2. Análise de Operação', shortLabel: 'Análise de Operação' },
  { id: 'criticidade', label: '3. Validade e Criticidade', shortLabel: 'Validade & Criticidade' },
  { id: 'fornecedores', label: '4. Recebimentos & Fornecedores', shortLabel: 'Recebimentos & Fornec.' },
  { id: 'qualidade', label: '5. Qualidade do Atendimento', shortLabel: 'Qualidade Atendimento' },
];

function getIsoDateDaysAgo(days: number): string {
  const d = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
  return d.toISOString().slice(0, 10);
}

function getTodayIso(): string {
  return new Date().toISOString().slice(0, 10);
}

function getPresetDates(preset: Exclude<PeriodPreset, 'custom'>): { ini: string; fim: string } {
  const now = new Date();
  const today = now.toISOString().slice(0, 10);
  if (preset === '30d') return { ini: getIsoDateDaysAgo(29), fim: today };
  if (preset === '90d') return { ini: getIsoDateDaysAgo(89), fim: today };
  if (preset === '6m') return { ini: getIsoDateDaysAgo(179), fim: today };
  if (preset === '12m') return { ini: getIsoDateDaysAgo(364), fim: today };
  if (preset === 'mes_atual') {
    const ini = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString().slice(0, 10);
    return { ini, fim: today };
  }
  if (preset === 'mes_anterior') {
    const ini = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1)).toISOString().slice(0, 10);
    const fim = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 0)).toISOString().slice(0, 10);
    return { ini, fim };
  }
  const iniAno = `${now.getUTCFullYear()}-01-01`;
  return { ini: iniAno, fim: today };
}

const formatBRL = (value: number | null | undefined) =>
  value === null || value === undefined
    ? 'Sem dados'
    : Number(value).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });

const formatBRLCompact = (value: number) => {
  const num = Number(value || 0);
  if (Math.abs(num) >= 1_000_000) return `R$ ${(num / 1_000_000).toLocaleString('pt-BR', { maximumFractionDigits: 1 })}M`;
  if (Math.abs(num) >= 1_000) return `R$ ${(num / 1_000).toLocaleString('pt-BR', { maximumFractionDigits: 1 })}k`;
  return formatBRL(num);
};

const formatNum = (value: number | null | undefined) =>
  value === null || value === undefined
    ? 'Sem dados'
    : Number(value).toLocaleString('pt-BR', { maximumFractionDigits: 2 });

const formatPct = (value: number | null | undefined) =>
  value === null || value === undefined ? 'Sem dados' : `${formatNum(value)}%`;

const formatHours = (value: number | null | undefined) =>
  value === null || value === undefined ? 'Sem dados' : `${formatNum(value)}h`;

const formatDateBR = (iso?: string | null) => {
  if (!iso) return '—';
  const clean = String(iso).slice(0, 10);
  const parts = clean.split('-');
  return parts.length === 3 ? `${parts[2]}/${parts[1]}/${parts[0]}` : clean;
};

export const DashboardBIView: React.FC<DashboardBIViewProps> = ({
  currentUser,
  activeUnidade,
  centrosCusto,
  onVoltar,
  onNavigate,
}) => {
  const { toast } = useToast();
  const areaSigla =
    currentUser?.area_sigla ||
    sessionStorage.getItem('multi_almox_area_sigla') ||
    localStorage.getItem('multi_almox_area_sigla') ||
    'ALM';

  // Navegação e Modos
  const [activeTab, setActiveTab] = useState<BITab>('executiva');
  const [kioskMode, setKioskMode] = useState<boolean>(false);
  const [kioskTheme, setKioskTheme] = useState<'dark' | 'light'>('dark');
  const [kioskIntervalSec, setKioskIntervalSec] = useState<number>(30);
  const [kioskPaused, setKioskPaused] = useState<boolean>(false);
  const [kioskTabs, setKioskTabs] = useState<BITab[]>([
    'executiva',
    'operacao',
    'criticidade',
    'fornecedores',
    'qualidade',
  ]);
  const [kioskRefreshSec, setKioskRefreshSec] = useState<number>(300);
  const [lastUpdatedAt, setLastUpdatedAt] = useState<string>('');
  const [staleWarning, setStaleWarning] = useState<string | null>(null);

  // Drilldown e Modais de Exportação PDF
  const [drillTipo, setDrillTipo] = useState<string | null>(null);
  const [pdfModalOpen, setPdfModalOpen] = useState<boolean>(false);
  const [pdfSelectedTabs, setPdfSelectedTabs] = useState<BIPdfTabKey[]>([
    'executiva',
    'operacao',
    'criticidade',
    'fornecedores',
    'qualidade',
  ]);
  const [pdfPreviewUrl, setPdfPreviewUrl] = useState<string | null>(null);
  const [pdfPreviewTitle, setPdfPreviewTitle] = useState<string>('');
  const [showFormulas, setShowFormulas] = useState<boolean>(false);

  // Filtros globais e dimensionais
  const [preset, setPreset] = useState<PeriodPreset>('90d');
  const [dataInicio, setDataInicio] = useState<string>(() => getIsoDateDaysAgo(89));
  const [dataFim, setDataFim] = useState<string>(() => getTodayIso());
  const [granularidade, setGranularidade] = useState<GranularidadeOption>('auto');
  const [grupoId, setGrupoId] = useState<string>('');
  const [subgrupoId, setSubgrupoId] = useState<string>('');
  const [centroCustoId, setCentroCustoId] = useState<string>('');
  const [fornecedorId, setFornecedorId] = useState<string>('');
  const [statusRequisicao, setStatusRequisicao] = useState<string>('');
  const [prioridade, setPrioridade] = useState<string>('');
  const [faixaVencimento, setFaixaVencimento] = useState<string>('');
  const [classificacaoAvaliacao, setClassificacaoAvaliacao] = useState<string>('');
  const [qualPage, setQualPage] = useState<number>(1);

  // Dados auxiliares
  const [grupos, setGrupos] = useState<GrupoProduto[]>([]);
  const [subgrupos, setSubgrupos] = useState<SubgrupoProduto[]>([]);
  const [fornecedores, setFornecedores] = useState<Fornecedor[]>([]);

  // Dados do BI
  const [biData, setBiData] = useState<DashboardBIData | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [isExportingPdf, setIsExportingPdf] = useState<boolean>(false);
  const [isExportingExcel, setIsExportingExcel] = useState<boolean>(false);

  // Sub-controles visuais
  const [chartMetric, setChartMetric] = useState<'valor' | 'quantidade'>('valor');
  const [rightBreakdownMode, setRightBreakdownMode] = useState<'mix' | 'grupos'>('mix');
  const [abcFiltroClasse, setAbcFiltroClasse] = useState<'TODOS' | 'A' | 'B' | 'C'>('TODOS');
  const [fornRankingMode, setFornRankingMode] = useState<'valor' | 'itens'>('valor');

  const abortControllerRef = useRef<AbortController | null>(null);
  const fetchSeqRef = useRef<number>(0);
  const isDark = kioskMode && kioskTheme === 'dark';

  // Tema visual unificado garantindo alto contraste em Light e Dark
  const ui = useMemo(
    () => ({
      card: isDark
        ? 'bg-slate-900 border-slate-800 text-slate-100'
        : 'bg-white border-slate-200 text-slate-900',
      subCard: isDark
        ? 'bg-slate-800/70 border-slate-700 text-slate-100'
        : 'bg-slate-50 border-slate-200 text-slate-900',
      title: isDark ? 'text-white' : 'text-slate-900',
      text: isDark ? 'text-slate-200' : 'text-slate-800',
      muted: isDark ? 'text-slate-400' : 'text-slate-600',
      tableHead: isDark
        ? 'bg-slate-900 border-b border-slate-800 text-slate-400'
        : 'bg-slate-50 border-b border-slate-200 text-slate-600',
      tableRowHover: isDark ? 'hover:bg-slate-800/40' : 'hover:bg-slate-50',
      tableDivide: isDark ? 'divide-slate-800/70' : 'divide-slate-200',
      input: isDark
        ? 'bg-slate-800 border-slate-700 text-slate-100 placeholder-slate-400'
        : 'bg-white border-slate-300 text-slate-900 placeholder-slate-400',
      segmentedWrap: isDark
        ? 'bg-slate-800 border-slate-700'
        : 'bg-slate-100 border-slate-200',
      segmentedIdle: isDark ? 'text-slate-300 hover:text-white' : 'text-slate-700 hover:text-slate-950',
      btnSecondary: isDark
        ? 'border-slate-700 bg-slate-800 text-slate-200 hover:bg-slate-700'
        : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50',
      progressBg: isDark ? 'bg-slate-800' : 'bg-slate-200',
      gridStroke: isDark ? '#334155' : '#e2e8f0',
      axisStroke: isDark ? '#64748b' : '#cbd5e1',
      axisTick: isDark ? '#94a3b8' : '#475569',
      tooltipBg: isDark ? '#0f172a' : '#ffffff',
      tooltipBorder: isDark ? '#334155' : '#cbd5e1',
      tooltipColor: isDark ? '#f8fafc' : '#0f172a',
    }),
    [isDark]
  );

  // Carrega filtros dimensionais (grupos, subgrupos, fornecedores)
  useEffect(() => {
    let active = true;
    (async () => {
      try {
        const [gRes, sRes, fRes] = await Promise.all([
          fetch('/api/grupos-produtos', { headers: getAuthHeaders() }),
          fetch('/api/subgrupos-produtos', { headers: getAuthHeaders() }),
          fetch('/api/fornecedores', { headers: getAuthHeaders() }),
        ]);
        if (active && gRes.ok) {
          const rows = await gRes.json();
          if (Array.isArray(rows)) setGrupos(rows);
        }
        if (active && sRes.ok) {
          const rows = await sRes.json();
          if (Array.isArray(rows)) setSubgrupos(rows);
        }
        if (active && fRes.ok) {
          const rows = await fRes.json();
          if (Array.isArray(rows)) setFornecedores(rows.filter((f: any) => f.ativo !== 0));
        }
      } catch {
        // Ignora erro não-crítico nos combos auxiliares
      }
    })();
    return () => {
      active = false;
    };
  }, [areaSigla]);

  const filteredSubgrupos = useMemo(() => {
    if (!grupoId) return subgrupos;
    return subgrupos.filter((s) => String(s.grupo_id || '') === grupoId);
  }, [subgrupos, grupoId]);

  const activeCentrosCusto = useMemo(
    () => centrosCusto.filter((cc) => cc.ativo === 1),
    [centrosCusto]
  );

  const buildApiParams = useCallback(
    (extra?: { page?: number; pageSize?: number }) => {
      const qs = new URLSearchParams();
      if (dataInicio) qs.set('data_inicio', dataInicio);
      if (dataFim) qs.set('data_fim', dataFim);
      if (granularidade && granularidade !== 'auto') qs.set('granularidade', granularidade);
      if (grupoId) qs.set('grupo_id', grupoId);
      if (subgrupoId) qs.set('subgrupo_id', subgrupoId);
      if (centroCustoId) qs.set('centro_custo_id', centroCustoId);
      if (fornecedorId) qs.set('fornecedor_id', fornecedorId);
      if (statusRequisicao) qs.set('status_requisicao', statusRequisicao);
      if (prioridade) qs.set('prioridade', prioridade);
      if (faixaVencimento) qs.set('faixa_vencimento', faixaVencimento);
      if (classificacaoAvaliacao) qs.set('classificacao_avaliacao', classificacaoAvaliacao);
      if (kioskMode) qs.set('kiosk_mode', 'true');
      qs.set('page', String(extra?.page ?? qualPage));
      qs.set('page_size', String(extra?.pageSize ?? 25));
      return qs.toString();
    },
    [
      dataInicio,
      dataFim,
      granularidade,
      grupoId,
      subgrupoId,
      centroCustoId,
      fornecedorId,
      statusRequisicao,
      prioridade,
      faixaVencimento,
      classificacaoAvaliacao,
      kioskMode,
      qualPage,
    ]
  );

  const fetchDashboardBI = useCallback(
    async (isBackgroundRefresh = false) => {
      if (abortControllerRef.current) {
        abortControllerRef.current.abort();
      }
      const controller = new AbortController();
      abortControllerRef.current = controller;
      const seq = ++fetchSeqRef.current;

      if (!isBackgroundRefresh || !biData) setLoading(true);
      if (!isBackgroundRefresh) setErrorMsg(null);

      try {
        const res = await fetch(`/api/dashboard/bi?${buildApiParams()}`, {
          headers: getAuthHeaders(),
          signal: controller.signal,
        });
        const json = await res.json().catch(() => null);
        if (!res.ok) {
          throw new Error(json?.error || 'Não foi possível carregar os indicadores do BI.');
        }
        if (seq !== fetchSeqRef.current || controller.signal.aborted) return;
        setBiData(json as DashboardBIData);
        setLastUpdatedAt(new Date().toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit', second: '2-digit' }));
        setStaleWarning(null);
        setErrorMsg(null);
      } catch (err: any) {
        if (err?.name === 'AbortError' || controller.signal.aborted) return;
        if (seq !== fetchSeqRef.current) return;
        const msg = err?.message || 'Erro de comunicação ao atualizar o Dashboard BI.';
        if (isBackgroundRefresh && biData) {
          // Mantém último conjunto válido em tela no Modo TV
          setStaleWarning(`Falha na atualização automática (${msg}). Exibindo última carga válida.`);
        } else {
          setErrorMsg(msg);
        }
      } finally {
        if (seq === fetchSeqRef.current && !controller.signal.aborted) {
          setLoading(false);
        }
      }
    },
    [buildApiParams, biData]
  );

  useEffect(() => {
    fetchDashboardBI(false);
    return () => {
      if (abortControllerRef.current) {
        abortControllerRef.current.abort();
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    dataInicio,
    dataFim,
    granularidade,
    grupoId,
    subgrupoId,
    centroCustoId,
    fornecedorId,
    statusRequisicao,
    prioridade,
    faixaVencimento,
    classificacaoAvaliacao,
    kioskMode,
    qualPage,
    areaSigla,
  ]);

  // Gestão de Tela Cheia e ESC no Modo TV (com limpeza imediata de PII em memória)
  const toggleKioskMode = async (enable: boolean) => {
    if (enable) {
      setDrillTipo(null);
      setPdfModalOpen(false);
      setBiData((prev) =>
        prev
          ? {
              ...prev,
              qualidade_atendimento: {
                ...prev.qualidade_atendimento,
                avaliacoes: [],
              },
            }
          : prev
      );
    }
    setKioskMode(enable);
    if (enable) {
      if (!kioskTabs.includes(activeTab)) {
        setActiveTab(kioskTabs[0] || 'executiva');
      }
      try {
        if (document.documentElement.requestFullscreen && !document.fullscreenElement) {
          await document.documentElement.requestFullscreen();
        }
      } catch {
        // Ignora se fullscreen nativo não estiver disponível no iframe
      }
    } else {
      try {
        if (document.fullscreenElement && document.exitFullscreen) {
          await document.exitFullscreen();
        }
      } catch {
        // Ignora
      }
    }
  };

  useEffect(() => {
    if (!kioskMode) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setKioskMode(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [kioskMode]);

  // Rotação automática configurável de abas no Modo TV
  useEffect(() => {
    if (!kioskMode || kioskPaused || kioskTabs.length <= 1) return;
    const timer = window.setInterval(() => {
      setActiveTab((prev) => {
        const idx = kioskTabs.indexOf(prev);
        return kioskTabs[(idx + 1) % kioskTabs.length];
      });
    }, kioskIntervalSec * 1000);
    return () => window.clearInterval(timer);
  }, [kioskMode, kioskPaused, kioskTabs, kioskIntervalSec]);

  // Atualização automática de dados no Modo TV sem sobrecarga
  useEffect(() => {
    if (!kioskMode || kioskRefreshSec <= 0) return;
    const timer = window.setInterval(() => {
      fetchDashboardBI(true);
    }, kioskRefreshSec * 1000);
    return () => window.clearInterval(timer);
  }, [kioskMode, kioskRefreshSec, fetchDashboardBI]);

  const stepKioskTab = (dir: -1 | 1) => {
    const list = kioskTabs.length > 0 ? kioskTabs : TAB_CONFIG.map((t) => t.id);
    const idx = list.indexOf(activeTab);
    const nextIdx = (idx + dir + list.length) % list.length;
    setActiveTab(list[nextIdx]);
  };

  const handleSelectPreset = (nextPreset: Exclude<PeriodPreset, 'custom'>) => {
    setPreset(nextPreset);
    const { ini, fim } = getPresetDates(nextPreset);
    setDataInicio(ini);
    setDataFim(fim);
    setQualPage(1);
  };

  const handleClearFilters = () => {
    setGrupoId('');
    setSubgrupoId('');
    setCentroCustoId('');
    setFornecedorId('');
    setStatusRequisicao('');
    setPrioridade('');
    setFaixaVencimento('');
    setClassificacaoAvaliacao('');
    setQualPage(1);
  };

  const hasDimensionalFilters = Boolean(
    grupoId ||
      subgrupoId ||
      centroCustoId ||
      fornecedorId ||
      statusRequisicao ||
      prioridade ||
      faixaVencimento ||
      classificacaoAvaliacao
  );

  // Aplicabilidade semântica dos filtros por aba
  const filterApplicability = useMemo(() => {
    const isExec = activeTab === 'executiva';
    const isOp = activeTab === 'operacao';
    const isCrit = activeTab === 'criticidade';
    const isForn = activeTab === 'fornecedores';
    const isQual = activeTab === 'qualidade';
    return {
      centroCusto: !isCrit,
      fornecedor: true,
      statusReq: isOp || isExec,
      prioridade: isOp || isQual || isExec,
      faixaValidade: isCrit || isExec,
      classificacaoQual: isQual,
      motivoCentroCusto: isCrit ? 'Estoque e lotes são globais na área (sem vínculo de centro de custo)' : '',
      motivoStatus: !isOp && !isExec ? 'Aplicável apenas na Visão Executiva e Análise de Operação' : '',
      motivoPrioridade: !isOp && !isQual && !isExec ? 'Aplicável a Requisições (Operação e Qualidade)' : '',
      motivoFaixa: !isCrit && !isExec ? 'Aplicável a Validade FEFO (Criticidade)' : '',
      motivoQual: !isQual ? 'Aplicável na aba Qualidade do Atendimento' : '',
    };
  }, [activeTab]);

  const filtroDescricao = useMemo(() => {
    const parts: string[] = [];
    if (grupoId) {
      const g = grupos.find((item) => String(item.id) === grupoId);
      if (g) parts.push(`Grupo: ${g.nome}`);
    }
    if (subgrupoId) {
      const s = subgrupos.find((item) => String(item.id) === subgrupoId);
      if (s) parts.push(`Subgrupo: ${s.nome}`);
    }
    if (centroCustoId) {
      const cc = centrosCusto.find((item) => String(item.id) === centroCustoId);
      if (cc) parts.push(`Setor: ${cc.nome}`);
    }
    if (fornecedorId) {
      const f = fornecedores.find((item) => String(item.id) === fornecedorId);
      if (f) parts.push(`Fornecedor: ${f.nome_fantasia || f.razao_social}`);
    }
    if (statusRequisicao) parts.push(`Status Req: ${statusRequisicao}`);
    if (prioridade) parts.push(`Prioridade: ${prioridade}`);
    if (faixaVencimento) parts.push(`Validade: ${faixaVencimento}`);
    if (classificacaoAvaliacao) parts.push(`Avaliação: ${classificacaoAvaliacao}`);
    return parts.join(' · ');
  }, [
    grupoId,
    subgrupoId,
    centroCustoId,
    fornecedorId,
    statusRequisicao,
    prioridade,
    faixaVencimento,
    classificacaoAvaliacao,
    grupos,
    subgrupos,
    centrosCusto,
    fornecedores,
  ]);

  const abcItensFiltrados = useMemo(() => {
    const list = biData?.curva_abc.itens || [];
    if (abcFiltroClasse === 'TODOS') return list;
    return list.filter((i) => i.classe === abcFiltroClasse);
  }, [biData, abcFiltroClasse]);

  // Exportação completa em Excel (.xlsx) sem truncamento de listas
  const handleExportExcel = async () => {
    if (!biData) return;
    setIsExportingExcel(true);
    try {
      const res = await fetch(`/api/dashboard/bi/export?${buildApiParams()}`, {
        headers: getAuthHeaders(),
      });
      const exportPayload = await res.json().catch(() => null);
      if (!res.ok || !exportPayload?.bi) {
        throw new Error(exportPayload?.error || 'Falha ao obter dados completos para Excel.');
      }

      const full: DashboardBIData = exportPayload.bi;
      const listas = exportPayload.listas_completas;
      const wb = XLSX.utils.book_new();

      // Aba 1: KPIs Executivos
      const kpiRows = [
        { Categoria: 'Posição Atual (Hoje)', Indicador: 'Valorização Atual em Estoque (R$)', Valor: full.kpis.valor_estoque_atual },
        { Categoria: 'Posição Atual (Hoje)', Indicador: 'Total de Produtos Ativos (SKUs)', Valor: full.kpis.total_produtos_ativos },
        { Categoria: 'Posição Atual (Hoje)', Indicador: 'Total de Unidades em Estoque', Valor: full.kpis.total_unidades_estoque },
        { Categoria: 'Posição Atual (Hoje)', Indicador: 'Produtos Zerados', Valor: full.kpis.itens_zerados },
        { Categoria: 'Posição Atual (Hoje)', Indicador: 'Produtos Abaixo do Mínimo', Valor: full.kpis.itens_abaixo_minimo },
        { Categoria: 'Posição Atual (Hoje)', Indicador: 'Produtos em Situação Crítica (Sem Duplicidade)', Valor: full.kpis.produtos_situacao_critica },
        { Categoria: 'Posição Atual (Hoje)', Indicador: 'Índice de Criticidade — Abastecimento (%)', Valor: full.criticidade.indice_criticidade_abastecimento_pct ?? 'Sem dados' },
        { Categoria: 'Posição Atual (Hoje)', Indicador: 'Índice de Criticidade — Validade (%)', Valor: full.criticidade.indice_criticidade_validade_pct ?? 'Não aplicável' },
        { Categoria: 'Posição Atual (Hoje)', Indicador: 'Lotes Reais Monitorados de Validade', Valor: full.criticidade.total_lotes_validade_monitorados },
        { Categoria: 'Movimentação Kardex', Indicador: 'Entradas no Período (Qtd)', Valor: full.kpis.qtd_entradas_periodo },
        { Categoria: 'Movimentação Kardex', Indicador: 'Entradas no Período (R$)', Valor: full.kpis.valor_entradas_periodo },
        { Categoria: 'Movimentação Kardex', Indicador: 'Saídas Totais no Período (Qtd)', Valor: full.kpis.qtd_saidas_periodo },
        { Categoria: 'Movimentação Kardex', Indicador: 'Saídas via Requisições (Qtd)', Valor: full.kpis.qtd_saidas_requisicoes },
        { Categoria: 'Movimentação Kardex', Indicador: 'Saídas Consumo Direto / Manuais (Qtd)', Valor: full.kpis.qtd_saidas_manuais },
        { Categoria: 'Movimentação Kardex', Indicador: 'Saídas Totais no Período (R$)', Valor: full.kpis.valor_saidas_periodo },
        { Categoria: 'Auditoria Kardex', Indicador: 'Itens de Requisição com Divergência no Kardex', Valor: full.divergencias_movimentacao?.total_itens_divergentes ?? 0 },
        { Categoria: 'Auditoria Kardex', Indicador: 'Impacto Financeiro Estimado das Divergências (R$)', Valor: full.divergencias_movimentacao?.valor_impacto_estimado ?? 0 },
        { Categoria: 'Operação', Indicador: 'Requisições Total', Valor: full.operacao.total_requisicoes },
        { Categoria: 'Operação', Indicador: 'Requisições Concluídas (Total)', Valor: full.operacao.requisicoes_concluidas },
        { Categoria: 'Operação', Indicador: 'Entregas Comprovadas (Histórico Entrega)', Valor: full.operacao.requisicoes_entregues_comprovadas },
        { Categoria: 'Operação', Indicador: 'Concluídas Legado sem Evento Entrega', Valor: full.operacao.requisicoes_concluidas_legado_sem_entrega },
        { Categoria: 'Operação', Indicador: 'Em Análise / Rascunho', Valor: full.operacao.requisicoes_em_analise },
        { Categoria: 'Operação', Indicador: 'Requisições Em Separação (Abertas)', Valor: full.operacao.requisicoes_em_separacao },
        { Categoria: 'Operação', Indicador: 'Taxa de Conclusão (%)', Valor: full.operacao.taxa_conclusao_pct ?? 'Sem dados' },
        { Categoria: 'Operação', Indicador: 'Lead Time Separação (h)', Valor: full.operacao.tempo_medio_separacao_horas ?? 'Sem dados' },
        { Categoria: 'Operação', Indicador: 'Lead Time Entrega Comprovada (h)', Valor: full.operacao.tempo_medio_entrega_comprovada_horas ?? 'Sem dados' },
        { Categoria: 'Recebimentos', Indicador: 'Referência Temporal NF', Valor: full.recebimentos_fornecedores.referencia_temporal_utilizada },
        { Categoria: 'Recebimentos', Indicador: 'Notas Fiscais Fechadas', Valor: full.recebimentos_fornecedores.notas_fechadas ?? full.recebimentos_fornecedores.recebimentos_fechados },
        { Categoria: 'Recebimentos', Indicador: 'Valor Notas Fechadas (R$)', Valor: full.recebimentos_fornecedores.valor_recebimentos_fechados },
        { Categoria: 'Recebimentos', Indicador: 'Notas Fiscais Abertas', Valor: full.recebimentos_fornecedores.notas_abertas ?? full.recebimentos_fornecedores.recebimentos_abertos },
        { Categoria: 'Recebimentos', Indicador: 'Valor Notas Abertas (R$)', Valor: full.recebimentos_fornecedores.valor_notas_abertas },
        { Categoria: 'Recebimentos', Indicador: 'Valor Total Consolidado Recebido (R$)', Valor: full.recebimentos_fornecedores.valor_financeiro_recebido },
        { Categoria: 'Qualidade', Indicador: 'Requisições Elegíveis para Avaliação', Valor: full.qualidade_atendimento.total_elegiveis },
        { Categoria: 'Qualidade', Indicador: 'Avaliações Respondidas (Geral)', Valor: full.qualidade_atendimento.total_avaliacoes_respondidas_geral ?? full.qualidade_atendimento.total_avaliacoes },
        { Categoria: 'Qualidade', Indicador: 'Taxa de Participação Geral (%)', Valor: full.qualidade_atendimento.taxa_participacao_geral_pct ?? full.qualidade_atendimento.taxa_participacao_pct ?? 'Sem dados' },
        { Categoria: 'Qualidade', Indicador: 'Média Geral de Satisfação (Invariada)', Valor: full.qualidade_atendimento.media_geral ?? 'Sem dados' },
        { Categoria: 'Qualidade', Indicador: 'Total com Sugestão / Comentário', Valor: full.qualidade_atendimento.total_com_sugestao },
      ];
      XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(kpiRows), 'KPIs Executivos');

      // Aba 2: Evolução Temporal (conforme granularidade aplicada)
      XLSX.utils.book_append_sheet(
        wb,
        XLSX.utils.json_to_sheet(
          full.evolucao_mensal.length > 0
            ? full.evolucao_mensal.map((m) => ({
                Período: m.mes_label,
                Chave: m.ano_mes,
                'Entradas (Qtd)': m.entradas_qtd,
                'Entradas (R$)': m.entradas_valor,
                'Saídas Requisições (Qtd)': m.saidas_req_qtd,
                'Saídas Consumo/Manuais (Qtd)': m.saidas_manuais_qtd,
                'Saídas Totais (Qtd)': m.saidas_qtd,
                'Saídas Totais (R$)': m.saidas_valor,
                'Saldo Líquido (R$)': m.saldo_liquido_valor,
              }))
            : [{ Aviso: 'Sem movimentação no período' }]
        ),
        'Evolucao Temporal'
      );

      // Aba 3: Operação & Requisições (lista completa)
      XLSX.utils.book_append_sheet(
        wb,
        XLSX.utils.json_to_sheet(
          listas.requisicoes.length > 0
            ? listas.requisicoes.map((r: any) => ({
                Requisição: r.numero_requisicao,
                'Data Solicitação': r.data_solicitacao ? String(r.data_solicitacao).slice(0, 10) : '',
                'Data Entrega': r.data_atendimento ? String(r.data_atendimento).slice(0, 10) : '',
                Setor: r.centro_custo_nome,
                Prioridade: r.prioridade,
                Situação: r.status,
                'Itens (Linhas)': r.qtd_linhas_itens,
                'Qtd Solicitada': r.soma_solicitada,
                'Qtd Atendida': r.soma_atendida,
                'Lead Time (h)': r.lead_time_horas ?? '',
              }))
            : [{ Aviso: 'Sem requisições no período' }]
        ),
        'Operacao Requisicoes'
      );

      // Aba 4: Consumo Setores
      XLSX.utils.book_append_sheet(
        wb,
        XLSX.utils.json_to_sheet(
          full.consumo_centros_custo.length > 0
            ? full.consumo_centros_custo.map((cc) => ({
                Código: cc.codigo,
                'Centro de Custo': cc.nome,
                Departamento: cc.departamento,
                Movimentações: cc.movimentacoes,
                'Qtd Líquida': cc.quantidade,
                'Valor Consumido (R$)': cc.valor,
                'Participação (%)': cc.percentual,
              }))
            : [{ Aviso: 'Sem consumo registrado no período' }]
        ),
        'Consumo Setores'
      );

      // Aba 5: Curva ABC
      XLSX.utils.book_append_sheet(
        wb,
        XLSX.utils.json_to_sheet(
          full.curva_abc.itens.length > 0
            ? full.curva_abc.itens.map((item) => ({
                Classe: item.classe,
                Código: item.codigo,
                Produto: item.nome,
                Grupo: item.grupo_nome,
                Unidade: item.unidade_medida,
                'Qtd Saída': item.quantidade,
                'Valor Saída (R$)': item.valor,
                'Participação (%)': item.percentual,
                'Acumulado (%)': item.acumulado_pct,
                'Saldo Atual': item.saldo_atual,
              }))
            : [{ Aviso: 'Sem itens consumidos no período' }]
        ),
        'Curva ABC'
      );

      // Aba 6: Estoque Crítico (todos os produtos)
      XLSX.utils.book_append_sheet(
        wb,
        XLSX.utils.json_to_sheet(
          full.produtos_criticos.length > 0
            ? full.produtos_criticos.map((p) => ({
                Código: p.codigo,
                Produto: p.nome,
                Grupo: p.grupo_nome || '',
                Unidade: p.unidade_medida,
                'Saldo Atual': p.quantidade_atual,
                'Estoque Mínimo': p.estoque_minimo,
                Déficit: p.deficit,
                'Valor Unitário (R$)': p.valor_unitario,
                Localização: p.localizacao || '',
              }))
            : [{ Aviso: 'Nenhum produto em situação crítica' }]
        ),
        'Estoque Critico'
      );

      // Aba 7: Validades FEFO (todos os lotes em estoque)
      XLSX.utils.book_append_sheet(
        wb,
        XLSX.utils.json_to_sheet(
          listas.lotes_validade_todos.length > 0
            ? listas.lotes_validade_todos.map((l: any) => ({
                Código: l.produto_codigo,
                Produto: l.produto_nome,
                Lote: l.numero_lote,
                Validade: l.data_validade,
                'Dias para Vencer': l.dias_para_vencer ?? '',
                Faixa: l.status_validade,
                Saldo: l.quantidade_atual,
                'Valor (R$)': l.valor_em_risco,
              }))
            : [{ Aviso: 'Nenhum lote ativo em estoque' }]
        ),
        'Validades FEFO'
      );

      // Aba 8: Recebimentos & Fornecedores
      XLSX.utils.book_append_sheet(
        wb,
        XLSX.utils.json_to_sheet(
          listas.recebimentos.length > 0
            ? listas.recebimentos.map((nf: any) => ({
                'Nota Fiscal': nf.numero_documento,
                'Ref. Recebimento/Fecham.': String(nf.data_referencia_recebimento || nf.data_emissao || '').slice(0, 10),
                Emissão: String(nf.data_emissao || '').slice(0, 10),
                Fornecedor: nf.fornecedor_nome,
                Situação: nf.situacao,
                'Itens (Linhas)': nf.total_itens,
                Unidades: nf.total_unidades,
                'Valor (R$)': nf.valor_total,
                'Inspeção Qualidade': 'Indicador indisponível — informação não registrada',
              }))
            : [{ Aviso: 'Sem notas fiscais recebidas no período' }]
        ),
        'Recebimentos Fornec'
      );

      // Aba 9: Qualidade do Atendimento (todas as avaliações, respeitando LGPD se Modo TV)
      XLSX.utils.book_append_sheet(
        wb,
        XLSX.utils.json_to_sheet(
          full.qualidade_atendimento.avaliacoes.length > 0
            ? full.qualidade_atendimento.avaliacoes.map((av) => ({
                Requisição: av.numero_requisicao,
                Setor: av.centro_custo_nome,
                ...(kioskMode ? {} : { Solicitante: av.solicitante_nome || '' }),
                Entrega: formatDateBR(av.data_atendimento),
                'P1 Horário Previsto (nota)': av.avaliacao_entrega ?? 'N/I',
                'P1 Conceito': av.conceito_horario_previsto,
                'P2 Conforme Solicitado (nota)': av.avaliacao_qualidade ?? 'N/I',
                'P2 Conceito': av.conceito_conforme_solicitado,
                'P3 Funcionário Educado (nota)': av.avaliacao_agilidade ?? 'N/I',
                'P3 Conceito': av.conceito_funcionario_educado,
                Média: av.avaliacao_media ?? 'N/I',
                ...(kioskMode ? {} : { 'Sugestão / Comentário': av.avaliacao_sugestao || '' }),
              }))
            : [{ Aviso: 'Nenhuma avaliação registrada no período' }]
        ),
        'Qualidade Atendimento'
      );

      // Aba 10: Divergências Auditoria Requisições × Kardex Real (não soma nos totais do Kardex)
      const divList = Array.isArray(listas.divergencias_movimentacao) ? listas.divergencias_movimentacao : [];
      XLSX.utils.book_append_sheet(
        wb,
        XLSX.utils.json_to_sheet(
          divList.length > 0
            ? divList.map((d: any) => ({
                Requisição: d.numero_requisicao,
                Status: d.status,
                'Data Ref.': String(d.data_referencia || '').slice(0, 10),
                Setor: d.centro_custo_nome,
                Código: d.produto_codigo,
                Produto: d.produto_nome,
                'Qtd Requisição': d.quantidade_requisicao,
                'Qtd Kardex Líquida': d.quantidade_kardex_liquida,
                'Diferença Estimada': d.diferenca_estimada,
                'Impacto Estimado (R$)': d.valor_estimado,
                Ocorrência: d.tipo_label || d.tipo_divergencia,
              }))
            : [{ Aviso: 'Nenhuma divergência entre requisições atendidas e saídas reais no Kardex' }]
        ),
        'Divergencias Kardex'
      );

      XLSX.writeFile(wb, `dashboard_bi_${areaSigla.toLowerCase()}_${dataInicio}_${dataFim}.xlsx`);
      toast.success('Excel Exportado', 'Planilha gerencial completa (10 abas) gerada com sucesso.');
    } catch (err: any) {
      toast.error('Erro ao Exportar', err?.message || 'Não foi possível gerar o arquivo Excel completo.');
    } finally {
      setIsExportingExcel(false);
    }
  };

  // Geração de PDF com dados completos do backend e suporte a pré-visualização / abas selecionadas
  const handleRunPDF = async (mode: 'download' | 'print' | 'preview', tabsOverride?: BIPdfTabKey[]) => {
    if (!biData) return;
    setIsExportingPdf(true);
    try {
      const res = await fetch(`/api/dashboard/bi/export?${buildApiParams()}`, {
        headers: getAuthHeaders(),
      });
      const exportPayload = await res.json().catch(() => null);
      const dataForPdf: DashboardBIData = exportPayload?.bi || biData;

      const generated = await generateDashboardBIPDF({
        data: dataForPdf,
        areaSigla,
        filtroDescricao,
        currentUser,
        activeUnidade,
        mode,
        selectedTabs: tabsOverride ?? pdfSelectedTabs,
        kioskSafe: kioskMode,
      });

      if (mode === 'preview') {
        if (pdfPreviewUrl) URL.revokeObjectURL(pdfPreviewUrl);
        setPdfPreviewUrl(generated.blobUrl);
        setPdfPreviewTitle(generated.title);
      } else {
        setPdfModalOpen(false);
        toast.success(
          mode === 'download' ? 'PDF Gerado' : 'Impressão Preparada',
          mode === 'download'
            ? 'Relatório gerencial do Dashboard BI baixado.'
            : 'Documento PDF enviado para impressão.'
        );
      }
    } catch {
      toast.error('Erro ao Gerar PDF', 'Falha ao montar o relatório executivo em PDF.');
    } finally {
      setIsExportingPdf(false);
    }
  };

  const renderVariationBadge = (metric?: BIComparacaoMetrica, invertGood = false) => {
    if (!metric || !metric.tem_base || metric.variacao_pct === null) {
      return <span className={`text-[11px] ${ui.muted}`}>Sem base comparativa</span>;
    }
    const v = metric.variacao_pct;
    const isUp = v > 0;
    const isGood = invertGood ? !isUp : isUp;
    const color =
      Math.abs(v) < 0.01
        ? ui.muted
        : isGood
        ? isDark
          ? 'text-emerald-400'
          : 'text-emerald-700'
        : isDark
        ? 'text-rose-400'
        : 'text-rose-700';
    return (
      <span className={`text-[11px] font-mono tabular-nums font-semibold ${color}`}>
        {v > 0 ? '+' : ''}
        {formatNum(v)}% vs período ant.
      </span>
    );
  };

  const canDrill = (tipo: string) => {
    if (kioskMode && (tipo === 'avaliacoes_respondidas' || tipo === 'avaliacoes_sugestoes')) return false;
    return true;
  };

  const openDrill = (tipo: string) => {
    if (!canDrill(tipo)) {
      toast.info('Proteção LGPD Ativa', 'Detalhamento nominal bloqueado no Modo Gestão à Vista (TV).');
      return;
    }
    setDrillTipo(tipo);
  };

  const statusColor = (cat: string) => {
    if (cat === 'concluida') return '#0d9488';
    if (cat === 'aberta') return '#2563eb';
    if (cat === 'nao_concluida') return '#C2363A';
    return '#64748b';
  };

  const grupoColors = ['#00237D', '#0d9488', '#2563eb', '#4f46e5', '#0284c7', '#475569'];

  return (
    <div
      className={`space-y-5 pb-8 ${
        kioskMode
          ? `fixed inset-0 z-50 p-6 overflow-y-auto ${
              isDark ? 'bg-slate-950 text-slate-100' : 'bg-slate-100 text-slate-900'
            }`
          : ''
      }`}
    >
      {/* Cabeçalho Principal */}
      <div className={`border rounded-xl p-5 flex flex-col lg:flex-row lg:items-center lg:justify-between gap-4 ${ui.card}`}>
        <div className="min-w-0">
          <div className="flex items-center gap-3">
            {!kioskMode && (
              <button
                type="button"
                onClick={onVoltar}
                className="p-2 rounded-lg border border-slate-200 text-slate-600 hover:text-slate-900 hover:bg-slate-50 transition-colors cursor-pointer shrink-0"
                title="Voltar ao Painel de Módulos"
              >
                <ArrowLeft className="w-4 h-4" />
              </button>
            )}
            <div className="w-10 h-10 rounded-lg bg-[#00237D] text-white flex items-center justify-center shrink-0">
              <BarChart3 className="w-5 h-5" />
            </div>
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <h2 className={`text-lg font-bold tracking-tight truncate ${ui.title}`}>
                  Dashboard BI — Central de Inteligência Gerencial ({areaSigla})
                </h2>
                {kioskMode && (
                  <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-emerald-600 text-white font-bold text-[10px] uppercase tracking-wider">
                    <Monitor className="w-3 h-3" />
                    <span>Gestão à Vista · LGPD Ativo</span>
                  </span>
                )}
              </div>
              <p className={`text-xs mt-0.5 truncate ${ui.muted}`}>
                Área Operacional: <strong className={ui.text}>{areaSigla}</strong>
                <span aria-hidden="true" className="mx-1.5 opacity-60">·</span>
                <span>{activeUnidade ? `${activeUnidade.codigo} — ${activeUnidade.nome}` : 'Unidade Principal'}</span>
                <span aria-hidden="true" className="mx-1.5 opacity-60">·</span>
                <span className="font-mono tabular-nums">
                  {formatDateBR(dataInicio)} a {formatDateBR(dataFim)}
                </span>
                {biData?.periodo?.granularidade_aplicada && (
                  <>
                    <span aria-hidden="true" className="mx-1.5 opacity-60">·</span>
                    <span>
                      Série {GRANULARIDADE_LABELS[biData.periodo.granularidade_aplicada]}
                    </span>
                  </>
                )}
                {lastUpdatedAt && (
                  <>
                    <span aria-hidden="true" className="mx-1.5 opacity-60">·</span>
                    <span className="font-mono tabular-nums">Sincronizado às {lastUpdatedAt}</span>
                  </>
                )}
              </p>
            </div>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          {kioskMode ? (
            <>
              <button
                type="button"
                onClick={() => setKioskPaused((p) => !p)}
                className={`inline-flex items-center gap-1.5 px-3 py-2 rounded-lg border text-xs font-semibold cursor-pointer ${ui.btnSecondary}`}
              >
                {kioskPaused ? <Play className="w-3.5 h-3.5" /> : <Pause className="w-3.5 h-3.5" />}
                <span>{kioskPaused ? 'Retomar Rotação' : 'Pausar Rotação'}</span>
              </button>
              <button
                type="button"
                onClick={() => stepKioskTab(-1)}
                className={`p-2 rounded-lg border cursor-pointer ${ui.btnSecondary}`}
                title="Aba Anterior"
              >
                <ChevronLeft className="w-4 h-4" />
              </button>
              <button
                type="button"
                onClick={() => stepKioskTab(1)}
                className={`p-2 rounded-lg border cursor-pointer ${ui.btnSecondary}`}
                title="Próxima Aba"
              >
                <ChevronRight className="w-4 h-4" />
              </button>
              <button
                type="button"
                onClick={() => setKioskTheme((t) => (t === 'dark' ? 'light' : 'dark'))}
                className={`inline-flex items-center gap-1.5 px-3 py-2 rounded-lg border text-xs font-semibold cursor-pointer ${ui.btnSecondary}`}
                title="Alternar tema Claro/Escuro no Modo TV"
              >
                {isDark ? <Sun className="w-3.5 h-3.5" /> : <Moon className="w-3.5 h-3.5" />}
                <span>{isDark ? 'Tema Claro' : 'Tema Escuro'}</span>
              </button>
              <select
                value={kioskIntervalSec}
                onChange={(e) => setKioskIntervalSec(Number(e.target.value))}
                aria-label="Intervalo de rotação"
                className={`px-2.5 py-2 rounded-lg border text-xs font-mono ${ui.input}`}
              >
                <option value={15}>Rotação: 15s</option>
                <option value={30}>Rotação: 30s</option>
                <option value={60}>Rotação: 60s</option>
                <option value={120}>Rotação: 120s</option>
              </select>
              <select
                value={kioskRefreshSec}
                onChange={(e) => setKioskRefreshSec(Number(e.target.value))}
                aria-label="Intervalo de atualização de dados"
                className={`px-2.5 py-2 rounded-lg border text-xs font-mono ${ui.input}`}
              >
                <option value={60}>Sync: 1 min</option>
                <option value={300}>Sync: 5 min</option>
                <option value={600}>Sync: 10 min</option>
              </select>
            </>
          ) : null}

          <button
            type="button"
            onClick={() => toggleKioskMode(!kioskMode)}
            className={`inline-flex items-center gap-1.5 px-3 py-2 rounded-lg border text-xs font-semibold transition-colors cursor-pointer whitespace-nowrap shrink-0 ${
              kioskMode
                ? 'border-rose-300 bg-rose-50 text-rose-800 hover:bg-rose-100'
                : 'border-blue-200 bg-blue-50 text-[#00237D] hover:bg-blue-100'
            }`}
          >
            {kioskMode ? <Minimize2 className="w-3.5 h-3.5" /> : <Monitor className="w-3.5 h-3.5" />}
            <span>{kioskMode ? 'Sair do Modo TV (ESC)' : 'Gestão à Vista (Modo TV)'}</span>
          </button>

          <button
            type="button"
            onClick={() => fetchDashboardBI(false)}
            disabled={loading}
            className={`inline-flex items-center gap-1.5 px-3 py-2 rounded-lg border text-xs font-semibold transition-colors cursor-pointer whitespace-nowrap shrink-0 disabled:opacity-50 ${ui.btnSecondary}`}
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            <span>Atualizar</span>
          </button>

          {!kioskMode && (
            <>
              <button
                type="button"
                onClick={handleExportExcel}
                disabled={!biData || loading || isExportingExcel}
                className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg border border-emerald-200 bg-emerald-50 hover:bg-emerald-100 text-emerald-800 text-xs font-semibold transition-colors cursor-pointer whitespace-nowrap shrink-0 disabled:opacity-50"
              >
                <FileSpreadsheet className="w-3.5 h-3.5" />
                <span>{isExportingExcel ? 'Gerando Excel...' : 'Excel (.xlsx)'}</span>
              </button>

              <button
                type="button"
                onClick={() => setPdfModalOpen(true)}
                disabled={!biData || loading || isExportingPdf}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-[#00237D] hover:bg-[#001a5e] text-white text-xs font-semibold transition-colors cursor-pointer whitespace-nowrap shrink-0 disabled:opacity-50"
              >
                <FileDown className="w-3.5 h-3.5" />
                <span>Relatório PDF</span>
              </button>
            </>
          )}
        </div>
      </div>

      {/* Configuração rápida de abas visíveis no Modo TV */}
      {kioskMode && (
        <div className={`border rounded-xl px-4 py-2.5 flex flex-wrap items-center justify-between gap-3 text-xs ${ui.card}`}>
          <div className="flex flex-wrap items-center gap-3">
            <span className={`font-semibold ${ui.muted}`}>Abas na rotação TV:</span>
            {TAB_CONFIG.map((t) => {
              const checked = kioskTabs.includes(t.id);
              return (
                <label key={t.id} className="inline-flex items-center gap-1.5 cursor-pointer select-none">
                  <input
                    type="checkbox"
                    checked={checked}
                    onChange={(e) => {
                      if (e.target.checked) {
                        setKioskTabs((prev) => Array.from(new Set([...prev, t.id])));
                      } else if (kioskTabs.length > 1) {
                        setKioskTabs((prev) => prev.filter((x) => x !== t.id));
                      }
                    }}
                    className="rounded border-slate-300 text-[#00237D]"
                  />
                  <span className={ui.text}>{t.shortLabel}</span>
                </label>
              );
            })}
          </div>
          <div className={`flex items-center gap-1.5 text-[11px] ${ui.muted}`}>
            <Lock className="w-3.5 h-3.5 text-emerald-500" />
            <span>LGPD: solicitantes e comentários livres ocultados automaticamente</span>
          </div>
        </div>
      )}

      {/* Alerta não bloqueante de falha em sync de fundo (Modo TV) */}
      {staleWarning && (
        <div className="border border-amber-300 bg-amber-50 text-amber-900 rounded-xl px-4 py-2.5 text-xs flex items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0" />
            <span>{staleWarning}</span>
          </div>
          <button
            type="button"
            onClick={() => fetchDashboardBI(false)}
            className="px-2.5 py-1 rounded bg-amber-600 text-white font-semibold cursor-pointer whitespace-nowrap"
          >
            Tentar Agora
          </button>
        </div>
      )}

      {/* Barra de Filtros Globais e Dimensionais */}
      {!kioskMode && (
        <div className={`border rounded-xl p-4 space-y-3 ${ui.card}`}>
          <div className="flex flex-wrap items-center justify-between gap-3">
            {/* Presets e Datas */}
            <div className="flex flex-wrap items-center gap-1.5">
              <div className={`flex items-center gap-1.5 text-xs font-semibold mr-1 ${ui.muted}`}>
                <Calendar className="w-3.5 h-3.5" />
                <span>Período:</span>
              </div>
              {(
                [
                  { id: '30d', label: '30 dias' },
                  { id: '90d', label: '90 dias' },
                  { id: '6m', label: '6 meses' },
                  { id: '12m', label: '12 meses' },
                  { id: 'mes_atual', label: 'Mês atual' },
                  { id: 'mes_anterior', label: 'Mês anterior' },
                  { id: 'ano_atual', label: 'Ano atual' },
                ] as const
              ).map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => handleSelectPreset(opt.id)}
                  className={`px-2.5 py-1.5 rounded-lg text-xs font-semibold transition-colors cursor-pointer whitespace-nowrap shrink-0 ${
                    preset === opt.id ? 'bg-[#00237D] text-white' : 'bg-slate-100 text-slate-700 hover:bg-slate-200'
                  }`}
                >
                  {opt.label}
                </button>
              ))}

              <div className="flex items-center gap-1.5 ml-0 sm:ml-2">
                <input
                  type="date"
                  value={dataInicio}
                  onChange={(e) => {
                    setPreset('custom');
                    setDataInicio(e.target.value);
                    setQualPage(1);
                  }}
                  aria-label="Data inicial"
                  className={`px-2.5 py-1.5 rounded-lg border text-xs font-mono focus:outline-none focus:border-[#00237D] ${ui.input}`}
                />
                <span className="text-xs text-slate-500">até</span>
                <input
                  type="date"
                  value={dataFim}
                  onChange={(e) => {
                    setPreset('custom');
                    setDataFim(e.target.value);
                    setQualPage(1);
                  }}
                  aria-label="Data final"
                  className={`px-2.5 py-1.5 rounded-lg border text-xs font-mono focus:outline-none focus:border-[#00237D] ${ui.input}`}
                />
                <select
                  value={granularidade}
                  onChange={(e) => setGranularidade(e.target.value as GranularidadeOption)}
                  aria-label="Granularidade temporal"
                  title="Granularidade dos gráficos temporais"
                  className={`px-2.5 py-1.5 rounded-lg border text-xs focus:outline-none focus:border-[#00237D] ${ui.input}`}
                >
                  <option value="auto">Granularidade: Auto</option>
                  <option value="diario">Série: Diária</option>
                  <option value="semanal">Série: Semanal</option>
                  <option value="mensal">Série: Mensal</option>
                  <option value="anual">Série: Anual</option>
                </select>
              </div>
            </div>

            {hasDimensionalFilters && (
              <button
                type="button"
                onClick={handleClearFilters}
                className="px-2.5 py-1.5 rounded-lg border border-slate-200 text-xs font-semibold text-slate-600 hover:text-slate-900 hover:bg-slate-50 cursor-pointer whitespace-nowrap"
              >
                Limpar filtros
              </button>
            )}
          </div>

          {/* Filtros Dimensionais */}
          <div className="flex flex-wrap items-center gap-2 pt-2 border-t border-slate-100">
            <div className={`flex items-center gap-1.5 text-xs font-semibold mr-1 ${ui.muted}`}>
              <Filter className="w-3.5 h-3.5" />
              <span>Filtros:</span>
            </div>

            <select
              value={grupoId}
              onChange={(e) => {
                setGrupoId(e.target.value);
                setSubgrupoId('');
                setQualPage(1);
              }}
              aria-label="Grupo"
              className={`px-2.5 py-1.5 rounded-lg border text-xs focus:outline-none focus:border-[#00237D] ${ui.input}`}
            >
              <option value="">Todos os Grupos</option>
              {grupos.map((g) => (
                <option key={g.id} value={String(g.id)}>
                  {g.nome}
                </option>
              ))}
            </select>

            <select
              value={subgrupoId}
              onChange={(e) => {
                setSubgrupoId(e.target.value);
                setQualPage(1);
              }}
              aria-label="Subgrupo"
              className={`px-2.5 py-1.5 rounded-lg border text-xs focus:outline-none focus:border-[#00237D] ${ui.input}`}
            >
              <option value="">Todos os Subgrupos</option>
              {filteredSubgrupos.map((s) => (
                <option key={s.id} value={String(s.id)}>
                  {s.nome}
                </option>
              ))}
            </select>

            <select
              value={centroCustoId}
              disabled={!filterApplicability.centroCusto}
              title={filterApplicability.motivoCentroCusto}
              onChange={(e) => {
                setCentroCustoId(e.target.value);
                setQualPage(1);
              }}
              aria-label="Centro de Custo"
              className={`px-2.5 py-1.5 rounded-lg border text-xs focus:outline-none focus:border-[#00237D] disabled:opacity-45 disabled:cursor-not-allowed ${ui.input}`}
            >
              <option value="">Todos os Setores</option>
              {activeCentrosCusto.map((cc) => (
                <option key={cc.id} value={String(cc.id)}>
                  {cc.codigo ? `${cc.codigo} — ` : ''}
                  {cc.nome}
                </option>
              ))}
            </select>

            <select
              value={fornecedorId}
              onChange={(e) => {
                setFornecedorId(e.target.value);
                setQualPage(1);
              }}
              aria-label="Fornecedor"
              className={`px-2.5 py-1.5 rounded-lg border text-xs focus:outline-none focus:border-[#00237D] max-w-[200px] ${ui.input}`}
            >
              <option value="">Todos os Fornecedores</option>
              {fornecedores.map((f) => (
                <option key={f.id} value={String(f.id)}>
                  {f.nome_fantasia || f.razao_social}
                </option>
              ))}
            </select>

            <select
              value={statusRequisicao}
              disabled={!filterApplicability.statusReq}
              title={filterApplicability.motivoStatus}
              onChange={(e) => setStatusRequisicao(e.target.value)}
              aria-label="Status da Requisição"
              className={`px-2.5 py-1.5 rounded-lg border text-xs focus:outline-none focus:border-[#00237D] disabled:opacity-45 disabled:cursor-not-allowed ${ui.input}`}
            >
              <option value="">Status Req.: Todos</option>
              <option value="aguardando_atendimento">Aguardando atendimento</option>
              <option value="em_separacao">Em separação (Aberta)</option>
              <option value="atendida">Atendida (Entregue)</option>
              <option value="aprovada_atendida">Atendida (Legado)</option>
              <option value="nao_atendida">Não atendida / Rejeitada</option>
              <option value="cancelada">Cancelada</option>
            </select>

            <select
              value={prioridade}
              disabled={!filterApplicability.prioridade}
              title={filterApplicability.motivoPrioridade}
              onChange={(e) => {
                setPrioridade(e.target.value);
                setQualPage(1);
              }}
              aria-label="Prioridade"
              className={`px-2.5 py-1.5 rounded-lg border text-xs focus:outline-none focus:border-[#00237D] disabled:opacity-45 disabled:cursor-not-allowed ${ui.input}`}
            >
              <option value="">Prioridade: Todas</option>
              <option value="normal">Normal</option>
              <option value="urgente">Urgente</option>
            </select>

            <select
              value={faixaVencimento}
              disabled={!filterApplicability.faixaValidade}
              title={filterApplicability.motivoFaixa}
              onChange={(e) => setFaixaVencimento(e.target.value)}
              aria-label="Faixa de Validade"
              className={`px-2.5 py-1.5 rounded-lg border text-xs focus:outline-none focus:border-[#00237D] disabled:opacity-45 disabled:cursor-not-allowed ${ui.input}`}
            >
              <option value="">Validade: Todas</option>
              <option value="vencido">Vencidos</option>
              <option value="critico_30d">Até 30 dias</option>
              <option value="alerta_60d">31 a 60 dias</option>
              <option value="atencao_90d">61 a 90 dias</option>
              <option value="regular">Acima de 90 dias</option>
              <option value="sem_validade">Sem validade definida</option>
            </select>

            <select
              value={classificacaoAvaliacao}
              disabled={!filterApplicability.classificacaoQual}
              title={filterApplicability.motivoQual}
              onChange={(e) => {
                setClassificacaoAvaliacao(e.target.value);
                setQualPage(1);
              }}
              aria-label="Classificação da Avaliação"
              className={`px-2.5 py-1.5 rounded-lg border text-xs focus:outline-none focus:border-[#00237D] disabled:opacity-45 disabled:cursor-not-allowed ${ui.input}`}
            >
              <option value="">Avaliação: Todas</option>
              <option value="otimo">Ótimo (≥ 4,5)</option>
              <option value="bom">Bom (2,5 a 4,4)</option>
              <option value="ruim">Ruim (&lt; 2,5)</option>
              <option value="com_sugestao">Com Sugestão / Comentário</option>
              <option value="sem_sugestao">Sem Sugestão</option>
              <option value="pendentes">Pendentes (Sem Avaliação)</option>
            </select>
          </div>
        </div>
      )}

      {/* Navegação por 5 Abas */}
      <div className={`flex items-center gap-1 border-b overflow-x-auto pb-1 ${isDark ? 'border-slate-800' : 'border-slate-200'}`}>
        {(
          [
            { id: 'executiva', label: '1. Visão Executiva', icon: BarChart3 },
            { id: 'operacao', label: '2. Análise de Operação', icon: TrendingUp },
            { id: 'criticidade', label: '3. Validade e Criticidade', icon: ShieldAlert },
            { id: 'fornecedores', label: '4. Recebimentos & Fornecedores', icon: Truck },
            { id: 'qualidade', label: '5. Qualidade do Atendimento', icon: ThumbsUp },
          ] as const
        ).map((tab) => {
          const Icon = tab.icon;
          const isActive = activeTab === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              onClick={() => setActiveTab(tab.id)}
              className={`inline-flex items-center gap-2 px-4 py-2.5 rounded-t-lg text-xs font-bold transition-colors cursor-pointer whitespace-nowrap shrink-0 border-b-2 ${
                isActive
                  ? isDark
                    ? 'bg-slate-900 border-blue-500 text-blue-400'
                    : 'bg-white border-[#00237D] text-[#00237D]'
                  : isDark
                  ? 'border-transparent text-slate-400 hover:text-slate-200 hover:bg-slate-900/50'
                  : 'border-transparent text-slate-600 hover:text-slate-900 hover:bg-slate-50'
              }`}
            >
              <Icon className="w-4 h-4" />
              <span>{tab.label}</span>
            </button>
          );
        })}
      </div>

      {/* Erro Inicial */}
      {errorMsg && !loading && (
        <div className={`border rounded-xl p-6 flex flex-col sm:flex-row sm:items-center justify-between gap-4 ${ui.card} border-rose-300`}>
          <div className="flex items-start gap-3">
            <AlertTriangle className="w-5 h-5 text-rose-600 shrink-0 mt-0.5" />
            <div>
              <h3 className={`text-sm font-bold ${ui.title}`}>Falha ao carregar dados do Dashboard BI</h3>
              <p className={`text-xs mt-1 ${ui.muted}`}>{errorMsg}</p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => fetchDashboardBI(false)}
            className="px-4 py-2 rounded-lg bg-[#00237D] hover:bg-[#001a5e] text-white text-xs font-semibold transition-colors cursor-pointer whitespace-nowrap shrink-0"
          >
            Tentar Novamente
          </button>
        </div>
      )}

      {/* Skeleton de Carregamento */}
      {loading && (
        <div className="space-y-5 animate-pulse">
          <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4">
            {[1, 2, 3, 4].map((i) => (
              <div key={i} className={`border rounded-xl p-5 h-32 ${ui.card}`}>
                <div className="h-3 w-28 rounded bg-slate-200 mb-3" />
                <div className="h-7 w-40 rounded bg-slate-200 mb-3" />
                <div className="h-3 w-48 rounded bg-slate-100" />
              </div>
            ))}
          </div>
          <div className={`border rounded-xl p-6 h-80 ${ui.card}`}>
            <div className="h-4 w-56 rounded bg-slate-200 mb-6" />
            <div className="h-52 rounded bg-slate-100" />
          </div>
        </div>
      )}

      {/* CONTEÚDO PRINCIPAL */}
      {!loading && !errorMsg && biData && (
        <>
          {/* =============================================================== */}
          {/* ABA 1: VISÃO EXECUTIVA                                          */}
          {/* =============================================================== */}
          {activeTab === 'executiva' && (
            <div className="space-y-5">
              <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4">
                <button
                  type="button"
                  onClick={() => openDrill('estoque_atual')}
                  className={`text-left border rounded-xl p-5 flex flex-col justify-between transition-colors cursor-pointer hover:border-[#00237D] ${ui.card}`}
                >
                  <div className="flex items-center justify-between gap-2 w-full">
                    <span className={`text-[11px] font-bold uppercase tracking-wider ${ui.muted}`}>
                      Posição Atual em Estoque (Hoje)
                    </span>
                    <Package className="w-4 h-4 text-[#00237D]" />
                  </div>
                  <div className="mt-2.5 text-2xl font-bold font-mono tabular-nums">
                    {formatBRL(biData.kpis.valor_estoque_atual)}
                  </div>
                  <div className={`mt-2.5 text-xs font-mono tabular-nums ${ui.muted}`}>
                    <span>{formatNum(biData.kpis.total_produtos_ativos)} SKUs</span>
                    <span aria-hidden="true" className="mx-1.5 opacity-60">·</span>
                    <span className={biData.kpis.produtos_situacao_critica > 0 ? 'text-rose-600 font-semibold' : ''}>
                      Abast: {formatPct(biData.criticidade.indice_criticidade_abastecimento_pct)}
                    </span>
                    <span aria-hidden="true" className="mx-1.5 opacity-60">·</span>
                    <span>
                      Valid:{' '}
                      {biData.criticidade.indice_criticidade_validade_pct !== null
                        ? formatPct(biData.criticidade.indice_criticidade_validade_pct)
                        : 'N/A'}
                    </span>
                  </div>
                </button>

                <button
                  type="button"
                  onClick={() => openDrill('saidas_periodo')}
                  className={`text-left border rounded-xl p-5 flex flex-col justify-between transition-colors cursor-pointer hover:border-[#0d9488] ${ui.card}`}
                >
                  <div className="flex items-center justify-between gap-2 w-full">
                    <span className={`text-[11px] font-bold uppercase tracking-wider ${ui.muted}`}>
                      Saídas no Período (Kardex Real)
                    </span>
                    <TrendingUp className="w-4 h-4 text-teal-600" />
                  </div>
                  <div className="mt-2.5 text-2xl font-bold font-mono tabular-nums">
                    {formatBRL(biData.kpis.valor_saidas_periodo)}
                  </div>
                  <div className="mt-2 flex flex-col gap-0.5">
                    <div className={`text-xs font-mono tabular-nums ${ui.muted}`}>
                      <span>{formatNum(biData.kpis.qtd_saidas_periodo)} un</span>
                      <span aria-hidden="true" className="mx-1.5 opacity-60">·</span>
                      <span>Req: {formatNum(biData.kpis.qtd_saidas_requisicoes)}</span>
                      <span aria-hidden="true" className="mx-1.5 opacity-60">·</span>
                      <span>Cons/Man: {formatNum(biData.kpis.qtd_saidas_manuais)}</span>
                    </div>
                    {renderVariationBadge(biData.comparacao_periodo_anterior.valor_saidas)}
                  </div>
                </button>

                <button
                  type="button"
                  onClick={() => openDrill('requisicoes')}
                  className={`text-left border rounded-xl p-5 flex flex-col justify-between transition-colors cursor-pointer hover:border-blue-500 ${ui.card}`}
                >
                  <div className="flex items-center justify-between gap-2 w-full">
                    <span className={`text-[11px] font-bold uppercase tracking-wider ${ui.muted}`}>
                      Conclusão de Requisições
                    </span>
                    <Clock className="w-4 h-4 text-blue-600" />
                  </div>
                  <div className="mt-2.5 text-2xl font-bold font-mono tabular-nums">
                    {formatPct(biData.kpis.taxa_conclusao_pct)}
                  </div>
                  <div className="mt-2 flex flex-col gap-0.5">
                    <div className={`text-xs font-mono tabular-nums ${ui.muted}`}>
                      <span>
                        {biData.kpis.requisicoes_atendidas}/{biData.kpis.requisicoes_total - biData.kpis.requisicoes_canceladas} válidas
                      </span>
                      <span aria-hidden="true" className="mx-1.5 opacity-60">·</span>
                      <span>
                        Entrega: {formatHours(biData.operacao.tempo_medio_entrega_comprovada_horas ?? biData.kpis.tempo_medio_atendimento_horas)}
                      </span>
                    </div>
                    {renderVariationBadge(biData.comparacao_periodo_anterior.taxa_atendimento_pct)}
                  </div>
                </button>

                <button
                  type="button"
                  onClick={() => openDrill('lotes_validade')}
                  className={`text-left border rounded-xl p-5 flex flex-col justify-between transition-colors cursor-pointer hover:border-amber-500 ${ui.card}`}
                >
                  <div className="flex items-center justify-between gap-2 w-full">
                    <span className={`text-[11px] font-bold uppercase tracking-wider ${ui.muted}`}>
                      Risco Validade FEFO (até 60d)
                    </span>
                    <ShieldAlert className="w-4 h-4 text-amber-600" />
                  </div>
                  <div className="mt-2.5 text-2xl font-bold font-mono tabular-nums">
                    {formatBRL(biData.kpis.valor_em_risco_60d)}
                  </div>
                  <div className={`mt-2.5 text-xs font-mono tabular-nums ${ui.muted}`}>
                    <span className={biData.kpis.lotes_vencidos > 0 ? 'text-rose-600 font-semibold' : ''}>
                      {biData.kpis.lotes_vencidos} vencido(s)
                    </span>
                    <span aria-hidden="true" className="mx-1.5 opacity-60">·</span>
                    <span>{biData.kpis.lotes_critico_30d} ≤30d</span>
                    <span aria-hidden="true" className="mx-1.5 opacity-60">·</span>
                    <span>{biData.kpis.lotes_alerta_60d} 31-60d</span>
                  </div>
                </button>
              </div>

              {/* Aviso separado de Divergências entre Requisições Atendidas e Kardex (sem misturar aos saldos reais) */}
              {biData.divergencias_movimentacao && biData.divergencias_movimentacao.total_itens_divergentes > 0 && (
                <div
                  className={`border rounded-xl px-4 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-3 ${
                    isDark ? 'bg-slate-900 border-amber-700/60 text-slate-200' : 'bg-amber-50 border-amber-200 text-amber-950'
                  }`}
                >
                  <div className="flex items-start gap-2.5 text-xs">
                    <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
                    <div>
                      <span className="font-bold">Auditoria Kardex × Requisições (Painel Isolado): </span>
                      <span>
                        {biData.divergencias_movimentacao.total_itens_divergentes} item(ns) em{' '}
                        {biData.divergencias_movimentacao.total_requisicoes_divergentes} requisição(ões) com diferença entre
                        atendido e saída líquida real no Kardex (impacto estimado:{' '}
                        <strong className="font-mono">{formatBRL(biData.divergencias_movimentacao.valor_impacto_estimado)}</strong>
                        ). Os saldos e gráficos do Kardex acima permanecem 100% puros.
                      </span>
                    </div>
                  </div>
                  {!kioskMode && (
                    <button
                      type="button"
                      onClick={() => openDrill('divergencias_movimentacao')}
                      className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg bg-amber-600 hover:bg-amber-700 text-white text-xs font-semibold cursor-pointer whitespace-nowrap shrink-0"
                    >
                      <span>Auditar Divergências</span>
                      <ArrowUpRight className="w-3.5 h-3.5" />
                    </button>
                  )}
                </div>
              )}

              {/* Gráfico Consolidado + Painel Comparativo */}
              <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
                <div className={`lg:col-span-8 border rounded-xl p-5 ${ui.card}`}>
                  <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 mb-4">
                    <div>
                      <h3 className={`text-sm font-bold ${ui.title}`}>
                        Evolução {GRANULARIDADE_LABELS[biData.periodo.granularidade_aplicada || 'mensal']}: Entradas vs. Saídas (Kardex Real)
                      </h3>
                      <p className={`text-xs mt-0.5 font-mono tabular-nums ${ui.muted}`}>
                        Entradas: {formatBRL(biData.kpis.valor_entradas_periodo)} ({formatNum(biData.kpis.qtd_entradas_periodo)} un)
                        <span aria-hidden="true" className="mx-1.5">·</span>
                        Saídas: {formatBRL(biData.kpis.valor_saidas_periodo)} ({formatNum(biData.kpis.qtd_saidas_periodo)} un)
                      </p>
                    </div>
                    <div className={`inline-flex rounded-lg p-0.5 border ${ui.segmentedWrap}`}>
                      <button
                        type="button"
                        onClick={() => setChartMetric('valor')}
                        className={`px-3 py-1 rounded-md text-xs font-semibold cursor-pointer ${
                          chartMetric === 'valor' ? 'bg-[#00237D] text-white' : ui.segmentedIdle
                        }`}
                      >
                        Valor (R$)
                      </button>
                      <button
                        type="button"
                        onClick={() => setChartMetric('quantidade')}
                        className={`px-3 py-1 rounded-md text-xs font-semibold cursor-pointer ${
                          chartMetric === 'quantidade' ? 'bg-[#00237D] text-white' : ui.segmentedIdle
                        }`}
                      >
                        Quantidade
                      </button>
                    </div>
                  </div>
                  <div className="h-72 w-full">
                    <ResponsiveContainer width="100%" height="100%">
                      <ComposedChart data={biData.evolucao_mensal} margin={{ top: 8, right: 12, left: 4, bottom: 4 }}>
                        <CartesianGrid strokeDasharray="3 3" stroke={ui.gridStroke} vertical={false} />
                        <XAxis dataKey="mes_label" tick={{ fontSize: 11, fill: ui.axisTick }} axisLine={{ stroke: ui.axisStroke }} tickLine={false} />
                        <YAxis
                          tick={{ fontSize: 11, fill: ui.axisTick }}
                          axisLine={false}
                          tickLine={false}
                          width={72}
                          tickFormatter={(val) => (chartMetric === 'valor' ? formatBRLCompact(Number(val)) : formatNum(Number(val)))}
                        />
                        <Tooltip
                          contentStyle={{
                            backgroundColor: ui.tooltipBg,
                            borderColor: ui.tooltipBorder,
                            borderRadius: '10px',
                            fontSize: '12px',
                            color: ui.tooltipColor,
                          }}
                          formatter={(val: any) => [
                            chartMetric === 'valor' ? formatBRL(Number(val || 0)) : `${formatNum(Number(val || 0))} un`,
                            '',
                          ]}
                        />
                        <Bar
                          dataKey={chartMetric === 'valor' ? 'entradas_valor' : 'entradas_qtd'}
                          name="Entradas"
                          fill="#00237D"
                          radius={[4, 4, 0, 0]}
                          maxBarSize={28}
                        />
                        <Bar
                          dataKey={chartMetric === 'valor' ? 'saidas_valor' : 'saidas_qtd'}
                          name="Saídas"
                          fill="#0d9488"
                          radius={[4, 4, 0, 0]}
                          maxBarSize={28}
                        />
                        {chartMetric === 'valor' && (
                          <Line type="monotone" dataKey="saldo_liquido_valor" name="Saldo Líquido" stroke="#C2363A" strokeWidth={2} />
                        )}
                      </ComposedChart>
                    </ResponsiveContainer>
                  </div>
                </div>

                <div className={`lg:col-span-4 border rounded-xl p-5 flex flex-col ${ui.card}`}>
                  <div className="flex items-center justify-between gap-2 mb-4">
                    <h3 className={`text-sm font-bold ${ui.title}`}>
                      {rightBreakdownMode === 'mix' ? 'Origem das Saídas' : 'Estoque por Grupo'}
                    </h3>
                    <div className={`inline-flex rounded-lg p-0.5 shrink-0 border ${ui.segmentedWrap}`}>
                      <button
                        type="button"
                        onClick={() => setRightBreakdownMode('mix')}
                        className={`px-2.5 py-1 rounded-md text-[11px] font-semibold cursor-pointer ${
                          rightBreakdownMode === 'mix' ? 'bg-[#00237D] text-white' : ui.segmentedIdle
                        }`}
                      >
                        Saídas
                      </button>
                      <button
                        type="button"
                        onClick={() => setRightBreakdownMode('grupos')}
                        className={`px-2.5 py-1 rounded-md text-[11px] font-semibold cursor-pointer ${
                          rightBreakdownMode === 'grupos' ? 'bg-[#00237D] text-white' : ui.segmentedIdle
                        }`}
                      >
                        Grupos
                      </button>
                    </div>
                  </div>

                  {rightBreakdownMode === 'mix' ? (
                    <div className="space-y-3.5 flex-1 overflow-y-auto max-h-72 pr-1">
                      {biData.mix_saidas.length === 0 ? (
                        <p className={`text-xs py-8 text-center ${ui.muted}`}>Sem saídas registradas no período.</p>
                      ) : (
                        biData.mix_saidas.map((item) => (
                          <div key={item.origem}>
                            <div className="flex items-center justify-between text-xs mb-1 gap-2">
                              <span className={`font-semibold ${ui.text}`}>{item.origem}</span>
                              <span className={`font-mono tabular-nums ${ui.muted}`}>{formatNum(item.percentual)}%</span>
                            </div>
                            <div className={`w-full h-2 rounded-full overflow-hidden ${ui.progressBg}`}>
                              <div className="h-full rounded-full bg-teal-600" style={{ width: `${Math.min(100, Math.max(2, item.percentual))}%` }} />
                            </div>
                            <div className={`flex items-center justify-between text-[11px] mt-1 font-mono tabular-nums ${ui.muted}`}>
                              <span>{formatNum(item.quantidade)} un</span>
                              <span>{formatBRL(item.valor)}</span>
                            </div>
                          </div>
                        ))
                      )}
                    </div>
                  ) : (
                    <div className="space-y-3 flex-1 overflow-y-auto max-h-72 pr-1">
                      {biData.estoque_por_grupo.length === 0 ? (
                        <p className={`text-xs py-8 text-center ${ui.muted}`}>Sem grupos com saldo ativo.</p>
                      ) : (
                        biData.estoque_por_grupo.map((g, idx) => (
                          <div key={`${g.grupo_nome}-${idx}`}>
                            <div className="flex items-center justify-between text-xs mb-1 gap-2">
                              <span className={`font-semibold ${ui.text}`}>{g.grupo_nome}</span>
                              <span className={`font-mono tabular-nums ${ui.muted}`}>{formatBRL(g.valor_estoque)}</span>
                            </div>
                            <div className={`w-full h-2 rounded-full overflow-hidden ${ui.progressBg}`}>
                              <div
                                className="h-full rounded-full"
                                style={{
                                  width: `${Math.min(100, Math.max(2, g.percentual_valor))}%`,
                                  backgroundColor: grupoColors[idx % grupoColors.length],
                                }}
                              />
                            </div>
                            <div className={`flex items-center justify-between text-[11px] mt-1 font-mono tabular-nums ${ui.muted}`}>
                              <span>{g.qtd_skus} SKUs · {formatNum(g.quantidade_total)} un</span>
                              <span>{formatNum(g.percentual_valor)}%</span>
                            </div>
                          </div>
                        ))
                      )}
                    </div>
                  )}
                </div>
              </div>

              {/* Consumo por Centro de Custo + Curva ABC */}
              <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
                <div className={`lg:col-span-6 border rounded-xl p-5 flex flex-col ${ui.card}`}>
                  <div className="flex items-center justify-between gap-2 mb-4">
                    <h3 className={`text-sm font-bold flex items-center gap-2 ${ui.title}`}>
                      <Building2 className="w-4 h-4 text-[#00237D]" />
                      <span>Consumo por Centro de Custo</span>
                    </h3>
                    {!kioskMode && (
                      <button
                        type="button"
                        onClick={() => openDrill('consumo_centros_custo')}
                        className="text-xs font-semibold text-[#00237D] hover:underline inline-flex items-center gap-1 cursor-pointer"
                      >
                        <span>Detalhar</span>
                        <ArrowUpRight className="w-3.5 h-3.5" />
                      </button>
                    )}
                  </div>
                  <div className="overflow-x-auto">
                    <table className="w-full text-xs">
                      <thead className={ui.tableHead}>
                        <tr className="text-left text-[11px] uppercase tracking-wider">
                          <th className="py-2 pr-2 font-semibold">Setor</th>
                          <th className="py-2 px-2 font-semibold text-right">Qtd</th>
                          <th className="py-2 px-2 font-semibold text-right">Valor</th>
                          <th className="py-2 pl-2 font-semibold text-right">%</th>
                        </tr>
                      </thead>
                      <tbody className={`divide-y ${ui.tableDivide}`}>
                        {biData.consumo_centros_custo.length === 0 ? (
                          <tr>
                            <td colSpan={4} className={`py-8 text-center ${ui.muted}`}>
                              Sem consumo registrado no período.
                            </td>
                          </tr>
                        ) : (
                          biData.consumo_centros_custo.map((cc) => (
                            <tr key={cc.id} className={ui.tableRowHover}>
                              <td className={`py-2 pr-2 font-medium ${ui.text}`}>
                                <span className={`font-mono mr-1.5 ${ui.muted}`}>{cc.codigo}</span>
                                <span>{cc.nome}</span>
                              </td>
                              <td className={`py-2 px-2 text-right font-mono tabular-nums ${ui.text}`}>{formatNum(cc.quantidade)}</td>
                              <td className={`py-2 px-2 text-right font-mono tabular-nums font-semibold ${ui.title}`}>{formatBRL(cc.valor)}</td>
                              <td className={`py-2 pl-2 text-right font-mono tabular-nums ${ui.muted}`}>{formatNum(cc.percentual)}%</td>
                            </tr>
                          ))
                        )}
                      </tbody>
                    </table>
                  </div>
                </div>

                <div className={`lg:col-span-6 border rounded-xl p-5 flex flex-col ${ui.card}`}>
                  <div className="flex flex-wrap items-center justify-between gap-2 mb-4">
                    <h3 className={`text-sm font-bold flex items-center gap-2 ${ui.title}`}>
                      <Layers className="w-4 h-4 text-teal-600" />
                      <span>Curva ABC de Consumo ({biData.curva_abc.criterio.toUpperCase()})</span>
                    </h3>
                    <div className="flex items-center gap-2">
                      <div className={`inline-flex rounded-lg p-0.5 border ${ui.segmentedWrap}`}>
                        {(['TODOS', 'A', 'B', 'C'] as const).map((cl) => (
                          <button
                            key={cl}
                            type="button"
                            onClick={() => setAbcFiltroClasse(cl)}
                            className={`px-2 py-1 rounded-md text-[11px] font-semibold cursor-pointer ${
                              abcFiltroClasse === cl ? 'bg-[#00237D] text-white' : ui.segmentedIdle
                            }`}
                          >
                            {cl === 'TODOS' ? 'Todos' : cl}
                          </button>
                        ))}
                      </div>
                      {!kioskMode && (
                        <button
                          type="button"
                          onClick={() => openDrill('curva_abc')}
                          className="text-xs font-semibold text-[#00237D] hover:underline inline-flex items-center gap-1 cursor-pointer"
                        >
                          <span>Ver todos</span>
                          <ArrowUpRight className="w-3.5 h-3.5" />
                        </button>
                      )}
                    </div>
                  </div>

                  <div className="overflow-x-auto max-h-80 overflow-y-auto">
                    <table className="w-full text-xs">
                      <thead className={`sticky top-0 ${ui.tableHead}`}>
                        <tr className="text-left text-[11px] uppercase tracking-wider">
                          <th className="py-2 pr-2 font-semibold">Classe</th>
                          <th className="py-2 px-2 font-semibold">Produto</th>
                          <th className="py-2 px-2 font-semibold text-right">Valor</th>
                          <th className="py-2 pl-2 font-semibold text-right">Acum.</th>
                        </tr>
                      </thead>
                      <tbody className={`divide-y ${ui.tableDivide}`}>
                        {abcItensFiltrados.length === 0 ? (
                          <tr>
                            <td colSpan={4} className={`py-8 text-center ${ui.muted}`}>
                              Sem movimentações de saída no período.
                            </td>
                          </tr>
                        ) : (
                          abcItensFiltrados.map((item) => (
                            <tr key={item.produto_id} className={ui.tableRowHover}>
                              <td className="py-2 pr-2 font-bold font-mono text-[#00237D]">{item.classe}</td>
                              <td className="py-2 px-2">
                                <div className={`font-medium ${ui.text}`}>{item.nome}</div>
                                <div className={`text-[11px] font-mono ${ui.muted}`}>{item.codigo}</div>
                              </td>
                              <td className={`py-2 px-2 text-right font-mono tabular-nums font-semibold ${ui.title}`}>{formatBRL(item.valor)}</td>
                              <td className={`py-2 pl-2 text-right font-mono tabular-nums ${ui.muted}`}>{formatNum(item.acumulado_pct)}%</td>
                            </tr>
                          ))
                        )}
                      </tbody>
                    </table>
                  </div>
                </div>
              </div>
            </div>
          )}

          {/* =============================================================== */}
          {/* ABA 2: ANÁLISE DE OPERAÇÃO                                      */}
          {/* =============================================================== */}
          {activeTab === 'operacao' && (
            <div className="space-y-5">
              {/* 5 KPIs Operacionais */}
              <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-5 gap-4">
                <button
                  type="button"
                  onClick={() => openDrill('requisicoes')}
                  className={`text-left border rounded-xl p-4 cursor-pointer hover:border-[#00237D] ${ui.card}`}
                >
                  <div className={`text-[11px] font-bold uppercase tracking-wider ${ui.muted}`}>Total Requisições</div>
                  <div className="mt-2 text-2xl font-bold font-mono tabular-nums">{formatNum(biData.operacao.total_requisicoes)}</div>
                  <div className={`mt-1.5 text-xs ${ui.muted}`}>
                    {biData.operacao.requisicoes_entregues_comprovadas} comprovadas · {biData.operacao.requisicoes_concluidas_legado_sem_entrega} legado · {biData.operacao.requisicoes_abertas} abertas
                  </div>
                </button>

                <button
                  type="button"
                  onClick={() => openDrill('requisicoes')}
                  className={`text-left border rounded-xl p-4 cursor-pointer hover:border-blue-500 ${ui.card}`}
                >
                  <div className={`text-[11px] font-bold uppercase tracking-wider ${ui.muted}`}>Em Separação / Análise</div>
                  <div className="mt-2 text-2xl font-bold font-mono tabular-nums text-blue-600">
                    {formatNum(biData.operacao.requisicoes_em_separacao)}
                  </div>
                  <div className={`mt-1.5 text-xs ${ui.muted}`}>
                    {formatNum(biData.operacao.qtd_unidades_em_separacao)} un em separação · {biData.operacao.requisicoes_em_analise} em análise/rascunho
                  </div>
                </button>

                <div className={`border rounded-xl p-4 ${ui.card}`}>
                  <div className={`text-[11px] font-bold uppercase tracking-wider ${ui.muted}`}>Integrais vs Parciais</div>
                  <div className="mt-2 text-2xl font-bold font-mono tabular-nums text-teal-600">
                    {formatPct(biData.operacao.taxa_atendimento_integral_pct)}
                  </div>
                  <div className={`mt-1.5 text-xs ${ui.muted}`}>
                    {biData.operacao.atendimentos_integrais} integrais · {biData.operacao.atendimentos_parciais} parciais
                  </div>
                </div>

                <div className={`border rounded-xl p-4 ${ui.card}`}>
                  <div className={`text-[11px] font-bold uppercase tracking-wider ${ui.muted}`}>Lead Times Operacionais</div>
                  <div className="mt-2 text-2xl font-bold font-mono tabular-nums">
                    {formatHours(biData.operacao.tempo_medio_entrega_comprovada_horas ?? biData.operacao.tempo_medio_atendimento_horas)}
                  </div>
                  <div className={`mt-1.5 text-xs font-mono tabular-nums ${ui.muted}`}>
                    Separação: {formatHours(biData.operacao.tempo_medio_separacao_horas)} · Geral: {formatHours(biData.operacao.tempo_medio_atendimento_horas)}
                  </div>
                </div>

                <div className={`border rounded-xl p-4 ${ui.card}`}>
                  <div className={`text-[11px] font-bold uppercase tracking-wider ${ui.muted}`}>Unidades Atendidas</div>
                  <div className="mt-2 text-2xl font-bold font-mono tabular-nums">
                    {formatPct(biData.operacao.taxa_atendimento_unidades_pct)}
                  </div>
                  <div className={`mt-1.5 text-xs font-mono tabular-nums ${ui.muted}`}>
                    {formatNum(biData.operacao.qtd_unidades_atendidas)} / {formatNum(biData.operacao.qtd_unidades_solicitadas)} un ({formatNum(biData.operacao.qtd_unidades_entregues)} entr.)
                  </div>
                </div>
              </div>

              {biData.operacao.requisicoes_concluidas_legado_sem_entrega > 0 && (
                <div className={`border rounded-xl px-4 py-2.5 text-xs flex items-center gap-2 ${ui.subCard}`}>
                  <Info className="w-4 h-4 text-[#00237D] shrink-0" />
                  <span>{biData.operacao.nota_metodologica_legado}</span>
                </div>
              )}

              {/* Gráficos Operacionais */}
              <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
                <div className={`lg:col-span-7 border rounded-xl p-5 ${ui.card}`}>
                  <div className="flex items-center justify-between gap-2 mb-4">
                    <div>
                      <h3 className={`text-sm font-bold ${ui.title}`}>
                        Evolução {GRANULARIDADE_LABELS[biData.periodo.granularidade_aplicada || 'mensal']} de Requisições e Lead Time
                      </h3>
                      <p className={`text-xs mt-0.5 ${ui.muted}`}>
                        Comparativo entre pedidos concluídos, em aberto/separação e não atendidos
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={() => setShowFormulas((s) => !s)}
                      className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border text-xs font-semibold cursor-pointer ${ui.btnSecondary}`}
                    >
                      <Info className="w-3.5 h-3.5 text-[#00237D]" />
                      <span>{showFormulas ? 'Ocultar Fórmulas' : 'Ver Fórmulas'}</span>
                    </button>
                  </div>
                  <div className="h-72 w-full">
                    <ResponsiveContainer width="100%" height="100%">
                      <ComposedChart data={biData.operacao.evolucao_mensal_requisicoes} margin={{ top: 8, right: 12, left: 0, bottom: 4 }}>
                        <CartesianGrid strokeDasharray="3 3" stroke={ui.gridStroke} vertical={false} />
                        <XAxis dataKey="mes_label" tick={{ fontSize: 11, fill: ui.axisTick }} axisLine={{ stroke: ui.axisStroke }} tickLine={false} />
                        <YAxis yAxisId="left" tick={{ fontSize: 11, fill: ui.axisTick }} axisLine={false} tickLine={false} width={38} />
                        <YAxis yAxisId="right" orientation="right" tick={{ fontSize: 11, fill: ui.axisTick }} axisLine={false} tickLine={false} width={44} tickFormatter={(v) => `${v}h`} />
                        <Tooltip
                          contentStyle={{
                            backgroundColor: ui.tooltipBg,
                            borderColor: ui.tooltipBorder,
                            borderRadius: '10px',
                            fontSize: '12px',
                            color: ui.tooltipColor,
                          }}
                        />
                        <Bar yAxisId="left" dataKey="concluidas" name="Concluídas (Entregues)" stackId="req" fill="#0d9488" maxBarSize={28} />
                        <Bar yAxisId="left" dataKey="em_separacao" name="Em Separação (Abertas)" stackId="req" fill="#2563eb" maxBarSize={28} />
                        <Bar yAxisId="left" dataKey="aguardando" name="Aguardando" stackId="req" fill="#94a3b8" maxBarSize={28} />
                        <Bar yAxisId="left" dataKey="nao_atendidas" name="Não Atendidas" stackId="req" fill="#C2363A" radius={[4, 4, 0, 0]} maxBarSize={28} />
                        <Line yAxisId="right" type="monotone" dataKey="tempo_medio_horas" name="Tempo Médio (h)" stroke="#d97706" strokeWidth={2} connectNulls />
                      </ComposedChart>
                    </ResponsiveContainer>
                  </div>
                </div>

                <div className={`lg:col-span-5 border rounded-xl p-5 flex flex-col justify-between ${ui.card}`}>
                  <div>
                    <h3 className={`text-sm font-bold mb-1 ${ui.title}`}>Distribuição por Status e Prioridade</h3>
                    <p className={`text-xs mb-4 ${ui.muted}`}>
                      Em separação mantém contagem separada de requisições concluídas
                    </p>
                    <div className="space-y-3">
                      {biData.operacao.distribuicao_status.length === 0 ? (
                        <p className={`text-xs py-6 text-center ${ui.muted}`}>Nenhuma requisição no período.</p>
                      ) : (
                        biData.operacao.distribuicao_status.map((st) => (
                          <div key={st.status}>
                            <div className="flex items-center justify-between text-xs mb-1">
                              <span className={`font-semibold ${ui.text}`}>{st.label}</span>
                              <span className={`font-mono tabular-nums ${ui.muted}`}>
                                {st.quantidade} ({formatNum(st.percentual)}%)
                              </span>
                            </div>
                            <div className={`w-full h-2 rounded-full overflow-hidden ${ui.progressBg}`}>
                              <div
                                className="h-full rounded-full"
                                style={{
                                  width: `${Math.min(100, Math.max(2, st.percentual))}%`,
                                  backgroundColor: statusColor(st.categoria),
                                }}
                              />
                            </div>
                          </div>
                        ))
                      )}
                    </div>
                  </div>

                  <div className={`mt-4 pt-3 border-t grid grid-cols-2 gap-3 ${isDark ? 'border-slate-800' : 'border-slate-200'}`}>
                    {biData.operacao.distribuicao_prioridade.map((pr) => (
                      <div key={pr.prioridade} className={`p-3 rounded-lg border ${ui.subCard}`}>
                        <div className={`text-[11px] font-bold uppercase ${ui.muted}`}>Prioridade {pr.label}</div>
                        <div className="mt-1 text-lg font-bold font-mono tabular-nums">
                          {pr.quantidade}{' '}
                          <span className={`text-xs font-normal ${ui.muted}`}>({formatNum(pr.percentual)}%)</span>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              </div>

              {/* Fórmulas metodológicas */}
              {showFormulas && (
                <div className={`border rounded-xl p-5 ${ui.card}`}>
                  <h3 className={`text-sm font-bold mb-3 ${ui.title}`}>Fórmulas e Critérios Metodológicos da Aba Operação</h3>
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                    {biData.operacao.formulas.map((f) => (
                      <div key={f.indicador} className={`p-3.5 rounded-lg border text-xs space-y-1 ${ui.subCard}`}>
                        <div className="font-bold text-[#00237D]">{f.indicador}</div>
                        <div><strong>Numerador:</strong> {f.numerador}</div>
                        <div><strong>Denominador:</strong> {f.denominador}</div>
                        <div><strong>Referência Temporal:</strong> {f.referencia_temporal}</div>
                        {f.observacao && <div className="text-amber-700 font-medium">{f.observacao}</div>}
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* Ranking de Setores por Demanda */}
              <div className={`border rounded-xl p-5 ${ui.card}`}>
                <div className="flex items-center justify-between gap-2 mb-4">
                  <h3 className={`text-sm font-bold ${ui.title}`}>Ranking de Setores por Demanda de Requisições</h3>
                  {!kioskMode && (
                    <button
                      type="button"
                      onClick={() => openDrill('requisicoes')}
                      className="text-xs font-semibold text-[#00237D] hover:underline inline-flex items-center gap-1 cursor-pointer"
                    >
                      <span>Abrir lista de requisições</span>
                      <ArrowUpRight className="w-3.5 h-3.5" />
                    </button>
                  )}
                </div>
                <div className="overflow-x-auto">
                  <table className="w-full text-xs">
                    <thead className={ui.tableHead}>
                      <tr className="text-left text-[11px] uppercase tracking-wider">
                        <th className="py-2 pr-2 font-semibold">Setor / Centro de Custo</th>
                        <th className="py-2 px-2 font-semibold text-right">Requisições</th>
                        <th className="py-2 px-2 font-semibold text-right">Concluídas</th>
                        <th className="py-2 px-2 font-semibold text-right">Abertas</th>
                        <th className="py-2 px-2 font-semibold text-right">Qtd Solic.</th>
                        <th className="py-2 px-2 font-semibold text-right">Qtd Atend.</th>
                        <th className="py-2 pl-2 font-semibold text-right">Valor Atendido</th>
                      </tr>
                    </thead>
                    <tbody className={`divide-y ${ui.tableDivide}`}>
                      {biData.operacao.ranking_setores_demanda.length === 0 ? (
                        <tr>
                          <td colSpan={7} className={`py-8 text-center ${ui.muted}`}>
                            Nenhuma requisição registrada para setores no período.
                          </td>
                        </tr>
                      ) : (
                        biData.operacao.ranking_setores_demanda.map((s) => (
                          <tr key={s.centro_custo_id} className={ui.tableRowHover}>
                            <td className={`py-2.5 pr-2 font-medium ${ui.text}`}>
                              <span className={`font-mono mr-1.5 ${ui.muted}`}>{s.codigo}</span>
                              <span>{s.nome}</span>
                            </td>
                            <td className="py-2.5 px-2 text-right font-mono tabular-nums font-bold">{s.total_requisicoes}</td>
                            <td className="py-2.5 px-2 text-right font-mono tabular-nums text-teal-600 font-semibold">{s.concluidas}</td>
                            <td className="py-2.5 px-2 text-right font-mono tabular-nums text-blue-600">{s.abertas}</td>
                            <td className="py-2.5 px-2 text-right font-mono tabular-nums">{formatNum(s.unidades_solicitadas)}</td>
                            <td className="py-2.5 px-2 text-right font-mono tabular-nums">{formatNum(s.unidades_atendidas)}</td>
                            <td className="py-2.5 pl-2 text-right font-mono tabular-nums font-semibold">{formatBRL(s.valor_consumido)}</td>
                          </tr>
                        ))
                      )}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          )}

          {/* =============================================================== */}
          {/* ABA 3: VALIDADE E CRITICIDADE                                   */}
          {/* =============================================================== */}
          {activeTab === 'criticidade' && (
            <div className="space-y-5">
              {/* 5 KPIs de Criticidade (Abastecimento e Validade explicitamente separados) */}
              <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-5 gap-4">
                <button
                  type="button"
                  onClick={() => openDrill('produtos_criticos')}
                  className={`text-left border rounded-xl p-4 cursor-pointer hover:border-rose-500 ${ui.card}`}
                >
                  <div className={`text-[11px] font-bold uppercase tracking-wider ${ui.muted}`}>Criticidade Abastecimento</div>
                  <div className="mt-2 text-2xl font-bold font-mono tabular-nums text-rose-600">
                    {formatPct(biData.criticidade.indice_criticidade_abastecimento_pct ?? biData.criticidade.indice_criticidade_pct)}
                  </div>
                  <div className={`mt-1.5 text-xs ${ui.muted}`}>
                    {biData.criticidade.produtos_situacao_critica} de {biData.criticidade.produtos_ativos} SKUs ativos
                  </div>
                </button>

                <button
                  type="button"
                  onClick={() => openDrill('lotes_validade')}
                  className={`text-left border rounded-xl p-4 cursor-pointer hover:border-amber-500 ${ui.card}`}
                >
                  <div className={`text-[11px] font-bold uppercase tracking-wider ${ui.muted}`}>Criticidade Validade</div>
                  <div className="mt-2 text-2xl font-bold font-mono tabular-nums text-amber-600">
                    {biData.criticidade.indice_criticidade_validade_pct !== null &&
                    biData.criticidade.indice_criticidade_validade_pct !== undefined
                      ? formatPct(biData.criticidade.indice_criticidade_validade_pct)
                      : 'Não aplicável'}
                  </div>
                  <div className={`mt-1.5 text-xs ${ui.muted}`}>
                    {biData.criticidade.lotes_criticos_validade_num} de {biData.criticidade.total_lotes_validade_monitorados} lotes reais ({biData.criticidade.lotes_excluidos_sem_validade_ou_placeholder} s/ valid. excl.)
                  </div>
                </button>

                <button
                  type="button"
                  onClick={() => openDrill('produtos_zerados')}
                  className={`text-left border rounded-xl p-4 cursor-pointer hover:border-rose-500 ${ui.card}`}
                >
                  <div className={`text-[11px] font-bold uppercase tracking-wider ${ui.muted}`}>Produtos Zerados</div>
                  <div className="mt-2 text-2xl font-bold font-mono tabular-nums">
                    {formatNum(biData.criticidade.produtos_zerados)}
                  </div>
                  <div className={`mt-1.5 text-xs ${ui.muted}`}>
                    {formatNum(biData.criticidade.produtos_abaixo_minimo)} abaixo do mínimo configurado
                  </div>
                </button>

                <button
                  type="button"
                  onClick={() => openDrill('lotes_validade')}
                  className={`text-left border rounded-xl p-4 cursor-pointer hover:border-amber-500 ${ui.card}`}
                >
                  <div className={`text-[11px] font-bold uppercase tracking-wider ${ui.muted}`}>Lotes Vencidos c/ Saldo</div>
                  <div className="mt-2 text-2xl font-bold font-mono tabular-nums text-rose-600">
                    {formatNum(biData.criticidade.lotes_vencidos_com_saldo)}
                  </div>
                  <div className={`mt-1.5 text-xs font-mono tabular-nums ${ui.muted}`}>
                    Valor vencido: {formatBRL(biData.criticidade.valor_lotes_vencidos)}
                  </div>
                </button>

                <button
                  type="button"
                  onClick={() => openDrill('lotes_validade')}
                  className={`text-left border rounded-xl p-4 cursor-pointer hover:border-amber-500 ${ui.card}`}
                >
                  <div className={`text-[11px] font-bold uppercase tracking-wider ${ui.muted}`}>Valor em Risco até 90d</div>
                  <div className="mt-2 text-2xl font-bold font-mono tabular-nums text-amber-600">
                    {formatBRL(biData.criticidade.valor_em_risco_90d)}
                  </div>
                  <div className={`mt-1.5 text-xs font-mono tabular-nums ${ui.muted}`}>
                    Até 60d: {formatBRL(biData.criticidade.valor_em_risco_vencimento)}
                  </div>
                </button>
              </div>

              {/* Faixas de Validade FEFO + Projeção Mensal */}
              <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
                <div className={`lg:col-span-6 border rounded-xl p-5 ${ui.card}`}>
                  <div className="flex items-center justify-between gap-2 mb-3">
                    <div>
                      <h3 className={`text-sm font-bold ${ui.title}`}>Distribuição Mutuamente Exclusiva por Faixa FEFO</h3>
                      <p className={`text-xs mt-0.5 ${ui.muted}`}>
                        Considera apenas lotes com saldo positivo (&gt; 0). Lotes sem validade nunca contam como vencidos.
                      </p>
                    </div>
                  </div>
                  <div className="overflow-x-auto">
                    <table className="w-full text-xs">
                      <thead className={ui.tableHead}>
                        <tr className="text-left text-[11px] uppercase tracking-wider">
                          <th className="py-2 pr-2 font-semibold">Faixa</th>
                          <th className="py-2 px-2 font-semibold text-right">Lotes</th>
                          <th className="py-2 px-2 font-semibold text-right">SKUs</th>
                          <th className="py-2 px-2 font-semibold text-right">Unidades</th>
                          <th className="py-2 pl-2 font-semibold text-right">Valor (R$)</th>
                        </tr>
                      </thead>
                      <tbody className={`divide-y ${ui.tableDivide}`}>
                        {biData.criticidade.distribuicao_faixas_validade.map((f) => (
                          <tr key={f.faixa} className={ui.tableRowHover}>
                            <td className={`py-2 pr-2 font-semibold ${f.faixa === 'vencido' ? 'text-rose-600' : f.faixa === 'critico_30d' ? 'text-amber-600' : ui.text}`}>
                              {f.label}
                            </td>
                            <td className="py-2 px-2 text-right font-mono tabular-nums">{f.qtd_lotes}</td>
                            <td className="py-2 px-2 text-right font-mono tabular-nums">{f.qtd_produtos_distintos}</td>
                            <td className="py-2 px-2 text-right font-mono tabular-nums">{formatNum(f.quantidade_unidades)}</td>
                            <td className="py-2 pl-2 text-right font-mono tabular-nums font-semibold">{formatBRL(f.valor_financeiro)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>

                <div className={`lg:col-span-6 border rounded-xl p-5 ${ui.card}`}>
                  <h3 className={`text-sm font-bold mb-1 ${ui.title}`}>Projeção Mensal de Vencimentos (Lotes c/ Saldo)</h3>
                  <p className={`text-xs mb-4 ${ui.muted}`}>
                    Calendário financeiro dos lotes com data de validade cadastrada e saldo positivo
                  </p>
                  <div className="h-60 w-full">
                    {biData.criticidade.projecao_mensal_vencimentos.length === 0 ? (
                      <div className={`h-full flex items-center justify-center text-xs ${ui.muted}`}>
                        Nenhum lote com saldo e data de validade cadastrada.
                      </div>
                    ) : (
                      <ResponsiveContainer width="100%" height="100%">
                        <BarChart data={biData.criticidade.projecao_mensal_vencimentos} margin={{ top: 8, right: 12, left: 4, bottom: 4 }}>
                          <CartesianGrid strokeDasharray="3 3" stroke={ui.gridStroke} vertical={false} />
                          <XAxis dataKey="mes_label" tick={{ fontSize: 11, fill: ui.axisTick }} axisLine={{ stroke: ui.axisStroke }} tickLine={false} />
                          <YAxis tick={{ fontSize: 11, fill: ui.axisTick }} axisLine={false} tickLine={false} width={68} tickFormatter={(v) => formatBRLCompact(Number(v))} />
                          <Tooltip
                            contentStyle={{
                              backgroundColor: ui.tooltipBg,
                              borderColor: ui.tooltipBorder,
                              borderRadius: '10px',
                              fontSize: '12px',
                              color: ui.tooltipColor,
                            }}
                            formatter={(val: any) => [formatBRL(Number(val || 0)), 'Valor a vencer']}
                          />
                          <Bar dataKey="valor_em_risco" name="Valor em Risco (R$)" fill="#d97706" radius={[4, 4, 0, 0]} maxBarSize={28} />
                        </BarChart>
                      </ResponsiveContainer>
                    )}
                  </div>
                </div>
              </div>

              {/* Listagens Top 12 com Drilldown Completo */}
              <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
                <div className={`lg:col-span-6 border rounded-xl p-5 flex flex-col ${ui.card}`}>
                  <div className="flex flex-wrap items-center justify-between gap-2 mb-4">
                    <div>
                      <h3 className={`text-sm font-bold ${ui.title}`}>Produtos em Estoque Crítico / Ruptura</h3>
                      <p className={`text-xs mt-0.5 ${ui.muted}`}>
                        Top 12 mais críticos ({biData.criticidade.produtos_situacao_critica} no total)
                      </p>
                    </div>
                    <div className="flex items-center gap-2">
                      {!kioskMode && (
                        <button
                          type="button"
                          onClick={() => openDrill('produtos_criticos')}
                          className={`px-2.5 py-1.5 rounded-lg border text-xs font-semibold cursor-pointer ${ui.btnSecondary}`}
                        >
                          Ver todos ({biData.criticidade.produtos_situacao_critica})
                        </button>
                      )}
                      {!kioskMode && (
                        <button
                          type="button"
                          onClick={() => onNavigate('lista-compras')}
                          className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-[#00237D] hover:bg-[#001a5e] text-white text-xs font-semibold cursor-pointer"
                        >
                          <span>Reposição</span>
                          <ArrowUpRight className="w-3.5 h-3.5" />
                        </button>
                      )}
                    </div>
                  </div>

                  <div className="overflow-x-auto max-h-96 overflow-y-auto">
                    <table className="w-full text-xs">
                      <thead className={`sticky top-0 ${ui.tableHead}`}>
                        <tr className="text-left text-[11px] uppercase tracking-wider">
                          <th className="py-2 pr-2 font-semibold">Produto</th>
                          <th className="py-2 px-2 font-semibold text-right">Atual</th>
                          <th className="py-2 px-2 font-semibold text-right">Mínimo</th>
                          <th className="py-2 pl-2 font-semibold text-right">Déficit</th>
                        </tr>
                      </thead>
                      <tbody className={`divide-y ${ui.tableDivide}`}>
                        {biData.produtos_criticos.length === 0 ? (
                          <tr>
                            <td colSpan={4} className={`py-8 text-center ${ui.muted}`}>
                              Nenhum produto zerado ou abaixo do mínimo.
                            </td>
                          </tr>
                        ) : (
                          biData.produtos_criticos.map((p) => (
                            <tr key={p.id} className={ui.tableRowHover}>
                              <td className="py-2 pr-2">
                                <div className={`font-medium ${ui.text}`}>{p.nome}</div>
                                <div className={`text-[11px] font-mono ${ui.muted}`}>{p.codigo}</div>
                              </td>
                              <td className="py-2 px-2 text-right font-mono tabular-nums font-semibold text-rose-600">
                                {formatNum(p.quantidade_atual)} {p.unidade_medida}
                              </td>
                              <td className={`py-2 px-2 text-right font-mono tabular-nums ${ui.muted}`}>
                                {formatNum(p.estoque_minimo)}
                              </td>
                              <td className="py-2 pl-2 text-right font-mono tabular-nums font-bold text-rose-600">
                                -{formatNum(p.deficit)}
                              </td>
                            </tr>
                          ))
                        )}
                      </tbody>
                    </table>
                  </div>
                </div>

                <div className={`lg:col-span-6 border rounded-xl p-5 flex flex-col ${ui.card}`}>
                  <div className="flex flex-wrap items-center justify-between gap-2 mb-4">
                    <div>
                      <h3 className={`text-sm font-bold ${ui.title}`}>Risco de Validade FEFO (Até 90 Dias)</h3>
                      <p className={`text-xs mt-0.5 ${ui.muted}`}>
                        Lotes vencidos ou próximos ao vencimento com saldo positivo
                      </p>
                    </div>
                    <div className="flex items-center gap-2">
                      {!kioskMode && (
                        <button
                          type="button"
                          onClick={() => openDrill('lotes_validade')}
                          className={`px-2.5 py-1.5 rounded-lg border text-xs font-semibold cursor-pointer ${ui.btnSecondary}`}
                        >
                          Ver todos os lotes
                        </button>
                      )}
                      {!kioskMode && (
                        <button
                          type="button"
                          onClick={() => onNavigate('saldo-estoque')}
                          className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-[#00237D] hover:bg-[#001a5e] text-white text-xs font-semibold cursor-pointer"
                        >
                          <span>Saldos FEFO</span>
                          <ArrowUpRight className="w-3.5 h-3.5" />
                        </button>
                      )}
                    </div>
                  </div>

                  <div className="overflow-x-auto max-h-96 overflow-y-auto">
                    <table className="w-full text-xs">
                      <thead className={`sticky top-0 ${ui.tableHead}`}>
                        <tr className="text-left text-[11px] uppercase tracking-wider">
                          <th className="py-2 pr-2 font-semibold">Produto / Lote</th>
                          <th className="py-2 px-2 font-semibold text-center">Validade</th>
                          <th className="py-2 px-2 font-semibold text-right">Saldo</th>
                          <th className="py-2 pl-2 font-semibold text-right">Valor Risco</th>
                        </tr>
                      </thead>
                      <tbody className={`divide-y ${ui.tableDivide}`}>
                        {biData.lotes_risco_validade.length === 0 ? (
                          <tr>
                            <td colSpan={4} className={`py-8 text-center ${ui.muted}`}>
                              Nenhum lote vencido ou com vencimento nos próximos 90 dias.
                            </td>
                          </tr>
                        ) : (
                          biData.lotes_risco_validade.map((l) => (
                            <tr key={l.id} className={ui.tableRowHover}>
                              <td className="py-2 pr-2">
                                <div className={`font-medium ${ui.text}`}>{l.produto_nome}</div>
                                <div className={`text-[11px] font-mono ${ui.muted}`}>
                                  {l.produto_codigo} · Lote: {l.numero_lote}
                                </div>
                              </td>
                              <td className="py-2 px-2 text-center font-mono tabular-nums font-semibold text-amber-600">
                                {formatDateBR(l.data_validade)}
                                <div className={`text-[10px] ${l.dias_para_vencer < 0 ? 'text-rose-600 font-bold' : ui.muted}`}>
                                  {l.dias_para_vencer < 0 ? `Vencido há ${Math.abs(l.dias_para_vencer)}d` : `${l.dias_para_vencer}d`}
                                </div>
                              </td>
                              <td className={`py-2 px-2 text-right font-mono tabular-nums ${ui.text}`}>
                                {formatNum(l.quantidade_atual)} {l.unidade_medida}
                              </td>
                              <td className={`py-2 pl-2 text-right font-mono tabular-nums font-semibold ${ui.title}`}>
                                {formatBRL(l.valor_em_risco)}
                              </td>
                            </tr>
                          ))
                        )}
                      </tbody>
                    </table>
                  </div>
                </div>
              </div>
            </div>
          )}

          {/* =============================================================== */}
          {/* ABA 4: RECEBIMENTOS E FORNECEDORES                              */}
          {/* =============================================================== */}
          {activeTab === 'fornecedores' && (
            <div className="space-y-5">
              {/* 4 KPIs de Recebimento */}
              <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4">
                <button
                  type="button"
                  onClick={() => openDrill('recebimentos_nf')}
                  className={`text-left border rounded-xl p-4 cursor-pointer hover:border-[#00237D] ${ui.card}`}
                >
                  <div className={`text-[11px] font-bold uppercase tracking-wider ${ui.muted}`}>Notas Fiscais no Período</div>
                  <div className="mt-2 text-2xl font-bold font-mono tabular-nums">
                    {formatNum(biData.recebimentos_fornecedores.total_notas_registradas ?? biData.recebimentos_fornecedores.total_recebimentos)}
                  </div>
                  <div className={`mt-1.5 text-xs ${ui.muted}`}>
                    {biData.recebimentos_fornecedores.notas_fechadas ?? biData.recebimentos_fornecedores.recebimentos_fechados} fechada(s) · {biData.recebimentos_fornecedores.notas_abertas ?? biData.recebimentos_fornecedores.recebimentos_abertos} aberta(s)
                  </div>
                </button>

                <button
                  type="button"
                  onClick={() => openDrill('fornecedores')}
                  className={`text-left border rounded-xl p-4 cursor-pointer hover:border-[#00237D] ${ui.card}`}
                >
                  <div className={`text-[11px] font-bold uppercase tracking-wider ${ui.muted}`}>Fornecedores Distintos</div>
                  <div className="mt-2 text-2xl font-bold font-mono tabular-nums">
                    {formatNum(biData.recebimentos_fornecedores.total_fornecedores_distintos)}
                  </div>
                  <div className={`mt-1.5 text-xs ${ui.muted}`}>
                    {biData.recebimentos_fornecedores.fornecedores_com_notas_fechadas} com nota fechada no período
                  </div>
                </button>

                <div className={`border rounded-xl p-4 ${ui.card}`}>
                  <div className={`text-[11px] font-bold uppercase tracking-wider ${ui.muted}`}>Itens e Unidades Recebidas</div>
                  <div className="mt-2 text-2xl font-bold font-mono tabular-nums text-teal-600">
                    {formatNum(biData.recebimentos_fornecedores.qtd_unidades_recebidas)} un
                  </div>
                  <div className={`mt-1.5 text-xs ${ui.muted}`}>
                    {formatNum(biData.recebimentos_fornecedores.qtd_itens_linhas_recebidos)} linha(s) lançada(s) em NF
                  </div>
                </div>

                <button
                  type="button"
                  onClick={() => openDrill('recebimentos_nf')}
                  className={`text-left border rounded-xl p-4 cursor-pointer hover:border-[#00237D] ${ui.card}`}
                >
                  <div className={`text-[11px] font-bold uppercase tracking-wider ${ui.muted}`}>Valor Financeiro (Fechadas / Abertas)</div>
                  <div className="mt-2 text-2xl font-bold font-mono tabular-nums">
                    {formatBRL(biData.recebimentos_fornecedores.valor_financeiro_recebido)}
                  </div>
                  <div className={`mt-1 text-[11px] font-mono tabular-nums ${ui.muted}`}>
                    Fech: {formatBRL(biData.recebimentos_fornecedores.valor_recebimentos_fechados)} · Ab: {formatBRL(biData.recebimentos_fornecedores.valor_notas_abertas)}
                  </div>
                  <div className="mt-0.5">{renderVariationBadge(biData.comparacao_periodo_anterior.valor_recebimentos)}</div>
                </button>
              </div>

              {/* Aviso Transparente sobre Indicadores Não Registrados e Referência Temporal */}
              <div className={`border rounded-xl p-4 flex items-start gap-3 ${isDark ? 'bg-slate-900 border-amber-700/60 text-slate-200' : 'bg-amber-50 border-amber-200 text-amber-900'}`}>
                <AlertTriangle className="w-5 h-5 text-amber-600 shrink-0 mt-0.5" />
                <div className="text-xs space-y-1">
                  <div className="font-bold">Indicadores de Qualidade no Recebimento e Referência Temporal</div>
                  <p>
                    <strong>Indicador indisponível — informação não registrada:</strong> a base de produção não registra critérios estruturados de aprovação qualitativa, não conformidades (embalagem, integridade, temperatura, conformidade documental) ou data prevista de entrega nas notas fiscais. Situação <code>FECHADA</code> refere-se apenas ao encerramento administrativo da nota fiscal.
                  </p>
                  <p className="font-medium">
                    Referência temporal adotada: {biData.recebimentos_fornecedores.referencia_temporal_utilizada}.
                  </p>
                </div>
              </div>

              {/* Evolução Recebimentos + Top 5 por Recebimentos */}
              <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
                <div className={`lg:col-span-7 border rounded-xl p-5 ${ui.card}`}>
                  <h3 className={`text-sm font-bold mb-1 ${ui.title}`}>
                    Evolução {GRANULARIDADE_LABELS[biData.periodo.granularidade_aplicada || 'mensal']} de Recebimentos (Notas Fiscais)
                  </h3>
                  <p className={`text-xs mb-4 ${ui.muted}`}>Valor recebido (R$) e quantidade de notas fiscais no período</p>
                  <div className="h-64 w-full">
                    <ResponsiveContainer width="100%" height="100%">
                      <ComposedChart data={biData.recebimentos_fornecedores.evolucao_mensal_recebimentos} margin={{ top: 8, right: 12, left: 4, bottom: 4 }}>
                        <CartesianGrid strokeDasharray="3 3" stroke={ui.gridStroke} vertical={false} />
                        <XAxis dataKey="mes_label" tick={{ fontSize: 11, fill: ui.axisTick }} axisLine={{ stroke: ui.axisStroke }} tickLine={false} />
                        <YAxis yAxisId="left" tick={{ fontSize: 11, fill: ui.axisTick }} axisLine={false} tickLine={false} width={68} tickFormatter={(v) => formatBRLCompact(Number(v))} />
                        <YAxis yAxisId="right" orientation="right" tick={{ fontSize: 11, fill: ui.axisTick }} axisLine={false} tickLine={false} width={36} />
                        <Tooltip
                          contentStyle={{
                            backgroundColor: ui.tooltipBg,
                            borderColor: ui.tooltipBorder,
                            borderRadius: '10px',
                            fontSize: '12px',
                            color: ui.tooltipColor,
                          }}
                        />
                        <Bar yAxisId="left" dataKey="valor_total" name="Valor Recebido (R$)" fill="#00237D" radius={[4, 4, 0, 0]} maxBarSize={28} />
                        <Line yAxisId="right" type="monotone" dataKey="total_notas" name="Qtd Notas Fiscais" stroke="#0d9488" strokeWidth={2} />
                      </ComposedChart>
                    </ResponsiveContainer>
                  </div>
                </div>

                <div className={`lg:col-span-5 border rounded-xl p-5 ${ui.card}`}>
                  <h3 className={`text-sm font-bold mb-1 ${ui.title}`}>Top 5 Fornecedores por Recebimentos</h3>
                  <p className={`text-xs mb-4 ${ui.muted}`}>Ordenado pela quantidade de notas fiscais no período</p>
                  <div className="space-y-3">
                    {biData.recebimentos_fornecedores.top5_por_recebimentos.length === 0 ? (
                      <p className={`text-xs py-10 text-center ${ui.muted}`}>Sem recebimentos registrados no período.</p>
                    ) : (
                      biData.recebimentos_fornecedores.top5_por_recebimentos.map((f, idx) => (
                        <div key={`${f.nome}-${idx}`} className={`p-3 rounded-lg border flex items-center justify-between gap-3 ${ui.subCard}`}>
                          <div className="min-w-0">
                            <div className={`text-xs font-bold truncate ${ui.title}`}>
                              {idx + 1}. {f.nome}
                            </div>
                            <div className={`text-[11px] font-mono tabular-nums mt-0.5 ${ui.muted}`}>
                              {f.itens_linhas} linha(s) · {formatNum(f.entradas_qtd)} un
                            </div>
                          </div>
                          <div className="text-right shrink-0">
                            <div className="text-xs font-bold font-mono text-[#00237D]">{f.notas_count} NF(s)</div>
                            <div className={`text-[11px] font-mono tabular-nums ${ui.muted}`}>{formatBRL(f.valor_total)}</div>
                          </div>
                        </div>
                      ))
                    )}
                  </div>
                </div>
              </div>

              {/* Tabela Ranking por Valor / Itens */}
              <div className={`border rounded-xl p-5 ${ui.card}`}>
                <div className="flex flex-wrap items-center justify-between gap-2 mb-4">
                  <div>
                    <h3 className={`text-sm font-bold ${ui.title}`}>
                      Ranking de Fornecedores ({fornRankingMode === 'valor' ? 'Por Valor Financeiro' : 'Por Quantidade Recebida'})
                    </h3>
                    <p className={`text-xs mt-0.5 ${ui.muted}`}>Volume consolidado de notas fiscais e itens ativos</p>
                  </div>
                  <div className="flex items-center gap-2">
                    <div className={`inline-flex rounded-lg p-0.5 border ${ui.segmentedWrap}`}>
                      <button
                        type="button"
                        onClick={() => setFornRankingMode('valor')}
                        className={`px-2.5 py-1 rounded-md text-xs font-semibold cursor-pointer ${
                          fornRankingMode === 'valor' ? 'bg-[#00237D] text-white' : ui.segmentedIdle
                        }`}
                      >
                        Por Valor
                      </button>
                      <button
                        type="button"
                        onClick={() => setFornRankingMode('itens')}
                        className={`px-2.5 py-1 rounded-md text-xs font-semibold cursor-pointer ${
                          fornRankingMode === 'itens' ? 'bg-[#00237D] text-white' : ui.segmentedIdle
                        }`}
                      >
                        Por Qtd Itens
                      </button>
                    </div>
                    {!kioskMode && (
                      <button
                        type="button"
                        onClick={() => openDrill('recebimentos_nf')}
                        className={`px-2.5 py-1.5 rounded-lg border text-xs font-semibold cursor-pointer ${ui.btnSecondary}`}
                      >
                        Ver Notas Fiscais
                      </button>
                    )}
                    {!kioskMode && (
                      <button
                        type="button"
                        onClick={() => onNavigate('entradas')}
                        className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-[#00237D] hover:bg-[#001a5e] text-white text-xs font-semibold cursor-pointer"
                      >
                        <span>Entradas NF</span>
                        <ArrowUpRight className="w-3.5 h-3.5" />
                      </button>
                    )}
                  </div>
                </div>

                <div className="overflow-x-auto">
                  <table className="w-full text-xs">
                    <thead className={ui.tableHead}>
                      <tr className="text-left text-[11px] uppercase tracking-wider">
                        <th className="py-2.5 pr-2 font-semibold">Fornecedor</th>
                        <th className="py-2.5 px-2 font-semibold text-right">Notas Fiscais (Fech./Ab.)</th>
                        <th className="py-2.5 px-2 font-semibold text-right">Linhas</th>
                        <th className="py-2.5 px-2 font-semibold text-right">Unidades</th>
                        <th className="py-2.5 pl-2 font-semibold text-right">Valor Total</th>
                      </tr>
                    </thead>
                    <tbody className={`divide-y ${ui.tableDivide}`}>
                      {(fornRankingMode === 'valor'
                        ? biData.recebimentos_fornecedores.ranking_por_valor
                        : biData.recebimentos_fornecedores.ranking_por_itens
                      ).length === 0 ? (
                        <tr>
                          <td colSpan={5} className={`py-8 text-center ${ui.muted}`}>
                            Nenhum recebimento registrado no período selecionado.
                          </td>
                        </tr>
                      ) : (
                        (fornRankingMode === 'valor'
                          ? biData.recebimentos_fornecedores.ranking_por_valor
                          : biData.recebimentos_fornecedores.ranking_por_itens
                        ).map((f, idx) => (
                          <tr key={`${f.nome}-${idx}`} className={ui.tableRowHover}>
                            <td className={`py-2.5 pr-2 font-medium flex items-center gap-2 ${ui.text}`}>
                              <Truck className="w-4 h-4 text-slate-400 shrink-0" />
                              <span>{f.nome}</span>
                            </td>
                            <td className={`py-2.5 px-2 text-right font-mono tabular-nums ${ui.text}`}>
                              {f.notas_count}{' '}
                              <span className={`text-[11px] ${ui.muted}`}>
                                ({f.notas_fechadas ?? 0}F/{f.notas_abertas ?? 0}A)
                              </span>
                            </td>
                            <td className={`py-2.5 px-2 text-right font-mono tabular-nums ${ui.muted}`}>{f.itens_linhas}</td>
                            <td className={`py-2.5 px-2 text-right font-mono tabular-nums ${ui.text}`}>{formatNum(f.entradas_qtd)}</td>
                            <td className={`py-2.5 pl-2 text-right font-mono tabular-nums font-semibold ${ui.title}`}>{formatBRL(f.valor_total)}</td>
                          </tr>
                        ))
                      )}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          )}

          {/* =============================================================== */}
          {/* ABA 5: QUALIDADE DO ATENDIMENTO                                 */}
          {/* =============================================================== */}
          {activeTab === 'qualidade' && (
            <div className="space-y-5">
              {/* 4 KPIs de Qualidade */}
              <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4">
                <button
                  type="button"
                  disabled={!canDrill('avaliacoes_respondidas')}
                  onClick={() => openDrill('avaliacoes_respondidas')}
                  className={`text-left border rounded-xl p-5 ${canDrill('avaliacoes_respondidas') ? 'cursor-pointer hover:border-[#00237D]' : 'cursor-default'} ${ui.card}`}
                >
                  <div className={`text-[11px] font-bold uppercase tracking-wider ${ui.muted}`}>Média Geral de Satisfação</div>
                  <div className="mt-2 text-3xl font-bold font-mono tabular-nums text-amber-600">
                    {biData.qualidade_atendimento.media_geral !== null
                      ? `${formatNum(biData.qualidade_atendimento.media_geral)} / 5.0`
                      : 'Sem dados'}
                  </div>
                  <div className={`mt-1.5 text-xs ${ui.muted}`}>
                    {biData.qualidade_atendimento.total_avaliacoes_respondidas_geral ?? biData.qualidade_atendimento.total_avaliacoes} respondida(s) de {biData.qualidade_atendimento.total_elegiveis} elegíveis ({formatPct(biData.qualidade_atendimento.taxa_participacao_geral_pct ?? biData.qualidade_atendimento.taxa_participacao_pct)})
                  </div>
                </button>

                <div className={`border rounded-xl p-5 ${ui.card}`}>
                  <div className={`text-[11px] font-bold uppercase tracking-wider ${ui.muted}`}>Taxa de Excelência</div>
                  <div className="mt-2 text-3xl font-bold font-mono tabular-nums text-emerald-600">
                    {formatPct(biData.qualidade_atendimento.percentual_excelencia)}
                  </div>
                  <div className={`mt-1.5 text-xs ${ui.muted}`}>
                    {biData.qualidade_atendimento.total_excelentes} avaliação(ões) com nota máxima
                  </div>
                </div>

                <button
                  type="button"
                  onClick={() => openDrill('avaliacoes_pendentes')}
                  className={`text-left border rounded-xl p-5 cursor-pointer hover:border-[#00237D] ${ui.card}`}
                >
                  <div className={`text-[11px] font-bold uppercase tracking-wider ${ui.muted}`}>Entregues sem Avaliação</div>
                  <div className="mt-2 text-3xl font-bold font-mono tabular-nums text-blue-600">
                    {formatNum(biData.qualidade_atendimento.total_pendentes)}
                  </div>
                  <div className={`mt-1.5 text-xs ${ui.muted}`}>
                    Pesquisa facultativa (exclui requisições em separação)
                  </div>
                </button>

                <button
                  type="button"
                  disabled={!canDrill('avaliacoes_sugestoes')}
                  onClick={() => openDrill('avaliacoes_sugestoes')}
                  className={`text-left border rounded-xl p-5 ${canDrill('avaliacoes_sugestoes') ? 'cursor-pointer hover:border-[#00237D]' : 'cursor-default'} ${ui.card}`}
                >
                  <div className={`text-[11px] font-bold uppercase tracking-wider ${ui.muted}`}>Sugestões e Comentários</div>
                  <div className="mt-2 text-3xl font-bold font-mono tabular-nums text-[#00237D]">
                    {formatNum(biData.qualidade_atendimento.total_com_sugestao)}
                  </div>
                  <div className={`mt-1.5 text-xs ${ui.muted}`}>
                    Todas as observações não vazias (inclusive nota 5)
                  </div>
                </button>
              </div>

              {biData.qualidade_atendimento.resultados_filtrados?.filtro_ativo && (
                <div className={`border rounded-xl px-4 py-2.5 text-xs flex flex-wrap items-center justify-between gap-2 ${ui.subCard}`}>
                  <div>
                    <span className="font-bold">Filtro de Classificação Ativo ({biData.qualidade_atendimento.resultados_filtrados.filtro_ativo}): </span>
                    <span className="font-mono font-semibold">
                      {biData.qualidade_atendimento.resultados_filtrados.total} registro(s)
                    </span>
                    {biData.qualidade_atendimento.resultados_filtrados.percentual_sobre_respondidas !== null && (
                      <span> ({formatPct(biData.qualidade_atendimento.resultados_filtrados.percentual_sobre_respondidas)} sobre respondidas)</span>
                    )}
                    {biData.qualidade_atendimento.resultados_filtrados.media_geral !== null && (
                      <span> · Média do recorte: {formatNum(biData.qualidade_atendimento.resultados_filtrados.media_geral)} / 5.0</span>
                    )}
                  </div>
                  <span className={ui.muted}>Os cards gerais acima mantêm o universo completo do período.</span>
                </div>
              )}

              {/* 3 Perguntas Reais + Evolução Mensal Qualidade */}
              <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
                <div className={`lg:col-span-6 border rounded-xl p-5 space-y-4 ${ui.card}`}>
                  <div>
                    <h3 className={`text-sm font-bold ${ui.title}`}>Desempenho por Pergunta do Questionário Real</h3>
                    <p className={`text-xs mt-0.5 ${ui.muted}`}>{biData.qualidade_atendimento.escala_utilizada}</p>
                  </div>

                  {[
                    {
                      item: biData.qualidade_atendimento.p1_horario_previsto,
                      media: biData.qualidade_atendimento.media_horario_previsto,
                    },
                    {
                      item: biData.qualidade_atendimento.p2_conforme_solicitado,
                      media: biData.qualidade_atendimento.media_conforme_solicitado,
                    },
                    {
                      item: biData.qualidade_atendimento.p3_funcionario_educado,
                      media: biData.qualidade_atendimento.media_funcionario_educado,
                    },
                  ].map(({ item, media }) => {
                    const tot = item.otimo + item.bom + item.ruim;
                    const pO = tot > 0 ? (item.otimo / tot) * 100 : 0;
                    const pB = tot > 0 ? (item.bom / tot) * 100 : 0;
                    const pR = tot > 0 ? (item.ruim / tot) * 100 : 0;
                    return (
                      <div key={item.pergunta} className={`p-3.5 rounded-xl border space-y-2 ${ui.subCard}`}>
                        <div className="flex items-center justify-between gap-2">
                          <span className={`text-xs font-bold ${ui.title}`}>{item.pergunta}</span>
                          <span className="font-mono tabular-nums text-xs font-bold text-[#00237D]">
                            {media !== null ? `${formatNum(media)} / 5.0` : 'Sem dados'}
                          </span>
                        </div>
                        <div className={`w-full h-2.5 rounded-full overflow-hidden flex ${ui.progressBg}`}>
                          {pO > 0 && <div className="bg-emerald-600 h-full" style={{ width: `${pO}%` }} title={`Ótimo: ${item.otimo}`} />}
                          {pB > 0 && <div className="bg-blue-600 h-full" style={{ width: `${pB}%` }} title={`Bom: ${item.bom}`} />}
                          {pR > 0 && <div className="bg-rose-600 h-full" style={{ width: `${pR}%` }} title={`Ruim: ${item.ruim}`} />}
                        </div>
                        <div className={`flex items-center justify-between text-[11px] font-mono tabular-nums ${ui.muted}`}>
                          <span>Ótimo: {item.otimo} · Bom: {item.bom} · Ruim: {item.ruim}</span>
                          <span>Coluna: {item.coluna_origem}</span>
                        </div>
                      </div>
                    );
                  })}

                  <div className={`p-3 rounded-lg border text-[11px] leading-relaxed ${isDark ? 'border-slate-700 bg-slate-800/40 text-slate-300' : 'border-blue-200 bg-blue-50/70 text-slate-700'}`}>
                    <strong>Nota metodológica:</strong> {biData.qualidade_atendimento.mapeamento_nota_metodologica}
                  </div>
                </div>

                <div className={`lg:col-span-6 border rounded-xl p-5 flex flex-col ${ui.card}`}>
                  <h3 className={`text-sm font-bold mb-1 ${ui.title}`}>Evolução Mensal da Satisfação e Participação</h3>
                  <p className={`text-xs mb-4 ${ui.muted}`}>Média mensal (0 a 5) e quantidade de avaliações respondidas</p>
                  <div className="h-64 w-full">
                    <ResponsiveContainer width="100%" height="100%">
                      <ComposedChart data={biData.qualidade_atendimento.evolucao_mensal_qualidade} margin={{ top: 8, right: 12, left: 0, bottom: 4 }}>
                        <CartesianGrid strokeDasharray="3 3" stroke={ui.gridStroke} vertical={false} />
                        <XAxis dataKey="mes_label" tick={{ fontSize: 11, fill: ui.axisTick }} axisLine={{ stroke: ui.axisStroke }} tickLine={false} />
                        <YAxis yAxisId="left" domain={[0, 5]} tick={{ fontSize: 11, fill: ui.axisTick }} axisLine={false} tickLine={false} width={36} />
                        <YAxis yAxisId="right" orientation="right" tick={{ fontSize: 11, fill: ui.axisTick }} axisLine={false} tickLine={false} width={36} />
                        <Tooltip
                          contentStyle={{
                            backgroundColor: ui.tooltipBg,
                            borderColor: ui.tooltipBorder,
                            borderRadius: '10px',
                            fontSize: '12px',
                            color: ui.tooltipColor,
                          }}
                        />
                        <Bar yAxisId="right" dataKey="avaliacoes" name="Avaliações" fill="#0d9488" radius={[4, 4, 0, 0]} maxBarSize={24} />
                        <Line yAxisId="left" type="monotone" dataKey="media_geral" name="Média (0-5)" stroke="#d97706" strokeWidth={2.5} connectNulls />
                      </ComposedChart>
                    </ResponsiveContainer>
                  </div>

                  {/* Resumo por Setor */}
                  <div className="mt-4 overflow-x-auto max-h-48 overflow-y-auto">
                    <table className="w-full text-xs">
                      <thead className={`sticky top-0 ${ui.tableHead}`}>
                        <tr className="text-left text-[11px] uppercase tracking-wider">
                          <th className="py-1.5 pr-2 font-semibold">Setor</th>
                          <th className="py-1.5 px-2 font-semibold text-right">Elegíveis</th>
                          <th className="py-1.5 px-2 font-semibold text-right">Aval.</th>
                          <th className="py-1.5 px-2 font-semibold text-right">Adesão</th>
                          <th className="py-1.5 pl-2 font-semibold text-right">Média</th>
                        </tr>
                      </thead>
                      <tbody className={`divide-y ${ui.tableDivide}`}>
                        {biData.qualidade_atendimento.distribuicao_por_setor.map((st) => (
                          <tr key={st.centro_custo_id} className={ui.tableRowHover}>
                            <td className={`py-1.5 pr-2 font-medium ${ui.text}`}>{st.centro_custo_nome}</td>
                            <td className="py-1.5 px-2 text-right font-mono tabular-nums">{st.elegiveis}</td>
                            <td className="py-1.5 px-2 text-right font-mono tabular-nums">{st.avaliacoes}</td>
                            <td className="py-1.5 px-2 text-right font-mono tabular-nums">{formatPct(st.taxa_participacao_pct)}</td>
                            <td className="py-1.5 pl-2 text-right font-mono tabular-nums font-bold text-amber-600">
                              {st.media_geral !== null ? formatNum(st.media_geral) : 'Sem dados'}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              </div>

              {/* Listagem Nominal — Bloqueada no Modo TV por LGPD */}
              {kioskMode ? (
                <div className={`border rounded-xl p-6 text-center space-y-2 ${ui.card}`}>
                  <Lock className="w-6 h-6 text-emerald-500 mx-auto" />
                  <h4 className={`text-sm font-bold ${ui.title}`}>Privacidade LGPD — Detalhamento Nominal Ocultado</h4>
                  <p className={`text-xs ${ui.muted}`}>
                    Em telas de Gestão à Vista (Modo TV), nomes de solicitantes e textos livres de sugestões permanecem ocultos, exibindo apenas os indicadores agregados por pergunta e setor.
                  </p>
                </div>
              ) : (
                <div className={`border rounded-xl p-5 ${ui.card}`}>
                  <div className="flex flex-wrap items-center justify-between gap-2 mb-4">
                    <h3 className={`text-sm font-bold flex items-center gap-2 ${ui.title}`}>
                      <MessageSquare className="w-4 h-4 text-[#00237D]" />
                      <span>Histórico de Avaliações e Feedback dos Setores</span>
                    </h3>
                    <span className={`text-xs font-mono tabular-nums ${ui.muted}`}>
                      Total filtrado: {biData.qualidade_atendimento.avaliacoes_paginacao.total}
                    </span>
                  </div>

                  {biData.qualidade_atendimento.avaliacoes.length === 0 ? (
                    <div className={`py-12 text-center text-xs ${ui.muted}`}>
                      Nenhuma avaliação registrada para os filtros selecionados.
                    </div>
                  ) : (
                    <>
                      <div className="overflow-x-auto">
                        <table className="w-full text-xs">
                          <thead className={ui.tableHead}>
                            <tr className="text-left text-[11px] uppercase tracking-wider">
                              <th className="py-2.5 pr-2 font-semibold">Requisição / Setor</th>
                              <th className="py-2.5 px-2 font-semibold text-center">Entrega</th>
                              <th className="py-2.5 px-2 font-semibold text-center">Horário / Conforme / Educação</th>
                              <th className="py-2.5 px-2 font-semibold text-center">Média</th>
                              <th className="py-2.5 pl-2 font-semibold">Sugestão / Comentário</th>
                            </tr>
                          </thead>
                          <tbody className={`divide-y ${ui.tableDivide}`}>
                            {biData.qualidade_atendimento.avaliacoes.map((av) => (
                              <tr key={av.id} className={ui.tableRowHover}>
                                <td className="py-3 pr-2">
                                  <div className={`font-semibold ${ui.title}`}>{av.numero_requisicao}</div>
                                  <div className={`text-[11px] ${ui.muted}`}>
                                    {av.centro_custo_nome}
                                    {av.solicitante_nome ? ` · ${av.solicitante_nome}` : ''}
                                  </div>
                                </td>
                                <td className={`py-3 px-2 text-center font-mono tabular-nums ${ui.text}`}>
                                  {formatDateBR(av.data_atendimento)}
                                </td>
                                <td className={`py-3 px-2 text-center font-mono tabular-nums ${ui.text}`}>
                                  {av.conceito_horario_previsto} ({av.avaliacao_entrega ?? 'N/I'}) · {av.conceito_conforme_solicitado} ({av.avaliacao_qualidade ?? 'N/I'}) · {av.conceito_funcionario_educado} ({av.avaliacao_agilidade ?? 'N/I'})
                                </td>
                                <td className="py-3 px-2 text-center font-mono font-bold text-amber-600">
                                  {av.avaliacao_media !== null && av.avaliacao_media !== undefined ? formatNum(av.avaliacao_media) : 'N/I'}
                                </td>
                                <td className={`py-3 pl-2 italic ${ui.text}`}>{av.avaliacao_sugestao || '—'}</td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>

                      {biData.qualidade_atendimento.avaliacoes_paginacao.total_pages > 1 && (
                        <div className="mt-4 pt-3 border-t border-slate-200 flex items-center justify-between text-xs text-slate-600">
                          <span className="font-mono tabular-nums">
                            Página {biData.qualidade_atendimento.avaliacoes_paginacao.page} de{' '}
                            {biData.qualidade_atendimento.avaliacoes_paginacao.total_pages}
                          </span>
                          <div className="flex items-center gap-2">
                            <button
                              type="button"
                              disabled={qualPage <= 1}
                              onClick={() => setQualPage((p) => Math.max(1, p - 1))}
                              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border border-slate-200 bg-white hover:bg-slate-50 disabled:opacity-50 cursor-pointer"
                            >
                              <ChevronLeft className="w-3.5 h-3.5" />
                              <span>Anterior</span>
                            </button>
                            <button
                              type="button"
                              disabled={qualPage >= biData.qualidade_atendimento.avaliacoes_paginacao.total_pages}
                              onClick={() =>
                                setQualPage((p) =>
                                  Math.min(biData.qualidade_atendimento.avaliacoes_paginacao.total_pages, p + 1)
                                )
                              }
                              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border border-slate-200 bg-white hover:bg-slate-50 disabled:opacity-50 cursor-pointer"
                            >
                              <span>Próxima</span>
                              <ChevronRight className="w-3.5 h-3.5" />
                            </button>
                          </div>
                        </div>
                      )}
                    </>
                  )}
                </div>
              )}
            </div>
          )}
        </>
      )}

      {/* Modal de Drilldown Analítico */}
      <BIDrilldownModal
        tipo={drillTipo}
        areaSigla={areaSigla}
        filters={{
          dataInicio,
          dataFim,
          granularidade: granularidade !== 'auto' ? granularidade : '',
          grupoId,
          subgrupoId,
          centroCustoId,
          fornecedorId,
          statusRequisicao,
          prioridade,
          faixaVencimento,
          classificacaoAvaliacao,
          kioskMode,
        }}
        onClose={() => setDrillTipo(null)}
      />

      {/* Modal de Seleção e Pré-visualização de PDF */}
      {pdfModalOpen && (
        <div className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white border border-slate-200 rounded-2xl w-full max-w-4xl max-h-[92vh] flex flex-col shadow-2xl overflow-hidden">
            <div className="px-5 py-4 border-b border-slate-200 flex items-center justify-between bg-slate-50">
              <div>
                <h3 className="text-base font-bold text-slate-900">Exportar Relatório Executivo em PDF</h3>
                <p className="text-xs text-slate-600 mt-0.5">
                  Selecione as seções desejadas, pré-visualize antes do download ou imprima diretamente.
                </p>
              </div>
              <button
                type="button"
                onClick={() => {
                  setPdfModalOpen(false);
                  if (pdfPreviewUrl) {
                    URL.revokeObjectURL(pdfPreviewUrl);
                    setPdfPreviewUrl(null);
                  }
                }}
                className="p-2 rounded-lg text-slate-500 hover:text-slate-900 hover:bg-slate-200/60 cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="p-5 space-y-4 overflow-y-auto flex-1">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={() => setPdfSelectedTabs(['executiva', 'operacao', 'criticidade', 'fornecedores', 'qualidade'])}
                    className="px-3 py-1.5 rounded-lg border border-slate-200 bg-slate-50 hover:bg-slate-100 text-xs font-semibold text-slate-800 cursor-pointer"
                  >
                    Consolidado (Todas as 5 Abas)
                  </button>
                  <button
                    type="button"
                    onClick={() => setPdfSelectedTabs([activeTab])}
                    className="px-3 py-1.5 rounded-lg border border-blue-200 bg-blue-50 hover:bg-blue-100 text-xs font-semibold text-[#00237D] cursor-pointer"
                  >
                    Somente Aba Atual ({TAB_CONFIG.find((t) => t.id === activeTab)?.shortLabel})
                  </button>
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 gap-2.5">
                {TAB_CONFIG.map((t) => {
                  const checked = pdfSelectedTabs.includes(t.id);
                  return (
                    <label
                      key={t.id}
                      className={`p-3 rounded-xl border text-xs font-semibold flex items-center gap-2 cursor-pointer ${
                        checked ? 'border-[#00237D] bg-blue-50/70 text-[#00237D]' : 'border-slate-200 bg-white text-slate-700'
                      }`}
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={(e) => {
                          if (e.target.checked) {
                            setPdfSelectedTabs((prev) => Array.from(new Set([...prev, t.id])));
                          } else if (pdfSelectedTabs.length > 1) {
                            setPdfSelectedTabs((prev) => prev.filter((x) => x !== t.id));
                          }
                        }}
                        className="rounded border-slate-300 text-[#00237D]"
                      />
                      <CheckCircle2 className={`w-4 h-4 ${checked ? 'text-[#00237D]' : 'text-slate-300'}`} />
                      <span>{t.label}</span>
                    </label>
                  );
                })}
              </div>

              {pdfPreviewUrl && (
                <div className="border border-slate-200 rounded-xl overflow-hidden bg-slate-100">
                  <div className="px-3 py-2 bg-slate-800 text-white text-xs font-semibold flex items-center justify-between">
                    <span>Pré-visualização: {pdfPreviewTitle}</span>
                    <button
                      type="button"
                      onClick={() => {
                        URL.revokeObjectURL(pdfPreviewUrl);
                        setPdfPreviewUrl(null);
                      }}
                      className="text-slate-300 hover:text-white cursor-pointer"
                    >
                      Fechar preview
                    </button>
                  </div>
                  <iframe src={pdfPreviewUrl} title="Pré-visualização do Relatório PDF" className="w-full h-[380px] border-0" />
                </div>
              )}
            </div>

            <div className="px-5 py-4 border-t border-slate-200 bg-slate-50 flex flex-wrap items-center justify-end gap-2">
              <button
                type="button"
                disabled={isExportingPdf}
                onClick={() => handleRunPDF('preview')}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg border border-slate-300 bg-white hover:bg-slate-100 text-slate-800 text-xs font-semibold cursor-pointer disabled:opacity-50"
              >
                <Eye className="w-4 h-4 text-[#00237D]" />
                <span>{isExportingPdf ? 'Gerando...' : 'Pré-visualizar PDF'}</span>
              </button>
              <button
                type="button"
                disabled={isExportingPdf}
                onClick={() => handleRunPDF('download')}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg border border-blue-200 bg-blue-50 hover:bg-blue-100 text-[#00237D] text-xs font-semibold cursor-pointer disabled:opacity-50"
              >
                <FileDown className="w-4 h-4" />
                <span>Baixar PDF</span>
              </button>
              <button
                type="button"
                disabled={isExportingPdf}
                onClick={() => handleRunPDF('print')}
                className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-[#00237D] hover:bg-[#001a5e] text-white text-xs font-semibold cursor-pointer disabled:opacity-50"
              >
                <Printer className="w-4 h-4" />
                <span>Imprimir PDF</span>
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

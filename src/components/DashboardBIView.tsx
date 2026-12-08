import React, { useState, useEffect, useCallback, useMemo } from 'react';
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
  Star,
  CheckCircle2,
  ThumbsUp,
  MessageSquare,
  Maximize2,
  Minimize2,
  X,
  Info,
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
  DashboardBIData,
} from '../types/index.ts';
import { getAuthHeaders } from '../utils/apiUtils.ts';
import { generateDashboardBIPDF } from '../utils/pdfGenerator.ts';
import { useToast } from '../context/ToastContext.tsx';

interface DashboardBIViewProps {
  currentUser: Usuario | null;
  activeUnidade?: EmpresaUnidade | null;
  centrosCusto: CentroCusto[];
  onVoltar: () => void;
  onNavigate: (tab: string) => void;
}

type PeriodPreset = '30d' | '90d' | '6m' | '12m' | 'custom';
type BITab = 'executiva' | 'operacao' | 'criticidade' | 'fornecedores' | 'qualidade';

function getIsoDateDaysAgo(days: number): string {
  const d = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
  return d.toISOString().slice(0, 10);
}

function getTodayIso(): string {
  return new Date().toISOString().slice(0, 10);
}

const formatBRL = (value: number) =>
  Number(value || 0).toLocaleString('pt-BR', {
    style: 'currency',
    currency: 'BRL',
  });

const formatBRLCompact = (value: number) => {
  const num = Number(value || 0);
  if (Math.abs(num) >= 1_000_000) {
    return `R$ ${(num / 1_000_000).toLocaleString('pt-BR', { maximumFractionDigits: 1 })}M`;
  }
  if (Math.abs(num) >= 1_000) {
    return `R$ ${(num / 1_000).toLocaleString('pt-BR', { maximumFractionDigits: 1 })}k`;
  }
  return formatBRL(num);
};

const formatNum = (value: number) =>
  Number(value || 0).toLocaleString('pt-BR', { maximumFractionDigits: 2 });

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

  // Abas e Modos
  const [activeTab, setActiveTab] = useState<BITab>('executiva');
  const [kioskMode, setKioskMode] = useState<boolean>(false);
  const [drillModal, setDrillModal] = useState<{ title: string; content: React.ReactNode } | null>(null);

  // Filtros
  const [preset, setPreset] = useState<PeriodPreset>('90d');
  const [dataInicio, setDataInicio] = useState<string>(() => getIsoDateDaysAgo(90));
  const [dataFim, setDataFim] = useState<string>(() => getTodayIso());
  const [grupoId, setGrupoId] = useState<string>('');
  const [centroCustoId, setCentroCustoId] = useState<string>('');

  // Dados auxiliares e BI
  const [grupos, setGrupos] = useState<GrupoProduto[]>([]);
  const [biData, setBiData] = useState<DashboardBIData | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [isExportingPdf, setIsExportingPdf] = useState<boolean>(false);

  // Controles de visualização
  const [chartMetric, setChartMetric] = useState<'valor' | 'quantidade'>('valor');
  const [rightBreakdownMode, setRightBreakdownMode] = useState<'mix' | 'grupos'>('mix');
  const [abcFiltroClasse, setAbcFiltroClasse] = useState<'TODOS' | 'A' | 'B' | 'C'>('TODOS');
  const [bottomRightTab, setBottomRightTab] = useState<'validade' | 'fornecedores'>('validade');

  // Kiosk Mode Auto-Rotation nas abas a cada 15 segundos
  useEffect(() => {
    if (!kioskMode) return;
    const tabs: BITab[] = ['executiva', 'operacao', 'criticidade', 'fornecedores', 'qualidade'];
    const timer = setInterval(() => {
      setActiveTab((prev) => {
        const idx = tabs.indexOf(prev);
        return tabs[(idx + 1) % tabs.length];
      });
    }, 15000);
    return () => clearInterval(timer);
  }, [kioskMode]);

  // Carrega grupos de produtos para filtro
  useEffect(() => {
    let active = true;
    (async () => {
      try {
        const res = await fetch('/api/grupos-produtos', { headers: getAuthHeaders() });
        if (res.ok && active) {
          const rows = await res.json();
          if (Array.isArray(rows)) setGrupos(rows);
        }
      } catch {
        // Ignora falha não-crítica de filtro auxiliar
      }
    })();
    return () => {
      active = false;
    };
  }, [areaSigla]);

  const handleSelectPreset = (nextPreset: Exclude<PeriodPreset, 'custom'>) => {
    setPreset(nextPreset);
    const daysMap: Record<Exclude<PeriodPreset, 'custom'>, number> = {
      '30d': 30,
      '90d': 90,
      '6m': 180,
      '12m': 365,
    };
    setDataInicio(getIsoDateDaysAgo(daysMap[nextPreset]));
    setDataFim(getTodayIso());
  };

  const fetchDashboardBI = useCallback(async () => {
    setLoading(true);
    setErrorMsg(null);
    try {
      const qs = new URLSearchParams();
      if (dataInicio) qs.set('data_inicio', dataInicio);
      if (dataFim) qs.set('data_fim', dataFim);
      if (grupoId) qs.set('grupo_id', grupoId);
      if (centroCustoId) qs.set('centro_custo_id', centroCustoId);

      const res = await fetch(`/api/dashboard/bi?${qs.toString()}`, {
        headers: getAuthHeaders(),
      });
      const json = await res.json().catch(() => null);
      if (!res.ok) {
        throw new Error(json?.error || 'Não foi possível carregar os indicadores de BI.');
      }
      setBiData(json as DashboardBIData);
    } catch (err: any) {
      setErrorMsg(err?.message || 'Erro de comunicação ao buscar dados do Dashboard BI.');
    } finally {
      setLoading(false);
    }
  }, [dataInicio, dataFim, grupoId, centroCustoId, areaSigla]);

  useEffect(() => {
    fetchDashboardBI();
  }, [fetchDashboardBI]);

  const activeCentrosCusto = useMemo(
    () => centrosCusto.filter((cc) => cc.ativo === 1),
    [centrosCusto]
  );

  const filtroDescricao = useMemo(() => {
    const parts: string[] = [];
    if (grupoId) {
      const g = grupos.find((item) => String(item.id) === grupoId);
      if (g) parts.push(`Grupo: ${g.nome}`);
    }
    if (centroCustoId) {
      const cc = centrosCusto.find((item) => String(item.id) === centroCustoId);
      if (cc) parts.push(`Setor: ${cc.nome}`);
    }
    return parts.join(' · ');
  }, [grupoId, centroCustoId, grupos, centrosCusto]);

  const abcItensFiltrados = useMemo(() => {
    const list = biData?.curva_abc.itens || [];
    if (abcFiltroClasse === 'TODOS') return list;
    return list.filter((i) => i.classe === abcFiltroClasse);
  }, [biData, abcFiltroClasse]);

  const handleExportExcel = () => {
    if (!biData) return;
    try {
      const wb = XLSX.utils.book_new();

      const kpiSheet = XLSX.utils.json_to_sheet([
        { Indicador: 'Valor em Estoque Atual (R$)', Valor: biData.kpis.valor_estoque_atual },
        { Indicador: 'Produtos Ativos (SKUs)', Valor: biData.kpis.total_produtos_ativos },
        { Indicador: 'Itens Abaixo do Mínimo', Valor: biData.kpis.itens_estoque_baixo },
        { Indicador: 'Itens Zerados', Valor: biData.kpis.itens_zerados },
        { Indicador: 'Entradas no Período (R$)', Valor: biData.kpis.valor_entradas_periodo },
        { Indicador: 'Saídas no Período (R$)', Valor: biData.kpis.valor_saidas_periodo },
        { Indicador: 'Taxa de Atendimento de Requisições (%)', Valor: biData.kpis.taxa_atendimento_pct },
        { Indicador: 'Tempo Médio de Atendimento (h)', Valor: biData.kpis.tempo_medio_atendimento_horas },
        { Indicador: 'Valor em Risco de Validade até 60 dias (R$)', Valor: biData.kpis.valor_em_risco_60d },
        { Indicador: 'Qualidade do Atendimento — Média Geral', Valor: biData.qualidade_atendimento.media_geral },
        { Indicador: 'Total de Avaliações Respondidas', Valor: biData.qualidade_atendimento.total_avaliacoes },
      ]);
      XLSX.utils.book_append_sheet(wb, kpiSheet, 'KPIs Executivos');

      if (biData.evolucao_mensal.length > 0) {
        const evolSheet = XLSX.utils.json_to_sheet(
          biData.evolucao_mensal.map((m) => ({
            Mês: m.mes_label,
            'Entradas (Qtd)': m.entradas_qtd,
            'Entradas (R$)': m.entradas_valor,
            'Saídas Requisições (Qtd)': m.saidas_req_qtd,
            'Saídas Manuais (Qtd)': m.saidas_manuais_qtd,
            'Saídas Totais (Qtd)': m.saidas_qtd,
            'Saídas Totais (R$)': m.saidas_valor,
            'Saldo Líquido (R$)': m.saldo_liquido_valor,
          }))
        );
        XLSX.utils.book_append_sheet(wb, evolSheet, 'Evolucao Mensal');
      }

      if (biData.consumo_centros_custo.length > 0) {
        const ccSheet = XLSX.utils.json_to_sheet(
          biData.consumo_centros_custo.map((cc) => ({
            Código: cc.codigo,
            'Centro de Custo': cc.nome,
            Departamento: cc.departamento,
            Movimentações: cc.movimentacoes,
            'Quantidade Consumida': cc.quantidade,
            'Valor Consumido (R$)': cc.valor,
            'Participação (%)': cc.percentual,
          }))
        );
        XLSX.utils.book_append_sheet(wb, ccSheet, 'Consumo Setores');
      }

      if (biData.curva_abc.itens.length > 0) {
        const abcSheet = XLSX.utils.json_to_sheet(
          biData.curva_abc.itens.map((item) => ({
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
        );
        XLSX.utils.book_append_sheet(wb, abcSheet, 'Curva ABC');
      }

      if (biData.produtos_criticos.length > 0) {
        const critSheet = XLSX.utils.json_to_sheet(
          biData.produtos_criticos.map((p) => ({
            Código: p.codigo,
            Produto: p.nome,
            Unidade: p.unidade_medida,
            'Saldo Atual': p.quantidade_atual,
            'Estoque Mínimo': p.estoque_minimo,
            Déficit: p.deficit,
            Localização: p.localizacao || '',
          }))
        );
        XLSX.utils.book_append_sheet(wb, critSheet, 'Estoque Critico');
      }

      if (biData.lotes_risco_validade.length > 0) {
        const valSheet = XLSX.utils.json_to_sheet(
          biData.lotes_risco_validade.map((l) => ({
            Código: l.produto_codigo,
            Produto: l.produto_nome,
            Lote: l.numero_lote,
            Validade: formatDateBR(l.data_validade),
            'Dias para Vencer': l.dias_para_vencer,
            Status: l.status_validade,
            Saldo: l.quantidade_atual,
            'Valor em Risco (R$)': l.valor_em_risco,
          }))
        );
        XLSX.utils.book_append_sheet(wb, valSheet, 'Validades FEFO');
      }

      if (biData.qualidade_atendimento.avaliacoes.length > 0) {
        const qualSheet = XLSX.utils.json_to_sheet(
          biData.qualidade_atendimento.avaliacoes.map((av) => ({
            Requisição: av.numero_requisicao,
            Setor: av.centro_custo_nome,
            Solicitante: av.solicitante_nome,
            Data: formatDateBR(av.data_atendimento),
            Agilidade: av.avaliacao_agilidade,
            Qualidade: av.avaliacao_qualidade,
            Entrega: av.avaliacao_entrega,
            Média: av.avaliacao_media,
            Sugestão: av.avaliacao_sugestao || '',
          }))
        );
        XLSX.utils.book_append_sheet(wb, qualSheet, 'Qualidade Atendimento');
      }

      XLSX.writeFile(wb, `dashboard_bi_${areaSigla.toLowerCase()}_${dataInicio}_${dataFim}.xlsx`);
      toast.success('Excel Exportado', 'Planilha analítica de BI gerada com sucesso.');
    } catch {
      toast.error('Erro ao Exportar', 'Não foi possível gerar o arquivo Excel.');
    }
  };

  const handleGeneratePDF = async (mode: 'download' | 'print') => {
    if (!biData) return;
    setIsExportingPdf(true);
    try {
      await generateDashboardBIPDF({
        data: biData,
        areaSigla,
        filtroDescricao,
        currentUser,
        activeUnidade,
        mode,
      });
      toast.success(
        mode === 'download' ? 'PDF Gerado' : 'Impressão Preparada',
        mode === 'download'
          ? 'Relatório executivo do Dashboard BI baixado.'
          : 'Documento PDF enviado para a fila de impressão.'
      );
    } catch {
      toast.error('Erro ao Gerar PDF', 'Falha ao montar o relatório executivo em PDF.');
    } finally {
      setIsExportingPdf(false);
    }
  };

  const mixColors: Record<string, string> = {
    'Atendimento de Requisição': '#00237D',
    'Consumo Direto': '#0d9488',
    'Avaria / Perda': '#C2363A',
    'Descarte / Vencimento': '#d97706',
    'Empréstimo / Doação': '#4f46e5',
    'Outras Saídas': '#64748b',
  };

  const grupoColors = ['#00237D', '#0d9488', '#2563eb', '#4f46e5', '#0284c7', '#475569'];

  return (
    <div className={`space-y-5 pb-6 ${kioskMode ? 'fixed inset-0 z-50 bg-slate-950 text-slate-100 p-6 overflow-y-auto' : ''}`}>
      {/* Cabeçalho e Ações Principais */}
      <div className={`border rounded-xl p-5 flex flex-col lg:flex-row lg:items-center lg:justify-between gap-4 ${kioskMode ? 'bg-slate-900 border-slate-800' : 'bg-white border-slate-200'}`}>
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
            <div className="w-9 h-9 rounded-lg bg-[#00237D] text-white flex items-center justify-center shrink-0">
              <BarChart3 className="w-5 h-5" />
            </div>
            <div className="min-w-0">
              <h2 className={`text-lg font-bold tracking-tight truncate ${kioskMode ? 'text-white' : 'text-slate-900'}`}>
                Dashboard BI — Central de Inteligência Gerencial ({areaSigla})
              </h2>
              <p className={`text-xs mt-0.5 truncate ${kioskMode ? 'text-slate-400' : 'text-slate-500'}`}>
                Área Operacional: <span className="font-semibold">{areaSigla}</span>
                <span aria-hidden="true" className="mx-1.5 opacity-60">·</span>
                <span>{activeUnidade ? `${activeUnidade.codigo} — ${activeUnidade.nome}` : 'Unidade Principal'}</span>
                <span aria-hidden="true" className="mx-1.5 opacity-60">·</span>
                <span className="font-mono tabular-nums">
                  {formatDateBR(dataInicio)} a {formatDateBR(dataFim)}
                </span>
                {kioskMode && <span className="ml-3 px-2 py-0.5 rounded bg-emerald-500/20 text-emerald-400 font-bold text-[10px] animate-pulse">MODO GESTÃO À VISTA (TV)</span>}
              </p>
            </div>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={() => setKioskMode(!kioskMode)}
            className={`inline-flex items-center gap-1.5 px-3 py-2 rounded-lg border text-xs font-semibold transition-colors cursor-pointer whitespace-nowrap shrink-0 ${
              kioskMode
                ? 'border-slate-700 bg-slate-800 text-slate-200 hover:bg-slate-700'
                : 'border-blue-200 bg-blue-50 text-blue-900 hover:bg-blue-100'
            }`}
          >
            {kioskMode ? <Minimize2 className="w-3.5 h-3.5" /> : <Monitor className="w-3.5 h-3.5" />}
            <span>{kioskMode ? 'Sair do Modo TV' : 'Gestão à Vista (Modo TV)'}</span>
          </button>

          <button
            type="button"
            onClick={fetchDashboardBI}
            disabled={loading}
            className={`inline-flex items-center gap-1.5 px-3 py-2 rounded-lg border text-xs font-semibold transition-colors cursor-pointer whitespace-nowrap shrink-0 disabled:opacity-50 ${
              kioskMode ? 'border-slate-700 bg-slate-800 text-slate-200 hover:bg-slate-700' : 'border-slate-200 bg-white hover:bg-slate-50 text-slate-700'
            }`}
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            <span>Atualizar</span>
          </button>

          <button
            type="button"
            onClick={handleExportExcel}
            disabled={!biData || loading}
            className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg border border-emerald-200 bg-emerald-50 hover:bg-emerald-100 text-emerald-800 text-xs font-semibold transition-colors cursor-pointer whitespace-nowrap shrink-0 disabled:opacity-50"
          >
            <FileSpreadsheet className="w-3.5 h-3.5" />
            <span>Excel (.xlsx)</span>
          </button>

          <button
            type="button"
            onClick={() => handleGeneratePDF('download')}
            disabled={!biData || loading || isExportingPdf}
            className={`inline-flex items-center gap-1.5 px-3 py-2 rounded-lg border text-xs font-semibold transition-colors cursor-pointer whitespace-nowrap shrink-0 disabled:opacity-50 ${
              kioskMode ? 'border-slate-700 bg-slate-800 text-slate-200 hover:bg-slate-700' : 'border-slate-200 bg-white hover:bg-slate-50 text-slate-800'
            }`}
          >
            <FileDown className="w-3.5 h-3.5 text-[#00237D]" />
            <span>Baixar PDF</span>
          </button>

          <button
            type="button"
            onClick={() => handleGeneratePDF('print')}
            disabled={!biData || loading || isExportingPdf}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-[#00237D] hover:bg-[#001a5e] text-white text-xs font-semibold transition-colors cursor-pointer whitespace-nowrap shrink-0 disabled:opacity-50"
          >
            <Printer className="w-3.5 h-3.5" />
            <span>Imprimir PDF</span>
          </button>
        </div>
      </div>

      {/* Barra de Filtros */}
      <div className={`border rounded-xl p-4 ${kioskMode ? 'bg-slate-900 border-slate-800' : 'bg-white border-slate-200'}`}>
        <div className="flex flex-col xl:flex-row xl:items-center justify-between gap-3">
          {/* Presets de Período */}
          <div className="flex flex-wrap items-center gap-2">
            <div className={`flex items-center gap-1.5 text-xs font-semibold mr-1 ${kioskMode ? 'text-slate-300' : 'text-slate-600'}`}>
              <Calendar className="w-3.5 h-3.5 text-slate-400" />
              <span>Período:</span>
            </div>
            {(
              [
                { id: '30d', label: '30 dias' },
                { id: '90d', label: '90 dias' },
                { id: '6m', label: '6 meses' },
                { id: '12m', label: '12 meses' },
              ] as const
            ).map((opt) => (
              <button
                key={opt.id}
                type="button"
                onClick={() => handleSelectPreset(opt.id)}
                className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition-colors cursor-pointer whitespace-nowrap shrink-0 ${
                  preset === opt.id
                    ? 'bg-[#00237D] text-white'
                    : kioskMode ? 'bg-slate-800 text-slate-300 hover:bg-slate-700' : 'bg-slate-100 text-slate-700 hover:bg-slate-200'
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
                }}
                aria-label="Data inicial"
                className={`px-2.5 py-1.5 rounded-lg border text-xs font-mono focus:outline-none focus:border-[#00237D] ${
                  kioskMode ? 'bg-slate-800 border-slate-700 text-slate-200' : 'bg-white border-slate-200 text-slate-700'
                }`}
              />
              <span className={`text-xs ${kioskMode ? 'text-slate-400' : 'text-slate-400'}`}>até</span>
              <input
                type="date"
                value={dataFim}
                onChange={(e) => {
                  setPreset('custom');
                  setDataFim(e.target.value);
                }}
                aria-label="Data final"
                className={`px-2.5 py-1.5 rounded-lg border text-xs font-mono focus:outline-none focus:border-[#00237D] ${
                  kioskMode ? 'bg-slate-800 border-slate-700 text-slate-200' : 'bg-white border-slate-200 text-slate-700'
                }`}
              />
            </div>
          </div>

          {/* Filtros Dimensionais */}
          <div className="flex flex-wrap items-center gap-2.5">
            <div className={`flex items-center gap-1.5 text-xs font-semibold ${kioskMode ? 'text-slate-300' : 'text-slate-600'}`}>
              <Filter className="w-3.5 h-3.5 text-slate-400" />
              <span>Segmentação:</span>
            </div>

            <select
              value={grupoId}
              onChange={(e) => setGrupoId(e.target.value)}
              aria-label="Filtrar por grupo de produtos"
              className={`px-3 py-1.5 rounded-lg border text-xs focus:outline-none focus:border-[#00237D] min-w-[170px] ${
                kioskMode ? 'bg-slate-800 border-slate-700 text-slate-200' : 'bg-white border-slate-200 text-slate-700'
              }`}
            >
              <option value="">Todos os Grupos</option>
              {grupos.map((g) => (
                <option key={g.id} value={String(g.id)}>
                  {g.nome}
                </option>
              ))}
            </select>

            <select
              value={centroCustoId}
              onChange={(e) => setCentroCustoId(e.target.value)}
              aria-label="Filtrar por centro de custo"
              className={`px-3 py-1.5 rounded-lg border text-xs focus:outline-none focus:border-[#00237D] min-w-[190px] ${
                kioskMode ? 'bg-slate-800 border-slate-700 text-slate-200' : 'bg-white border-slate-200 text-slate-700'
              }`}
            >
              <option value="">Todos os Centros de Custo</option>
              {activeCentrosCusto.map((cc) => (
                <option key={cc.id} value={String(cc.id)}>
                  {cc.codigo ? `${cc.codigo} — ` : ''}{cc.nome}
                </option>
              ))}
            </select>

            {(grupoId || centroCustoId) && (
              <button
                type="button"
                onClick={() => {
                  setGrupoId('');
                  setCentroCustoId('');
                }}
                className={`px-2.5 py-1.5 rounded-lg text-xs font-medium transition-colors cursor-pointer whitespace-nowrap shrink-0 ${
                  kioskMode ? 'text-slate-300 hover:bg-slate-800' : 'text-slate-600 hover:text-slate-900 hover:bg-slate-100'
                }`}
              >
                Limpar filtros
              </button>
            )}
          </div>
        </div>
      </div>

      {/* Navegação por 5 Abas Operacionais */}
      <div className={`flex items-center gap-1 border-b overflow-x-auto pb-1 ${kioskMode ? 'border-slate-800' : 'border-slate-200'}`}>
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
                  ? kioskMode ? 'bg-slate-900 border-blue-500 text-blue-400' : 'bg-white border-[#00237D] text-[#00237D]'
                  : kioskMode ? 'border-transparent text-slate-400 hover:text-slate-200 hover:bg-slate-900/50' : 'border-transparent text-slate-600 hover:text-slate-900 hover:bg-slate-50'
              }`}
            >
              <Icon className="w-4 h-4" />
              <span>{tab.label}</span>
            </button>
          );
        })}
      </div>

      {/* Estado de Erro */}
      {errorMsg && !loading && (
        <div className={`border rounded-xl p-6 flex flex-col sm:flex-row sm:items-center justify-between gap-4 ${kioskMode ? 'bg-slate-900 border-rose-900' : 'bg-white border-rose-200'}`}>
          <div className="flex items-start gap-3">
            <AlertTriangle className="w-5 h-5 text-rose-600 shrink-0 mt-0.5" />
            <div>
              <h3 className={`text-sm font-bold ${kioskMode ? 'text-white' : 'text-slate-900'}`}>Falha ao carregar dados do Dashboard BI</h3>
              <p className={`text-xs mt-1 ${kioskMode ? 'text-slate-300' : 'text-slate-600'}`}>{errorMsg}</p>
            </div>
          </div>
          <button
            type="button"
            onClick={fetchDashboardBI}
            className="px-4 py-2 rounded-lg bg-[#00237D] hover:bg-[#001a5e] text-white text-xs font-semibold transition-colors cursor-pointer whitespace-nowrap shrink-0"
          >
            Tentar Novamente
          </button>
        </div>
      )}

      {/* Estado de Carregamento */}
      {loading && (
        <div className="space-y-5 animate-pulse">
          <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4">
            {[1, 2, 3, 4].map((i) => (
              <div key={i} className={`border rounded-xl p-5 h-32 ${kioskMode ? 'bg-slate-900 border-slate-800' : 'bg-white border-slate-200'}`}>
                <div className={`h-3 w-28 rounded mb-3 ${kioskMode ? 'bg-slate-800' : 'bg-slate-200'}`} />
                <div className={`h-7 w-40 rounded mb-3 ${kioskMode ? 'bg-slate-800' : 'bg-slate-200'}`} />
                <div className={`h-3 w-48 rounded ${kioskMode ? 'bg-slate-800' : 'bg-slate-100'}`} />
              </div>
            ))}
          </div>
          <div className={`border rounded-xl p-6 h-80 ${kioskMode ? 'bg-slate-900 border-slate-800' : 'bg-white border-slate-200'}`}>
            <div className={`h-4 w-56 rounded mb-6 ${kioskMode ? 'bg-slate-800' : 'bg-slate-200'}`} />
            <div className={`h-52 rounded ${kioskMode ? 'bg-slate-800/50' : 'bg-slate-100'}`} />
          </div>
        </div>
      )}

      {/* Conteúdo BI Populado por Aba */}
      {!loading && !errorMsg && biData && (
        <>
          {/* TAB 1: VISÃO EXECUTIVA */}
          {activeTab === 'executiva' && (
            <div className="space-y-5">
              {/* 4 KPIs Executivos */}
              <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4">
                <div className={`border rounded-xl p-5 flex flex-col justify-between ${kioskMode ? 'bg-slate-900 border-slate-800 text-slate-100' : 'bg-white border-slate-200 text-slate-900'}`}>
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[11px] font-bold uppercase tracking-wider text-slate-400">
                      Valorização em Estoque
                    </span>
                    <Package className="w-4 h-4 text-[#00237D]" />
                  </div>
                  <div className="mt-2.5 text-2xl font-bold font-mono tabular-nums">
                    {formatBRL(biData.kpis.valor_estoque_atual)}
                  </div>
                  <div className="mt-2.5 text-xs text-slate-400 font-mono tabular-nums">
                    <span>{formatNum(biData.kpis.total_produtos_ativos)} SKUs ativos</span>
                    <span aria-hidden="true" className="mx-1.5 opacity-60">·</span>
                    <span className={biData.kpis.itens_estoque_baixo > 0 ? 'text-rose-500 font-semibold' : ''}>
                      {biData.kpis.itens_estoque_baixo} crítico(s)
                    </span>
                    <span aria-hidden="true" className="mx-1.5 opacity-60">·</span>
                    <span>{biData.kpis.itens_zerados} zerado(s)</span>
                  </div>
                </div>

                <div className={`border rounded-xl p-5 flex flex-col justify-between ${kioskMode ? 'bg-slate-900 border-slate-800 text-slate-100' : 'bg-white border-slate-200 text-slate-900'}`}>
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[11px] font-bold uppercase tracking-wider text-slate-400">
                      Saídas no Período
                    </span>
                    <TrendingUp className="w-4 h-4 text-teal-500" />
                  </div>
                  <div className="mt-2.5 text-2xl font-bold font-mono tabular-nums">
                    {formatBRL(biData.kpis.valor_saidas_periodo)}
                  </div>
                  <div className="mt-2.5 text-xs text-slate-400 font-mono tabular-nums">
                    <span>{formatNum(biData.kpis.qtd_saidas_periodo)} un</span>
                    <span aria-hidden="true" className="mx-1.5 opacity-60">·</span>
                    <span>Req: {formatNum(biData.kpis.qtd_saidas_requisicoes)}</span>
                    <span aria-hidden="true" className="mx-1.5 opacity-60">·</span>
                    <span>Man: {formatNum(biData.kpis.qtd_saidas_manuais)}</span>
                  </div>
                </div>

                <div className={`border rounded-xl p-5 flex flex-col justify-between ${kioskMode ? 'bg-slate-900 border-slate-800 text-slate-100' : 'bg-white border-slate-200 text-slate-900'}`}>
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[11px] font-bold uppercase tracking-wider text-slate-400">
                      Atendimento de Requisições
                    </span>
                    <Clock className="w-4 h-4 text-blue-500" />
                  </div>
                  <div className="mt-2.5 text-2xl font-bold font-mono tabular-nums">
                    {formatNum(biData.kpis.taxa_atendimento_pct)}%
                  </div>
                  <div className="mt-2.5 text-xs text-slate-400 font-mono tabular-nums">
                    <span>
                      {biData.kpis.requisicoes_atendidas}/{biData.kpis.requisicoes_total} atendidas
                    </span>
                    <span aria-hidden="true" className="mx-1.5 opacity-60">·</span>
                    <span>Média: {formatNum(biData.kpis.tempo_medio_atendimento_horas)}h</span>
                    <span aria-hidden="true" className="mx-1.5 opacity-60">·</span>
                    <span>{biData.kpis.requisicoes_pendentes} pend.</span>
                  </div>
                </div>

                <div className={`border rounded-xl p-5 flex flex-col justify-between ${kioskMode ? 'bg-slate-900 border-slate-800 text-slate-100' : 'bg-white border-slate-200 text-slate-900'}`}>
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[11px] font-bold uppercase tracking-wider text-slate-400">
                      Risco Validade FEFO (60d)
                    </span>
                    <ShieldAlert className="w-4 h-4 text-amber-500" />
                  </div>
                  <div className="mt-2.5 text-2xl font-bold font-mono tabular-nums">
                    {formatBRL(biData.kpis.valor_em_risco_60d)}
                  </div>
                  <div className="mt-2.5 text-xs text-slate-400 font-mono tabular-nums">
                    <span className={biData.kpis.lotes_vencidos > 0 ? 'text-rose-500 font-semibold' : ''}>
                      {biData.kpis.lotes_vencidos} vencido(s)
                    </span>
                    <span aria-hidden="true" className="mx-1.5 opacity-60">·</span>
                    <span>{biData.kpis.lotes_critico_30d} em 30d</span>
                    <span aria-hidden="true" className="mx-1.5 opacity-60">·</span>
                    <span>{biData.kpis.lotes_alerta_60d} em 60d</span>
                  </div>
                </div>
              </div>

              {/* Gráficos Resumo Executivo */}
              <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
                <div className={`lg:col-span-8 border rounded-xl p-5 ${kioskMode ? 'bg-slate-900 border-slate-800' : 'bg-white border-slate-200'}`}>
                  <h3 className={`text-sm font-bold mb-1 ${kioskMode ? 'text-white' : 'text-slate-900'}`}>
                    Panorama Executivo: Entradas e Saídas Consolidadas
                  </h3>
                  <p className={`text-xs mb-4 ${kioskMode ? 'text-slate-400' : 'text-slate-500'}`}>
                    Visão global de movimentação no período selecionado
                  </p>
                  <div className="h-72 w-full">
                    <ResponsiveContainer width="100%" height="100%">
                      <ComposedChart data={biData.evolucao_mensal} margin={{ top: 8, right: 12, left: 4, bottom: 4 }}>
                        <CartesianGrid strokeDasharray="3 3" stroke={kioskMode ? '#334155' : '#e2e8f0'} vertical={false} />
                        <XAxis dataKey="mes_label" tick={{ fontSize: 11, fill: '#94a3b8' }} axisLine={{ stroke: '#475569' }} tickLine={false} />
                        <YAxis tick={{ fontSize: 11, fill: '#94a3b8' }} axisLine={false} tickLine={false} width={70} tickFormatter={(val) => formatBRLCompact(Number(val))} />
                        <Tooltip contentStyle={{ backgroundColor: kioskMode ? '#0f172a' : '#ffffff', borderColor: kioskMode ? '#334155' : '#cbd5e1', borderRadius: '10px', fontSize: '12px', color: kioskMode ? '#f8fafc' : '#0f172a' }} formatter={(val: any) => [formatBRL(Number(val || 0)), '']} />
                        <Bar dataKey="entradas_valor" name="Entradas (R$)" fill="#3b82f6" radius={[4, 4, 0, 0]} maxBarSize={28} />
                        <Bar dataKey="saidas_valor" name="Saídas (R$)" fill="#0d9488" radius={[4, 4, 0, 0]} maxBarSize={28} />
                      </ComposedChart>
                    </ResponsiveContainer>
                  </div>
                </div>

                <div className={`lg:col-span-4 border rounded-xl p-5 flex flex-col justify-between ${kioskMode ? 'bg-slate-900 border-slate-800' : 'bg-white border-slate-200'}`}>
                  <div>
                    <h3 className={`text-sm font-bold mb-1 ${kioskMode ? 'text-white' : 'text-slate-900'}`}>
                      Indicadores de Desempenho
                    </h3>
                    <p className={`text-xs mb-4 ${kioskMode ? 'text-slate-400' : 'text-slate-500'}`}>
                      Métricas-chave da operação
                    </p>
                  </div>
                  <div className="space-y-4">
                    <div className="flex items-center justify-between p-3 rounded-lg bg-slate-800/50 border border-slate-700/50">
                      <span className="text-xs text-slate-300 font-medium">Requisições Atendidas</span>
                      <span className="text-sm font-bold font-mono text-emerald-400">{biData.kpis.requisicoes_atendidas} / {biData.kpis.requisicoes_total}</span>
                    </div>
                    <div className="flex items-center justify-between p-3 rounded-lg bg-slate-800/50 border border-slate-700/50">
                      <span className="text-xs text-slate-300 font-medium">Tempo Médio Atendimento</span>
                      <span className="text-sm font-bold font-mono text-blue-400">{formatNum(biData.kpis.tempo_medio_atendimento_horas)}h</span>
                    </div>
                    <div className="flex items-center justify-between p-3 rounded-lg bg-slate-800/50 border border-slate-700/50">
                      <span className="text-xs text-slate-300 font-medium">Qualidade Média Avaliada</span>
                      <span className="text-sm font-bold font-mono text-amber-400">{formatNum(biData.qualidade_atendimento.media_geral)} / 5.0</span>
                    </div>
                    <div className="flex items-center justify-between p-3 rounded-lg bg-slate-800/50 border border-slate-700/50">
                      <span className="text-xs text-slate-300 font-medium">Avaliações Pendentes</span>
                      <span className="text-sm font-bold font-mono text-purple-400">{biData.qualidade_atendimento.total_pendentes}</span>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          )}

          {/* TAB 2: ANÁLISE DE OPERAÇÃO */}
          {activeTab === 'operacao' && (
            <div className="space-y-5">
              <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
                <div className={`lg:col-span-8 border rounded-xl p-5 ${kioskMode ? 'bg-slate-900 border-slate-800' : 'bg-white border-slate-200'}`}>
                  <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 mb-4">
                    <div>
                      <h3 className={`text-sm font-bold ${kioskMode ? 'text-white' : 'text-slate-900'}`}>
                        Evolução Mensal: Entradas vs. Saídas
                      </h3>
                      <p className={`text-xs mt-0.5 font-mono tabular-nums ${kioskMode ? 'text-slate-400' : 'text-slate-500'}`}>
                        Entradas: {formatBRL(biData.kpis.valor_entradas_periodo)} • Saídas: {formatBRL(biData.kpis.valor_saidas_periodo)}
                      </p>
                    </div>

                    <div className="inline-flex rounded-lg bg-slate-800 p-0.5 self-start sm:self-auto shrink-0 border border-slate-700">
                      <button
                        type="button"
                        onClick={() => setChartMetric('valor')}
                        className={`px-3 py-1 rounded-md text-xs font-semibold transition-colors cursor-pointer ${
                          chartMetric === 'valor' ? 'bg-[#00237D] text-white' : 'text-slate-300 hover:text-white'
                        }`}
                      >
                        Valor (R$)
                      </button>
                      <button
                        type="button"
                        onClick={() => setChartMetric('quantidade')}
                        className={`px-3 py-1 rounded-md text-xs font-semibold transition-colors cursor-pointer ${
                          chartMetric === 'quantidade' ? 'bg-[#00237D] text-white' : 'text-slate-300 hover:text-white'
                        }`}
                      >
                        Quantidade
                      </button>
                    </div>
                  </div>

                  <div className="h-72 w-full">
                    <ResponsiveContainer width="100%" height="100%">
                      <ComposedChart data={biData.evolucao_mensal} margin={{ top: 8, right: 12, left: 4, bottom: 4 }}>
                        <CartesianGrid strokeDasharray="3 3" stroke={kioskMode ? '#334155' : '#e2e8f0'} vertical={false} />
                        <XAxis dataKey="mes_label" tick={{ fontSize: 11, fill: '#94a3b8' }} axisLine={{ stroke: '#475569' }} tickLine={false} />
                        <YAxis tick={{ fontSize: 11, fill: '#94a3b8' }} axisLine={false} tickLine={false} width={70} tickFormatter={(val) => chartMetric === 'valor' ? formatBRLCompact(Number(val)) : formatNum(Number(val))} />
                        <Tooltip contentStyle={{ backgroundColor: kioskMode ? '#0f172a' : '#ffffff', borderColor: kioskMode ? '#334155' : '#cbd5e1', borderRadius: '10px', fontSize: '12px' }} formatter={(val: any) => [chartMetric === 'valor' ? formatBRL(Number(val || 0)) : `${formatNum(Number(val || 0))} un`, '']} />
                        <Bar dataKey={chartMetric === 'valor' ? 'entradas_valor' : 'entradas_qtd'} name="Entradas" fill="#3b82f6" radius={[4, 4, 0, 0]} maxBarSize={28} />
                        <Bar dataKey={chartMetric === 'valor' ? 'saidas_valor' : 'saidas_qtd'} name="Saídas" fill="#0d9488" radius={[4, 4, 0, 0]} maxBarSize={28} />
                        {chartMetric === 'valor' && <Line type="monotone" dataKey="saldo_liquido_valor" name="Saldo Líquido" stroke="#C2363A" strokeWidth={2} />}
                      </ComposedChart>
                    </ResponsiveContainer>
                  </div>
                </div>

                <div className={`lg:col-span-4 border rounded-xl p-5 flex flex-col ${kioskMode ? 'bg-slate-900 border-slate-800' : 'bg-white border-slate-200'}`}>
                  <div className="flex items-center justify-between gap-2 mb-4">
                    <h3 className={`text-sm font-bold ${kioskMode ? 'text-white' : 'text-slate-900'}`}>
                      {rightBreakdownMode === 'mix' ? 'Origem das Saídas' : 'Estoque por Grupo'}
                    </h3>
                    <div className="inline-flex rounded-lg bg-slate-800 p-0.5 shrink-0 border border-slate-700">
                      <button
                        type="button"
                        onClick={() => setRightBreakdownMode('mix')}
                        className={`px-2.5 py-1 rounded-md text-[11px] font-semibold transition-colors cursor-pointer ${
                          rightBreakdownMode === 'mix' ? 'bg-[#00237D] text-white' : 'text-slate-300'
                        }`}
                      >
                        Saídas
                      </button>
                      <button
                        type="button"
                        onClick={() => setRightBreakdownMode('grupos')}
                        className={`px-2.5 py-1 rounded-md text-[11px] font-semibold transition-colors cursor-pointer ${
                          rightBreakdownMode === 'grupos' ? 'bg-[#00237D] text-white' : 'text-slate-300'
                        }`}
                      >
                        Grupos
                      </button>
                    </div>
                  </div>

                  {rightBreakdownMode === 'mix' ? (
                    <div className="space-y-3.5 flex-1">
                      {biData.mix_saidas.map((item) => (
                        <div key={item.origem}>
                          <div className="flex items-center justify-between text-xs mb-1 gap-2">
                            <span className={`font-semibold ${kioskMode ? 'text-slate-200' : 'text-slate-800'}`}>{item.origem}</span>
                            <span className="font-mono tabular-nums text-slate-400">{formatNum(item.percentual)}%</span>
                          </div>
                          <div className="w-full h-2 bg-slate-800 rounded-full overflow-hidden">
                            <div className="h-full rounded-full bg-teal-500" style={{ width: `${Math.min(100, Math.max(2, item.percentual))}%` }} />
                          </div>
                          <div className="flex items-center justify-between text-[11px] text-slate-400 mt-1 font-mono tabular-nums">
                            <span>{formatNum(item.quantidade)} un</span>
                            <span>{formatBRL(item.valor)}</span>
                          </div>
                        </div>
                      ))}
                    </div>
                  ) : (
                    <div className="space-y-3 flex-1 overflow-y-auto max-h-72 pr-1">
                      {biData.estoque_por_grupo.map((g, idx) => (
                        <div key={`${g.grupo_nome}-${idx}`}>
                          <div className="flex items-center justify-between text-xs mb-1 gap-2">
                            <span className={`font-semibold ${kioskMode ? 'text-slate-200' : 'text-slate-800'}`}>{g.grupo_nome}</span>
                            <span className="font-mono tabular-nums text-slate-400">{formatBRL(g.valor_estoque)}</span>
                          </div>
                          <div className="w-full h-2 bg-slate-800 rounded-full overflow-hidden">
                            <div className="h-full rounded-full" style={{ width: `${Math.min(100, Math.max(2, g.percentual_valor))}%`, backgroundColor: grupoColors[idx % grupoColors.length] }} />
                          </div>
                          <div className="flex items-center justify-between text-[11px] text-slate-400 mt-1 font-mono tabular-nums">
                            <span>{g.qtd_skus} SKUs · {formatNum(g.quantidade_total)} un</span>
                            <span>{formatNum(g.percentual_valor)}%</span>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>

              {/* Consumo por Centro de Custo + Curva ABC */}
              <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
                <div className={`lg:col-span-6 border rounded-xl p-5 flex flex-col ${kioskMode ? 'bg-slate-900 border-slate-800' : 'bg-white border-slate-200'}`}>
                  <h3 className={`text-sm font-bold flex items-center gap-2 mb-4 ${kioskMode ? 'text-white' : 'text-slate-900'}`}>
                    <Building2 className="w-4 h-4 text-[#00237D]" />
                    <span>Consumo por Centro de Custo</span>
                  </h3>
                  <div className="overflow-x-auto">
                    <table className="w-full text-xs">
                      <thead>
                        <tr className="text-left text-[11px] uppercase tracking-wider text-slate-400 border-b border-slate-800">
                          <th className="py-2 pr-2 font-semibold">Setor</th>
                          <th className="py-2 px-2 font-semibold text-right">Qtd</th>
                          <th className="py-2 px-2 font-semibold text-right">Valor</th>
                          <th className="py-2 pl-2 font-semibold text-right">%</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-800/50">
                        {biData.consumo_centros_custo.map((cc) => (
                          <tr key={cc.id} className="hover:bg-slate-800/30">
                            <td className="py-2 pr-2 font-medium text-slate-200">
                              <span className="font-mono text-slate-400 mr-1.5">{cc.codigo}</span>
                              <span>{cc.nome}</span>
                            </td>
                            <td className="py-2 px-2 text-right font-mono tabular-nums text-slate-300">{formatNum(cc.quantidade)}</td>
                            <td className="py-2 px-2 text-right font-mono tabular-nums font-semibold text-slate-100">{formatBRL(cc.valor)}</td>
                            <td className="py-2 pl-2 text-right font-mono tabular-nums text-slate-400">{formatNum(cc.percentual)}%</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>

                <div className={`lg:col-span-6 border rounded-xl p-5 flex flex-col ${kioskMode ? 'bg-slate-900 border-slate-800' : 'bg-white border-slate-200'}`}>
                  <div className="flex items-center justify-between gap-2 mb-4">
                    <h3 className={`text-sm font-bold flex items-center gap-2 ${kioskMode ? 'text-white' : 'text-slate-900'}`}>
                      <Layers className="w-4 h-4 text-teal-500" />
                      <span>Curva ABC de Consumo (Pareto)</span>
                    </h3>
                    <div className="inline-flex rounded-lg bg-slate-800 p-0.5 border border-slate-700">
                      {(['TODOS', 'A', 'B', 'C'] as const).map((cl) => (
                        <button
                          key={cl}
                          type="button"
                          onClick={() => setAbcFiltroClasse(cl)}
                          className={`px-2.5 py-1 rounded-md text-[11px] font-semibold transition-colors cursor-pointer ${
                            abcFiltroClasse === cl ? 'bg-[#00237D] text-white' : 'text-slate-300'
                          }`}
                        >
                          {cl === 'TODOS' ? 'Todos' : `Classe ${cl}`}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="overflow-x-auto max-h-80 overflow-y-auto">
                    <table className="w-full text-xs">
                      <thead className="sticky top-0 bg-slate-900 border-b border-slate-800">
                        <tr className="text-left text-[11px] uppercase tracking-wider text-slate-400">
                          <th className="py-2 pr-2 font-semibold">Classe</th>
                          <th className="py-2 px-2 font-semibold">Produto</th>
                          <th className="py-2 px-2 font-semibold text-right">Valor</th>
                          <th className="py-2 pl-2 font-semibold text-right">Acum.</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-800/50">
                        {abcItensFiltrados.map((item) => (
                          <tr key={item.produto_id} className="hover:bg-slate-800/30">
                            <td className="py-2 pr-2 font-bold font-mono text-blue-400">{item.classe}</td>
                            <td className="py-2 px-2">
                              <div className="font-medium text-slate-200">{item.nome}</div>
                              <div className="text-[11px] text-slate-400 font-mono">{item.codigo}</div>
                            </td>
                            <td className="py-2 px-2 text-right font-mono tabular-nums font-semibold text-slate-100">{formatBRL(item.valor)}</td>
                            <td className="py-2 pl-2 text-right font-mono tabular-nums text-slate-400">{formatNum(item.acumulado_pct)}%</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              </div>
            </div>
          )}

          {/* TAB 3: VALIDADE E CRITICIDADE */}
          {activeTab === 'criticidade' && (
            <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
              <div className={`lg:col-span-6 border rounded-xl p-5 flex flex-col ${kioskMode ? 'bg-slate-900 border-slate-800' : 'bg-white border-slate-200'}`}>
                <div className="flex items-center justify-between gap-2 mb-4">
                  <div>
                    <h3 className={`text-sm font-bold ${kioskMode ? 'text-white' : 'text-slate-900'}`}>
                      Produtos em Estoque Crítico / Ruptura
                    </h3>
                    <p className={`text-xs mt-0.5 ${kioskMode ? 'text-slate-400' : 'text-slate-500'}`}>
                      Itens com saldo abaixo do mínimo configurado
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => onNavigate('lista-compras')}
                    className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-semibold transition-colors cursor-pointer border border-slate-700"
                  >
                    <span>Lista de Reposição</span>
                    <ArrowUpRight className="w-3.5 h-3.5" />
                  </button>
                </div>

                <div className="overflow-x-auto max-h-96 overflow-y-auto">
                  <table className="w-full text-xs">
                    <thead className="sticky top-0 bg-slate-900 border-b border-slate-800">
                      <tr className="text-left text-[11px] uppercase tracking-wider text-slate-400">
                        <th className="py-2 pr-2 font-semibold">Produto</th>
                        <th className="py-2 px-2 font-semibold text-right">Atual</th>
                        <th className="py-2 px-2 font-semibold text-right">Mínimo</th>
                        <th className="py-2 pl-2 font-semibold text-right">Déficit</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-800/50">
                      {biData.produtos_criticos.map((p) => (
                        <tr key={p.id} className="hover:bg-slate-800/30">
                          <td className="py-2 pr-2">
                            <div className="font-medium text-slate-200">{p.nome}</div>
                            <div className="text-[11px] text-slate-400 font-mono">{p.codigo}</div>
                          </td>
                          <td className="py-2 px-2 text-right font-mono tabular-nums font-semibold text-rose-500">{formatNum(p.quantidade_atual)} {p.unidade_medida}</td>
                          <td className="py-2 px-2 text-right font-mono tabular-nums text-slate-400">{formatNum(p.estoque_minimo)}</td>
                          <td className="py-2 pl-2 text-right font-mono tabular-nums font-bold text-rose-500">-{formatNum(p.deficit)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>

              <div className={`lg:col-span-6 border rounded-xl p-5 flex flex-col ${kioskMode ? 'bg-slate-900 border-slate-800' : 'bg-white border-slate-200'}`}>
                <div className="flex items-center justify-between gap-2 mb-4">
                  <div>
                    <h3 className={`text-sm font-bold ${kioskMode ? 'text-white' : 'text-slate-900'}`}>
                      Risco de Validade FEFO (Próximos 90 Dias)
                    </h3>
                    <p className={`text-xs mt-0.5 ${kioskMode ? 'text-slate-400' : 'text-slate-500'}`}>
                      Lotes com vencimento iminente ou vencidos
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => onNavigate('saldo-estoque')}
                    className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-semibold transition-colors cursor-pointer border border-slate-700"
                  >
                    <span>Ver Saldos FEFO</span>
                    <ArrowUpRight className="w-3.5 h-3.5" />
                  </button>
                </div>

                <div className="overflow-x-auto max-h-96 overflow-y-auto">
                  <table className="w-full text-xs">
                    <thead className="sticky top-0 bg-slate-900 border-b border-slate-800">
                      <tr className="text-left text-[11px] uppercase tracking-wider text-slate-400">
                        <th className="py-2 pr-2 font-semibold">Produto / Lote</th>
                        <th className="py-2 px-2 font-semibold text-center">Validade</th>
                        <th className="py-2 px-2 font-semibold text-right">Saldo</th>
                        <th className="py-2 pl-2 font-semibold text-right">Valor Risco</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-800/50">
                      {biData.lotes_risco_validade.map((l) => (
                        <tr key={l.id} className="hover:bg-slate-800/30">
                          <td className="py-2 pr-2">
                            <div className="font-medium text-slate-200">{l.produto_nome}</div>
                            <div className="text-[11px] text-slate-400 font-mono">{l.produto_codigo} · Lote: {l.numero_lote}</div>
                          </td>
                          <td className="py-2 px-2 text-center font-mono tabular-nums text-amber-400 font-semibold">
                            {formatDateBR(l.data_validade)}
                            <div className="text-[10px] text-slate-400">{l.dias_para_vencer} dias</div>
                          </td>
                          <td className="py-2 px-2 text-right font-mono tabular-nums text-slate-300">{formatNum(l.quantidade_atual)} {l.unidade_medida}</td>
                          <td className="py-2 pl-2 text-right font-mono tabular-nums font-semibold text-slate-100">{formatBRL(l.valor_em_risco)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          )}

          {/* TAB 4: RECEBIMENTOS E FORNECEDORES */}
          {activeTab === 'fornecedores' && (
            <div className={`border rounded-xl p-5 ${kioskMode ? 'bg-slate-900 border-slate-800' : 'bg-white border-slate-200'}`}>
              <div className="flex items-center justify-between gap-2 mb-4">
                <div>
                  <h3 className={`text-sm font-bold ${kioskMode ? 'text-white' : 'text-slate-900'}`}>
                    Desempenho dos Principais Fornecedores
                  </h3>
                  <p className={`text-xs mt-0.5 ${kioskMode ? 'text-slate-400' : 'text-slate-500'}`}>
                    Volume de entregas e notas fiscais processadas no período
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => onNavigate('entradas')}
                  className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-semibold transition-colors cursor-pointer border border-slate-700"
                >
                  <span>Gerenciar Notas Fiscais</span>
                  <ArrowUpRight className="w-3.5 h-3.5" />
                </button>
              </div>

              <div className="overflow-x-auto">
                <table className="w-full text-xs">
                  <thead>
                    <tr className="text-left text-[11px] uppercase tracking-wider text-slate-400 border-b border-slate-800">
                      <th className="py-2.5 pr-2 font-semibold">Fornecedor</th>
                      <th className="py-2.5 px-2 font-semibold text-right">Notas Fiscais</th>
                      <th className="py-2.5 px-2 font-semibold text-right">Qtd Entregue</th>
                      <th className="py-2.5 pl-2 font-semibold text-right">Valor Total</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-800/50">
                    {biData.top_fornecedores.map((f) => (
                      <tr key={f.fornecedor_id} className="hover:bg-slate-800/30">
                        <td className="py-3 pr-2 font-medium text-slate-200 flex items-center gap-2">
                          <Truck className="w-4 h-4 text-slate-400 shrink-0" />
                          <span>{f.nome}</span>
                        </td>
                        <td className="py-3 px-2 text-right font-mono tabular-nums text-slate-300">{f.notas_count}</td>
                        <td className="py-3 px-2 text-right font-mono tabular-nums text-slate-300">{formatNum(f.entradas_qtd)}</td>
                        <td className="py-3 pl-2 text-right font-mono tabular-nums font-semibold text-slate-100">{formatBRL(f.valor_total)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {/* TAB 5: QUALIDADE DO ATENDIMENTO */}
          {activeTab === 'qualidade' && (
            <div className="space-y-5">
              {/* KPIs de Qualidade */}
              <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4">
                <div className={`border rounded-xl p-5 ${kioskMode ? 'bg-slate-900 border-slate-800 text-slate-100' : 'bg-white border-slate-200 text-slate-900'}`}>
                  <div className="text-xs font-bold uppercase tracking-wider text-slate-400">Média Geral de Satisfação</div>
                  <div className="mt-2 text-3xl font-bold font-mono text-amber-400">{formatNum(biData.qualidade_atendimento.media_geral)} / 5.0</div>
                  <div className="mt-1 text-xs text-slate-400">{biData.qualidade_atendimento.total_avaliacoes} avaliações respondidas</div>
                </div>

                <div className={`border rounded-xl p-5 ${kioskMode ? 'bg-slate-900 border-slate-800 text-slate-100' : 'bg-white border-slate-200 text-slate-900'}`}>
                  <div className="text-xs font-bold uppercase tracking-wider text-slate-400">Taxa de Excelência</div>
                  <div className="mt-2 text-3xl font-bold font-mono text-emerald-400">{biData.qualidade_atendimento.percentual_excelencia}%</div>
                  <div className="mt-1 text-xs text-slate-400">{biData.qualidade_atendimento.total_excelentes} avaliações nota máxima</div>
                </div>

                <div className={`border rounded-xl p-5 ${kioskMode ? 'bg-slate-900 border-slate-800 text-slate-100' : 'bg-white border-slate-200 text-slate-900'}`}>
                  <div className="text-xs font-bold uppercase tracking-wider text-slate-400">Avaliações Pendentes</div>
                  <div className="mt-2 text-3xl font-bold font-mono text-purple-400">{biData.qualidade_atendimento.total_pendentes}</div>
                  <div className="mt-1 text-xs text-slate-400">Requisições entregues sem feedback</div>
                </div>

                <div className={`border rounded-xl p-5 ${kioskMode ? 'bg-slate-900 border-slate-800 text-slate-100' : 'bg-white border-slate-200 text-slate-900'}`}>
                  <div className="text-xs font-bold uppercase tracking-wider text-slate-400">Sugestões e Comentários</div>
                  <div className="mt-2 text-3xl font-bold font-mono text-blue-400">{biData.qualidade_atendimento.total_com_sugestao}</div>
                  <div className="mt-1 text-xs text-slate-400">Feedback qualitativo dos setores</div>
                </div>
              </div>

              {/* Lista de Avaliações Recentes */}
              <div className={`border rounded-xl p-5 ${kioskMode ? 'bg-slate-900 border-slate-800' : 'bg-white border-slate-200'}`}>
                <h3 className={`text-sm font-bold mb-4 flex items-center gap-2 ${kioskMode ? 'text-white' : 'text-slate-900'}`}>
                  <MessageSquare className="w-4 h-4 text-blue-500" />
                  <span>Histórico de Avaliações e Feedback dos Setores</span>
                </h3>

                {biData.qualidade_atendimento.avaliacoes.length === 0 ? (
                  <div className="py-12 text-center text-xs text-slate-400">
                    Nenhuma avaliação registrada no período selecionado.
                  </div>
                ) : (
                  <div className="overflow-x-auto max-h-96 overflow-y-auto">
                    <table className="w-full text-xs">
                      <thead className="sticky top-0 bg-slate-900 border-b border-slate-800">
                        <tr className="text-left text-[11px] uppercase tracking-wider text-slate-400">
                          <th className="py-2.5 pr-2 font-semibold">Requisição / Setor</th>
                          <th className="py-2.5 px-2 font-semibold text-center">Data</th>
                          <th className="py-2.5 px-2 font-semibold text-center">Notas (Agil/Qual/Entr)</th>
                          <th className="py-2.5 px-2 font-semibold text-center">Média</th>
                          <th className="py-2.5 pl-2 font-semibold">Sugestão / Comentário</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-800/50">
                        {biData.qualidade_atendimento.avaliacoes.map((av) => (
                          <tr key={av.id} className="hover:bg-slate-800/30">
                            <td className="py-3 pr-2">
                              <div className="font-semibold text-slate-200">{av.numero_requisicao}</div>
                              <div className="text-[11px] text-slate-400">{av.centro_custo_nome} · {av.solicitante_nome}</div>
                            </td>
                            <td className="py-3 px-2 text-center font-mono text-slate-300">{formatDateBR(av.data_atendimento)}</td>
                            <td className="py-3 px-2 text-center font-mono text-slate-300">
                              {av.avaliacao_agilidade} / {av.avaliacao_qualidade} / {av.avaliacao_entrega}
                            </td>
                            <td className="py-3 px-2 text-center font-mono font-bold text-amber-400">{formatNum(av.avaliacao_media)}</td>
                            <td className="py-3 pl-2 text-slate-300 italic">{av.avaliacao_sugestao || '—'}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            </div>
          )}
        </>
      )}

      {/* Modal de Detalhes / Drill-down */}
      {drillModal && (
        <div className="fixed inset-0 z-50 bg-black/70 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-slate-900 border border-slate-700 rounded-2xl w-full max-w-2xl max-h-[90vh] flex flex-col shadow-2xl overflow-hidden">
            <div className="p-4 border-b border-slate-800 flex items-center justify-between">
              <h3 className="text-sm font-bold text-white flex items-center gap-2">
                <Info className="w-4 h-4 text-blue-400" />
                <span>{drillModal.title}</span>
              </h3>
              <button
                type="button"
                onClick={() => setDrillModal(null)}
                className="p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 transition-colors cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="p-5 overflow-y-auto flex-1 text-xs text-slate-300 space-y-3">
              {drillModal.content}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

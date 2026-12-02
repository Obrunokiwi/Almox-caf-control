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

  // Controles de visualização dos painéis
  const [chartMetric, setChartMetric] = useState<'valor' | 'quantidade'>('valor');
  const [rightBreakdownMode, setRightBreakdownMode] = useState<'mix' | 'grupos'>('mix');
  const [abcFiltroClasse, setAbcFiltroClasse] = useState<'TODOS' | 'A' | 'B' | 'C'>('TODOS');
  const [bottomRightTab, setBottomRightTab] = useState<'validade' | 'fornecedores'>('validade');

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
        {
          Indicador: 'Valor em Estoque Atual (R$)',
          Valor: biData.kpis.valor_estoque_atual,
        },
        {
          Indicador: 'Produtos Ativos (SKUs)',
          Valor: biData.kpis.total_produtos_ativos,
        },
        {
          Indicador: 'Itens Abaixo do Mínimo',
          Valor: biData.kpis.itens_estoque_baixo,
        },
        {
          Indicador: 'Itens Zerados',
          Valor: biData.kpis.itens_zerados,
        },
        {
          Indicador: 'Entradas no Período (R$)',
          Valor: biData.kpis.valor_entradas_periodo,
        },
        {
          Indicador: 'Entradas no Período (Qtd)',
          Valor: biData.kpis.qtd_entradas_periodo,
        },
        {
          Indicador: 'Saídas no Período (R$)',
          Valor: biData.kpis.valor_saidas_periodo,
        },
        {
          Indicador: 'Saídas no Período (Qtd Total)',
          Valor: biData.kpis.qtd_saidas_periodo,
        },
        {
          Indicador: 'Saídas via Requisições (Qtd)',
          Valor: biData.kpis.qtd_saidas_requisicoes,
        },
        {
          Indicador: 'Saídas Manuais / Consumo Direto (Qtd)',
          Valor: biData.kpis.qtd_saidas_manuais,
        },
        {
          Indicador: 'Taxa de Atendimento de Requisições (%)',
          Valor: biData.kpis.taxa_atendimento_pct,
        },
        {
          Indicador: 'Tempo Médio de Atendimento (h)',
          Valor: biData.kpis.tempo_medio_atendimento_horas,
        },
        {
          Indicador: 'Valor em Risco de Validade até 60 dias (R$)',
          Valor: biData.kpis.valor_em_risco_60d,
        },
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
    <div className="space-y-5 pb-6">
      {/* Cabeçalho e Ações Principais */}
      <div className="bg-white border border-slate-200 rounded-xl p-5 flex flex-col lg:flex-row lg:items-center lg:justify-between gap-4">
        <div className="min-w-0">
          <div className="flex items-center gap-3">
            <button
              type="button"
              onClick={onVoltar}
              className="p-2 rounded-lg border border-slate-200 text-slate-600 hover:text-slate-900 hover:bg-slate-50 transition-colors cursor-pointer shrink-0"
              title="Voltar ao Painel de Módulos"
            >
              <ArrowLeft className="w-4 h-4" />
            </button>
            <div className="w-9 h-9 rounded-lg bg-[#00237D] text-white flex items-center justify-center shrink-0">
              <BarChart3 className="w-5 h-5" />
            </div>
            <div className="min-w-0">
              <h2 className="text-lg font-bold text-slate-900 tracking-tight truncate">
                Dashboard BI — Inteligência de Estoque e Consumo
              </h2>
              <p className="text-xs text-slate-500 mt-0.5 truncate">
                Área: <span className="font-semibold text-slate-700">{areaSigla}</span>
                <span aria-hidden="true" className="mx-1.5 text-slate-300">·</span>
                <span>{activeUnidade ? `${activeUnidade.codigo} — ${activeUnidade.nome}` : 'Unidade Principal'}</span>
                <span aria-hidden="true" className="mx-1.5 text-slate-300">·</span>
                <span className="font-mono tabular-nums">
                  {formatDateBR(dataInicio)} a {formatDateBR(dataFim)}
                </span>
              </p>
            </div>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={fetchDashboardBI}
            disabled={loading}
            className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg border border-slate-200 bg-white hover:bg-slate-50 text-slate-700 text-xs font-semibold transition-colors cursor-pointer whitespace-nowrap shrink-0 disabled:opacity-50"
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
            className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg border border-slate-200 bg-white hover:bg-slate-50 text-slate-800 text-xs font-semibold transition-colors cursor-pointer whitespace-nowrap shrink-0 disabled:opacity-50"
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
      <div className="bg-white border border-slate-200 rounded-xl p-4">
        <div className="flex flex-col xl:flex-row xl:items-center justify-between gap-3">
          {/* Presets de Período */}
          <div className="flex flex-wrap items-center gap-2">
            <div className="flex items-center gap-1.5 text-xs font-semibold text-slate-600 mr-1">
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
                    : 'bg-slate-100 text-slate-700 hover:bg-slate-200'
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
                className="px-2.5 py-1.5 rounded-lg border border-slate-200 text-xs font-mono text-slate-700 bg-white focus:outline-none focus:border-[#00237D]"
              />
              <span className="text-xs text-slate-400">até</span>
              <input
                type="date"
                value={dataFim}
                onChange={(e) => {
                  setPreset('custom');
                  setDataFim(e.target.value);
                }}
                aria-label="Data final"
                className="px-2.5 py-1.5 rounded-lg border border-slate-200 text-xs font-mono text-slate-700 bg-white focus:outline-none focus:border-[#00237D]"
              />
            </div>
          </div>

          {/* Filtros Dimensionais */}
          <div className="flex flex-wrap items-center gap-2.5">
            <div className="flex items-center gap-1.5 text-xs font-semibold text-slate-600">
              <Filter className="w-3.5 h-3.5 text-slate-400" />
              <span>Segmentação:</span>
            </div>

            <select
              value={grupoId}
              onChange={(e) => setGrupoId(e.target.value)}
              aria-label="Filtrar por grupo de produtos"
              className="px-3 py-1.5 rounded-lg border border-slate-200 bg-white text-xs text-slate-700 focus:outline-none focus:border-[#00237D] min-w-[170px]"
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
              className="px-3 py-1.5 rounded-lg border border-slate-200 bg-white text-xs text-slate-700 focus:outline-none focus:border-[#00237D] min-w-[190px]"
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
                className="px-2.5 py-1.5 rounded-lg text-xs font-medium text-slate-600 hover:text-slate-900 hover:bg-slate-100 transition-colors cursor-pointer whitespace-nowrap shrink-0"
              >
                Limpar filtros
              </button>
            )}
          </div>
        </div>
      </div>

      {/* Estado de Erro */}
      {errorMsg && !loading && (
        <div className="bg-white border border-rose-200 rounded-xl p-6 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div className="flex items-start gap-3">
            <AlertTriangle className="w-5 h-5 text-rose-600 shrink-0 mt-0.5" />
            <div>
              <h3 className="text-sm font-bold text-slate-900">Falha ao carregar dados do Dashboard BI</h3>
              <p className="text-xs text-slate-600 mt-1">{errorMsg}</p>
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

      {/* Estado de Carregamento (Skeleton Estrutural) */}
      {loading && (
        <div className="space-y-5 animate-pulse">
          <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4">
            {[1, 2, 3, 4].map((i) => (
              <div key={i} className="bg-white border border-slate-200 rounded-xl p-5 h-32">
                <div className="h-3 w-28 bg-slate-200 rounded mb-3" />
                <div className="h-7 w-40 bg-slate-200 rounded mb-3" />
                <div className="h-3 w-48 bg-slate-100 rounded" />
              </div>
            ))}
          </div>
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
            <div className="lg:col-span-8 bg-white border border-slate-200 rounded-xl p-5 h-80">
              <div className="h-4 w-56 bg-slate-200 rounded mb-4" />
              <div className="h-60 bg-slate-100 rounded" />
            </div>
            <div className="lg:col-span-4 bg-white border border-slate-200 rounded-xl p-5 h-80">
              <div className="h-4 w-44 bg-slate-200 rounded mb-4" />
              <div className="space-y-3 mt-6">
                {[1, 2, 3, 4].map((i) => (
                  <div key={i} className="h-8 bg-slate-100 rounded" />
                ))}
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Conteúdo BI Populado */}
      {!loading && !errorMsg && biData && (
        <>
          {/* 1. Faixa de 4 KPIs Executivos */}
          <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4">
            {/* KPI 1: Valorização em Estoque */}
            <div className="bg-white border border-slate-200 rounded-xl p-5 flex flex-col justify-between">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[11px] font-bold uppercase tracking-wider text-slate-500">
                  Valorização em Estoque
                </span>
                <Package className="w-4 h-4 text-[#00237D]" />
              </div>
              <div className="mt-2.5 text-2xl font-bold text-slate-900 font-mono tabular-nums">
                {formatBRL(biData.kpis.valor_estoque_atual)}
              </div>
              <div className="mt-2.5 text-xs text-slate-500 font-mono tabular-nums">
                <span>{formatNum(biData.kpis.total_produtos_ativos)} SKUs ativos</span>
                <span aria-hidden="true" className="mx-1.5 text-slate-300">·</span>
                <span className={biData.kpis.itens_estoque_baixo > 0 ? 'text-rose-700 font-semibold' : ''}>
                  {biData.kpis.itens_estoque_baixo} crítico(s)
                </span>
                <span aria-hidden="true" className="mx-1.5 text-slate-300">·</span>
                <span>{biData.kpis.itens_zerados} zerado(s)</span>
              </div>
            </div>

            {/* KPI 2: Saídas no Período */}
            <div className="bg-white border border-slate-200 rounded-xl p-5 flex flex-col justify-between">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[11px] font-bold uppercase tracking-wider text-slate-500">
                  Saídas no Período
                </span>
                <TrendingUp className="w-4 h-4 text-teal-600" />
              </div>
              <div className="mt-2.5 text-2xl font-bold text-slate-900 font-mono tabular-nums">
                {formatBRL(biData.kpis.valor_saidas_periodo)}
              </div>
              <div className="mt-2.5 text-xs text-slate-500 font-mono tabular-nums">
                <span>{formatNum(biData.kpis.qtd_saidas_periodo)} un</span>
                <span aria-hidden="true" className="mx-1.5 text-slate-300">·</span>
                <span>Req: {formatNum(biData.kpis.qtd_saidas_requisicoes)}</span>
                <span aria-hidden="true" className="mx-1.5 text-slate-300">·</span>
                <span>Man: {formatNum(biData.kpis.qtd_saidas_manuais)}</span>
              </div>
            </div>

            {/* KPI 3: Atendimento de Requisições */}
            <div className="bg-white border border-slate-200 rounded-xl p-5 flex flex-col justify-between">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[11px] font-bold uppercase tracking-wider text-slate-500">
                  Atendimento de Requisições
                </span>
                <Clock className="w-4 h-4 text-blue-600" />
              </div>
              <div className="mt-2.5 text-2xl font-bold text-slate-900 font-mono tabular-nums">
                {formatNum(biData.kpis.taxa_atendimento_pct)}%
              </div>
              <div className="mt-2.5 text-xs text-slate-500 font-mono tabular-nums">
                <span>
                  {biData.kpis.requisicoes_atendidas}/{biData.kpis.requisicoes_total} atendidas
                </span>
                <span aria-hidden="true" className="mx-1.5 text-slate-300">·</span>
                <span>Média: {formatNum(biData.kpis.tempo_medio_atendimento_horas)}h</span>
                <span aria-hidden="true" className="mx-1.5 text-slate-300">·</span>
                <span>{biData.kpis.requisicoes_pendentes} pend.</span>
              </div>
            </div>

            {/* KPI 4: Risco de Validade FEFO */}
            <div className="bg-white border border-slate-200 rounded-xl p-5 flex flex-col justify-between">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[11px] font-bold uppercase tracking-wider text-slate-500">
                  Risco Validade FEFO (60d)
                </span>
                <ShieldAlert className="w-4 h-4 text-amber-600" />
              </div>
              <div className="mt-2.5 text-2xl font-bold text-slate-900 font-mono tabular-nums">
                {formatBRL(biData.kpis.valor_em_risco_60d)}
              </div>
              <div className="mt-2.5 text-xs text-slate-500 font-mono tabular-nums">
                <span className={biData.kpis.lotes_vencidos > 0 ? 'text-rose-700 font-semibold' : ''}>
                  {biData.kpis.lotes_vencidos} vencido(s)
                </span>
                <span aria-hidden="true" className="mx-1.5 text-slate-300">·</span>
                <span>{biData.kpis.lotes_critico_30d} em 30d</span>
                <span aria-hidden="true" className="mx-1.5 text-slate-300">·</span>
                <span>{biData.kpis.lotes_alerta_60d} em 60d</span>
              </div>
            </div>
          </div>

          {/* 2. Evolução Mensal (8 col) + Origem das Saídas / Estoque por Grupo (4 col) */}
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
            {/* Gráfico Principal: Entradas vs Saídas */}
            <div className="lg:col-span-8 bg-white border border-slate-200 rounded-xl p-5">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 mb-4">
                <div>
                  <h3 className="text-sm font-bold text-slate-900">
                    Evolução Mensal: Entradas vs. Saídas
                  </h3>
                  <p className="text-xs text-slate-500 mt-0.5 font-mono tabular-nums">
                    Entradas: {formatBRL(biData.kpis.valor_entradas_periodo)} ({formatNum(biData.kpis.qtd_entradas_periodo)} un)
                    <span aria-hidden="true" className="mx-1.5 text-slate-300">·</span>
                    Saídas: {formatBRL(biData.kpis.valor_saidas_periodo)} ({formatNum(biData.kpis.qtd_saidas_periodo)} un)
                  </p>
                </div>

                <div className="inline-flex rounded-lg bg-slate-100 p-0.5 self-start sm:self-auto shrink-0">
                  <button
                    type="button"
                    onClick={() => setChartMetric('valor')}
                    className={`px-3 py-1 rounded-md text-xs font-semibold transition-colors cursor-pointer whitespace-nowrap ${
                      chartMetric === 'valor'
                        ? 'bg-white text-[#00237D] shadow-2xs'
                        : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    Valor (R$)
                  </button>
                  <button
                    type="button"
                    onClick={() => setChartMetric('quantidade')}
                    className={`px-3 py-1 rounded-md text-xs font-semibold transition-colors cursor-pointer whitespace-nowrap ${
                      chartMetric === 'quantidade'
                        ? 'bg-white text-[#00237D] shadow-2xs'
                        : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    Quantidade
                  </button>
                </div>
              </div>

              {biData.evolucao_mensal.length === 0 ? (
                <div className="h-64 flex items-center justify-center text-xs text-slate-400">
                  Nenhuma movimentação registrada para compor a série temporal.
                </div>
              ) : (
                <div className="h-72 w-full">
                  <ResponsiveContainer width="100%" height="100%">
                    <ComposedChart
                      data={biData.evolucao_mensal}
                      margin={{ top: 8, right: 12, left: 4, bottom: 4 }}
                    >
                      <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" vertical={false} />
                      <XAxis
                        dataKey="mes_label"
                        tick={{ fontSize: 11, fill: '#64748b' }}
                        axisLine={{ stroke: '#cbd5e1' }}
                        tickLine={false}
                      />
                      <YAxis
                        tick={{ fontSize: 11, fill: '#64748b' }}
                        axisLine={false}
                        tickLine={false}
                        width={70}
                        tickFormatter={(val) =>
                          chartMetric === 'valor' ? formatBRLCompact(Number(val)) : formatNum(Number(val))
                        }
                      />
                      <Tooltip
                        contentStyle={{
                          backgroundColor: '#ffffff',
                          borderColor: '#cbd5e1',
                          borderRadius: '10px',
                          fontSize: '12px',
                        }}
                        formatter={(value: any, name: any) => {
                          const num = Number(value || 0);
                          return [
                            chartMetric === 'valor' ? formatBRL(num) : `${formatNum(num)} un`,
                            name,
                          ];
                        }}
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
                        <Line
                          type="monotone"
                          dataKey="saldo_liquido_valor"
                          name="Saldo Líquido"
                          stroke="#C2363A"
                          strokeWidth={2}
                          dot={{ r: 3, fill: '#C2363A' }}
                        />
                      )}
                    </ComposedChart>
                  </ResponsiveContainer>
                </div>
              )}

              <div className="flex flex-wrap items-center gap-5 mt-3 pt-3 border-t border-slate-100 text-xs text-slate-600">
                <div className="flex items-center gap-2">
                  <span className="w-3 h-3 rounded-xs bg-[#00237D] inline-block" />
                  <span>Entradas</span>
                </div>
                <div className="flex items-center gap-2">
                  <span className="w-3 h-3 rounded-xs bg-teal-600 inline-block" />
                  <span>Saídas (Requisições + Manuais)</span>
                </div>
                {chartMetric === 'valor' && (
                  <div className="flex items-center gap-2">
                    <span className="w-3 h-0.5 bg-[#C2363A] inline-block" />
                    <span>Saldo Líquido Mensal (R$)</span>
                  </div>
                )}
              </div>
            </div>

            {/* Painel Lateral: Origem das Saídas ou Estoque por Grupo */}
            <div className="lg:col-span-4 bg-white border border-slate-200 rounded-xl p-5 flex flex-col">
              <div className="flex items-center justify-between gap-2 mb-4">
                <h3 className="text-sm font-bold text-slate-900">
                  {rightBreakdownMode === 'mix' ? 'Origem das Saídas' : 'Estoque por Grupo'}
                </h3>
                <div className="inline-flex rounded-lg bg-slate-100 p-0.5 shrink-0">
                  <button
                    type="button"
                    onClick={() => setRightBreakdownMode('mix')}
                    className={`px-2.5 py-1 rounded-md text-[11px] font-semibold transition-colors cursor-pointer whitespace-nowrap ${
                      rightBreakdownMode === 'mix'
                        ? 'bg-white text-[#00237D] shadow-2xs'
                        : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    Saídas
                  </button>
                  <button
                    type="button"
                    onClick={() => setRightBreakdownMode('grupos')}
                    className={`px-2.5 py-1 rounded-md text-[11px] font-semibold transition-colors cursor-pointer whitespace-nowrap ${
                      rightBreakdownMode === 'grupos'
                        ? 'bg-white text-[#00237D] shadow-2xs'
                        : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    Grupos
                  </button>
                </div>
              </div>

              {rightBreakdownMode === 'mix' ? (
                biData.mix_saidas.length === 0 ? (
                  <div className="flex-1 flex items-center justify-center text-xs text-slate-400 text-center py-8">
                    Sem saídas registradas no período selecionado.
                  </div>
                ) : (
                  <div className="space-y-3.5 flex-1">
                    {biData.mix_saidas.map((item) => {
                      const barColor = mixColors[item.origem] || '#475569';
                      return (
                        <div key={item.origem}>
                          <div className="flex items-center justify-between text-xs mb-1 gap-2">
                            <span className="font-semibold text-slate-800 truncate">{item.origem}</span>
                            <span className="font-mono tabular-nums text-slate-700 shrink-0">
                              {formatNum(item.percentual)}%
                            </span>
                          </div>
                          <div className="w-full h-2 bg-slate-100 rounded-full overflow-hidden">
                            <div
                              className="h-full rounded-full transition-all"
                              style={{
                                width: `${Math.min(100, Math.max(2, item.percentual))}%`,
                                backgroundColor: barColor,
                              }}
                            />
                          </div>
                          <div className="flex items-center justify-between text-[11px] text-slate-500 mt-1 font-mono tabular-nums">
                            <span>{formatNum(item.quantidade)} un</span>
                            <span>{formatBRL(item.valor)}</span>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )
              ) : biData.estoque_por_grupo.length === 0 ? (
                <div className="flex-1 flex items-center justify-center text-xs text-slate-400 text-center py-8">
                  Nenhum grupo de produto com estoque cadastrado.
                </div>
              ) : (
                <div className="space-y-3 flex-1 overflow-y-auto max-h-72 pr-1">
                  {biData.estoque_por_grupo.map((g, idx) => (
                    <div key={`${g.grupo_nome}-${idx}`}>
                      <div className="flex items-center justify-between text-xs mb-1 gap-2">
                        <span className="font-semibold text-slate-800 truncate">{g.grupo_nome}</span>
                        <span className="font-mono tabular-nums text-slate-700 shrink-0">
                          {formatBRL(g.valor_estoque)}
                        </span>
                      </div>
                      <div className="w-full h-2 bg-slate-100 rounded-full overflow-hidden">
                        <div
                          className="h-full rounded-full"
                          style={{
                            width: `${Math.min(100, Math.max(2, g.percentual_valor))}%`,
                            backgroundColor: grupoColors[idx % grupoColors.length],
                          }}
                        />
                      </div>
                      <div className="flex items-center justify-between text-[11px] text-slate-500 mt-1 font-mono tabular-nums">
                        <span>{g.qtd_skus} SKUs · {formatNum(g.quantidade_total)} un</span>
                        <span>{formatNum(g.percentual_valor)}% do valor</span>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>

          {/* 3. Consumo por Centro de Custo (6 col) + Curva ABC de Consumo (6 col) */}
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
            {/* Consumo por Centro de Custo */}
            <div className="lg:col-span-6 bg-white border border-slate-200 rounded-xl p-5 flex flex-col">
              <div className="flex items-center justify-between gap-2 mb-4">
                <div>
                  <h3 className="text-sm font-bold text-slate-900 flex items-center gap-2">
                    <Building2 className="w-4 h-4 text-[#00237D]" />
                    <span>Consumo por Centro de Custo (Top 10)</span>
                  </h3>
                  <p className="text-xs text-slate-500 mt-0.5">
                    Valor líquido dispensado aos setores no período
                  </p>
                </div>
              </div>

              {biData.consumo_centros_custo.length === 0 ? (
                <div className="py-14 text-center text-xs text-slate-400">
                  Nenhum consumo vinculado a centro de custo no período.
                </div>
              ) : (
                <>
                  <div className="h-56 w-full mb-4">
                    <ResponsiveContainer width="100%" height="100%">
                      <BarChart
                        data={biData.consumo_centros_custo.slice(0, 6)}
                        layout="vertical"
                        margin={{ top: 4, right: 16, left: 4, bottom: 4 }}
                      >
                        <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" horizontal={false} />
                        <XAxis
                          type="number"
                          tick={{ fontSize: 10, fill: '#64748b' }}
                          axisLine={false}
                          tickLine={false}
                          tickFormatter={(val) => formatBRLCompact(Number(val))}
                        />
                        <YAxis
                          type="category"
                          dataKey="nome"
                          width={130}
                          tick={{ fontSize: 11, fill: '#334155' }}
                          axisLine={false}
                          tickLine={false}
                          tickFormatter={(val: string) =>
                            val.length > 18 ? `${val.slice(0, 17)}…` : val
                          }
                        />
                        <Tooltip
                          contentStyle={{
                            backgroundColor: '#ffffff',
                            borderColor: '#cbd5e1',
                            borderRadius: '10px',
                            fontSize: '12px',
                          }}
                          formatter={(val: any) => [formatBRL(Number(val || 0)), 'Valor Consumido']}
                        />
                        <Bar dataKey="valor" radius={[0, 4, 4, 0]} maxBarSize={20}>
                          {biData.consumo_centros_custo.slice(0, 6).map((entry, idx) => (
                            <Cell
                              key={entry.id}
                              fill={idx === 0 ? '#00237D' : idx === 1 ? '#0d9488' : '#3b82f6'}
                            />
                          ))}
                        </Bar>
                      </BarChart>
                    </ResponsiveContainer>
                  </div>

                  <div className="overflow-x-auto border-t border-slate-100 pt-3">
                    <table className="w-full text-xs">
                      <thead>
                        <tr className="text-left text-[11px] uppercase tracking-wider text-slate-500 border-b border-slate-100">
                          <th className="py-1.5 pr-2 font-semibold">Setor / Centro de Custo</th>
                          <th className="py-1.5 px-2 font-semibold text-right">Qtd</th>
                          <th className="py-1.5 px-2 font-semibold text-right">Valor</th>
                          <th className="py-1.5 pl-2 font-semibold text-right">%</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100">
                        {biData.consumo_centros_custo.map((cc) => (
                          <tr key={cc.id} className="hover:bg-slate-50/70">
                            <td className="py-2 pr-2 font-medium text-slate-800">
                              <span className="font-mono text-slate-500 mr-1.5">{cc.codigo}</span>
                              <span>{cc.nome}</span>
                            </td>
                            <td className="py-2 px-2 text-right font-mono tabular-nums text-slate-700">
                              {formatNum(cc.quantidade)}
                            </td>
                            <td className="py-2 px-2 text-right font-mono tabular-nums font-semibold text-slate-900">
                              {formatBRL(cc.valor)}
                            </td>
                            <td className="py-2 pl-2 text-right font-mono tabular-nums text-slate-600">
                              {formatNum(cc.percentual)}%
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </>
              )}
            </div>

            {/* Curva ABC de Consumo (Pareto) */}
            <div className="lg:col-span-6 bg-white border border-slate-200 rounded-xl p-5 flex flex-col">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 mb-4">
                <div>
                  <h3 className="text-sm font-bold text-slate-900 flex items-center gap-2">
                    <Layers className="w-4 h-4 text-teal-600" />
                    <span>Curva ABC de Consumo (Pareto)</span>
                  </h3>
                  <p className="text-xs text-slate-500 mt-0.5 font-mono tabular-nums">
                    A: {biData.curva_abc.resumo.classe_a_skus} SKUs ({formatBRLCompact(biData.curva_abc.resumo.classe_a_valor)})
                    <span aria-hidden="true" className="mx-1.5 text-slate-300">·</span>
                    B: {biData.curva_abc.resumo.classe_b_skus}
                    <span aria-hidden="true" className="mx-1.5 text-slate-300">·</span>
                    C: {biData.curva_abc.resumo.classe_c_skus}
                  </p>
                </div>

                <div className="inline-flex rounded-lg bg-slate-100 p-0.5 self-start sm:self-auto shrink-0">
                  {(['TODOS', 'A', 'B', 'C'] as const).map((cl) => (
                    <button
                      key={cl}
                      type="button"
                      onClick={() => setAbcFiltroClasse(cl)}
                      className={`px-2.5 py-1 rounded-md text-[11px] font-semibold transition-colors cursor-pointer whitespace-nowrap ${
                        abcFiltroClasse === cl
                          ? 'bg-white text-[#00237D] shadow-2xs'
                          : 'text-slate-600 hover:text-slate-900'
                      }`}
                    >
                      {cl === 'TODOS' ? 'Todos' : `Classe ${cl}`}
                    </button>
                  ))}
                </div>
              </div>

              {abcItensFiltrados.length === 0 ? (
                <div className="py-14 text-center text-xs text-slate-400">
                  Nenhum item classificado na Curva ABC para o filtro selecionado.
                </div>
              ) : (
                <div className="overflow-x-auto max-h-96 overflow-y-auto">
                  <table className="w-full text-xs">
                    <thead className="sticky top-0 bg-white border-b border-slate-200">
                      <tr className="text-left text-[11px] uppercase tracking-wider text-slate-500">
                        <th className="py-2 pr-2 font-semibold">Classe</th>
                        <th className="py-2 px-2 font-semibold">Produto</th>
                        <th className="py-2 px-2 font-semibold text-right">Saída</th>
                        <th className="py-2 px-2 font-semibold text-right">Valor</th>
                        <th className="py-2 pl-2 font-semibold text-right">Acum.</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {abcItensFiltrados.map((item) => {
                        const clsBadge =
                          item.classe === 'A'
                            ? 'bg-blue-50 text-[#00237D] border-blue-200'
                            : item.classe === 'B'
                            ? 'bg-teal-50 text-teal-800 border-teal-200'
                            : 'bg-slate-100 text-slate-700 border-slate-200';
                        return (
                          <tr key={item.produto_id} className="hover:bg-slate-50/70">
                            <td className="py-2 pr-2">
                              <span
                                className={`inline-flex items-center justify-center w-6 h-5 rounded border text-[11px] font-bold font-mono ${clsBadge}`}
                              >
                                {item.classe}
                              </span>
                            </td>
                            <td className="py-2 px-2">
                              <div className="font-medium text-slate-800">{item.nome}</div>
                              <div className="text-[11px] text-slate-500 font-mono">
                                {item.codigo} · Saldo: {formatNum(item.saldo_atual)} {item.unidade_medida}
                              </div>
                            </td>
                            <td className="py-2 px-2 text-right font-mono tabular-nums text-slate-700 whitespace-nowrap">
                              {formatNum(item.quantidade)} {item.unidade_medida}
                            </td>
                            <td className="py-2 px-2 text-right font-mono tabular-nums font-semibold text-slate-900 whitespace-nowrap">
                              {formatBRL(item.valor)}
                            </td>
                            <td className="py-2 pl-2 text-right font-mono tabular-nums text-slate-600 whitespace-nowrap">
                              {formatNum(item.acumulado_pct)}%
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          </div>

          {/* 4. Tabelas Acionáveis: Estoque Crítico (6 col) + Validade FEFO / Fornecedores (6 col) */}
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
            {/* Estoque Crítico */}
            <div className="lg:col-span-6 bg-white border border-slate-200 rounded-xl p-5 flex flex-col">
              <div className="flex items-center justify-between gap-2 mb-4">
                <div>
                  <h3 className="text-sm font-bold text-slate-900">
                    Produtos em Estoque Crítico / Ruptura
                  </h3>
                  <p className="text-xs text-slate-500 mt-0.5">
                    Itens com saldo igual ou inferior ao estoque mínimo configurado
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => onNavigate('lista-compras')}
                  className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-800 text-xs font-semibold transition-colors cursor-pointer whitespace-nowrap shrink-0"
                >
                  <span>Lista de Reposição</span>
                  <ArrowUpRight className="w-3.5 h-3.5" />
                </button>
              </div>

              {biData.produtos_criticos.length === 0 ? (
                <div className="py-10 text-center text-xs text-slate-400">
                  Nenhum produto abaixo do estoque mínimo neste momento.
                </div>
              ) : (
                <div className="overflow-x-auto max-h-80 overflow-y-auto">
                  <table className="w-full text-xs">
                    <thead className="sticky top-0 bg-white border-b border-slate-200">
                      <tr className="text-left text-[11px] uppercase tracking-wider text-slate-500">
                        <th className="py-2 pr-2 font-semibold">Produto</th>
                        <th className="py-2 px-2 font-semibold text-right">Atual</th>
                        <th className="py-2 px-2 font-semibold text-right">Mínimo</th>
                        <th className="py-2 pl-2 font-semibold text-right">Déficit</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {biData.produtos_criticos.map((p) => (
                        <tr key={p.id} className="hover:bg-slate-50/70">
                          <td className="py-2 pr-2">
                            <div className="font-medium text-slate-800">{p.nome}</div>
                            <div className="text-[11px] text-slate-500 font-mono">
                              {p.codigo}
                              {p.localizacao ? ` · ${p.localizacao}` : ''}
                            </div>
                          </td>
                          <td
                            className={`py-2 px-2 text-right font-mono tabular-nums font-semibold whitespace-nowrap ${
                              p.quantidade_atual <= 0 ? 'text-rose-700' : 'text-amber-700'
                            }`}
                          >
                            {formatNum(p.quantidade_atual)} {p.unidade_medida}
                          </td>
                          <td className="py-2 px-2 text-right font-mono tabular-nums text-slate-600 whitespace-nowrap">
                            {formatNum(p.estoque_minimo)}
                          </td>
                          <td className="py-2 pl-2 text-right font-mono tabular-nums font-bold text-rose-700 whitespace-nowrap">
                            -{formatNum(p.deficit)}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>

            {/* Risco de Validade FEFO / Top Fornecedores */}
            <div className="lg:col-span-6 bg-white border border-slate-200 rounded-xl p-5 flex flex-col">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 mb-4">
                <div className="inline-flex rounded-lg bg-slate-100 p-0.5 self-start shrink-0">
                  <button
                    type="button"
                    onClick={() => setBottomRightTab('validade')}
                    className={`px-3 py-1.5 rounded-md text-xs font-semibold transition-colors cursor-pointer whitespace-nowrap ${
                      bottomRightTab === 'validade'
                        ? 'bg-white text-[#00237D] shadow-2xs'
                        : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    Risco de Validade FEFO
                  </button>
                  <button
                    type="button"
                    onClick={() => setBottomRightTab('fornecedores')}
                    className={`px-3 py-1.5 rounded-md text-xs font-semibold transition-colors cursor-pointer whitespace-nowrap ${
                      bottomRightTab === 'fornecedores'
                        ? 'bg-white text-[#00237D] shadow-2xs'
                        : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    Principais Fornecedores
                  </button>
                </div>

                <button
                  type="button"
                  onClick={() =>
                    onNavigate(bottomRightTab === 'validade' ? 'saldo-estoque' : 'entradas')
                  }
                  className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-800 text-xs font-semibold transition-colors cursor-pointer whitespace-nowrap shrink-0 self-start sm:self-auto"
                >
                  <span>{bottomRightTab === 'validade' ? 'Ver Saldos FEFO' : 'Ver Entradas NF'}</span>
                  <ArrowUpRight className="w-3.5 h-3.5" />
                </button>
              </div>

              {bottomRightTab === 'validade' ? (
                biData.lotes_risco_validade.length === 0 ? (
                  <div className="py-10 text-center text-xs text-slate-400">
                    Nenhum lote vencido ou com vencimento nos próximos 90 dias.
                  </div>
                ) : (
                  <div className="overflow-x-auto max-h-80 overflow-y-auto">
                    <table className="w-full text-xs">
                      <thead className="sticky top-0 bg-white border-b border-slate-200">
                        <tr className="text-left text-[11px] uppercase tracking-wider text-slate-500">
                          <th className="py-2 pr-2 font-semibold">Produto / Lote</th>
                          <th className="py-2 px-2 font-semibold text-center">Validade</th>
                          <th className="py-2 px-2 font-semibold text-right">Saldo</th>
                          <th className="py-2 pl-2 font-semibold text-right">Valor Risco</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100">
                        {biData.lotes_risco_validade.map((l) => {
                          const isExpired = l.status_validade === 'vencido';
                          const isCrit = l.status_validade === 'critico_30d';
                          return (
                            <tr key={l.id} className="hover:bg-slate-50/70">
                              <td className="py-2 pr-2">
                                <div className="font-medium text-slate-800">{l.produto_nome}</div>
                                <div className="text-[11px] text-slate-500 font-mono">
                                  {l.produto_codigo} · Lote: {l.numero_lote}
                                </div>
                              </td>
                              <td className="py-2 px-2 text-center font-mono tabular-nums whitespace-nowrap">
                                <div
                                  className={`font-semibold ${
                                    isExpired
                                      ? 'text-rose-700'
                                      : isCrit
                                      ? 'text-amber-700'
                                      : 'text-slate-700'
                                  }`}
                                >
                                  {formatDateBR(l.data_validade)}
                                </div>
                                <div className="text-[10px] text-slate-500">
                                  {isExpired
                                    ? `Vencido há ${Math.abs(l.dias_para_vencer)}d`
                                    : `${l.dias_para_vencer}d rest.`}
                                </div>
                              </td>
                              <td className="py-2 px-2 text-right font-mono tabular-nums text-slate-700 whitespace-nowrap">
                                {formatNum(l.quantidade_atual)} {l.unidade_medida}
                              </td>
                              <td className="py-2 pl-2 text-right font-mono tabular-nums font-semibold text-slate-900 whitespace-nowrap">
                                {formatBRL(l.valor_em_risco)}
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                )
              ) : biData.top_fornecedores.length === 0 ? (
                <div className="py-10 text-center text-xs text-slate-400">
                  Nenhuma entrada de fornecedor registrada no período selecionado.
                </div>
              ) : (
                <div className="overflow-x-auto max-h-80 overflow-y-auto">
                  <table className="w-full text-xs">
                    <thead className="sticky top-0 bg-white border-b border-slate-200">
                      <tr className="text-left text-[11px] uppercase tracking-wider text-slate-500">
                        <th className="py-2 pr-2 font-semibold">Fornecedor</th>
                        <th className="py-2 px-2 font-semibold text-right">Notas</th>
                        <th className="py-2 px-2 font-semibold text-right">Qtd Entregue</th>
                        <th className="py-2 pl-2 font-semibold text-right">Valor Total</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {biData.top_fornecedores.map((f) => (
                        <tr key={f.fornecedor_id} className="hover:bg-slate-50/70">
                          <td className="py-2 pr-2 font-medium text-slate-800 flex items-center gap-2">
                            <Truck className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                            <span>{f.nome}</span>
                          </td>
                          <td className="py-2 px-2 text-right font-mono tabular-nums text-slate-600">
                            {f.notas_count}
                          </td>
                          <td className="py-2 px-2 text-right font-mono tabular-nums text-slate-700">
                            {formatNum(f.entradas_qtd)}
                          </td>
                          <td className="py-2 pl-2 text-right font-mono tabular-nums font-semibold text-slate-900 whitespace-nowrap">
                            {formatBRL(f.valor_total)}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          </div>
        </>
      )}
    </div>
  );
};

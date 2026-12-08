import React, { useState, useEffect, useCallback, useRef } from 'react';
import {
  X,
  Search,
  ArrowUpDown,
  ChevronLeft,
  ChevronRight,
  FileSpreadsheet,
  Database,
  AlertTriangle,
} from 'lucide-react';
import * as XLSX from 'xlsx';
import type { BIDrilldownResponse } from '../types/index.ts';
import { getAuthHeaders } from '../utils/apiUtils.ts';
import { useToast } from '../context/ToastContext.tsx';

export interface BIDrilldownFilters {
  dataInicio: string;
  dataFim: string;
  grupoId: string;
  subgrupoId: string;
  centroCustoId: string;
  fornecedorId: string;
  statusRequisicao: string;
  prioridade: string;
  faixaVencimento: string;
  classificacaoAvaliacao: string;
  granularidade?: string;
  kioskMode: boolean;
}

interface BIDrilldownModalProps {
  tipo: string | null;
  areaSigla: string;
  filters: BIDrilldownFilters;
  onClose: () => void;
}

const formatBRL = (val: any) =>
  val === null || val === undefined
    ? '—'
    : Number(val).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });

const formatNum = (val: any) =>
  val === null || val === undefined
    ? '—'
    : Number(val).toLocaleString('pt-BR', { maximumFractionDigits: 2 });

const formatDateBR = (iso: any) => {
  if (!iso || iso === '—') return '—';
  const clean = String(iso).slice(0, 10);
  const parts = clean.split('-');
  return parts.length === 3 ? `${parts[2]}/${parts[1]}/${parts[0]}` : String(iso);
};

export const BIDrilldownModal: React.FC<BIDrilldownModalProps> = ({
  tipo,
  areaSigla,
  filters,
  onClose,
}) => {
  const { toast } = useToast();
  const [data, setData] = useState<BIDrilldownResponse | null>(null);
  const [loading, setLoading] = useState<boolean>(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [searchInput, setSearchInput] = useState<string>('');
  const [searchApplied, setSearchApplied] = useState<string>('');
  const [sortBy, setSortBy] = useState<string>('');
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('desc');
  const [page, setPage] = useState<number>(1);
  const [exporting, setExporting] = useState<boolean>(false);
  const reqSeqRef = useRef<number>(0);

  const buildQueryString = useCallback(
    (overridePage?: number, exportAll = false) => {
      const qs = new URLSearchParams();
      if (tipo) qs.set('tipo', tipo);
      if (filters.dataInicio) qs.set('data_inicio', filters.dataInicio);
      if (filters.dataFim) qs.set('data_fim', filters.dataFim);
      if (filters.granularidade) qs.set('granularidade', filters.granularidade);
      if (filters.grupoId) qs.set('grupo_id', filters.grupoId);
      if (filters.subgrupoId) qs.set('subgrupo_id', filters.subgrupoId);
      if (filters.centroCustoId) qs.set('centro_custo_id', filters.centroCustoId);
      if (filters.fornecedorId) qs.set('fornecedor_id', filters.fornecedorId);
      if (filters.statusRequisicao) qs.set('status_requisicao', filters.statusRequisicao);
      if (filters.prioridade) qs.set('prioridade', filters.prioridade);
      if (filters.faixaVencimento) qs.set('faixa_vencimento', filters.faixaVencimento);
      if (filters.classificacaoAvaliacao) qs.set('classificacao_avaliacao', filters.classificacaoAvaliacao);
      if (filters.kioskMode) qs.set('kiosk_mode', 'true');
      if (searchApplied) qs.set('search', searchApplied);
      if (sortBy) {
        qs.set('sort_by', sortBy);
        qs.set('sort_dir', sortDir);
      }
      qs.set('page', String(overridePage ?? page));
      qs.set('page_size', '25');
      if (exportAll) qs.set('export_all', 'true');
      return qs.toString();
    },
    [tipo, filters, searchApplied, sortBy, sortDir, page]
  );

  useEffect(() => {
    setSearchInput('');
    setSearchApplied('');
    setSortBy('');
    setSortDir('desc');
    setPage(1);
  }, [tipo]);

  useEffect(() => {
    if (!tipo) {
      setData(null);
      setErrorMsg(null);
      setLoading(false);
      return;
    }
    const controller = new AbortController();
    const seq = ++reqSeqRef.current;

    (async () => {
      setLoading(true);
      setErrorMsg(null);
      try {
        const res = await fetch(`/api/dashboard/bi/drilldown?${buildQueryString()}`, {
          headers: getAuthHeaders(),
          signal: controller.signal,
        });
        const json = await res.json().catch(() => null);
        if (!res.ok) {
          throw new Error(json?.error || 'Falha ao carregar detalhamento.');
        }
        if (seq === reqSeqRef.current && !controller.signal.aborted) {
          setData(json as BIDrilldownResponse);
        }
      } catch (err: any) {
        if (err?.name === 'AbortError' || controller.signal.aborted) return;
        if (seq === reqSeqRef.current) {
          setErrorMsg(err?.message || 'Erro ao buscar registros detalhados.');
        }
      } finally {
        if (seq === reqSeqRef.current && !controller.signal.aborted) {
          setLoading(false);
        }
      }
    })();

    return () => {
      controller.abort();
    };
  }, [tipo, buildQueryString]);

  if (!tipo) return null;

  const handleSort = (key: string) => {
    if (sortBy === key) {
      setSortDir((d) => (d === 'asc' ? 'desc' : 'asc'));
    } else {
      setSortBy(key);
      setSortDir('desc');
    }
    setPage(1);
  };

  const handleExportDrilldownXlsx = async () => {
    if (!tipo) return;
    setExporting(true);
    try {
      const res = await fetch(`/api/dashboard/bi/drilldown?${buildQueryString(1, true)}`, {
        headers: getAuthHeaders(),
      });
      const json = (await res.json().catch(() => null)) as BIDrilldownResponse | null;
      if (!res.ok || !json) {
        throw new Error((json as any)?.error || 'Falha ao exportar detalhamento.');
      }
      const mapped = json.rows.map((row) => {
        const obj: Record<string, any> = {};
        for (const col of json.columns) {
          obj[col.label] = row[col.key] ?? '';
        }
        return obj;
      });
      const wb = XLSX.utils.book_new();
      const ws = XLSX.utils.json_to_sheet(mapped.length > 0 ? mapped : [{ Aviso: 'Sem registros para os filtros atuais' }]);
      XLSX.utils.book_append_sheet(wb, ws, 'Detalhamento');
      XLSX.writeFile(wb, `bi_drilldown_${tipo}_${areaSigla.toLowerCase()}.xlsx`);
      toast.success('Detalhamento Exportado', `${json.rows.length} registro(s) exportado(s) em Excel.`);
    } catch (err: any) {
      toast.error('Erro na Exportação', err?.message || 'Não foi possível exportar os registros.');
    } finally {
      setExporting(false);
    }
  };

  const renderCell = (col: BIDrilldownResponse['columns'][number], value: any) => {
    if (col.format === 'currency') return <span className="font-mono tabular-nums font-semibold text-slate-900">{formatBRL(value)}</span>;
    if (col.format === 'number') return <span className="font-mono tabular-nums text-slate-800">{formatNum(value)}</span>;
    if (col.format === 'date') return <span className="font-mono tabular-nums text-slate-700">{formatDateBR(value)}</span>;
    if (col.format === 'status') {
      const s = String(value ?? '—');
      const upper = s.toUpperCase();
      let color = 'bg-slate-100 text-slate-700 border-slate-200';
      if (upper.includes('VENCID') || upper.includes('RUIM') || upper.includes('NÃO ATEND') || upper.includes('SEM MOVIMENT')) {
        color = 'bg-rose-50 text-rose-800 border-rose-200';
      } else if (upper.includes('30D') || upper.includes('CRITICO') || upper.includes('SEPARAÇÃO') || upper.includes('ABERTA') || upper.includes('BOM') || upper.includes('DIFERENÇA')) {
        color = 'bg-amber-50 text-amber-800 border-amber-200';
      } else if (upper.includes('ATENDID') || upper.includes('ÓTIMO') || upper.includes('FECHADA') || upper === 'A') {
        color = 'bg-emerald-50 text-emerald-800 border-emerald-200';
      } else if (upper === 'N/I') {
        color = 'bg-slate-100 text-slate-500 border-slate-200';
      }
      return (
        <span className={`inline-block px-2 py-0.5 rounded border text-[11px] font-semibold ${color}`}>
          {s}
        </span>
      );
    }
    return <span className="text-slate-800">{value ?? '—'}</span>;
  };

  return (
    <div className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-4">
      <div className="bg-white border border-slate-200 rounded-2xl w-full max-w-6xl max-h-[90vh] flex flex-col shadow-2xl overflow-hidden">
        {/* Header */}
        <div className="px-5 py-4 border-b border-slate-200 flex items-center justify-between gap-3 bg-slate-50">
          <div className="min-w-0">
            <h3 className="text-base font-bold text-slate-900 truncate">
              {data?.titulo || 'Detalhamento Analítico — Dashboard BI'}
            </h3>
            <p className="text-xs text-slate-600 flex items-center gap-1.5 mt-0.5 truncate">
              <Database className="w-3.5 h-3.5 text-[#00237D] shrink-0" />
              <span>Origem: {data?.origem_dados || `Área ${areaSigla} (Somente Leitura)`}</span>
              {data && (
                <>
                  <span aria-hidden="true" className="mx-1">·</span>
                  <span className="font-mono tabular-nums font-semibold text-[#00237D]">
                    {data.total} registro(s)
                  </span>
                </>
              )}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-2 rounded-lg text-slate-500 hover:text-slate-900 hover:bg-slate-200/60 transition-colors cursor-pointer shrink-0"
            title="Fechar detalhamento"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Barra de busca e exportação */}
        <div className="px-5 py-3 border-b border-slate-200 flex flex-col sm:flex-row sm:items-center justify-between gap-3 bg-white">
          <form
            onSubmit={(e) => {
              e.preventDefault();
              setSearchApplied(searchInput.trim());
              setPage(1);
            }}
            className="flex items-center gap-2 flex-1 max-w-md"
          >
            <div className="relative flex-1">
              <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={searchInput}
                onChange={(e) => setSearchInput(e.target.value)}
                placeholder="Buscar nos registros filtrados..."
                className="w-full pl-8 pr-3 py-1.5 rounded-lg border border-slate-300 text-xs text-slate-900 placeholder-slate-400 focus:outline-none focus:border-[#00237D]"
              />
            </div>
            <button
              type="submit"
              className="px-3 py-1.5 rounded-lg bg-[#00237D] hover:bg-[#001a5e] text-white text-xs font-semibold cursor-pointer whitespace-nowrap"
            >
              Filtrar
            </button>
            {searchApplied && (
              <button
                type="button"
                onClick={() => {
                  setSearchInput('');
                  setSearchApplied('');
                  setPage(1);
                }}
                className="px-2.5 py-1.5 rounded-lg border border-slate-200 text-slate-600 hover:bg-slate-50 text-xs font-medium cursor-pointer"
              >
                Limpar
              </button>
            )}
          </form>

          <button
            type="button"
            onClick={handleExportDrilldownXlsx}
            disabled={loading || exporting || !data || data.total === 0}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-emerald-200 bg-emerald-50 hover:bg-emerald-100 text-emerald-800 text-xs font-semibold cursor-pointer disabled:opacity-50 whitespace-nowrap self-start sm:self-auto"
          >
            <FileSpreadsheet className="w-3.5 h-3.5" />
            <span>{exporting ? 'Exportando...' : 'Exportar Detalhamento (.xlsx)'}</span>
          </button>
        </div>

        {/* Conteúdo */}
        <div className="flex-1 overflow-auto p-5 bg-white">
          {loading && (
            <div className="py-12 text-center text-xs text-slate-500">
              Carregando registros analíticos...
            </div>
          )}

          {errorMsg && !loading && (
            <div className="p-4 rounded-xl border border-rose-200 bg-rose-50 text-rose-800 text-xs flex items-center gap-2">
              <AlertTriangle className="w-4 h-4 shrink-0 text-rose-600" />
              <span>{errorMsg}</span>
            </div>
          )}

          {!loading && !errorMsg && data && data.rows.length === 0 && (
            <div className="py-12 text-center text-xs text-slate-500">
              Nenhum registro encontrado para os filtros aplicados.
            </div>
          )}

          {!loading && !errorMsg && data && data.rows.length > 0 && (
            <table className="w-full text-xs border-collapse">
              <thead className="sticky top-0 bg-slate-50 border-b border-slate-200">
                <tr className="text-left text-[11px] uppercase tracking-wider text-slate-600">
                  {data.columns.map((col) => (
                    <th
                      key={col.key}
                      className={`py-2.5 px-2.5 font-semibold whitespace-nowrap ${
                        col.align === 'right' ? 'text-right' : col.align === 'center' ? 'text-center' : 'text-left'
                      }`}
                    >
                      <button
                        type="button"
                        onClick={() => handleSort(col.key)}
                        className="inline-flex items-center gap-1 hover:text-[#00237D] cursor-pointer"
                      >
                        <span>{col.label}</span>
                        <ArrowUpDown className={`w-3 h-3 ${sortBy === col.key ? 'text-[#00237D]' : 'text-slate-400'}`} />
                      </button>
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200">
                {data.rows.map((row, idx) => (
                  <tr key={row.id ?? idx} className="hover:bg-slate-50/80">
                    {data.columns.map((col) => (
                      <td
                        key={col.key}
                        className={`py-2.5 px-2.5 ${
                          col.align === 'right' ? 'text-right' : col.align === 'center' ? 'text-center' : 'text-left'
                        }`}
                      >
                        {renderCell(col, row[col.key])}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>

        {/* Paginação */}
        {data && data.total_pages > 1 && (
          <div className="px-5 py-3 border-t border-slate-200 bg-slate-50 flex items-center justify-between text-xs text-slate-600">
            <span className="font-mono tabular-nums">
              Página {data.page} de {data.total_pages} ({data.total} registros)
            </span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={data.page <= 1 || loading}
                onClick={() => setPage((p) => Math.max(1, p - 1))}
                className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border border-slate-200 bg-white hover:bg-slate-100 disabled:opacity-50 cursor-pointer"
              >
                <ChevronLeft className="w-3.5 h-3.5" />
                <span>Anterior</span>
              </button>
              <button
                type="button"
                disabled={data.page >= data.total_pages || loading}
                onClick={() => setPage((p) => Math.min(data.total_pages, p + 1))}
                className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border border-slate-200 bg-white hover:bg-slate-100 disabled:opacity-50 cursor-pointer"
              >
                <span>Próxima</span>
                <ChevronRight className="w-3.5 h-3.5" />
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
};

import React, { useState, useEffect, useMemo, useCallback } from 'react';
import {
  ArrowLeftRight,
  Search,
  X,
  Maximize2,
  Minimize2,
  ChevronLeft,
  ChevronRight,
  ChevronsLeft,
  ChevronsRight,
  ArrowUpDown,
  ArrowUp,
  ArrowDown,
  AlertTriangle,
  CheckCircle2,
  Loader2,
  Layers,
  ListChecks,
  RotateCcw,
  ShieldCheck,
  Info,
} from 'lucide-react';
import type {
  GrupoProduto,
  SubgrupoProduto,
  ProdutoTransferenciaItem,
  Usuario,
} from '../types/index.ts';
import { getAuthHeaders } from '../utils/apiUtils.ts';
import { useToast } from '../context/ToastContext.tsx';

interface TransferirProdutosGrupoModalProps {
  isOpen: boolean;
  initialMode: 'transfer' | 'view';
  grupoOrigem: GrupoProduto | null;
  initialSubgrupoFilterId?: number | null;
  grupos: GrupoProduto[];
  subgrupos: SubgrupoProduto[];
  currentUser: Usuario | null;
  canEdit: boolean;
  onClose: () => void;
  onTransferSuccess: () => void;
}

type SortField = 'codigo' | 'nome' | 'subgrupo' | 'unidade_medida' | 'tipo' | 'ativo';

function makeIdempotencyKey(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

export const TransferirProdutosGrupoModal: React.FC<TransferirProdutosGrupoModalProps> = ({
  isOpen,
  initialMode,
  grupoOrigem,
  initialSubgrupoFilterId = null,
  grupos,
  subgrupos,
  currentUser,
  canEdit,
  onClose,
  onTransferSuccess,
}) => {
  const { toast } = useToast();

  const [mode, setMode] = useState<'transfer' | 'view'>(initialMode);
  const [isMaximized, setIsMaximized] = useState(false);

  // Área operacional sendo consultada/transferida
  const availableAreas = useMemo(() => {
    if (currentUser?.areas_liberadas && currentUser.areas_liberadas.length > 0) {
      return currentUser.areas_liberadas;
    }
    const activeSigla =
      currentUser?.area_sigla ||
      sessionStorage.getItem('multi_almox_area_sigla') ||
      localStorage.getItem('multi_almox_area_sigla') ||
      'ALM';
    return [{ id: currentUser?.area_id || 1, sigla: activeSigla, nome: currentUser?.area_nome || activeSigla }];
  }, [currentUser]);

  const defaultAreaSigla = useMemo(() => {
    return String(
      currentUser?.area_sigla ||
        sessionStorage.getItem('multi_almox_area_sigla') ||
        localStorage.getItem('multi_almox_area_sigla') ||
        availableAreas[0]?.sigla ||
        'ALM'
    ).toUpperCase();
  }, [currentUser, availableAreas]);

  const [selectedAreaSigla, setSelectedAreaSigla] = useState<string>(defaultAreaSigla);

  // Filtros e ordenação da tabela paginada
  const [buscaCodigo, setBuscaCodigo] = useState('');
  const [buscaNome, setBuscaNome] = useState('');
  const [filtroSubgrupo, setFiltroSubgrupo] = useState<string>(
    initialSubgrupoFilterId ? String(initialSubgrupoFilterId) : 'todos'
  );
  const [filtroAtivo, setFiltroAtivo] = useState<'todos' | '1' | '0'>('todos');
  const [sortBy, setSortBy] = useState<SortField>('codigo');
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('asc');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(25);

  // Dados carregados do backend
  const [items, setItems] = useState<ProdutoTransferenciaItem[]>([]);
  const [totalFiltered, setTotalFiltered] = useState(0);
  const [totalPages, setTotalPages] = useState(1);
  const [grupoHeaderStats, setGrupoHeaderStats] = useState<{
    total_produtos_area: number;
    total_ativos_area: number;
    total_inativos_area: number;
    total_subgrupos: number;
  }>({
    total_produtos_area: 0,
    total_ativos_area: 0,
    total_inativos_area: 0,
    total_subgrupos: 0,
  });
  const [subgruposOrigemList, setSubgruposOrigemList] = useState<Array<{ id: number; codigo?: string; nome: string }>>([]);
  const [isLoading, setIsLoading] = useState(false);
  const [isSelectingBulk, setIsSelectingBulk] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  // Seleção persistente entre páginas: Map<produto_id, { version_signature, tipo }>
  const [selectedMap, setSelectedMap] = useState<Map<number, { version_signature: string; tipo: string }>>(new Map());
  const [selectionScopeLabel, setSelectionScopeLabel] = useState<string>('Seleção manual');

  // Destino da transferência (§5.3)
  const [grupoDestinoId, setGrupoDestinoId] = useState<string>('');
  const [subgrupoDestinoId, setSubgrupoDestinoId] = useState<string>(''); // '' = SEM SUBGRUPO

  // Etapa de confirmação explícita (§5.4)
  const [isConfirmStepOpen, setIsConfirmStepOpen] = useState(false);
  const [confirmIdempotencyKey, setConfirmIdempotencyKey] = useState<string>('');
  const [isExecutingTransfer, setIsExecutingTransfer] = useState(false);

  // Reset ao abrir modal ou trocar grupoOrigem
  useEffect(() => {
    if (isOpen && grupoOrigem) {
      setMode(initialMode);
      setSelectedAreaSigla(defaultAreaSigla);
      setBuscaCodigo('');
      setBuscaNome('');
      setFiltroSubgrupo(initialSubgrupoFilterId ? String(initialSubgrupoFilterId) : 'todos');
      setFiltroAtivo('todos');
      setSortBy('codigo');
      setSortDir('asc');
      setPage(1);
      setSelectedMap(new Map());
      setSelectionScopeLabel('Seleção manual');
      setGrupoDestinoId('');
      setSubgrupoDestinoId('');
      setIsConfirmStepOpen(false);
      setErrorMsg(null);
    }
  }, [isOpen, grupoOrigem?.id, initialMode, initialSubgrupoFilterId, defaultAreaSigla]);

  // Sempre que o grupo de destino mudar, limpa imediatamente o subgrupo de destino (nunca mantém subgrupo da origem!)
  const handleChangeGrupoDestino = (newGrupoId: string) => {
    setGrupoDestinoId(newGrupoId);
    setSubgrupoDestinoId('');
    setErrorMsg(null);
  };

  // Subgrupos disponíveis EXCLUSIVAMENTE pertencentes ao grupo de destino selecionado (§5.3)
  const subgruposDestinoDisponiveis = useMemo(() => {
    if (!grupoDestinoId) return [];
    const gid = Number(grupoDestinoId);
    return subgrupos.filter((sg) => Number(sg.grupo_id || 0) === gid && sg.ativo !== 0);
  }, [subgrupos, grupoDestinoId]);

  const fetchProdutos = useCallback(async () => {
    if (!isOpen || !grupoOrigem) return;
    try {
      setIsLoading(true);
      setErrorMsg(null);
      const qs = new URLSearchParams({
        area: selectedAreaSigla,
        page: String(page),
        page_size: String(pageSize),
        sort_by: sortBy,
        sort_dir: sortDir,
        subgrupo_id: filtroSubgrupo,
        ativo: filtroAtivo,
      });
      if (buscaCodigo.trim()) qs.set('busca_codigo', buscaCodigo.trim());
      if (buscaNome.trim()) qs.set('busca_nome', buscaNome.trim());

      const res = await fetch(`/api/grupos-produtos/${grupoOrigem.id}/produtos?${qs.toString()}`, {
        headers: getAuthHeaders({ 'X-Area-Sigla': selectedAreaSigla }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data.error || 'Erro ao carregar produtos vinculados ao grupo.');
      }

      setItems(Array.isArray(data.items) ? data.items : []);
      setTotalFiltered(Number(data.paginacao?.total || 0));
      setTotalPages(Number(data.paginacao?.total_pages || 1));
      if (data.grupo) {
        setGrupoHeaderStats({
          total_produtos_area: Number(data.grupo.total_produtos_area || 0),
          total_ativos_area: Number(data.grupo.total_ativos_area || 0),
          total_inativos_area: Number(data.grupo.total_inativos_area || 0),
          total_subgrupos: Number(data.grupo.total_subgrupos || 0),
        });
      }
      if (Array.isArray(data.subgrupos_origem)) {
        setSubgruposOrigemList(data.subgrupos_origem);
      }
    } catch (err: any) {
      setErrorMsg(err.message || 'Falha ao consultar produtos do grupo.');
    } finally {
      setIsLoading(false);
    }
  }, [
    isOpen,
    grupoOrigem,
    selectedAreaSigla,
    page,
    pageSize,
    sortBy,
    sortDir,
    filtroSubgrupo,
    filtroAtivo,
    buscaCodigo,
    buscaNome,
  ]);

  useEffect(() => {
    fetchProdutos();
  }, [fetchProdutos]);

  const grupoDestinoObj = useMemo(
    () => grupos.find((g) => g.id === Number(grupoDestinoId)) || null,
    [grupos, grupoDestinoId]
  );

  const subgrupoDestinoObj = useMemo(
    () => (subgrupoDestinoId ? subgruposDestinoDisponiveis.find((s) => s.id === Number(subgrupoDestinoId)) || null : null),
    [subgruposDestinoDisponiveis, subgrupoDestinoId]
  );

  // Contagem de produtos selecionados cujo tipo difere do tipo_padrao do grupo de destino
  const divergenciaTipoCount = useMemo(() => {
    if (!grupoDestinoObj) return 0;
    let count = 0;
    for (const entry of selectedMap.values()) {
      if (entry.tipo !== grupoDestinoObj.tipo_padrao) {
        count++;
      }
    }
    return count;
  }, [selectedMap, grupoDestinoObj]);

  if (!isOpen || !grupoOrigem) return null;

  const handleSort = (field: SortField) => {
    if (sortBy === field) {
      setSortDir((prev) => (prev === 'asc' ? 'desc' : 'asc'));
    } else {
      setSortBy(field);
      setSortDir('asc');
    }
    setPage(1);
  };

  const renderSortIcon = (field: SortField) => {
    if (sortBy !== field) return <ArrowUpDown className="w-3.5 h-3.5 text-slate-400" />;
    return sortDir === 'asc' ? (
      <ArrowUp className="w-3.5 h-3.5 text-teal-700" />
    ) : (
      <ArrowDown className="w-3.5 h-3.5 text-teal-700" />
    );
  };

  const handleChangeArea = (novaArea: string) => {
    setSelectedAreaSigla(novaArea);
    setPage(1);
    setSelectedMap(new Map());
    setSelectionScopeLabel('Seleção manual');
    setErrorMsg(null);
  };

  const handleToggleItem = (item: ProdutoTransferenciaItem) => {
    setSelectedMap((prev) => {
      const next = new Map(prev);
      if (next.has(item.id)) {
        next.delete(item.id);
      } else {
        next.set(item.id, { version_signature: item.version_signature, tipo: item.tipo });
      }
      return next;
    });
    setSelectionScopeLabel('Seleção personalizada');
  };

  const allCurrentPageSelected = items.length > 0 && items.every((it) => selectedMap.has(it.id));

  const handleToggleCurrentPage = () => {
    setSelectedMap((prev) => {
      const next = new Map(prev);
      if (allCurrentPageSelected) {
        for (const it of items) {
          next.delete(it.id);
        }
      } else {
        for (const it of items) {
          next.set(it.id, { version_signature: it.version_signature, tipo: it.tipo });
        }
      }
      return next;
    });
    setSelectionScopeLabel(allCurrentPageSelected ? 'Seleção manual' : `Página ${page} adicionada`);
  };

  const handleSelectPageOnly = () => {
    const next = new Map<number, { version_signature: string; tipo: string }>();
    for (const it of items) {
      next.set(it.id, { version_signature: it.version_signature, tipo: it.tipo });
    }
    setSelectedMap(next);
    setSelectionScopeLabel(`Apenas página atual (${items.length})`);
  };

  const handleSelectBulkFromBackend = async (selectionMode: 'ids_filtrados' | 'ids_grupo') => {
    try {
      setIsSelectingBulk(true);
      setErrorMsg(null);
      const qs = new URLSearchParams({
        area: selectedAreaSigla,
        selection_mode: selectionMode,
        subgrupo_id: filtroSubgrupo,
        ativo: filtroAtivo,
      });
      if (buscaCodigo.trim()) qs.set('busca_codigo', buscaCodigo.trim());
      if (buscaNome.trim()) qs.set('busca_nome', buscaNome.trim());

      const res = await fetch(`/api/grupos-produtos/${grupoOrigem.id}/produtos?${qs.toString()}`, {
        headers: getAuthHeaders({ 'X-Area-Sigla': selectedAreaSigla }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data.error || 'Erro ao selecionar lote de produtos.');
      }

      const next = new Map<number, { version_signature: string; tipo: string }>();
      for (const entry of data.items || []) {
        next.set(Number(entry.id), {
          version_signature: String(entry.version_signature),
          tipo: String(entry.tipo || 'consumivel'),
        });
      }
      setSelectedMap(next);
      setSelectionScopeLabel(
        selectionMode === 'ids_grupo'
          ? `Todos os produtos do grupo na área ${selectedAreaSigla} (${next.size})`
          : `Todos os resultados filtrados (${next.size})`
      );
    } catch (err: any) {
      setErrorMsg(err.message || 'Falha ao carregar seleção em massa.');
    } finally {
      setIsSelectingBulk(false);
    }
  };

  const handleClearSelection = () => {
    setSelectedMap(new Map());
    setSelectionScopeLabel('Nenhum selecionado');
  };

  const handleLimparFiltros = () => {
    setBuscaCodigo('');
    setBuscaNome('');
    setFiltroSubgrupo('todos');
    setFiltroAtivo('todos');
    setPage(1);
  };

  const handleAbrirConfirmacao = () => {
    setErrorMsg(null);
    if (selectedMap.size === 0) {
      setErrorMsg('Selecione ao menos um produto na tabela para realizar a transferência.');
      return;
    }
    if (!grupoDestinoId) {
      setErrorMsg('Selecione o grupo de destino antes de avançar para a confirmação.');
      return;
    }
    setConfirmIdempotencyKey(makeIdempotencyKey('TRF-PROD'));
    setIsConfirmStepOpen(true);
  };

  const handleConfirmarTransferencia = async () => {
    if (!grupoDestinoObj || selectedMap.size === 0 || isExecutingTransfer) return;

    try {
      setIsExecutingTransfer(true);
      setErrorMsg(null);

      const produtoIds = Array.from(selectedMap.keys());
      const expectedVersions = Array.from(selectedMap.values()).map((v) => v.version_signature);

      const res = await fetch('/api/grupos-produtos/transferir-produtos', {
        method: 'POST',
        headers: getAuthHeaders({
          'Content-Type': 'application/json',
          'X-Area-Sigla': selectedAreaSigla,
        }),
        body: JSON.stringify({
          area_sigla: selectedAreaSigla,
          grupo_origem_id: grupoOrigem.id,
          grupo_destino_id: grupoDestinoObj.id,
          subgrupo_destino_id: subgrupoDestinoObj ? subgrupoDestinoObj.id : null,
          produto_ids: produtoIds,
          expected_versions: expectedVersions,
          confirmado: true,
          idempotency_key: confirmIdempotencyKey,
        }),
      });

      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data.error || 'Falha ao executar transferência em massa.');
      }

      toast.success(data.message || `${produtoIds.length} produto(s) transferido(s) com sucesso.`);
      setIsConfirmStepOpen(false);
      setSelectedMap(new Map());
      setSelectionScopeLabel('Seleção manual');
      onTransferSuccess();
      fetchProdutos();
    } catch (err: any) {
      setErrorMsg(err.message || 'Erro ao executar transferência de produtos.');
      setIsConfirmStepOpen(false);
    } finally {
      setIsExecutingTransfer(false);
    }
  };

  const hasActiveFilters =
    buscaCodigo.trim() !== '' ||
    buscaNome.trim() !== '' ||
    filtroSubgrupo !== 'todos' ||
    filtroAtivo !== 'todos';

  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center p-2 sm:p-4 bg-slate-900/70 backdrop-blur-xs">
      <div
        className={`bg-white rounded-xl shadow-2xl border border-slate-200 flex flex-col overflow-hidden transition-opacity ${
          isMaximized
            ? 'w-[99vw] h-[97vh]'
            : 'w-[95vw] max-w-[1440px] h-[90vh]'
        }`}
      >
        {/* 5.1 CABEÇALHO FIXO — DADOS DO GRUPO DE ORIGEM */}
        <div className="px-5 py-3.5 bg-slate-900 text-white flex flex-wrap items-center justify-between gap-4 border-b border-slate-800 shrink-0">
          <div className="flex items-center gap-3 min-w-0">
            <div className="w-10 h-10 rounded-lg bg-teal-500/20 border border-teal-400/30 flex items-center justify-center text-teal-400 shrink-0">
              <ArrowLeftRight className="w-5 h-5" />
            </div>
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2 text-xs text-slate-300">
                <span className="font-mono font-semibold text-teal-300">
                  {grupoOrigem.codigo || `GRP-${grupoOrigem.id}`}
                </span>
                <span aria-hidden="true">·</span>
                <span>
                  {mode === 'transfer'
                    ? 'Transferência de Produtos entre Grupos e Subgrupos'
                    : 'Consulta de Produtos Vinculados ao Grupo'}
                </span>
              </div>
              <h2 className="text-base font-bold text-white truncate">
                {grupoOrigem.nome}
              </h2>
            </div>
          </div>

          {/* Métricas do Grupo de Origem + Seletor de Área Operacional + Ações de Janela */}
          <div className="flex flex-wrap items-center gap-4">
            <div className="flex items-center gap-3 text-xs text-slate-300 tabular-nums">
              <span>
                Produtos na área ({selectedAreaSigla}):{' '}
                <strong className="text-white font-semibold">{grupoHeaderStats.total_produtos_area}</strong>
              </span>
              <span aria-hidden="true">·</span>
              <span>
                Subgrupos vinculados:{' '}
                <strong className="text-white font-semibold">{grupoHeaderStats.total_subgrupos}</strong>
              </span>
            </div>

            {availableAreas.length > 1 && (
              <div className="flex items-center gap-1.5">
                <label className="text-xs text-slate-300 whitespace-nowrap">Área:</label>
                <select
                  value={selectedAreaSigla}
                  onChange={(e) => handleChangeArea(e.target.value)}
                  disabled={isExecutingTransfer}
                  className="px-2.5 py-1.5 rounded-lg bg-slate-800 border border-slate-700 text-xs font-semibold text-white focus:border-teal-400 cursor-pointer"
                >
                  {availableAreas.map((a) => (
                    <option key={a.sigla} value={a.sigla}>
                      {a.sigla} — {a.nome}
                    </option>
                  ))}
                </select>
              </div>
            )}

            {mode === 'view' && canEdit && (
              <button
                type="button"
                onClick={() => setMode('transfer')}
                className="px-3 py-1.5 rounded-lg bg-teal-600 hover:bg-teal-500 text-white text-xs font-semibold flex items-center gap-1.5 transition-colors cursor-pointer whitespace-nowrap shrink-0"
              >
                <ArrowLeftRight className="w-3.5 h-3.5" />
                <span>Habilitar Transferência</span>
              </button>
            )}

            <div className="flex items-center gap-1">
              <button
                type="button"
                onClick={() => setIsMaximized((v) => !v)}
                className="p-2 rounded-lg text-slate-300 hover:text-white hover:bg-slate-800 transition-colors cursor-pointer"
                title={isMaximized ? 'Restaurar tamanho da janela' : 'Maximizar janela'}
              >
                {isMaximized ? <Minimize2 className="w-4 h-4" /> : <Maximize2 className="w-4 h-4" />}
              </button>
              <button
                type="button"
                onClick={onClose}
                disabled={isExecutingTransfer}
                className="p-2 rounded-lg text-slate-300 hover:text-white hover:bg-slate-800 transition-colors cursor-pointer disabled:opacity-50"
                title="Fechar janela"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
          </div>
        </div>

        {/* BARRA DE PESQUISA, FILTROS E SELEÇÃO EM LOTE (§5.2) */}
        <div className="px-5 py-3 bg-slate-50 border-b border-slate-200 space-y-2.5 shrink-0">
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-12 gap-2.5">
            <div className="lg:col-span-2 relative">
              <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="text"
                value={buscaCodigo}
                onChange={(e) => {
                  setBuscaCodigo(e.target.value);
                  setPage(1);
                }}
                placeholder="Buscar código..."
                className="w-full pl-8 pr-2.5 py-1.5 bg-white border border-slate-300 rounded-lg text-xs font-mono text-slate-800 focus:border-teal-600 focus:outline-none"
              />
            </div>

            <div className="lg:col-span-4 relative">
              <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="text"
                value={buscaNome}
                onChange={(e) => {
                  setBuscaNome(e.target.value);
                  setPage(1);
                }}
                placeholder="Buscar descrição ou especificação do produto..."
                className="w-full pl-8 pr-2.5 py-1.5 bg-white border border-slate-300 rounded-lg text-xs text-slate-800 focus:border-teal-600 focus:outline-none"
              />
            </div>

            <div className="lg:col-span-3">
              <select
                value={filtroSubgrupo}
                onChange={(e) => {
                  setFiltroSubgrupo(e.target.value);
                  setPage(1);
                }}
                className="w-full px-2.5 py-1.5 bg-white border border-slate-300 rounded-lg text-xs text-slate-800 focus:border-teal-600 focus:outline-none"
              >
                <option value="todos">Subgrupo atual: Todos</option>
                <option value="sem_subgrupo">Somente Sem Subgrupo</option>
                {subgruposOrigemList.map((sg) => (
                  <option key={sg.id} value={String(sg.id)}>
                    {sg.codigo ? `${sg.codigo} — ` : ''}{sg.nome}
                  </option>
                ))}
              </select>
            </div>

            <div className="lg:col-span-2">
              <select
                value={filtroAtivo}
                onChange={(e) => {
                  setFiltroAtivo(e.target.value as any);
                  setPage(1);
                }}
                className="w-full px-2.5 py-1.5 bg-white border border-slate-300 rounded-lg text-xs text-slate-800 focus:border-teal-600 focus:outline-none"
              >
                <option value="todos">Situação: Todos</option>
                <option value="1">Somente Ativos</option>
                <option value="0">Somente Inativos</option>
              </select>
            </div>

            <div className="lg:col-span-1 flex items-center justify-end gap-1.5">
              <select
                value={pageSize}
                onChange={(e) => {
                  setPageSize(Number(e.target.value));
                  setPage(1);
                }}
                title="Itens por página"
                className="px-2 py-1.5 bg-white border border-slate-300 rounded-lg text-xs text-slate-700 tabular-nums focus:border-teal-600"
              >
                <option value={25}>25/pág</option>
                <option value={50}>50/pág</option>
                <option value={100}>100/pág</option>
              </select>
              {hasActiveFilters && (
                <button
                  type="button"
                  onClick={handleLimparFiltros}
                  title="Limpar filtros de pesquisa"
                  className="p-1.5 rounded-lg border border-slate-300 bg-white hover:bg-slate-100 text-slate-600 transition-colors cursor-pointer"
                >
                  <RotateCcw className="w-3.5 h-3.5" />
                </button>
              )}
            </div>
          </div>

          {/* Controles diferenciados de seleção em lote + Contador permanente (§5.2 e §13) */}
          {mode === 'transfer' && canEdit && (
            <div className="flex flex-wrap items-center justify-between gap-2 pt-1 border-t border-slate-200/80">
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  disabled={items.length === 0 || isSelectingBulk}
                  onClick={handleSelectPageOnly}
                  className="px-2.5 py-1 rounded-md border border-slate-300 bg-white hover:bg-slate-100 text-slate-700 text-xs font-medium transition-colors cursor-pointer disabled:opacity-50 whitespace-nowrap shrink-0 tabular-nums"
                >
                  Selecionar página atual ({items.length})
                </button>

                <button
                  type="button"
                  disabled={totalFiltered === 0 || isSelectingBulk}
                  onClick={() => handleSelectBulkFromBackend('ids_filtrados')}
                  className="px-2.5 py-1 rounded-md border border-teal-300 bg-teal-50 hover:bg-teal-100 text-teal-900 text-xs font-medium transition-colors cursor-pointer disabled:opacity-50 whitespace-nowrap shrink-0 tabular-nums"
                >
                  {isSelectingBulk ? 'Selecionando...' : `Selecionar todos os filtrados (${totalFiltered})`}
                </button>

                <button
                  type="button"
                  disabled={grupoHeaderStats.total_produtos_area === 0 || isSelectingBulk}
                  onClick={() => handleSelectBulkFromBackend('ids_grupo')}
                  className="px-2.5 py-1 rounded-md border border-slate-300 bg-white hover:bg-slate-100 text-slate-800 text-xs font-medium transition-colors cursor-pointer disabled:opacity-50 whitespace-nowrap shrink-0 tabular-nums"
                >
                  Selecionar todo o grupo na área ({grupoHeaderStats.total_produtos_area})
                </button>

                {selectedMap.size > 0 && (
                  <button
                    type="button"
                    onClick={handleClearSelection}
                    className="px-2.5 py-1 rounded-md text-rose-700 hover:bg-rose-50 text-xs font-medium transition-colors cursor-pointer whitespace-nowrap shrink-0"
                  >
                    Limpar seleção
                  </button>
                )}
              </div>

              <div className="flex items-center gap-2 text-xs tabular-nums">
                <ListChecks className="w-4 h-4 text-teal-700 shrink-0" />
                <span className="font-semibold text-slate-900">
                  {selectedMap.size} produto(s) selecionado(s)
                </span>
                <span className="text-slate-400" aria-hidden="true">·</span>
                <span className="text-slate-500">{selectionScopeLabel}</span>
              </div>
            </div>
          )}
        </div>

        {errorMsg && (
          <div className="mx-5 mt-3 px-3.5 py-2.5 bg-rose-50 border border-rose-200 text-rose-800 rounded-lg text-xs flex items-center justify-between gap-2 shrink-0">
            <div className="flex items-center gap-2">
              <AlertTriangle className="w-4 h-4 text-rose-600 shrink-0" />
              <span>{errorMsg}</span>
            </div>
            <button
              type="button"
              onClick={() => setErrorMsg(null)}
              className="text-rose-500 hover:text-rose-800 cursor-pointer"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        )}

        {/* CORPO CENTRAL COM ROLAGEM PRÓPRIA E CABEÇALHO DA TABELA FIXO (§13) */}
        <div className="flex-1 overflow-auto px-5 py-3">
          <div className="border border-slate-200 rounded-lg overflow-hidden bg-white">
            <table className="w-full text-left text-xs border-collapse">
              <thead className="bg-slate-100 text-slate-700 font-semibold border-b border-slate-200 sticky top-0 z-10">
                <tr>
                  {mode === 'transfer' && canEdit && (
                    <th className="py-2.5 px-3 w-10 text-center">
                      <input
                        type="checkbox"
                        checked={allCurrentPageSelected}
                        onChange={handleToggleCurrentPage}
                        disabled={items.length === 0}
                        title="Marcar/desmarcar produtos desta página"
                        className="w-4 h-4 rounded border-slate-300 text-teal-700 focus:ring-teal-600 cursor-pointer"
                      />
                    </th>
                  )}
                  <th className="py-2.5 px-3 w-32">
                    <button
                      type="button"
                      onClick={() => handleSort('codigo')}
                      className="inline-flex items-center gap-1 hover:text-teal-800 cursor-pointer whitespace-nowrap"
                    >
                      <span>Código</span>
                      {renderSortIcon('codigo')}
                    </button>
                  </th>
                  <th className="py-2.5 px-3">
                    <button
                      type="button"
                      onClick={() => handleSort('nome')}
                      className="inline-flex items-center gap-1 hover:text-teal-800 cursor-pointer whitespace-nowrap"
                    >
                      <span>Descrição do Produto</span>
                      {renderSortIcon('nome')}
                    </button>
                  </th>
                  <th className="py-2.5 px-3 w-44">Grupo Atual</th>
                  <th className="py-2.5 px-3 w-44">
                    <button
                      type="button"
                      onClick={() => handleSort('subgrupo')}
                      className="inline-flex items-center gap-1 hover:text-teal-800 cursor-pointer whitespace-nowrap"
                    >
                      <span>Subgrupo Atual</span>
                      {renderSortIcon('subgrupo')}
                    </button>
                  </th>
                  <th className="py-2.5 px-3 w-20 text-center">
                    <button
                      type="button"
                      onClick={() => handleSort('unidade_medida')}
                      className="inline-flex items-center gap-1 hover:text-teal-800 cursor-pointer whitespace-nowrap"
                    >
                      <span>Unid.</span>
                      {renderSortIcon('unidade_medida')}
                    </button>
                  </th>
                  <th className="py-2.5 px-3 w-32">
                    <button
                      type="button"
                      onClick={() => handleSort('tipo')}
                      className="inline-flex items-center gap-1 hover:text-teal-800 cursor-pointer whitespace-nowrap"
                    >
                      <span>Tipo</span>
                      {renderSortIcon('tipo')}
                    </button>
                  </th>
                  <th className="py-2.5 px-3 w-24">
                    <button
                      type="button"
                      onClick={() => handleSort('ativo')}
                      className="inline-flex items-center gap-1 hover:text-teal-800 cursor-pointer whitespace-nowrap"
                    >
                      <span>Situação</span>
                      {renderSortIcon('ativo')}
                    </button>
                  </th>
                  <th className="py-2.5 px-3 w-20 text-center">Área</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {isLoading ? (
                  <tr>
                    <td colSpan={9} className="py-12 text-center text-slate-500">
                      <div className="inline-flex items-center gap-2">
                        <Loader2 className="w-4 h-4 animate-spin text-teal-700" />
                        <span>Carregando produtos vinculados...</span>
                      </div>
                    </td>
                  </tr>
                ) : items.length > 0 ? (
                  items.map((item) => {
                    const isChecked = selectedMap.has(item.id);
                    return (
                      <tr
                        key={item.id}
                        onClick={() => {
                          if (mode === 'transfer' && canEdit) handleToggleItem(item);
                        }}
                        className={`transition-colors ${
                          mode === 'transfer' && canEdit ? 'cursor-pointer' : ''
                        } ${isChecked ? 'bg-teal-50/70 hover:bg-teal-50' : 'hover:bg-slate-50'}`}
                      >
                        {mode === 'transfer' && canEdit && (
                          <td
                            className="py-2 px-3 text-center"
                            onClick={(e) => e.stopPropagation()}
                          >
                            <input
                              type="checkbox"
                              checked={isChecked}
                              onChange={() => handleToggleItem(item)}
                              className="w-4 h-4 rounded border-slate-300 text-teal-700 focus:ring-teal-600 cursor-pointer"
                            />
                          </td>
                        )}
                        <td className="py-2 px-3 font-mono font-semibold text-slate-800 tabular-nums whitespace-nowrap">
                          {item.codigo}
                        </td>
                        <td className="py-2 px-3 font-medium text-slate-900">
                          <div className="line-clamp-1">{item.nome}</div>
                        </td>
                        <td className="py-2 px-3 text-slate-600 truncate max-w-[180px]">
                          {item.grupo_nome || grupoOrigem.nome}
                        </td>
                        <td className="py-2 px-3 text-slate-700">
                          {item.subgrupo_nome ? (
                            <span className="font-medium text-slate-800">{item.subgrupo_nome}</span>
                          ) : (
                            <span className="text-slate-400">Sem Subgrupo</span>
                          )}
                        </td>
                        <td className="py-2 px-3 text-center font-mono text-slate-700">
                          {item.unidade_medida}
                        </td>
                        <td className="py-2 px-3 text-slate-700 whitespace-nowrap">
                          {item.tipo === 'consumivel' ? 'Consumível' : 'Não Consumível'}
                        </td>
                        <td className="py-2 px-3 whitespace-nowrap">
                          {item.ativo === 1 ? (
                            <span className="text-emerald-700 font-semibold">Ativo</span>
                          ) : (
                            <span className="text-slate-500 font-medium">Inativo</span>
                          )}
                        </td>
                        <td className="py-2 px-3 text-center font-mono font-semibold text-slate-700">
                          {item.area_sigla}
                        </td>
                      </tr>
                    );
                  })
                ) : (
                  <tr>
                    <td colSpan={9} className="py-12 text-center text-slate-500">
                      Nenhum produto encontrado para os filtros aplicados na área {selectedAreaSigla}.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </div>

        {/* BARRA DE PAGINAÇÃO */}
        <div className="px-5 py-2 bg-slate-50 border-t border-slate-200 flex flex-wrap items-center justify-between gap-2 text-xs text-slate-600 shrink-0 tabular-nums">
          <div>
            Exibindo <strong>{items.length}</strong> de <strong>{totalFiltered}</strong> produto(s) filtrado(s) na área{' '}
            <strong>{selectedAreaSigla}</strong>
          </div>
          <div className="flex items-center gap-1">
            <button
              type="button"
              disabled={page <= 1 || isLoading}
              onClick={() => setPage(1)}
              className="p-1.5 rounded border border-slate-300 bg-white hover:bg-slate-100 disabled:opacity-40 cursor-pointer"
              title="Primeira página"
            >
              <ChevronsLeft className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              disabled={page <= 1 || isLoading}
              onClick={() => setPage((p) => Math.max(1, p - 1))}
              className="p-1.5 rounded border border-slate-300 bg-white hover:bg-slate-100 disabled:opacity-40 cursor-pointer"
              title="Página anterior"
            >
              <ChevronLeft className="w-3.5 h-3.5" />
            </button>
            <span className="px-3 font-medium text-slate-800">
              Página {page} de {totalPages}
            </span>
            <button
              type="button"
              disabled={page >= totalPages || isLoading}
              onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
              className="p-1.5 rounded border border-slate-300 bg-white hover:bg-slate-100 disabled:opacity-40 cursor-pointer"
              title="Próxima página"
            >
              <ChevronRight className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              disabled={page >= totalPages || isLoading}
              onClick={() => setPage(totalPages)}
              className="p-1.5 rounded border border-slate-300 bg-white hover:bg-slate-100 disabled:opacity-40 cursor-pointer"
              title="Última página"
            >
              <ChevronsRight className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>

        {/* 5.3 RODAPÉ FIXO — SELEÇÃO DE DESTINO E AÇÃO DE TRANSFERÊNCIA */}
        <div className="px-5 py-3.5 bg-white border-t border-slate-200 shrink-0">
          {mode === 'transfer' && canEdit ? (
            <div className="grid grid-cols-1 lg:grid-cols-12 gap-3 items-end">
              <div className="lg:col-span-4">
                <label className="block text-xs font-semibold text-slate-700 mb-1">
                  Grupo de destino *
                </label>
                <select
                  value={grupoDestinoId}
                  onChange={(e) => handleChangeGrupoDestino(e.target.value)}
                  disabled={isExecutingTransfer}
                  className="w-full px-3 py-2 bg-white border border-slate-300 rounded-lg text-xs font-medium text-slate-900 focus:border-teal-600 focus:outline-none"
                >
                  <option value="">Selecione o Grupo de Destino...</option>
                  {grupos.map((g) => (
                    <option key={g.id} value={String(g.id)}>
                      {g.codigo ? `${g.codigo} — ` : ''}{g.nome}
                      {g.id === grupoOrigem.id ? ' (Mesmo grupo — reorganizar subgrupo)' : ''}
                    </option>
                  ))}
                </select>
              </div>

              <div className="lg:col-span-4">
                <label className="block text-xs font-semibold text-slate-700 mb-1">
                  Subgrupo de destino (compatível com o grupo de destino)
                </label>
                <select
                  value={subgrupoDestinoId}
                  onChange={(e) => setSubgrupoDestinoId(e.target.value)}
                  disabled={!grupoDestinoId || isExecutingTransfer}
                  className="w-full px-3 py-2 bg-white border border-slate-300 rounded-lg text-xs font-medium text-slate-900 focus:border-teal-600 focus:outline-none disabled:bg-slate-100 disabled:text-slate-400"
                >
                  <option value="">SEM SUBGRUPO</option>
                  {subgruposDestinoDisponiveis.map((sg) => (
                    <option key={sg.id} value={String(sg.id)}>
                      {sg.codigo ? `${sg.codigo} — ` : ''}{sg.nome}
                    </option>
                  ))}
                </select>
              </div>

              <div className="lg:col-span-4 flex items-center justify-end gap-2.5">
                <button
                  type="button"
                  onClick={onClose}
                  disabled={isExecutingTransfer}
                  className="px-4 py-2 rounded-lg border border-slate-300 text-slate-700 hover:bg-slate-100 text-xs font-semibold transition-colors cursor-pointer whitespace-nowrap shrink-0"
                >
                  CANCELAR
                </button>
                <button
                  type="button"
                  disabled={selectedMap.size === 0 || !grupoDestinoId || isExecutingTransfer}
                  onClick={handleAbrirConfirmacao}
                  className="px-4 py-2 rounded-lg bg-teal-700 hover:bg-teal-800 text-white text-xs font-semibold flex items-center gap-2 shadow-xs transition-colors cursor-pointer disabled:opacity-50 whitespace-nowrap shrink-0 tabular-nums"
                >
                  <ArrowLeftRight className="w-4 h-4" />
                  <span>REVISAR TRANSFERÊNCIA ({selectedMap.size})</span>
                </button>
              </div>
            </div>
          ) : (
            <div className="flex items-center justify-between text-xs">
              <div className="text-slate-500 flex items-center gap-1.5">
                <Layers className="w-4 h-4 text-teal-600" />
                <span>Modo de visualização somente leitura dos produtos vinculados ao grupo.</span>
              </div>
              <button
                type="button"
                onClick={onClose}
                className="px-4 py-2 rounded-lg bg-slate-800 hover:bg-slate-900 text-white font-semibold transition-colors cursor-pointer"
              >
                FECHAR
              </button>
            </div>
          )}
        </div>
      </div>

      {/* 5.4 MODAL INTERNO DE RESUMO E CONFIRMAÇÃO EXPLÍCITA ANTES DA TRANSFERÊNCIA */}
      {isConfirmStepOpen && grupoDestinoObj && (
        <div className="fixed inset-0 z-[70] flex items-center justify-center p-4 bg-slate-950/65 backdrop-blur-xs">
          <div className="bg-white rounded-xl shadow-2xl border border-slate-200 w-full max-w-xl overflow-hidden">
            <div className="px-5 py-3.5 bg-slate-900 text-white flex items-center justify-between border-b border-slate-800">
              <div className="flex items-center gap-2.5">
                <ShieldCheck className="w-5 h-5 text-teal-400" />
                <h3 className="text-sm font-bold">Confirmar Transferência Cadastral de Produtos</h3>
              </div>
              <button
                type="button"
                onClick={() => setIsConfirmStepOpen(false)}
                disabled={isExecutingTransfer}
                className="p-1 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-5 space-y-4 text-xs">
              {/* Resumo estruturado (§5.4) */}
              <div className="rounded-lg border border-slate-200 bg-slate-50 p-3.5 space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-slate-500">Grupo de origem:</span>
                  <span className="font-semibold text-slate-900 text-right">
                    {grupoOrigem.codigo ? `${grupoOrigem.codigo} — ` : ''}{grupoOrigem.nome}
                  </span>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <span className="text-slate-500">Grupo de destino:</span>
                  <span className="font-semibold text-teal-800 text-right">
                    {grupoDestinoObj.codigo ? `${grupoDestinoObj.codigo} — ` : ''}{grupoDestinoObj.nome}
                  </span>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <span className="text-slate-500">Subgrupo de destino:</span>
                  <span className="font-semibold text-slate-900 text-right">
                    {subgrupoDestinoObj
                      ? `${subgrupoDestinoObj.codigo ? `${subgrupoDestinoObj.codigo} — ` : ''}${subgrupoDestinoObj.nome}`
                      : 'SEM SUBGRUPO'}
                  </span>
                </div>
                <div className="flex items-center justify-between gap-2 pt-1.5 border-t border-slate-200 tabular-nums">
                  <span className="text-slate-500">Quantidade de produtos selecionados:</span>
                  <span className="font-bold text-slate-900">{selectedMap.size} produto(s)</span>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <span className="text-slate-500">Área operacional afetada:</span>
                  <span className="font-semibold text-slate-900">{selectedAreaSigla}</span>
                </div>
              </div>

              {divergenciaTipoCount > 0 && (
                <div className="p-3 rounded-lg bg-amber-50 border border-amber-200 text-amber-950 flex items-start gap-2.5">
                  <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
                  <div className="space-y-1 leading-relaxed">
                    <p className="font-semibold">Aviso de tipo padrão do grupo de destino</p>
                    <p>
                      {divergenciaTipoCount} produto(s) selecionado(s) possuem tipo individual diferente do tipo padrão do
                      grupo de destino ({grupoDestinoObj.tipo_padrao === 'consumivel' ? 'Consumível' : 'Não Consumível'}).
                      O tipo individual já cadastrado em cada produto será integralmente preservado.
                    </p>
                  </div>
                </div>
              )}

              {/* Aviso obrigatório literal exigido pela Melhoria nº 008 (§5.4) */}
              <div className="p-3.5 rounded-lg bg-teal-50/80 border border-teal-200 text-teal-950 flex items-start gap-2.5">
                <CheckCircle2 className="w-4 h-4 text-teal-700 shrink-0 mt-0.5" />
                <p className="leading-relaxed font-medium">
                  Esta operação altera exclusivamente a classificação cadastral dos produtos selecionados. Os códigos,
                  saldos, lotes, validades, custos e históricos operacionais serão preservados.
                </p>
              </div>

              {/* Aviso de comportamento em relatórios e BI (§12) */}
              <div className="p-3 rounded-lg bg-slate-50 border border-slate-200 text-slate-600 flex items-start gap-2">
                <Info className="w-4 h-4 text-slate-500 shrink-0 mt-0.5" />
                <p className="leading-relaxed">
                  Após a confirmação, consultas, relatórios gerenciais e filtros do BI passarão a agrupar estes produtos
                  no novo grupo/subgrupo selecionado, mantendo intactas todas as movimentações históricas do Kardex.
                </p>
              </div>
            </div>

            <div className="px-5 py-3.5 bg-slate-50 border-t border-slate-200 flex items-center justify-end gap-2.5">
              <button
                type="button"
                onClick={() => setIsConfirmStepOpen(false)}
                disabled={isExecutingTransfer}
                className="px-4 py-2 rounded-lg border border-slate-300 text-slate-700 hover:bg-slate-100 text-xs font-semibold transition-colors cursor-pointer disabled:opacity-50"
              >
                CANCELAR
              </button>
              <button
                type="button"
                onClick={handleConfirmarTransferencia}
                disabled={isExecutingTransfer}
                className="px-4 py-2 rounded-lg bg-teal-700 hover:bg-teal-800 text-white text-xs font-semibold flex items-center gap-2 shadow-xs transition-colors cursor-pointer disabled:opacity-50"
              >
                {isExecutingTransfer ? (
                  <>
                    <Loader2 className="w-4 h-4 animate-spin" />
                    <span>PROCESSANDO TRANSFERÊNCIA...</span>
                  </>
                ) : (
                  <>
                    <CheckCircle2 className="w-4 h-4" />
                    <span>CONFIRMAR TRANSFERÊNCIA</span>
                  </>
                )}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

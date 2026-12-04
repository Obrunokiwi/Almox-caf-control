import React, { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import {
  Boxes,
  ClipboardCheck,
  Plus,
  Search,
  ArrowLeft,
  RotateCcw,
  Save,
  CheckCircle2,
  Calendar,
  Clock,
  Building2,
  Trash2,
  Eye,
  Edit2,
  PlusCircle,
  FileText,
  ChevronsLeft,
  ChevronLeft,
  ChevronRight,
  ChevronsRight,
  TrendingUp,
  TrendingDown,
  Equal,
  Lock,
  Brush,
  Columns,
  ArrowUp,
  ArrowDown,
  Printer,
  FileSpreadsheet,
  WifiOff,
  AlertTriangle,
  RefreshCw,
  Check,
  ShieldAlert,
  History,
  ChevronDown,
} from 'lucide-react';
import * as XLSX from 'xlsx';
import type {
  Usuario,
  EmpresaUnidade,
  CentroCusto,
  Produto,
  InventarioEstoque,
  ItemInventario,
  GrupoProduto,
  SubgrupoProduto,
} from '../types/index.ts';
import { useToast } from '../context/ToastContext.tsx';
import { CentroCustoAlertBanner } from './CentroCustoAlertBanner.tsx';
import { SearchableSelect, type SearchableOption } from './SearchableSelect.tsx';
import { round4, parseDecimal } from '../utils/numberUtils.ts';
import {
  generateInventarioRelatorioPDF,
  INVENTARIO_PDF_COLUNAS_DEFAULT,
} from '../utils/pdfGenerator.ts';
import {
  normalizeLoteStr,
  normalizeValidadeStr,
  getCanonicalItemKey,
  getAllCandidateKeys,
  headerEquals,
  makeItemBaseline,
  reconcileWithServer,
  resolveServerItemCounted,
  type InvItemBaseline,
  type DirtyItemEntry,
  type RemovedItemEntry,
  type InvHeaderSnapshot,
  type InvSyncConflictItem,
} from '../utils/inventarioSync.ts';

interface InventarioViewProps {
  currentUser: Usuario;
  activeUnidade?: EmpresaUnidade | null;
  centrosCusto: CentroCusto[];
  produtos: Produto[];
  onRefresh?: () => void;
  onVoltar?: () => void;
  onNavigate?: (tab: string) => void;
}

type StatusItemFiltro =
  | 'CONFORME'
  | 'DIVERGENCIA_POS'
  | 'DIVERGENCIA_NEG'
  | 'CONTAGEM_ZERO'
  | 'NAO_CONTADO'
  | 'PENDENTE_ENVIO';

const STATUS_ITENS_OPCOES: Array<{ id: StatusItemFiltro; label: string }> = [
  { id: 'CONFORME', label: 'Contado Conforme (=)' },
  { id: 'DIVERGENCIA_POS', label: 'Divergência (+)' },
  { id: 'DIVERGENCIA_NEG', label: 'Divergência (-)' },
  { id: 'CONTAGEM_ZERO', label: 'Contagem Zero (= 0)' },
  { id: 'NAO_CONTADO', label: 'Não Contado' },
  { id: 'PENDENTE_ENVIO', label: 'Pendente de Salvamento' },
];

const INV_COLUNAS_CATALOGO: Array<{ id: string; label: string }> = [
  { id: 'codigo', label: 'Código Interno' },
  { id: 'produto', label: 'Descrição do Produto' },
  { id: 'grupo', label: 'Grupo' },
  { id: 'subgrupo', label: 'Subgrupo' },
  { id: 'lote', label: 'Lote' },
  { id: 'validade', label: 'Validade' },
  { id: 'unidade', label: 'Unidade' },
  { id: 'qtd_sistema', label: 'Saldo Ref. Sistema' },
  { id: 'qtd_fisica', label: 'Contagem Física' },
  { id: 'diferenca', label: 'Diferença (Ajuste)' },
  { id: 'situacao_contagem', label: 'Status Conferência' },
];

export const InventarioView: React.FC<InventarioViewProps> = ({
  currentUser,
  activeUnidade,
  centrosCusto,
  produtos,
  onRefresh,
  onVoltar,
  onNavigate,
}) => {
  const { toast } = useToast();

  const areaSigla = useMemo(
    () =>
      currentUser?.area_sigla ||
      sessionStorage.getItem('multi_almox_area_sigla') ||
      localStorage.getItem('multi_almox_area_sigla') ||
      'ALM',
    [currentUser?.area_sigla]
  );

  const getAuthHeaders = useCallback(() => {
    const token =
      sessionStorage.getItem('multi_almox_token') ||
      localStorage.getItem('multi_almox_token') ||
      localStorage.getItem('token') ||
      `user:${currentUser?.id || 1}`;
    return {
      Authorization: token.startsWith('user:') ? token : `Bearer ${token}`,
      'X-Area-Sigla': areaSigla,
    };
  }, [currentUser?.id, areaSigla]);

  const [viewMode, setViewMode] = useState<'consulta' | 'cadastro'>('consulta');
  const [formMode, setFormMode] = useState<'create' | 'edit' | 'view'>('create');

  // =========================================================================
  // 1. ESTADOS DA TELA DE CONSULTA
  // =========================================================================
  const [inventarios, setInventarios] = useState<InventarioEstoque[]>([]);
  const [isLoading, setIsLoading] = useState(false);

  const [filtroCodigo, setFiltroCodigo] = useState('');
  const [filtroDataInicio, setFiltroDataInicio] = useState('');
  const [filtroDataFim, setFiltroDataFim] = useState('');
  const [filtroFinalizado, setFiltroFinalizado] = useState<'TODOS' | 'SIM' | 'NAO'>('TODOS');
  const [filtroCentroCustoId, setFiltroCentroCustoId] = useState<string>('');
  const [isFilterOpen, setIsFilterOpen] = useState(false);

  const [confirmDeleteInvId, setConfirmDeleteInvId] = useState<number | null>(null);
  const [confirmVoltarOpen, setConfirmVoltarOpen] = useState(false);

  const activeFiltersCount = useMemo(() => {
    let count = 0;
    if (filtroCodigo.trim()) count++;
    if (filtroDataInicio.trim()) count++;
    if (filtroDataFim.trim()) count++;
    if (filtroFinalizado !== 'TODOS') count++;
    if (filtroCentroCustoId !== '') count++;
    return count;
  }, [filtroCodigo, filtroDataInicio, filtroDataFim, filtroFinalizado, filtroCentroCustoId]);

  const [currentPage, setCurrentPage] = useState(1);
  const pageSize = 10;

  // =========================================================================
  // 2. ESTADOS DA TELA DE CADASTRO / EDIÇÃO + FILA INCREMENTAL E RASCUNHO LOCAL
  // =========================================================================
  const [activeTab, setActiveTab] = useState<'dados_principais' | 'itens' | 'auditoria'>('dados_principais');
  const [editingInvId, setEditingInvId] = useState<number | null>(null);

  const [saveStatus, setSaveStatus] = useState<'salvo' | 'salvando' | 'pendente' | 'offline' | 'erro'>('salvo');
  const [saveErrorDetail, setSaveErrorDetail] = useState<string | null>(null);
  const [lastSavedTime, setLastSavedTime] = useState<string>('');
  const [serverSeq, setServerSeq] = useState<number>(0);
  const [pendingDirtyCount, setPendingDirtyCount] = useState<number>(0);
  const [isOnline, setIsOnline] = useState<boolean>(typeof navigator !== 'undefined' ? navigator.onLine : true);
  const [rastreioContagemDisponivel, setRastreioContagemDisponivel] = useState<boolean>(true);
  const [historicoIncompleto, setHistoricoIncompleto] = useState<boolean>(false);
  const [conflitosDuplicidade, setConflitosDuplicidade] = useState<any[]>([]);
  const [localRecoveryOffer, setLocalRecoveryOffer] = useState<any | null>(null);
  const [syncConflictModal, setSyncConflictModal] = useState<{
    invId: number;
    serverSeq: number;
    lastSavedBy: string | null;
    lastSavedAt: string | null;
    items: InvSyncConflictItem[];
    headerConflict: {
      baseHeader: InvHeaderSnapshot | null;
      localHeader: InvHeaderSnapshot;
      serverHeader: InvHeaderSnapshot;
    } | null;
    headerResolution: 'local' | 'server';
  } | null>(null);

  // Cabeçalho
  const [formCodigo, setFormCodigo] = useState('');
  const [formData, setFormData] = useState('');
  const [formHora, setFormHora] = useState('');
  const [formEmpresaId, setFormEmpresaId] = useState<number>(1);
  const [formEmpresaNome, setFormEmpresaNome] = useState('');
  const [formCentroCustoId, setFormCentroCustoId] = useState<number | ''>('');
  const [formZeraPorLote, setFormZeraPorLote] = useState(false);
  const [formZeraNaoListados, setFormZeraNaoListados] = useState(false);
  const [formIncluirZeradosVencidos, setFormIncluirZeradosVencidos] = useState(false);
  const [formObservacao, setFormObservacao] = useState('');
  const [formFinalizado, setFormFinalizado] = useState<number>(0);

  // Grade de Itens e Rastreio de Contagem
  const [grupos, setGrupos] = useState<GrupoProduto[]>([]);
  const [subgrupos, setSubgrupos] = useState<SubgrupoProduto[]>([]);
  const [formItens, setFormItens] = useState<ItemInventario[]>([]);
  const [countedKeys, setCountedKeys] = useState<Set<string>>(new Set());
  const [rawContagens, setRawContagens] = useState<Record<string, string>>({});

  // Filtros combináveis da Grade de Itens
  const [filtroItensBusca, setFiltroItensBusca] = useState('');
  const [filtroItensGrupo, setFiltroItensGrupo] = useState<string>('todos');
  const [filtroItensSubgrupo, setFiltroItensSubgrupo] = useState<string>('todos');
  const [filtroItensLote, setFiltroItensLote] = useState<string>('');
  const [filtroItensValIni, setFiltroItensValIni] = useState<string>('');
  const [filtroItensValFim, setFiltroItensValFim] = useState<string>('');
  const [filtroStatusMulti, setFiltroStatusMulti] = useState<StatusItemFiltro[]>([]);
  const [isStatusDropdownOpen, setIsStatusDropdownOpen] = useState(false);

  // Paginação interna da Grade (suporte fluido a 5.000+ linhas na tela)
  const [itensPage, setItensPage] = useState<number>(1);
  const [itensPageSize, setItensPageSize] = useState<number>(100);

  // Colunas personalizáveis da Grade & PDF/XLSX
  const [invColunasOrdem, setInvColunasOrdem] = useState<string[]>(INVENTARIO_PDF_COLUNAS_DEFAULT);
  const [invColunasVisiveis, setInvColunasVisiveis] = useState<Set<string>>(new Set(INVENTARIO_PDF_COLUNAS_DEFAULT));
  const [isInvColunasOpen, setIsInvColunasOpen] = useState(false);

  // Auditoria & Conciliação Consultiva (Aba 3)
  const [auditoriaData, setAuditoriaData] = useState<any | null>(null);
  const [conciliacaoData, setConciliacaoData] = useState<any | null>(null);
  const [loadingAuditoria, setLoadingAuditoria] = useState(false);
  const [filtroConciliacaoStatus, setFiltroConciliacaoStatus] = useState<string>('TODOS');
  const [filtroConciliacaoBusca, setFiltroConciliacaoBusca] = useState<string>('');

  // Modal Adição Manual + Fechamento
  const [isAddManualModalOpen, setIsAddManualModalOpen] = useState(false);
  const [manualProdutoId, setManualProdutoId] = useState<number | ''>('');
  const [manualNumeroLote, setManualNumeroLote] = useState('');
  const [manualDataValidade, setManualDataValidade] = useState('');
  const [manualQuantidadeFisica, setManualQuantidadeFisica] = useState<number | ''>(0);

  const [isConfirmFecharModalOpen, setIsConfirmFecharModalOpen] = useState(false);
  const [resumoFechamentoData, setResumoFechamentoData] = useState<any | null>(null);
  const [loadingResumoFechamento, setLoadingResumoFechamento] = useState(false);
  const [confirmarZeramentoCheck, setConfirmarZeramentoCheck] = useState(false);
  const [confirmarLegadoSemRastreioCheck, setConfirmarLegadoSemRastreioCheck] = useState(false);
  const [isSaving, setIsSaving] = useState(false);

  // Refs críticos para salvamento incremental serializado, idempotência e reconciliação 3 vias
  const isHydratingRef = useRef<boolean>(false);
  const sessionEpochRef = useRef<number>(0);
  const dirtyItemsMapRef = useRef<Map<string, DirtyItemEntry>>(new Map());
  const serverBaselineMapRef = useRef<Map<string, InvItemBaseline>>(new Map());
  const removedItemsRef = useRef<RemovedItemEntry[]>([]);
  const dirtyHeaderRef = useRef<boolean>(false);
  const headerVersionRef = useRef<number>(0);
  const headerBaselineRef = useRef<InvHeaderSnapshot | null>(null);
  const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const activeFlushPromiseRef = useRef<Promise<boolean> | null>(null);
  const lastFlushErrorRef = useRef<string | null>(null);
  const pendingResyncRef = useRef<boolean>(false);
  const clientSeqRef = useRef<number>(0);
  const serverSeqRef = useRef<number>(0);
  const countedKeysRef = useRef<Set<string>>(new Set());
  const formItensRef = useRef<ItemInventario[]>([]);
  const editingInvIdRef = useRef<number | null>(null);
  const headerSnapshotRef = useRef<InvHeaderSnapshot>({
    codigo: '',
    data: '',
    hora: '',
    empresa_id: 1,
    centro_custo_id: '',
    zera_por_lote: 0,
    zera_nao_listados: 0,
    observacao: '',
  });
  const syncConflictsActiveRef = useRef<boolean>(false);
  const localRecoveryOfferRef = useRef<any | null>(null);
  const createRequestIdRef = useRef<string | null>(null);
  const clientSessionIdRef = useRef<string>(`cli-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`);
  const inFlightOpRef = useRef<{
    invId: number;
    payloadSignature: string;
    clientOpId: string;
    baseServerSeq: number;
  } | null>(null);
  const prevAreaSiglaRef = useRef<string>(areaSigla);

  useEffect(() => {
    syncConflictsActiveRef.current = Boolean(syncConflictModal);
  }, [syncConflictModal]);

  useEffect(() => {
    localRecoveryOfferRef.current = localRecoveryOffer;
  }, [localRecoveryOffer]);

  useEffect(() => {
    if (prevAreaSiglaRef.current !== areaSigla) {
      prevAreaSiglaRef.current = areaSigla;
      sessionEpochRef.current += 1;
      if (debounceTimerRef.current) clearTimeout(debounceTimerRef.current);
      dirtyItemsMapRef.current.clear();
      serverBaselineMapRef.current.clear();
      removedItemsRef.current = [];
      dirtyHeaderRef.current = false;
      headerVersionRef.current = 0;
      headerBaselineRef.current = null;
      inFlightOpRef.current = null;
      createRequestIdRef.current = null;
      serverSeqRef.current = 0;
      setServerSeq(0);
      setPendingDirtyCount(0);
      setEditingInvId(null);
      editingInvIdRef.current = null;
      setSyncConflictModal(null);
      syncConflictsActiveRef.current = false;
      setLocalRecoveryOffer(null);
      localRecoveryOfferRef.current = null;
      setViewMode('consulta');
      setIsConfirmFecharModalOpen(false);
      setAuditoriaData(null);
      setConciliacaoData(null);
      setCurrentPage(1);
    }
  }, [areaSigla]);

  useEffect(() => {
    formItensRef.current = formItens;
  }, [formItens]);

  useEffect(() => {
    countedKeysRef.current = countedKeys;
  }, [countedKeys]);

  useEffect(() => {
    editingInvIdRef.current = editingInvId;
  }, [editingInvId]);

  useEffect(() => {
    headerSnapshotRef.current = {
      codigo: formCodigo,
      data: formData,
      hora: formHora,
      empresa_id: formEmpresaId,
      centro_custo_id: formCentroCustoId,
      zera_por_lote: formZeraPorLote ? 1 : 0,
      zera_nao_listados: formZeraNaoListados ? 1 : 0,
      observacao: formObservacao,
    };
  }, [formCodigo, formData, formHora, formEmpresaId, formCentroCustoId, formZeraPorLote, formZeraNaoListados, formObservacao]);

  const markHeaderDirty = useCallback(() => {
    dirtyHeaderRef.current = true;
    headerVersionRef.current += 1;
  }, []);

  const getDraftStorageKey = useCallback(
    (invId: number | null) =>
      `inv_draft_v2:${currentUser?.id || '0'}:${areaSigla}:${activeUnidade?.id || currentUser?.empresa_id || 1}:${invId ?? 'new'}`,
    [currentUser?.id, currentUser?.empresa_id, areaSigla, activeUnidade?.id]
  );

  const persistLocalDraft = useCallback(
    (invId: number | null) => {
      if (formFinalizado === 1) return;
      try {
        const key = getDraftStorageKey(invId);
        // Preserva itens de recuperação ainda não aplicados caso o usuário digite antes de clicar no banner
        const unappliedOffer = localRecoveryOfferRef.current;
        const mergedEntriesMap = new Map<string, DirtyItemEntry>();
        if (unappliedOffer) {
          if (Array.isArray(unappliedOffer.dirtyEntries)) {
            for (const de of unappliedOffer.dirtyEntries) {
              if (de?.item) mergedEntriesMap.set(getCanonicalItemKey(de.item), de);
            }
          } else if (Array.isArray(unappliedOffer.dirtyItems)) {
            for (const it of unappliedOffer.dirtyItems) {
              if (it) {
                mergedEntriesMap.set(getCanonicalItemKey(it), {
                  item: it,
                  base: { ...makeItemBaseline(it, Boolean(it.id || invId), null), desconhecida: true },
                });
              }
            }
          }
        }
        for (const [k, entry] of dirtyItemsMapRef.current.entries()) {
          mergedEntriesMap.set(k, entry);
        }

        const mergedEntries = Array.from(mergedEntriesMap.entries()).map(([k, entry]) => ({
          key: k,
          item: entry.item,
          base: entry.base,
          editedAt: entry.editedAt,
        }));
        const dirtyArr = mergedEntries.map((e) => e.item);
        const removedMerged = [
          ...(Array.isArray(unappliedOffer?.removedItems) ? unappliedOffer.removedItems : []),
          ...removedItemsRef.current,
        ];

        if (dirtyArr.length === 0 && removedMerged.length === 0 && !dirtyHeaderRef.current) {
          localStorage.removeItem(key);
          return;
        }
        localStorage.setItem(
          key,
          JSON.stringify({
            updatedAt: new Date().toISOString(),
            serverSeq: serverSeqRef.current,
            cabecalho: headerSnapshotRef.current,
            dirtyItems: dirtyArr,
            dirtyEntries: mergedEntries,
            removedItems: removedMerged,
            countedKeys: Array.from(countedKeysRef.current),
          })
        );
      } catch {
        // Ignora quota exceeded sem travar a digitação
      }
    },
    [formFinalizado, getDraftStorageKey]
  );

  const clearLocalDraft = useCallback(
    (invId: number | null) => {
      try {
        localStorage.removeItem(getDraftStorageKey(invId));
        localStorage.removeItem(`inventario_draft_${invId}`);
      } catch {}
    },
    [getDraftStorageKey]
  );

  const isItemCounted = useCallback(
    (it: ItemInventario): boolean | null => {
      const candidates = getAllCandidateKeys(it);
      if (candidates.some((k) => countedKeys.has(k))) return true;
      if ((it as any).contado === true) return true;
      if ((it as any).contado === false) return false;
      if (!rastreioContagemDisponivel) {
        return null; // Legado sem rastreio granular comprovado -> sempre "Não comprovada" até conferência explícita
      }
      return false;
    },
    [countedKeys, rastreioContagemDisponivel]
  );

  // Reconcilia estado local pendente com a versão atual do servidor após HTTP 409 STALE_SERVER_SEQ
  const reconcileAfterVersionConflict = useCallback(
    async (
      invId: number,
      myEpoch: number
    ): Promise<'resolved_clean' | 'requeued' | 'conflicts' | 'finalized' | 'failed'> => {
      try {
        const getRes = await fetch(`/api/inventarios/${invId}`, { headers: getAuthHeaders() });
        if (sessionEpochRef.current !== myEpoch) return 'failed';
        const serverData = await getRes.json().catch(() => ({}));
        if (!getRes.ok) {
          const msg = serverData.error || 'Não foi possível recarregar o inventário atual do servidor para reconciliar.';
          setSaveErrorDetail(msg);
          lastFlushErrorRef.current = msg;
          return 'failed';
        }

        const serverItens: ItemInventario[] = Array.isArray(serverData.itens) ? serverData.itens : [];
        const newSeq = Number(serverData.server_seq || 0);
        const serverCountedSet = new Set<string>();
        if (Array.isArray(serverData.counted_keys)) {
          serverData.counted_keys.forEach((k: string) => serverCountedSet.add(String(k)));
        }
        serverItens.forEach((it: any) => {
          if (it.contado === true) {
            getAllCandidateKeys(it).forEach((ck) => serverCountedSet.add(ck));
          }
        });

        const serverHeader: InvHeaderSnapshot = {
          codigo: serverData.codigo || formCodigo,
          data: serverData.data || headerSnapshotRef.current.data,
          hora: serverData.hora || headerSnapshotRef.current.hora,
          empresa_id: serverData.empresa_id || headerSnapshotRef.current.empresa_id,
          centro_custo_id: serverData.centro_custo_id || headerSnapshotRef.current.centro_custo_id,
          zera_por_lote: Number(serverData.zera_por_lote || 0),
          zera_nao_listados: Number(serverData.zera_nao_listados || 0),
          observacao: serverData.observacao || '',
        };

        // Se o inventário foi finalizado por outra sessão, preserva rascunho local e trava tela em somente leitura
        if (serverData.finalizado === 1) {
          persistLocalDraft(invId);
          setFormFinalizado(1);
          setFormMode('view');
          setFormItens(serverItens);
          formItensRef.current = serverItens;
          setCountedKeys(serverCountedSet);
          countedKeysRef.current = serverCountedSet;
          serverSeqRef.current = newSeq;
          setServerSeq(newSeq);
          setRastreioContagemDisponivel(Boolean(serverData.rastreio_contagem_disponivel));
          const msg = 'Este inventário foi finalizado em outra sessão enquanto havia contagens pendentes nesta tela (backup local preservado).';
          setSaveStatus('erro');
          setSaveErrorDetail(msg);
          lastFlushErrorRef.current = msg;
          toast.warning('Inventário Finalizado em Outra Sessão', msg);
          return 'finalized';
        }

        // Captura as entradas dirty MAIS ATUAIS (incluindo o que foi digitado durante o roundtrip do 409)
        const latestDirtyList = Array.from(dirtyItemsMapRef.current.entries()).map(([k, entry]) => ({
          key: k,
          entry,
        }));
        const latestRemovedList = [...removedItemsRef.current];

        const rec = reconcileWithServer({
          serverItens,
          serverCountedKeys: serverCountedSet,
          serverRastreioDisponivel: Boolean(serverData.rastreio_contagem_disponivel),
          dirtyEntries: latestDirtyList,
          removedItems: latestRemovedList,
          currentServerSeq: newSeq,
          headerState: {
            localHeader: headerSnapshotRef.current,
            baseHeader: headerBaselineRef.current,
            serverHeader,
            dirtyHeader: dirtyHeaderRef.current,
          },
        });

        serverSeqRef.current = newSeq;
        setServerSeq(newSeq);
        serverBaselineMapRef.current = rec.newServerBaselineMap;
        headerBaselineRef.current = serverHeader;
        setRastreioContagemDisponivel(Boolean(serverData.rastreio_contagem_disponivel));
        setHistoricoIncompleto(Boolean(serverData.historico_incompleto));
        if (Array.isArray(serverData.conflitos_duplicidade)) {
          setConflitosDuplicidade(serverData.conflitos_duplicidade);
        }

        // Atualiza cabeçalho com mudanças não-conflitantes do servidor se não houver pendência local
        if (!rec.nextDirtyHeader && !rec.headerConflict) {
          setFormData(serverHeader.data);
          setFormHora(serverHeader.hora);
          setFormCentroCustoId(serverHeader.centro_custo_id);
          setFormZeraPorLote(serverHeader.zera_por_lote === 1);
          setFormZeraNaoListados(serverHeader.zera_nao_listados === 1);
          setFormObservacao(serverHeader.observacao);
          dirtyHeaderRef.current = false;
        } else {
          dirtyHeaderRef.current = rec.nextDirtyHeader;
        }

        dirtyItemsMapRef.current = rec.nextDirtyMap;
        removedItemsRef.current = rec.nextRemovedItems;
        formItensRef.current = rec.mergedItens;
        setFormItens(rec.mergedItens);
        countedKeysRef.current = rec.mergedCountedKeys;
        setCountedKeys(rec.mergedCountedKeys);
        setLastSavedTime(serverData.last_saved_at ? new Date(serverData.last_saved_at).toLocaleTimeString('pt-BR') : '');

        // Sincroniza strings digitadas apenas para itens que não estão mais dirty no mapa
        setRawContagens((prev) => {
          const next = { ...prev };
          for (const k of Object.keys(next)) {
            if (!rec.nextDirtyMap.has(k)) {
              delete next[k];
            }
          }
          return next;
        });

        const remaining = rec.nextDirtyMap.size + rec.nextRemovedItems.length;
        setPendingDirtyCount(remaining);

        if (rec.conflicts.length > 0 || rec.headerConflict) {
          syncConflictsActiveRef.current = true;
          setSyncConflictModal({
            invId,
            serverSeq: newSeq,
            lastSavedBy: serverData.last_saved_by_nome || null,
            lastSavedAt: serverData.last_saved_at || null,
            items: rec.conflicts,
            headerConflict: rec.headerConflict,
            headerResolution: 'server',
          });
          const msg = `${rec.conflicts.length || 1} conflito(s) de contagem detectado(s) com a versão #${newSeq}. Resolva no painel de conferência antes de gravar.`;
          setSaveStatus('pendente');
          setSaveErrorDetail(msg);
          lastFlushErrorRef.current = msg;
          persistLocalDraft(invId);
          return 'conflicts';
        }

        if (remaining === 0 && !dirtyHeaderRef.current) {
          setSaveStatus('salvo');
          setSaveErrorDetail(null);
          lastFlushErrorRef.current = null;
          if (!localRecoveryOfferRef.current) {
            clearLocalDraft(invId);
          }
          toast.info(
            'Sincronização Reconciliada',
            `Tela atualizada para a versão #${newSeq}. Todas as suas contagens já estavam gravadas no servidor.`
          );
          return 'resolved_clean';
        }

        persistLocalDraft(invId);
        return 'requeued';
      } catch (err: any) {
        const msg = err?.message || 'Falha ao buscar versão atual do servidor para reconciliar.';
        setSaveErrorDetail(msg);
        lastFlushErrorRef.current = msg;
        return 'failed';
      }
    },
    [clearLocalDraft, formCodigo, getAuthHeaders, persistLocalDraft, toast]
  );

  // Worker serializado estrito (mutex real via while loop — nunca dispara dois PATCHes concorrentes)
  const flushPendingChanges = useCallback(
    async (source: 'auto_incremental' | 'blur' | 'manual' | 'fechar' = 'auto_incremental'): Promise<boolean> => {
      if (formFinalizado === 1 || viewMode !== 'cadastro') return true;
      if (isHydratingRef.current) return true;
      if (syncConflictsActiveRef.current) {
        lastFlushErrorRef.current = 'Existem conflitos de contagem aguardando resolução no modal de conferência.';
        return false;
      }

      if (debounceTimerRef.current) {
        clearTimeout(debounceTimerRef.current);
        debounceTimerRef.current = null;
      }

      const myEpoch = sessionEpochRef.current;

      while (activeFlushPromiseRef.current) {
        pendingResyncRef.current = true;
        const prevOk = await activeFlushPromiseRef.current;
        if (sessionEpochRef.current !== myEpoch) return false;
        if (syncConflictsActiveRef.current) return false;
        if (
          dirtyItemsMapRef.current.size === 0 &&
          removedItemsRef.current.length === 0 &&
          !dirtyHeaderRef.current
        ) {
          return prevOk;
        }
        if (!prevOk && source === 'auto_incremental') {
          return false;
        }
      }

      const executeCycle = async (autoMergeAttempt = 0): Promise<boolean> => {
        if (sessionEpochRef.current !== myEpoch || syncConflictsActiveRef.current) {
          return false;
        }

        const dirtyEntries = Array.from(dirtyItemsMapRef.current.entries());
        const removedList = [...removedItemsRef.current];
        const headerDirty = dirtyHeaderRef.current;
        const sentHeaderVer = headerVersionRef.current;

        if (dirtyEntries.length === 0 && removedList.length === 0 && !headerDirty) {
          setPendingDirtyCount(0);
          setSaveStatus('salvo');
          setSaveErrorDetail(null);
          lastFlushErrorRef.current = null;
          return true;
        }

        const hdr: InvHeaderSnapshot = { ...headerSnapshotRef.current };
        if (!hdr.centro_custo_id) {
          const msg = 'Selecione o Centro de Custo para sincronizar no servidor (backup local ativo).';
          setSaveStatus('pendente');
          setSaveErrorDetail(msg);
          lastFlushErrorRef.current = msg;
          persistLocalDraft(editingInvIdRef.current);
          return false;
        }

        if (typeof navigator !== 'undefined' && !navigator.onLine) {
          const msg = 'Sem conexão de rede — alterações mantidas na fila local.';
          setIsOnline(false);
          setSaveStatus('offline');
          setSaveErrorDetail(msg);
          lastFlushErrorRef.current = msg;
          persistLocalDraft(editingInvIdRef.current);
          return false;
        }

        setSaveStatus('salvando');
        setSaveErrorDetail(null);
        lastFlushErrorRef.current = null;

        try {
          let currentInvId = editingInvIdRef.current;
          clientSeqRef.current += 1;
          const thisClientSeq = clientSeqRef.current;

          if (!currentInvId) {
            // Primeira gravação no servidor: combina formItensRef + dirtyItemsMapRef para não perder nenhum caractere rápido
            const dirtyOverlayMap = new Map<string, DirtyItemEntry>(dirtyEntries);
            const mergedSnapshotItens: ItemInventario[] = [];
            const seenKeys = new Set<string>();

            for (const baseIt of formItensRef.current) {
              const k = getCanonicalItemKey(baseIt);
              seenKeys.add(k);
              const dEntry = dirtyOverlayMap.get(k);
              mergedSnapshotItens.push(dEntry ? dEntry.item : baseIt);
            }
            for (const [k, dEntry] of dirtyOverlayMap.entries()) {
              if (!seenKeys.has(k)) {
                mergedSnapshotItens.unshift(dEntry.item);
              }
            }

            if (!createRequestIdRef.current) {
              createRequestIdRef.current = `cre-${clientSessionIdRef.current}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
            }

            const fullPayload = {
              ...hdr,
              centro_custo_id: Number(hdr.centro_custo_id),
              finalizar: false,
              client_request_id: createRequestIdRef.current,
              contados_keys: Array.from(countedKeysRef.current),
              itens: mergedSnapshotItens.map((it) => ({
                produto_id: it.produto_id,
                lote_id: it.lote_id || null,
                numero_lote: it.numero_lote || null,
                data_validade: it.data_validade || null,
                quantidade_sistema: it.quantidade_sistema,
                quantidade_fisica: it.quantidade_fisica,
                diferenca: round4(it.quantidade_fisica - it.quantidade_sistema),
                contado:
                  (it as any).contado === true ||
                  getAllCandidateKeys(it).some((ck) => countedKeysRef.current.has(ck)),
              })),
            };

            let res: Response;
            try {
              res = await fetch('/api/inventarios', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', ...getAuthHeaders() },
                body: JSON.stringify(fullPayload),
              });
            } catch (netErr: any) {
              // Mantém createRequestIdRef para retry idempotente caso servidor tenha efetivado o INSERT antes da queda
              const msg = netErr?.message || 'Falha de comunicação ao criar rascunho no servidor.';
              setSaveStatus(typeof navigator !== 'undefined' && !navigator.onLine ? 'offline' : 'erro');
              setSaveErrorDetail(msg);
              lastFlushErrorRef.current = msg;
              persistLocalDraft(null);
              return false;
            }

            if (sessionEpochRef.current !== myEpoch) return false;
            const data = await res.json().catch(() => ({}));

            if (res.status === 401) {
              const msg = 'Sessão expirada (401). Seu rascunho permanece seguro no armazenamento local.';
              setSaveStatus('erro');
              setSaveErrorDetail(msg);
              lastFlushErrorRef.current = msg;
              persistLocalDraft(null);
              return false;
            }
            if (res.status === 409 && data.code === 'CONFLITO_DUPLICIDADE') {
              const msg = data.error || 'Itens duplicados com contagens físicas divergentes.';
              if (Array.isArray(data.conflitos_duplicidade)) setConflitosDuplicidade(data.conflitos_duplicidade);
              setSaveStatus('erro');
              setSaveErrorDetail(msg);
              lastFlushErrorRef.current = msg;
              persistLocalDraft(null);
              return false;
            }
            if (!res.ok || !data.id) {
              const msg = data.error || 'Falha ao criar rascunho no servidor.';
              setSaveStatus('erro');
              setSaveErrorDetail(msg);
              lastFlushErrorRef.current = msg;
              persistLocalDraft(null);
              return false;
            }

            createRequestIdRef.current = null;
            clearLocalDraft(null);
            currentInvId = Number(data.id);
            editingInvIdRef.current = currentInvId;
            setEditingInvId(currentInvId);
            setFormMode('edit');

            const idByKey = new Map<string, number>();
            if (Array.isArray(data.created_item_ids)) {
              for (const row of data.created_item_ids) {
                if (row?.item_key && row?.id) idByKey.set(String(row.item_key), Number(row.id));
              }
            }

            // Reconstrói serverBaselineMapRef com os itens efetivamente persistidos no POST
            const nextServerBase = new Map<string, InvItemBaseline>();
            for (const sentIt of mergedSnapshotItens) {
              const k = getCanonicalItemKey(sentIt);
              const persistedId = idByKey.get(k) ?? sentIt.id ?? null;
              const isC =
                (sentIt as any).contado === true ||
                getAllCandidateKeys(sentIt).some((ck) => countedKeysRef.current.has(ck));
              nextServerBase.set(
                k,
                makeItemBaseline({ ...sentIt, id: persistedId ?? undefined }, true, isC)
              );
            }
            serverBaselineMapRef.current = nextServerBase;
            headerBaselineRef.current = hdr;

            // Hidrata ids recém-criados em formItens preservando digitações mais novas em andamento
            const sentEntryMap = new Map(dirtyEntries);
            const hydrateIds = (list: ItemInventario[]) =>
              list.map((it) => {
                const k = getCanonicalItemKey(it);
                const newId = idByKey.get(k);
                return newId && !it.id ? { ...it, id: newId } : it;
              });
            const hydrated = hydrateIds(formItensRef.current);
            formItensRef.current = hydrated;
            setFormItens(hydrated);

            for (const [k, sentEntry] of sentEntryMap.entries()) {
              const newId = idByKey.get(k);
              const currentEntry = dirtyItemsMapRef.current.get(k);
              if (!currentEntry) continue;
              const stillSame =
                currentEntry.item.quantidade_fisica === sentEntry.item.quantidade_fisica &&
                normalizeLoteStr(currentEntry.item.numero_lote) === normalizeLoteStr(sentEntry.item.numero_lote) &&
                normalizeValidadeStr(currentEntry.item.data_validade) === normalizeValidadeStr(sentEntry.item.data_validade) &&
                (currentEntry.item as any).contado === (sentEntry.item as any).contado;
              if (stillSame) {
                dirtyItemsMapRef.current.delete(k);
              } else {
                const updatedBase = nextServerBase.get(k) || makeItemBaseline({ ...sentEntry.item, id: newId }, true, (sentEntry.item as any).contado ?? null);
                dirtyItemsMapRef.current.set(k, {
                  ...currentEntry,
                  item: newId && !currentEntry.item.id ? { ...currentEntry.item, id: newId } : currentEntry.item,
                  base: updatedBase,
                });
              }
            }
            removedItemsRef.current = removedItemsRef.current.slice(removedList.length);
            if (headerDirty && headerVersionRef.current === sentHeaderVer) {
              dirtyHeaderRef.current = false;
            }

            const newSeq = Number(data.server_seq || 1);
            serverSeqRef.current = newSeq;
            setServerSeq(newSeq);
            setLastSavedTime(new Date().toLocaleTimeString('pt-BR'));
          } else {
            // Salvamento incremental: envia somente itens modificados, removidos e delta de contados
            const itensAtualizadosPayload = dirtyEntries.map(([k, entry]) => {
              const it = entry.item;
              return {
                id: it.id || undefined,
                produto_id: it.produto_id,
                lote_id: it.lote_id || null,
                numero_lote: it.numero_lote || null,
                data_validade: it.data_validade || null,
                quantidade_sistema: it.quantidade_sistema,
                quantidade_fisica: it.quantidade_fisica,
                contado:
                  (it as any).contado === false
                    ? false
                    : countedKeysRef.current.has(k) || getAllCandidateKeys(it).some((ck) => countedKeysRef.current.has(ck)),
              };
            });

            const deltaCountedKeys = Array.from(
              new Set(
                dirtyEntries
                  .filter(([, entry]) => (entry.item as any).contado !== false)
                  .flatMap(([k, entry]) => {
                    const ks = getAllCandidateKeys(entry.item);
                    if (countedKeysRef.current.has(k) && !ks.includes(k)) ks.push(k);
                    return ks;
                  })
              )
            );

            const baseSeqToSend = serverSeqRef.current;
            const cabecalhoPayload = headerDirty
              ? {
                  data: hdr.data,
                  hora: hdr.hora,
                  centro_custo_id: Number(hdr.centro_custo_id),
                  zera_por_lote: hdr.zera_por_lote,
                  zera_nao_listados: hdr.zera_nao_listados,
                  observacao: hdr.observacao,
                }
              : undefined;

            const payloadSignature = JSON.stringify({
              cabecalho: cabecalhoPayload || null,
              itens_atualizados: itensAtualizadosPayload,
              itens_removidos: removedList.map((r) => ({
                id: r.id || null,
                produto_id: r.produto_id,
                lote_id: r.lote_id || null,
                numero_lote: r.numero_lote || null,
                data_validade: r.data_validade || null,
              })),
            });

            let clientOpId: string;
            if (
              inFlightOpRef.current &&
              inFlightOpRef.current.invId === currentInvId &&
              inFlightOpRef.current.baseServerSeq === baseSeqToSend &&
              inFlightOpRef.current.payloadSignature === payloadSignature
            ) {
              clientOpId = inFlightOpRef.current.clientOpId;
            } else {
              clientOpId = `op-${clientSessionIdRef.current}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
              inFlightOpRef.current = {
                invId: currentInvId,
                baseServerSeq: baseSeqToSend,
                payloadSignature,
                clientOpId,
              };
            }

            const patchPayload = {
              cabecalho: cabecalhoPayload,
              itens_atualizados: itensAtualizadosPayload,
              itens_removidos: removedList,
              contados_keys: deltaCountedKeys,
              client_seq: thisClientSeq,
              client_op_id: clientOpId,
              base_server_seq: baseSeqToSend,
              source,
            };

            let res: Response;
            try {
              res = await fetch(`/api/inventarios/${currentInvId}/itens`, {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json', ...getAuthHeaders() },
                body: JSON.stringify(patchPayload),
              });
            } catch (netErr: any) {
              // Preserva inFlightOpRef.current intacto para que a retentativa seja idempotente se o servidor já tiver gravado
              const msg = netErr?.message || 'Falha de comunicação ao salvar alterações.';
              setSaveStatus(typeof navigator !== 'undefined' && !navigator.onLine ? 'offline' : 'erro');
              setSaveErrorDetail(msg);
              lastFlushErrorRef.current = msg;
              persistLocalDraft(currentInvId);
              return false;
            }

            if (sessionEpochRef.current !== myEpoch) return false;
            const data = await res.json().catch(() => ({}));

            if (res.status === 401) {
              inFlightOpRef.current = null;
              const msg = 'Sessão expirada (401). Seu rascunho permanece seguro no armazenamento local.';
              setSaveStatus('erro');
              setSaveErrorDetail(msg);
              lastFlushErrorRef.current = msg;
              persistLocalDraft(currentInvId);
              return false;
            }

            if (res.status === 409) {
              inFlightOpRef.current = null;
              if (data.code === 'STALE_SERVER_SEQ') {
                persistLocalDraft(currentInvId);
                const outcome = await reconcileAfterVersionConflict(currentInvId, myEpoch);
                if (outcome === 'resolved_clean') return true;
                if (outcome === 'requeued') {
                  if (autoMergeAttempt < 2) {
                    return await executeCycle(autoMergeAttempt + 1);
                  }
                  setSaveStatus('pendente');
                  setSaveErrorDetail('Alterações não conflitantes preparadas na versão atual. Clique em Sincronizar Agora para concluir.');
                  return false;
                }
                return false;
              }
              if (data.code === 'INVENTARIO_JA_FINALIZADO') {
                await reconcileAfterVersionConflict(currentInvId, myEpoch);
                return false;
              }
              if (data.code === 'CONFLITO_DUPLICIDADE') {
                if (Array.isArray(data.conflitos_duplicidade)) {
                  setConflitosDuplicidade(data.conflitos_duplicidade);
                }
                const msg = data.error || 'Itens duplicados com contagens físicas divergentes.';
                setSaveStatus('erro');
                setSaveErrorDetail(msg);
                lastFlushErrorRef.current = msg;
                persistLocalDraft(currentInvId);
                return false;
              }
              const msg = data.error || 'Conflito ao sincronizar inventário (409).';
              setSaveStatus('erro');
              setSaveErrorDetail(msg);
              lastFlushErrorRef.current = msg;
              persistLocalDraft(currentInvId);
              return false;
            }

            if (!res.ok) {
              inFlightOpRef.current = null;
              const msg = data.error || 'Erro ao sincronizar itens com o servidor.';
              setSaveStatus('erro');
              setSaveErrorDetail(msg);
              lastFlushErrorRef.current = msg;
              persistLocalDraft(currentInvId);
              return false;
            }

            // PATCH confirmado pelo servidor
            inFlightOpRef.current = null;
            const newSeq = Number(data.server_seq || serverSeqRef.current + 1);
            serverSeqRef.current = Math.max(serverSeqRef.current, newSeq);
            setServerSeq(serverSeqRef.current);
            setLastSavedTime(new Date().toLocaleTimeString('pt-BR'));

            const upsertedIdByKey = new Map<string, number>();
            if (Array.isArray(data.upserted_ids)) {
              for (const u of data.upserted_ids) {
                if (u?.item_key && u?.id) upsertedIdByKey.set(String(u.item_key), Number(u.id));
              }
            }

            if (upsertedIdByKey.size > 0) {
              const updatedGrid = formItensRef.current.map((it) => {
                const k = getCanonicalItemKey(it);
                const srvId = upsertedIdByKey.get(k);
                return srvId && !it.id ? { ...it, id: srvId } : it;
              });
              formItensRef.current = updatedGrid;
              setFormItens(updatedGrid);
            }

            for (const rem of removedList) {
              serverBaselineMapRef.current.delete(getCanonicalItemKey(rem));
            }

            for (const [k, sentEntry] of dirtyEntries) {
              const sentId = upsertedIdByKey.get(k) ?? sentEntry.item.id ?? null;
              const committedBase = makeItemBaseline(
                { ...sentEntry.item, id: sentId ?? undefined },
                true,
                (sentEntry.item as any).contado === false
                  ? false
                  : (sentEntry.item as any).contado === true ||
                    countedKeysRef.current.has(k) ||
                    getAllCandidateKeys(sentEntry.item).some((ck) => countedKeysRef.current.has(ck))
              );
              serverBaselineMapRef.current.set(k, committedBase);

              const latestEntry = dirtyItemsMapRef.current.get(k);
              if (!latestEntry) continue;
              const sameAsSent =
                latestEntry.item.quantidade_fisica === sentEntry.item.quantidade_fisica &&
                normalizeLoteStr(latestEntry.item.numero_lote) === normalizeLoteStr(sentEntry.item.numero_lote) &&
                normalizeValidadeStr(latestEntry.item.data_validade) === normalizeValidadeStr(sentEntry.item.data_validade) &&
                (latestEntry.item as any).contado === (sentEntry.item as any).contado;

              if (sameAsSent) {
                dirtyItemsMapRef.current.delete(k);
              } else {
                dirtyItemsMapRef.current.set(k, {
                  ...latestEntry,
                  item: sentId && !latestEntry.item.id ? { ...latestEntry.item, id: sentId } : latestEntry.item,
                  base: committedBase,
                });
              }
            }

            removedItemsRef.current = removedItemsRef.current.slice(removedList.length);
            if (headerDirty) {
              headerBaselineRef.current = hdr;
              if (headerVersionRef.current === sentHeaderVer) {
                dirtyHeaderRef.current = false;
              }
            }
          }

          const remaining = dirtyItemsMapRef.current.size + removedItemsRef.current.length;
          setPendingDirtyCount(remaining);

          if (remaining === 0 && !dirtyHeaderRef.current) {
            setSaveStatus('salvo');
            setSaveErrorDetail(null);
            lastFlushErrorRef.current = null;
            if (!localRecoveryOfferRef.current) {
              clearLocalDraft(currentInvId);
            }
          } else {
            setSaveStatus('pendente');
            persistLocalDraft(currentInvId);
          }

          return true;
        } catch (err: any) {
          const msg = err?.message || 'Falha de comunicação ao salvar alterações.';
          setSaveStatus(typeof navigator !== 'undefined' && !navigator.onLine ? 'offline' : 'erro');
          setSaveErrorDetail(msg);
          lastFlushErrorRef.current = msg;
          persistLocalDraft(editingInvIdRef.current);
          return false;
        }
      };

      const runPromise = (async (): Promise<boolean> => {
        let ok = await executeCycle(0);
        while (
          ok &&
          sessionEpochRef.current === myEpoch &&
          !syncConflictsActiveRef.current &&
          (pendingResyncRef.current ||
            dirtyItemsMapRef.current.size > 0 ||
            removedItemsRef.current.length > 0 ||
            dirtyHeaderRef.current)
        ) {
          pendingResyncRef.current = false;
          ok = await executeCycle(0);
        }
        pendingResyncRef.current = false;
        return ok;
      })();

      activeFlushPromiseRef.current = runPromise;
      try {
        return await runPromise;
      } finally {
        if (activeFlushPromiseRef.current === runPromise) {
          activeFlushPromiseRef.current = null;
        }
      }
    },
    [formFinalizado, viewMode, getAuthHeaders, persistLocalDraft, clearLocalDraft, reconcileAfterVersionConflict]
  );

  const scheduleIncrementalSave = useCallback(
    (delayMs = 800, source: 'auto_incremental' | 'blur' = 'auto_incremental') => {
      if (isHydratingRef.current || formFinalizado === 1) return;
      const pendingTotal = dirtyItemsMapRef.current.size + removedItemsRef.current.length;
      setPendingDirtyCount(pendingTotal);
      if (syncConflictsActiveRef.current) {
        persistLocalDraft(editingInvIdRef.current);
        return;
      }
      setSaveStatus(isOnline ? 'pendente' : 'offline');
      persistLocalDraft(editingInvIdRef.current);
      if (debounceTimerRef.current) clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = setTimeout(() => {
        flushPendingChanges(source);
      }, delayMs);
    },
    [formFinalizado, isOnline, persistLocalDraft, flushPendingChanges]
  );

  // Monitoramento de rede (Online/Offline) e Proteção de saída (beforeunload)
  useEffect(() => {
    const onOnline = () => {
      setIsOnline(true);
      if (viewMode === 'cadastro' && formFinalizado === 0) {
        toast.info('Conexão Restabelecida', 'Sincronizando alterações pendentes do inventário...');
        flushPendingChanges('auto_incremental');
      }
    };
    const onOffline = () => {
      setIsOnline(false);
      if (viewMode === 'cadastro' && formFinalizado === 0) {
        setSaveStatus('offline');
        persistLocalDraft(editingInvIdRef.current);
        toast.warning('Modo Offline', 'Sem conexão — suas contagens estão salvas localmente e serão enviadas ao reconectar.');
      }
    };
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      if (
        viewMode === 'cadastro' &&
        formFinalizado === 0 &&
        (pendingDirtyCount > 0 || saveStatus === 'pendente' || saveStatus === 'salvando' || saveStatus === 'offline' || saveStatus === 'erro')
      ) {
        e.preventDefault();
        e.returnValue = '';
      }
    };

    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => {
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
      window.removeEventListener('beforeunload', onBeforeUnload);
    };
  }, [viewMode, formFinalizado, pendingDirtyCount, saveStatus, flushPendingChanges, persistLocalDraft, toast]);

  // Carrega grupos e subgrupos da área ativa
  useEffect(() => {
    const headers = getAuthHeaders();
    fetch('/api/grupos-produtos', { headers })
      .then((r) => r.json())
      .then((data) => { if (Array.isArray(data)) setGrupos(data); })
      .catch(() => {});
    fetch('/api/subgrupos-produtos', { headers })
      .then((r) => r.json())
      .then((data) => { if (Array.isArray(data)) setSubgrupos(data); })
      .catch(() => {});
  }, [getAuthHeaders]);

  // Carrega listagem de inventários
  const carregarInventarios = useCallback(async () => {
    setIsLoading(true);
    try {
      const params = new URLSearchParams();
      if (filtroCodigo) params.append('codigo', filtroCodigo);
      if (filtroDataInicio) params.append('data_inicio', filtroDataInicio);
      if (filtroDataFim) params.append('data_fim', filtroDataFim);
      if (filtroFinalizado !== 'TODOS') params.append('finalizado', filtroFinalizado);
      if (filtroCentroCustoId) params.append('centro_custo_id', filtroCentroCustoId);

      const res = await fetch(`/api/inventarios?${params.toString()}`, {
        headers: getAuthHeaders(),
      });
      if (res.ok) {
        const data = await res.json();
        setInventarios(data);
      } else {
        const errData = await res.json().catch(() => ({}));
        toast.error('Erro ao Carregar', errData.error || 'Não foi possível carregar os inventários.');
      }
    } catch {
      toast.error('Falha de Rede', 'Erro de conexão com o servidor.');
    } finally {
      setIsLoading(false);
    }
  }, [filtroCodigo, filtroDataInicio, filtroDataFim, filtroFinalizado, filtroCentroCustoId, getAuthHeaders, toast]);

  useEffect(() => {
    carregarInventarios();
  }, [carregarInventarios]);

  const handleLimparFiltros = () => {
    setFiltroCodigo('');
    setFiltroDataInicio('');
    setFiltroDataFim('');
    setFiltroFinalizado('TODOS');
    setFiltroCentroCustoId('');
    setCurrentPage(1);
    carregarInventarios();
  };

  const resetFormBuffers = () => {
    sessionEpochRef.current += 1;
    if (debounceTimerRef.current) clearTimeout(debounceTimerRef.current);
    dirtyItemsMapRef.current.clear();
    serverBaselineMapRef.current.clear();
    removedItemsRef.current = [];
    dirtyHeaderRef.current = false;
    headerVersionRef.current = 0;
    headerBaselineRef.current = null;
    inFlightOpRef.current = null;
    createRequestIdRef.current = null;
    serverSeqRef.current = 0;
    setServerSeq(0);
    lastFlushErrorRef.current = null;
    setPendingDirtyCount(0);
    setSaveErrorDetail(null);
    setLocalRecoveryOffer(null);
    localRecoveryOfferRef.current = null;
    setSyncConflictModal(null);
    syncConflictsActiveRef.current = false;
    setConflitosDuplicidade([]);
    setHistoricoIncompleto(false);
    setConfirmarZeramentoCheck(false);
    setConfirmarLegadoSemRastreioCheck(false);
    setRawContagens({});
    setItensPage(1);
    setFiltroItensBusca('');
    setFiltroItensGrupo('todos');
    setFiltroItensSubgrupo('todos');
    setFiltroItensLote('');
    setFiltroItensValIni('');
    setFiltroItensValFim('');
    setFiltroStatusMulti([]);
  };

  // Criar Novo Inventário
  const handleNovoInventario = async () => {
    isHydratingRef.current = true;
    resetFormBuffers();
    const myEpoch = sessionEpochRef.current;

    setViewMode('cadastro');
    setFormMode('create');
    setEditingInvId(null);
    editingInvIdRef.current = null;
    setActiveTab('dados_principais');

    const hoje = new Date();
    const dataInit = hoje.toISOString().slice(0, 10);
    const horaInit = hoje.toTimeString().slice(0, 8);
    const empInit = activeUnidade?.id || currentUser.empresa_id || 1;
    let codInit = `INV-${hoje.getFullYear()}-0001`;

    setFormData(dataInit);
    setFormHora(horaInit);
    setFormEmpresaId(empInit);
    setFormEmpresaNome(activeUnidade ? `${activeUnidade.codigo} - ${activeUnidade.nome}` : '001 - Almoxarifado Central');
    setFormCentroCustoId('');
    setFormZeraPorLote(false);
    setFormZeraNaoListados(false);
    setFormIncluirZeradosVencidos(false);
    setFormObservacao('');
    setFormFinalizado(0);
    setRastreioContagemDisponivel(true);
    setHistoricoIncompleto(false);
    setConflitosDuplicidade([]);
    setCountedKeys(new Set());
    countedKeysRef.current = new Set();
    setServerSeq(0);
    serverSeqRef.current = 0;
    setLastSavedTime('');
    setSaveStatus('salvo');

    try {
      const codRes = await fetch('/api/inventarios/sugestao-codigo', { headers: getAuthHeaders() });
      if (sessionEpochRef.current !== myEpoch) return;
      if (codRes.ok) {
        const codData = await codRes.json();
        codInit = codData.codigo;
        setFormCodigo(codData.codigo);
      } else {
        setFormCodigo(codInit);
      }
    } catch {
      if (sessionEpochRef.current !== myEpoch) return;
      setFormCodigo(codInit);
    }

    headerBaselineRef.current = {
      codigo: codInit,
      data: dataInit,
      hora: horaInit,
      empresa_id: empInit,
      centro_custo_id: '',
      zera_por_lote: 0,
      zera_nao_listados: 0,
      observacao: '',
    };

    try {
      const itemsRes = await fetch('/api/inventarios/itens-base?incluir_zerados_vencidos=0', {
        headers: getAuthHeaders(),
      });
      if (sessionEpochRef.current !== myEpoch) return;
      if (itemsRes.ok) {
        const itemsData: ItemInventario[] = await itemsRes.json();
        formItensRef.current = itemsData;
        setFormItens(itemsData);
        const baseMap = new Map<string, InvItemBaseline>();
        for (const it of itemsData) {
          baseMap.set(getCanonicalItemKey(it), makeItemBaseline(it, false, false));
        }
        serverBaselineMapRef.current = baseMap;
      } else {
        formItensRef.current = [];
        setFormItens([]);
      }
    } catch {
      if (sessionEpochRef.current !== myEpoch) return;
      formItensRef.current = [];
      setFormItens([]);
    }

    try {
      const rawLocal = localStorage.getItem(getDraftStorageKey(null));
      if (rawLocal) {
        const parsed = JSON.parse(rawLocal);
        const hasPending =
          (Array.isArray(parsed?.dirtyEntries) && parsed.dirtyEntries.length > 0) ||
          (Array.isArray(parsed?.dirtyItems) && parsed.dirtyItems.length > 0) ||
          (Array.isArray(parsed?.removedItems) && parsed.removedItems.length > 0);
        if (hasPending) {
          setLocalRecoveryOffer(parsed);
          localRecoveryOfferRef.current = parsed;
        }
      }
    } catch {}

    requestAnimationFrame(() => {
      if (sessionEpochRef.current === myEpoch) {
        isHydratingRef.current = false;
      }
    });
  };

  const handleToggleIncluirZeradosVencidos = async (incluir: boolean) => {
    setFormIncluirZeradosVencidos(incluir);
    if (formFinalizado === 1) return;
    try {
      const res = await fetch(
        `/api/inventarios/itens-base?incluir_zerados_vencidos=${incluir ? '1' : '0'}${formCentroCustoId ? `&centro_custo_id=${formCentroCustoId}` : ''}`,
        { headers: getAuthHeaders() }
      );
      if (res.ok) {
        const baseList: ItemInventario[] = await res.json();
        // Preserva contagens já digitadas caso o usuário alterne este filtro no meio da conferência
        const currentByKey = new Map<string, ItemInventario>();
        for (const it of formItensRef.current) {
          currentByKey.set(getCanonicalItemKey(it), it);
        }
        const merged = baseList.map((b) => {
          const prev = currentByKey.get(getCanonicalItemKey(b));
          if (prev) return prev;
          const k = getCanonicalItemKey(b);
          if (!serverBaselineMapRef.current.has(k)) {
            serverBaselineMapRef.current.set(k, makeItemBaseline(b, Boolean(editingInvIdRef.current), false));
          }
          return b;
        });
        formItensRef.current = merged;
        setFormItens(merged);
        toast.info(
          'Filtro do Inventário',
          incluir
            ? 'Itens zerados e com validade vencida foram incluídos na grade.'
            : 'Itens zerados e com validade vencida ocultados por padrão.'
        );
      }
    } catch {
      toast.error('Erro', 'Falha ao recarregar lista de itens.');
    }
  };

  // Carrega Aba 3 Auditoria & Conciliação
  const carregarAuditoriaEConciliacao = useCallback(
    async (invId: number) => {
      setLoadingAuditoria(true);
      try {
        const [audRes, concRes] = await Promise.all([
          fetch(`/api/inventarios/${invId}/auditoria`, { headers: getAuthHeaders() }),
          fetch(`/api/inventarios/${invId}/conciliacao`, { headers: getAuthHeaders() }),
        ]);
        if (audRes.ok) {
          const audJson = await audRes.json();
          setAuditoriaData(audJson);
          if (audJson?.historico_incompleto) setHistoricoIncompleto(true);
        } else {
          const errAud = await audRes.json().catch(() => ({}));
          setAuditoriaData(null);
          toast.error('Erro na Auditoria', errAud.error || 'Não foi possível ler os dados de auditoria no banco.');
        }
        if (concRes.ok) {
          setConciliacaoData(await concRes.json());
        } else {
          const errConc = await concRes.json().catch(() => ({}));
          setConciliacaoData(null);
          toast.error('Erro na Conciliação', errConc.error || 'Não foi possível ler a conciliação deste inventário.');
        }
      } catch {
        toast.error('Auditoria', 'Erro ao carregar dados de auditoria e conciliação.');
      } finally {
        setLoadingAuditoria(false);
      }
    },
    [getAuthHeaders, toast]
  );

  // Abre Inventário Existente
  const handleAbrirInventario = async (inv: InventarioEstoque) => {
    isHydratingRef.current = true;
    resetFormBuffers();
    const myEpoch = sessionEpochRef.current;
    setAuditoriaData(null);
    setConciliacaoData(null);

    setViewMode('cadastro');
    setEditingInvId(inv.id);
    editingInvIdRef.current = inv.id;
    setFormMode(inv.finalizado === 1 ? 'view' : 'edit');
    setActiveTab('dados_principais');

    setFormCodigo(inv.codigo);
    setFormData(inv.data);
    setFormHora(inv.hora);
    setFormEmpresaId(inv.empresa_id || 1);
    setFormEmpresaNome(inv.empresa_codigo && inv.empresa_nome ? `${inv.empresa_codigo} - ${inv.empresa_nome}` : '001 - Almoxarifado Central');
    setFormCentroCustoId(inv.centro_custo_id);
    setFormZeraPorLote(inv.zera_por_lote === 1);
    setFormZeraNaoListados(inv.zera_nao_listados === 1);
    setFormObservacao(inv.observacao || '');
    setFormFinalizado(inv.finalizado);

    try {
      const res = await fetch(`/api/inventarios/${inv.id}`, { headers: getAuthHeaders() });
      if (sessionEpochRef.current !== myEpoch) return;
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error('Erro ao Abrir Inventário', data.error || 'Não foi possível carregar este inventário.');
        formItensRef.current = [];
        setFormItens([]);
        setViewMode('consulta');
        return;
      }

      const items: ItemInventario[] = Array.isArray(data.itens) ? data.itens : [];
      formItensRef.current = items;
      setFormItens(items);
      const rastreioAtivo = Boolean(data.rastreio_contagem_disponivel);
      setRastreioContagemDisponivel(rastreioAtivo);
      setHistoricoIncompleto(Boolean(data.historico_incompleto));
      const conflitosList = Array.isArray(data.conflitos_duplicidade) ? data.conflitos_duplicidade : [];
      setConflitosDuplicidade(conflitosList);
      if (conflitosList.length > 0) {
        toast.warning(
          'Conflito de Duplicidade Detectado',
          `Existem ${conflitosList.length} produto(s)/lote(s) duplicados com quantidades divergentes neste inventário. Revise na grade antes de finalizar.`
        );
      }

      const seqVal = Number(data.server_seq || 0);
      setServerSeq(seqVal);
      serverSeqRef.current = seqVal;
      setLastSavedTime(data.last_saved_at ? new Date(data.last_saved_at).toLocaleTimeString('pt-BR') : '');
      setSaveStatus('salvo');

      const cSet = new Set<string>();
      if (Array.isArray(data.counted_keys)) {
        data.counted_keys.forEach((k: string) => cSet.add(String(k)));
      }
      items.forEach((it: any) => {
        if (it.contado === true) {
          getAllCandidateKeys(it).forEach((k) => cSet.add(k));
        }
      });
      setCountedKeys(cSet);
      countedKeysRef.current = cSet;

      // Baseline oficial desta sessão a partir dos dados carregados do servidor
      const baseMap = new Map<string, InvItemBaseline>();
      for (const it of items) {
        const cState = resolveServerItemCounted(it, cSet, rastreioAtivo);
        baseMap.set(getCanonicalItemKey(it), makeItemBaseline(it, true, cState));
      }
      serverBaselineMapRef.current = baseMap;
      headerBaselineRef.current = {
        codigo: data.codigo || inv.codigo,
        data: data.data || inv.data,
        hora: data.hora || inv.hora,
        empresa_id: data.empresa_id || inv.empresa_id || 1,
        centro_custo_id: data.centro_custo_id || inv.centro_custo_id,
        zera_por_lote: Number(data.zera_por_lote ?? inv.zera_por_lote ?? 0),
        zera_nao_listados: Number(data.zera_nao_listados ?? inv.zera_nao_listados ?? 0),
        observacao: data.observacao ?? inv.observacao ?? '',
      };

      // Verifica rascunho local pendente apenas se houver itens/remoções efetivamente pendentes
      if (data.finalizado === 0) {
        try {
          const rawLocal = localStorage.getItem(getDraftStorageKey(inv.id));
          if (rawLocal) {
            const parsed = JSON.parse(rawLocal);
            const hasChanges =
              (Array.isArray(parsed?.dirtyEntries) && parsed.dirtyEntries.length > 0) ||
              (Array.isArray(parsed?.dirtyItems) && parsed.dirtyItems.length > 0) ||
              (Array.isArray(parsed?.removedItems) && parsed.removedItems.length > 0);
            if (hasChanges) {
              setLocalRecoveryOffer(parsed);
              localRecoveryOfferRef.current = parsed;
            } else {
              localStorage.removeItem(getDraftStorageKey(inv.id));
            }
          }
        } catch {}
      }
    } catch {
      if (sessionEpochRef.current === myEpoch) {
        toast.error('Erro', 'Não foi possível carregar os itens deste inventário.');
      }
    } finally {
      requestAnimationFrame(() => {
        if (sessionEpochRef.current === myEpoch) {
          isHydratingRef.current = false;
        }
      });
    }
  };

  // Recuperar ou descartar rascunho local oferecido com reconciliação 3 vias (evita sobrescrita cega de v1 -> v5)
  const handleAplicarRascunhoLocal = () => {
    if (!localRecoveryOffer || formFinalizado === 1) return;
    isHydratingRef.current = true;
    const rec = localRecoveryOffer;
    const draftSeq = rec?.serverSeq !== undefined && rec?.serverSeq !== null ? Number(rec.serverSeq) : null;

    const draftDirtyList: Array<{ key: string; entry: DirtyItemEntry }> = [];
    if (Array.isArray(rec.dirtyEntries) && rec.dirtyEntries.length > 0) {
      for (const de of rec.dirtyEntries) {
        if (!de?.item) continue;
        const k = String(de.key || getCanonicalItemKey(de.item));
        const base: InvItemBaseline = de.base
          ? de.base
          : {
              ...makeItemBaseline(de.item, Boolean(editingInvIdRef.current), null),
              desconhecida: draftSeq === null || draftSeq < serverSeqRef.current,
            };
        draftDirtyList.push({
          key: k,
          entry: { item: de.item, base, editedAt: de.editedAt },
        });
      }
    } else if (Array.isArray(rec.dirtyItems)) {
      for (const d of rec.dirtyItems) {
        if (!d) continue;
        const k = getCanonicalItemKey(d);
        draftDirtyList.push({
          key: k,
          entry: {
            item: d,
            base: {
              ...makeItemBaseline(d, Boolean(d.id || editingInvIdRef.current), null),
              desconhecida: draftSeq === null || draftSeq < serverSeqRef.current,
            },
          },
        });
      }
    }

    const draftRemovedList: RemovedItemEntry[] = Array.isArray(rec.removedItems) ? rec.removedItems : [];

    // Combina com alterações já feitas nesta sessão antes de clicar em Recuperar
    const combinedMap = new Map<string, DirtyItemEntry>();
    for (const { key, entry } of draftDirtyList) {
      combinedMap.set(key, entry);
    }
    for (const [k, curEntry] of dirtyItemsMapRef.current.entries()) {
      combinedMap.set(k, curEntry);
    }

    const reconciled = reconcileWithServer({
      serverItens: formItensRef.current,
      serverCountedKeys: countedKeysRef.current,
      serverRastreioDisponivel: rastreioContagemDisponivel,
      dirtyEntries: Array.from(combinedMap.entries()).map(([k, entry]) => ({ key: k, entry })),
      removedItems: [...draftRemovedList, ...removedItemsRef.current],
      draftServerSeq: draftSeq,
      currentServerSeq: serverSeqRef.current,
    });

    formItensRef.current = reconciled.mergedItens;
    setFormItens(reconciled.mergedItens);
    countedKeysRef.current = reconciled.mergedCountedKeys;
    setCountedKeys(reconciled.mergedCountedKeys);
    dirtyItemsMapRef.current = reconciled.nextDirtyMap;
    removedItemsRef.current = reconciled.nextRemovedItems;
    serverBaselineMapRef.current = reconciled.newServerBaselineMap;

    setLocalRecoveryOffer(null);
    localRecoveryOfferRef.current = null;
    const pendingTotal = reconciled.nextDirtyMap.size + reconciled.nextRemovedItems.length;
    setPendingDirtyCount(pendingTotal);

    if (reconciled.conflicts.length > 0) {
      syncConflictsActiveRef.current = true;
      setSyncConflictModal({
        invId: editingInvIdRef.current || 0,
        serverSeq: serverSeqRef.current,
        lastSavedBy: null,
        lastSavedAt: null,
        items: reconciled.conflicts,
        headerConflict: null,
        headerResolution: 'server',
      });
      setSaveStatus('pendente');
      setSaveErrorDetail(`${reconciled.conflicts.length} conflito(s) no rascunho local aguardando conferência.`);
      requestAnimationFrame(() => {
        isHydratingRef.current = false;
        persistLocalDraft(editingInvIdRef.current);
      });
      toast.warning(
        'Conflitos Detectados no Backup',
        `${reconciled.conflicts.length} item(ns) já possuem alteração mais recente no servidor. Confira no painel antes de sincronizar.`
      );
      return;
    }

    if (pendingTotal === 0) {
      clearLocalDraft(editingInvIdRef.current);
      setSaveStatus('salvo');
      setSaveErrorDetail(null);
      requestAnimationFrame(() => {
        isHydratingRef.current = false;
      });
      toast.info(
        'Backup Já Sincronizado',
        reconciled.alreadySavedCount > 0
          ? `Todas as ${reconciled.alreadySavedCount} alteração(ões) do backup local já estavam salvas no servidor.`
          : 'Nenhuma alteração pendente encontrada após comparar com o servidor.'
      );
      return;
    }

    requestAnimationFrame(() => {
      isHydratingRef.current = false;
      scheduleIncrementalSave(300, 'auto_incremental');
    });
    toast.success(
      'Rascunho Recuperado',
      `${pendingTotal} item(ns) pendente(s) recuperado(s)${reconciled.alreadySavedCount > 0 ? ` (${reconciled.alreadySavedCount} já gravado(s) no servidor ignorado(s))` : ''} e enfileirado(s) para sincronização.`
    );
  };

  const handleDescartarRascunhoLocal = () => {
    clearLocalDraft(editingInvId);
    setLocalRecoveryOffer(null);
    localRecoveryOfferRef.current = null;
    toast.info('Rascunho Descartado', 'Backup local descartado.');
  };

  // Aplicação das escolhas do usuário no Modal de Resolução de Conflitos (Original vs Local vs Servidor)
  const handleAplicarResolucaoConflitos = async () => {
    if (!syncConflictModal) return;
    const modal = syncConflictModal;
    syncConflictsActiveRef.current = false;
    setSyncConflictModal(null);

    const nextCounted = new Set(countedKeysRef.current);
    const nextRaw = { ...rawContagens };
    let nextItems = [...formItensRef.current];

    for (const c of modal.items) {
      if (c.resolution === 'local') {
        if (c.localDeleted && c.serverItem) {
          const srvBase = makeItemBaseline(c.serverItem, true, c.serverCounted);
          removedItemsRef.current.push({
            id: c.serverItem.id,
            produto_id: c.serverItem.produto_id,
            lote_id: c.serverItem.lote_id ?? null,
            numero_lote: c.serverItem.numero_lote ?? null,
            data_validade: c.serverItem.data_validade ?? null,
            base: srvBase,
          });
          nextItems = nextItems.filter((it) =>
            c.serverItem?.id ? it.id !== c.serverItem.id : getCanonicalItemKey(it) !== c.key
          );
          dirtyItemsMapRef.current.delete(c.key);
        } else if (c.localItem) {
          const localContado = c.localItem.contado === false ? false : c.localItem.contado === true ? true : null;
          const srvItem = c.serverItem;
          const qSis = round4(parseDecimal(srvItem?.quantidade_sistema ?? c.localItem.quantidade_sistema, 0));
          const qFis = localContado === false ? qSis : Math.max(0, round4(parseDecimal(c.localItem.quantidade_fisica, qSis)));
          const chosenItem: ItemInventario = {
            ...(srvItem || c.localItem),
            id: srvItem?.id ?? undefined,
            lote_id: srvItem?.lote_id ?? c.localItem.lote_id ?? null,
            quantidade_sistema: qSis,
            quantidade_fisica: qFis,
            diferenca: localContado === false ? 0 : round4(qFis - qSis),
            contado: localContado,
          };
          const chosenKey = getCanonicalItemKey(chosenItem);
          const srvBase = srvItem
            ? makeItemBaseline(srvItem, true, c.serverCounted)
            : { ...c.base, existeNoServidor: false, desconhecida: false };

          dirtyItemsMapRef.current.set(chosenKey, {
            item: chosenItem,
            base: srvBase,
            editedAt: new Date().toISOString(),
          });

          const existingIdx = nextItems.findIndex((it) =>
            srvItem?.id ? it.id === srvItem.id : getCanonicalItemKey(it) === chosenKey
          );
          if (existingIdx >= 0) {
            nextItems[existingIdx] = chosenItem;
          } else {
            nextItems.unshift(chosenItem);
          }

          if (localContado === false) {
            getAllCandidateKeys(chosenItem).forEach((ck) => nextCounted.delete(ck));
            nextRaw[chosenKey] = '';
          } else if (localContado === true) {
            getAllCandidateKeys(chosenItem).forEach((ck) => nextCounted.add(ck));
            nextRaw[chosenKey] = String(qFis);
          }
        }
      } else {
        // 'server': mantém valor do servidor e descarta pendência local daquele item
        dirtyItemsMapRef.current.delete(c.key);
        delete nextRaw[c.key];
      }
    }

    if (modal.headerConflict) {
      if (modal.headerResolution === 'local') {
        dirtyHeaderRef.current = true;
        headerVersionRef.current += 1;
        headerBaselineRef.current = modal.headerConflict.serverHeader;
      } else {
        const sh = modal.headerConflict.serverHeader;
        setFormData(sh.data);
        setFormHora(sh.hora);
        setFormCentroCustoId(sh.centro_custo_id);
        setFormZeraPorLote(sh.zera_por_lote === 1);
        setFormZeraNaoListados(sh.zera_nao_listados === 1);
        setFormObservacao(sh.observacao);
        dirtyHeaderRef.current = false;
        headerBaselineRef.current = sh;
      }
    }

    formItensRef.current = nextItems;
    setFormItens(nextItems);
    countedKeysRef.current = nextCounted;
    setCountedKeys(nextCounted);
    setRawContagens(nextRaw);

    const remaining = dirtyItemsMapRef.current.size + removedItemsRef.current.length;
    setPendingDirtyCount(remaining);
    setSaveErrorDetail(null);
    lastFlushErrorRef.current = null;

    if (remaining === 0 && !dirtyHeaderRef.current) {
      setSaveStatus('salvo');
      clearLocalDraft(editingInvIdRef.current);
      toast.success('Conflitos Resolvidos', 'Tela alinhada com a versão mais recente do servidor.');
    } else {
      persistLocalDraft(editingInvIdRef.current);
      await flushPendingChanges('manual');
    }
  };

  // Carrega Auditoria sempre que usuário entra na Aba 3
  useEffect(() => {
    if (viewMode === 'cadastro' && activeTab === 'auditoria' && editingInvId) {
      carregarAuditoriaEConciliacao(editingInvId);
    }
  }, [viewMode, activeTab, editingInvId, carregarAuditoriaEConciliacao]);

  // Atualização de célula de contagem física -> distingue campo vazio (não contado) de zero digitado ("0")
  const handleUpdateContagemFisica = (itTarget: ItemInventario, valorDigitado: string) => {
    if (formFinalizado === 1) return;
    const key = getCanonicalItemKey(itTarget);

    setRawContagens((prev) => ({
      ...prev,
      [key]: valorDigitado,
    }));

    const trimmed = valorDigitado.trim();
    const qtdSistema = round4(itTarget.quantidade_sistema);
    const matchTarget = (item: ItemInventario) =>
      itTarget.id ? item.id === itTarget.id : getCanonicalItemKey(item) === key;

    if (trimmed === '') {
      const clearedItem: ItemInventario = {
        ...itTarget,
        quantidade_fisica: qtdSistema,
        diferenca: 0,
        contado: false,
      };
      setFormItens((prev) => {
        const next = prev.map((item) => (matchTarget(item) ? clearedItem : item));
        formItensRef.current = next;
        return next;
      });

      const nextCounted = new Set(countedKeysRef.current);
      getAllCandidateKeys(itTarget).forEach((ck) => nextCounted.delete(ck));
      setCountedKeys(nextCounted);
      countedKeysRef.current = nextCounted;

      const existingEntry = dirtyItemsMapRef.current.get(key);
      const base =
        existingEntry?.base ||
        serverBaselineMapRef.current.get(key) ||
        makeItemBaseline(itTarget, Boolean(itTarget.id || editingInvIdRef.current), isItemCounted(itTarget));
      dirtyItemsMapRef.current.set(key, {
        item: clearedItem,
        base,
        editedAt: new Date().toISOString(),
      });
      scheduleIncrementalSave(800, 'auto_incremental');
      return;
    }

    const parsed = parseDecimal(trimmed, NaN);
    if (!Number.isFinite(parsed)) {
      return;
    }

    const qtdFisica = Math.max(0, round4(parsed));
    const updatedItem: ItemInventario = {
      ...itTarget,
      quantidade_fisica: qtdFisica,
      diferenca: round4(qtdFisica - qtdSistema),
      contado: true,
    };

    setFormItens((prev) => {
      const next = prev.map((item) => (matchTarget(item) ? updatedItem : item));
      formItensRef.current = next;
      return next;
    });

    const nextCounted = new Set(countedKeysRef.current);
    getAllCandidateKeys(updatedItem).forEach((ck) => nextCounted.add(ck));
    setCountedKeys(nextCounted);
    countedKeysRef.current = nextCounted;

    const existingEntry = dirtyItemsMapRef.current.get(key);
    const base =
      existingEntry?.base ||
      serverBaselineMapRef.current.get(key) ||
      makeItemBaseline(itTarget, Boolean(itTarget.id || editingInvIdRef.current), isItemCounted(itTarget));
    dirtyItemsMapRef.current.set(key, {
      item: updatedItem,
      base,
      editedAt: new Date().toISOString(),
    });
    scheduleIncrementalSave(800, 'auto_incremental');
  };

  // Confirma explicitamente o saldo do sistema como contagem física do item (sem alterar quantidade)
  const handleConfirmarSaldoItem = (itTarget: ItemInventario) => {
    if (formFinalizado === 1) return;
    const key = getCanonicalItemKey(itTarget);
    const qtdSistema = round4(itTarget.quantidade_sistema);
    const updatedItem: ItemInventario = {
      ...itTarget,
      quantidade_fisica: qtdSistema,
      diferenca: 0,
      contado: true,
    };
    setRawContagens((prev) => ({
      ...prev,
      [key]: String(qtdSistema),
    }));
    const matchTarget = (item: ItemInventario) =>
      itTarget.id ? item.id === itTarget.id : getCanonicalItemKey(item) === key;
    setFormItens((prev) => {
      const next = prev.map((item) => (matchTarget(item) ? updatedItem : item));
      formItensRef.current = next;
      return next;
    });
    const nextCounted = new Set(countedKeysRef.current);
    getAllCandidateKeys(updatedItem).forEach((ck) => nextCounted.add(ck));
    setCountedKeys(nextCounted);
    countedKeysRef.current = nextCounted;

    const existingEntry = dirtyItemsMapRef.current.get(key);
    const base =
      existingEntry?.base ||
      serverBaselineMapRef.current.get(key) ||
      makeItemBaseline(itTarget, Boolean(itTarget.id || editingInvIdRef.current), isItemCounted(itTarget));
    dirtyItemsMapRef.current.set(key, {
      item: updatedItem,
      base,
      editedAt: new Date().toISOString(),
    });
    scheduleIncrementalSave(200, 'blur');
  };

  // Confirma explicitamente todos os itens filtrados ainda não contados com o saldo do sistema
  const handleConfirmarFiltradosComSaldoSistema = () => {
    if (formFinalizado === 1) return;
    let countMarked = 0;
    const nextCounted = new Set(countedKeysRef.current);
    const filteredKeys = new Set(itensFiltrados.map((it) => getCanonicalItemKey(it)));

    setFormItens((prev) => {
      const next = prev.map((it) => {
        const k = getCanonicalItemKey(it);
        if (!filteredKeys.has(k)) return it;
        if (isItemCounted(it) === true) return it;
        const qtdSis = round4(it.quantidade_sistema);
        const upd: ItemInventario = {
          ...it,
          quantidade_fisica: qtdSis,
          diferenca: 0,
          contado: true,
        };
        getAllCandidateKeys(upd).forEach((ck) => nextCounted.add(ck));
        const existingEntry = dirtyItemsMapRef.current.get(k);
        const base =
          existingEntry?.base ||
          serverBaselineMapRef.current.get(k) ||
          makeItemBaseline(it, Boolean(it.id || editingInvIdRef.current), isItemCounted(it));
        dirtyItemsMapRef.current.set(k, {
          item: upd,
          base,
          editedAt: new Date().toISOString(),
        });
        countMarked++;
        return upd;
      });
      formItensRef.current = next;
      return next;
    });

    if (countMarked === 0) {
      toast.info('Nenhuma Pendência', 'Todos os itens filtrados já estão marcados como contados.');
      return;
    }

    setCountedKeys(nextCounted);
    countedKeysRef.current = nextCounted;
    scheduleIncrementalSave(250, 'auto_incremental');
    toast.success('Contagem Confirmada', `${countMarked} item(ns) marcado(s) como conferidos com o saldo do sistema.`);
  };

  // Reinicia contagens para saldo do sistema (marcando como não contados)
  const handleLimparContagens = () => {
    if (formFinalizado === 1) return;
    setRawContagens({});
    const nextItems = formItensRef.current.map((it) => {
      const k = getCanonicalItemKey(it);
      const upd: ItemInventario = {
        ...it,
        quantidade_fisica: it.quantidade_sistema,
        diferenca: 0,
        contado: false,
      };
      const existingEntry = dirtyItemsMapRef.current.get(k);
      const base =
        existingEntry?.base ||
        serverBaselineMapRef.current.get(k) ||
        makeItemBaseline(it, Boolean(it.id || editingInvIdRef.current), isItemCounted(it));
      dirtyItemsMapRef.current.set(k, {
        item: upd,
        base,
        editedAt: new Date().toISOString(),
      });
      return upd;
    });
    formItensRef.current = nextItems;
    setFormItens(nextItems);
    setCountedKeys(new Set());
    countedKeysRef.current = new Set();
    scheduleIncrementalSave(400, 'auto_incremental');
    toast.info('Contagens Reiniciadas', 'As contagens físicas foram restauradas e desmarcadas como não contadas.');
  };

  // Adição manual de produto/lote
  const handleSalvarItemManual = () => {
    if (!manualProdutoId) {
      toast.warning('Atenção', 'Selecione um produto para adicionar à contagem.');
      return;
    }
    const prod = produtos.find((p) => p.id === Number(manualProdutoId));
    if (!prod) return;

    const existingForProd = formItensRef.current.find((it) => Number(it.produto_id) === Number(prod.id));
    const qtdFis = typeof manualQuantidadeFisica === 'number' ? round4(manualQuantidadeFisica) : 0;
    const loteNumNorm = manualNumeroLote ? manualNumeroLote.trim().toUpperCase() : 'LOTE-AVULSO';
    const validadeNorm = manualDataValidade ? manualDataValidade.slice(0, 10) : null;

    const novoItem: ItemInventario = {
      produto_id: prod.id,
      produto_codigo: prod.codigo,
      produto_nome: prod.nome,
      grupo_id: prod.grupo_id ?? existingForProd?.grupo_id,
      grupo_nome: prod.grupo_nome ?? existingForProd?.grupo_nome,
      subgrupo_id: (prod as any).subgrupo_id ?? (existingForProd as any)?.subgrupo_id,
      subgrupo_nome: (prod as any).subgrupo_nome ?? (existingForProd as any)?.subgrupo_nome,
      unidade_medida: prod.unidade_medida,
      produto_tipo: prod.tipo,
      lote_id: null,
      numero_lote: loteNumNorm,
      data_validade: validadeNorm,
      quantidade_sistema: 0,
      quantidade_fisica: qtdFis,
      diferenca: qtdFis,
      contado: true,
    };

    const newKey = getCanonicalItemKey(novoItem);
    setRawContagens((prev) => ({ ...prev, [newKey]: String(qtdFis) }));

    const nextCounted = new Set(countedKeysRef.current);

    setFormItens((prev) => {
      const idxSameLote = prev.findIndex(
        (it) =>
          Number(it.produto_id) === Number(prod.id) &&
          normalizeLoteStr(it.numero_lote) === loteNumNorm &&
          normalizeValidadeStr(it.data_validade) === (validadeNorm || '')
      );
      if (idxSameLote >= 0) {
        const next = prev.map((it, idx) => {
          if (idx === idxSameLote) {
            const sis = round4(it.quantidade_sistema || 0);
            const kUpd = getCanonicalItemKey(it);
            const upd: ItemInventario = {
              ...it,
              data_validade: validadeNorm || it.data_validade,
              quantidade_fisica: qtdFis,
              diferenca: round4(qtdFis - sis),
              contado: true,
            };
            const existingEntry = dirtyItemsMapRef.current.get(kUpd);
            const base =
              existingEntry?.base ||
              serverBaselineMapRef.current.get(kUpd) ||
              makeItemBaseline(it, Boolean(it.id || editingInvIdRef.current), isItemCounted(it));
            dirtyItemsMapRef.current.set(getCanonicalItemKey(upd), {
              item: upd,
              base,
              editedAt: new Date().toISOString(),
            });
            getAllCandidateKeys(upd).forEach((ck) => nextCounted.add(ck));
            return upd;
          }
          return it;
        });
        formItensRef.current = next;
        return next;
      }

      const existingNewEntry = dirtyItemsMapRef.current.get(newKey);
      dirtyItemsMapRef.current.set(newKey, {
        item: novoItem,
        base: existingNewEntry?.base || serverBaselineMapRef.current.get(newKey) || makeItemBaseline(novoItem, false, false),
        editedAt: new Date().toISOString(),
      });
      getAllCandidateKeys(novoItem).forEach((ck) => nextCounted.add(ck));
      const next = [novoItem, ...prev];
      formItensRef.current = next;
      return next;
    });

    setCountedKeys(nextCounted);
    countedKeysRef.current = nextCounted;
    scheduleIncrementalSave(200, 'auto_incremental');

    setIsAddManualModalOpen(false);
    setManualProdutoId('');
    setManualNumeroLote('');
    setManualDataValidade('');
    setManualQuantidadeFisica(0);
    toast.success('Item Adicionado', `${prod.codigo} - ${prod.nome} (${loteNumNorm}) incluído na grade.`);
  };

  // Remover item específico da grade (por id único ou objeto quando novo, evitando apagar outras linhas válidas)
  const handleRemoverItem = (itTarget: ItemInventario) => {
    if (formFinalizado === 1) return;
    const key = getCanonicalItemKey(itTarget);
    const existingEntry = dirtyItemsMapRef.current.get(key);
    const remBase =
      existingEntry?.base ||
      serverBaselineMapRef.current.get(key) ||
      makeItemBaseline(itTarget, Boolean(itTarget.id || editingInvIdRef.current), isItemCounted(itTarget));

    const remainingSameKey = formItensRef.current.some(
      (it) =>
        (itTarget.id ? it.id !== itTarget.id : it !== itTarget) &&
        getCanonicalItemKey(it) === key
    );
    if (!remainingSameKey) {
      dirtyItemsMapRef.current.delete(key);
    }
    if (itTarget.id || remBase.existeNoServidor) {
      removedItemsRef.current.push({
        id: itTarget.id,
        produto_id: itTarget.produto_id,
        lote_id: itTarget.lote_id || null,
        numero_lote: itTarget.numero_lote || null,
        data_validade: itTarget.data_validade || null,
        base: remBase,
      });
    }
    setFormItens((prev) => {
      const next = prev.filter((it) => (itTarget.id ? it.id !== itTarget.id : it !== itTarget));
      formItensRef.current = next;
      return next;
    });
    setConflitosDuplicidade((prev) =>
      prev.filter((c) => !Array.isArray(c.row_ids) || !itTarget.id || !c.row_ids.includes(itTarget.id))
    );
    scheduleIncrementalSave(200, 'auto_incremental');
    toast.info('Item Removido', 'Item removido da grade deste inventário.');
  };

  // Salvamento Manual ("SALVAR")
  const handleSalvarManual = async () => {
    if (!formCentroCustoId) {
      toast.warning('Validação', 'Selecione o Centro de Custo para salvar o inventário.');
      return;
    }
    setIsSaving(true);
    try {
      // Para inventário novo ainda não gravado no servidor, exige POST; se já existe, só marca cabeçalho dirty se realmente mudou
      if (!editingInvIdRef.current || !headerEquals(headerSnapshotRef.current, headerBaselineRef.current)) {
        markHeaderDirty();
      }
      const ok = await flushPendingChanges('manual');
      if (ok) {
        toast.success('Rascunho Salvo', 'Contagens e configurações salvas com segurança no servidor.');
        carregarInventarios();
        if (onRefresh) onRefresh();
      } else {
        toast.error('Erro ao Salvar', lastFlushErrorRef.current || saveErrorDetail || 'Falha na sincronização com o servidor.');
      }
    } finally {
      setIsSaving(false);
    }
  };

  // Pré-verificação segura antes de abrir modal de Fechamento
  const handleAbrirConfirmacaoFechamento = async () => {
    if (!formCentroCustoId) {
      toast.warning('Validação', 'Por favor, selecione o Centro de Custo antes de concluir.');
      return;
    }

    setConfirmarZeramentoCheck(false);
    setConfirmarLegadoSemRastreioCheck(false);
    setIsSaving(true);
    try {
      if (!editingInvIdRef.current || !headerEquals(headerSnapshotRef.current, headerBaselineRef.current)) {
        markHeaderDirty();
      }
      const flushed = await flushPendingChanges('fechar');
      if (!flushed || !editingInvIdRef.current) {
        toast.error(
          'Pendência de Sincronização',
          lastFlushErrorRef.current || 'Não foi possível sincronizar todas as contagens com o servidor antes de fechar.'
        );
        return;
      }

      setIsConfirmFecharModalOpen(true);
      setLoadingResumoFechamento(true);
      try {
        const res = await fetch(`/api/inventarios/${editingInvIdRef.current}/resumo-fechamento`, {
          headers: getAuthHeaders(),
        });
        const rdata = await res.json().catch(() => ({}));
        if (res.ok) {
          setResumoFechamentoData(rdata);
          if (Array.isArray(rdata.conflitos_duplicidade)) {
            setConflitosDuplicidade(rdata.conflitos_duplicidade);
          }
        } else {
          setResumoFechamentoData(null);
          toast.error('Erro na Pré-Verificação', rdata.error || 'Falha ao consultar resumo pré-fechamento.');
        }
      } catch {
        setResumoFechamentoData(null);
        toast.error('Erro na Pré-Verificação', 'Falha de rede ao consultar pré-condições de fechamento.');
      } finally {
        setLoadingResumoFechamento(false);
      }
    } finally {
      setIsSaving(false);
    }
  };

  // Execução Atômica do Fechamento
  const handleConfirmarFechamentoDefinitivo = async () => {
    if (!editingInvIdRef.current) return;

    const conflitosAtivos = resumoFechamentoData?.conflitos_duplicidade?.length
      ? resumoFechamentoData.conflitos_duplicidade
      : conflitosDuplicidade;
    if (conflitosAtivos.length > 0) {
      toast.error(
        'Conflito de Duplicidade',
        'Resolva os itens duplicados com contagens divergentes na grade antes de finalizar.'
      );
      return;
    }
    if ((formZeraPorLote || formZeraNaoListados) && !confirmarZeramentoCheck) {
      toast.warning(
        'Confirmação Obrigatória',
        'Confirme explicitamente que deseja zerar os lotes/produtos não contados antes de finalizar.'
      );
      return;
    }
    if (!rastreioContagemDisponivel && !confirmarLegadoSemRastreioCheck) {
      toast.warning(
        'Revisão Obrigatória (Legado)',
        'Confirme que revisou os itens sem comprovação individual ("Não comprovada") antes de finalizar.'
      );
      return;
    }

    setIsSaving(true);
    try {
      const okFlush = await flushPendingChanges('fechar');
      if (!okFlush || dirtyItemsMapRef.current.size > 0 || removedItemsRef.current.length > 0) {
        toast.error(
          'Sincronização Incompleta',
          lastFlushErrorRef.current || 'Existem alterações ainda não confirmadas pelo servidor. Tente novamente.'
        );
        return;
      }

      const invId = editingInvIdRef.current;
      const res = await fetch(`/api/inventarios/${invId}/fechar`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...getAuthHeaders() },
        body: JSON.stringify({
          contados_keys: Array.from(countedKeysRef.current),
          confirmar_zeramento: confirmarZeramentoCheck,
          confirmar_legado_sem_rastreio: confirmarLegadoSemRastreioCheck,
        }),
      });

      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        if (Array.isArray(data.conflitos_duplicidade)) {
          setConflitosDuplicidade(data.conflitos_duplicidade);
        }
        toast.error('Erro ao Finalizar', data.error || 'Não foi possível finalizar o inventário.');
        return;
      }

      clearLocalDraft(invId);
      setFormFinalizado(1);
      setFormMode('view');
      setSaveStatus('salvo');
      setIsConfirmFecharModalOpen(false);
      toast.success('Inventário Concluído', 'Ajustes de inventário registrados no Kardex e inventário bloqueado para auditoria.');
      carregarInventarios();
      if (onRefresh) onRefresh();

      // Recarrega detalhe consolidado em modo somente leitura
      const detRes = await fetch(`/api/inventarios/${invId}`, { headers: getAuthHeaders() });
      if (detRes.ok) {
        const det = await detRes.json();
        setFormItens(det.itens || []);
        setRastreioContagemDisponivel(Boolean(det.rastreio_contagem_disponivel));
      }
    } catch {
      toast.error('Falha de Rede', 'Erro ao finalizar inventário no servidor.');
    } finally {
      setIsSaving(false);
    }
  };

  // Exclusão de rascunho (via modal in-app, nunca window.confirm)
  const handleConfirmarExcluirRascunho = async () => {
    if (!confirmDeleteInvId) return;
    try {
      const res = await fetch(`/api/inventarios/${confirmDeleteInvId}`, {
        method: 'DELETE',
        headers: getAuthHeaders(),
      });
      if (res.ok) {
        clearLocalDraft(confirmDeleteInvId);
        toast.success('Excluído', 'Inventário em rascunho excluído com sucesso.');
        carregarInventarios();
      } else {
        const d = await res.json().catch(() => ({}));
        toast.error('Erro', d.error || 'Não foi possível excluir o inventário.');
      }
    } catch {
      toast.error('Erro de Rede', 'Falha na comunicação com o servidor.');
    } finally {
      setConfirmDeleteInvId(null);
    }
  };

  const handleTentarVoltar = () => {
    const temPendencia =
      formFinalizado === 0 &&
      (pendingDirtyCount > 0 || saveStatus === 'pendente' || saveStatus === 'salvando' || saveStatus === 'offline' || saveStatus === 'erro');
    if (temPendencia) {
      setConfirmVoltarOpen(true);
    } else {
      setViewMode('consulta');
    }
  };

  // Métricas Completas (Distinguindo Contado Zero vs Não Contado vs Não Comprovada)
  const resumoItens = useMemo(() => {
    let contados = 0;
    let naoContados = 0;
    let naoComprovados = 0;
    let zeros = 0;
    let conformes = 0;
    let entradas = 0;
    let saidas = 0;

    for (const it of formItens) {
      const dif = round4(Number(it.quantidade_fisica || 0) - Number(it.quantidade_sistema || 0));
      const contadoState = isItemCounted(it);
      if (contadoState === true) {
        contados++;
        if (Number(it.quantidade_fisica || 0) === 0) zeros++;
        if (Math.abs(dif) < 1e-6) conformes++;
      } else if (contadoState === false) {
        naoContados++;
      } else {
        naoComprovados++;
      }

      if (contadoState !== false) {
        if (dif > 0) entradas++;
        else if (dif < 0) saidas++;
      }
    }

    const total = formItens.length;
    const percentualContado = total > 0 ? Math.round((contados / total) * 100) : 0;

    return {
      total,
      contados,
      naoContados,
      naoComprovados,
      zeros,
      conformes,
      entradas,
      saidas,
      totalDiferencas: entradas + saidas,
      percentualContado,
    };
  }, [formItens, isItemCounted]);

  // Subgrupos filtrados pelo Grupo escolhido
  const subgruposDisponiveis = useMemo(() => {
    if (filtroItensGrupo === 'todos') return subgrupos;
    return subgrupos.filter((sg) => String(sg.grupo_id) === String(filtroItensGrupo));
  }, [subgrupos, filtroItensGrupo]);

  // Itens Filtrados (Multi-seleção de status + Grupo + Subgrupo + Lote + Validade + Texto)
  const itensFiltrados = useMemo(() => {
    return formItens.filter((it) => {
      if (filtroItensGrupo !== 'todos' && String(it.grupo_id || '') !== String(filtroItensGrupo)) {
        return false;
      }
      if (filtroItensSubgrupo !== 'todos' && String((it as any).subgrupo_id || '') !== String(filtroItensSubgrupo)) {
        return false;
      }
      if (filtroItensLote.trim()) {
        const loteTerm = filtroItensLote.trim().toLowerCase();
        if (!String(it.numero_lote || '').toLowerCase().includes(loteTerm)) return false;
      }
      if (filtroItensValIni || filtroItensValFim) {
        const dv = it.data_validade ? String(it.data_validade).slice(0, 10) : '';
        if (!dv) return false;
        if (filtroItensValIni && dv < filtroItensValIni) return false;
        if (filtroItensValFim && dv > filtroItensValFim) return false;
      }
      if (filtroItensBusca.trim()) {
        const term = filtroItensBusca.trim().toLowerCase();
        const hay = `${it.produto_codigo || ''} ${it.produto_nome || ''} ${it.numero_lote || ''} ${(it as any).subgrupo_nome || ''} ${it.grupo_nome || ''}`.toLowerCase();
        if (!hay.includes(term)) return false;
      }

      if (filtroStatusMulti.length > 0) {
        const dif = round4(Number(it.quantidade_fisica || 0) - Number(it.quantidade_sistema || 0));
        const contadoState = isItemCounted(it);
        const k = getCanonicalItemKey(it);
        const isPendingDirty = dirtyItemsMapRef.current.has(k);
        const isZero = contadoState === true && Number(it.quantidade_fisica || 0) === 0;

        let matched = false;
        if (filtroStatusMulti.includes('CONFORME') && contadoState === true && Math.abs(dif) < 1e-6) matched = true;
        if (filtroStatusMulti.includes('DIVERGENCIA_POS') && dif > 0) matched = true;
        if (filtroStatusMulti.includes('DIVERGENCIA_NEG') && dif < 0) matched = true;
        if (filtroStatusMulti.includes('CONTAGEM_ZERO') && isZero) matched = true;
        if (filtroStatusMulti.includes('NAO_CONTADO') && contadoState === false) matched = true;
        if (filtroStatusMulti.includes('PENDENTE_ENVIO') && isPendingDirty) matched = true;
        if (!matched) return false;
      }

      return true;
    });
  }, [
    formItens,
    filtroItensGrupo,
    filtroItensSubgrupo,
    filtroItensLote,
    filtroItensValIni,
    filtroItensValFim,
    filtroItensBusca,
    filtroStatusMulti,
    isItemCounted,
  ]);

  useEffect(() => {
    setItensPage(1);
  }, [filtroItensGrupo, filtroItensSubgrupo, filtroItensLote, filtroItensValIni, filtroItensValFim, filtroItensBusca, filtroStatusMulti, itensPageSize]);

  const totalItensPages = Math.max(1, Math.ceil(itensFiltrados.length / itensPageSize));
  const paginatedFormItens = useMemo(() => {
    const start = (itensPage - 1) * itensPageSize;
    return itensFiltrados.slice(start, start + itensPageSize);
  }, [itensFiltrados, itensPage, itensPageSize]);

  const colunasInvAtivas = useMemo(
    () => invColunasOrdem.filter((id) => invColunasVisiveis.has(id)),
    [invColunasOrdem, invColunasVisiveis]
  );

  const moverColunaInv = (colId: string, dir: 'up' | 'down') => {
    setInvColunasOrdem((prev) => {
      const idx = prev.indexOf(colId);
      if (idx === -1) return prev;
      const target = dir === 'up' ? idx - 1 : idx + 1;
      if (target < 0 || target >= prev.length) return prev;
      const copy = [...prev];
      const tmp = copy[idx];
      copy[idx] = copy[target];
      copy[target] = tmp;
      return copy;
    });
  };

  const filtrosInvDescricao = useMemo(() => {
    const desc: string[] = [];
    if (filtroItensBusca.trim()) desc.push(`Busca: "${filtroItensBusca.trim()}"`);
    if (filtroItensGrupo !== 'todos') {
      const g = grupos.find((x) => String(x.id) === String(filtroItensGrupo));
      if (g) desc.push(`Grupo: ${g.nome}`);
    }
    if (filtroItensSubgrupo !== 'todos') {
      const sg = subgrupos.find((x) => String(x.id) === String(filtroItensSubgrupo));
      if (sg) desc.push(`Subgrupo: ${sg.nome}`);
    }
    if (filtroItensLote.trim()) desc.push(`Lote: ${filtroItensLote.trim()}`);
    if (filtroItensValIni || filtroItensValFim) desc.push(`Validade: ${filtroItensValIni || '...'} a ${filtroItensValFim || '...'}`);
    if (filtroStatusMulti.length > 0) {
      desc.push(`Status: ${filtroStatusMulti.map((s) => STATUS_ITENS_OPCOES.find((o) => o.id === s)?.label || s).join(', ')}`);
    }
    return desc;
  }, [filtroItensBusca, filtroItensGrupo, filtroItensSubgrupo, filtroItensLote, filtroItensValIni, filtroItensValFim, filtroStatusMulti, grupos, subgrupos]);

  // Exportações Completas (PDF Download, PDF Print, XLSX, CSV — sempre TODOS itensFiltrados)
  const buildItensExportPayload = () => {
    return itensFiltrados.map((it) => ({
      ...it,
      contado: isItemCounted(it),
    }));
  };

  const handleGerarPdfInventario = async (mode: 'download' | 'print') => {
    try {
      const ccObj = centrosCusto.find((cc) => cc.id === Number(formCentroCustoId));
      await generateInventarioRelatorioPDF({
        inventario: {
          codigo: formCodigo,
          data: formData,
          hora: formHora,
          centro_custo_id: formCentroCustoId,
          centro_custo_nome: ccObj?.nome,
          centro_custo_codigo: ccObj?.codigo,
          observacao: formObservacao,
          finalizado: formFinalizado,
          usuario_nome: auditoriaData?.inventario?.usuario_criador_nome || currentUser?.nome,
        },
        itens: buildItensExportPayload(),
        currentUser,
        activeUnidade,
        colunasSelecionadas: colunasInvAtivas,
        filtrosDescricao: filtrosInvDescricao,
        progressoResumo: resumoItens,
        mode,
      });
      toast.success(
        mode === 'print' ? 'Impressão Preparada' : 'PDF Gerado',
        `Relatório completo com ${itensFiltrados.length} item(ns) gerado.`
      );
    } catch (err: any) {
      toast.error('Erro ao Gerar PDF', err?.message || 'Falha ao gerar PDF do inventário.');
    }
  };

  const handleExportarPlanilhaInventario = (formato: 'xlsx' | 'csv') => {
    try {
      const itemsAll = buildItensExportPayload();
      const fmtSituacao = (it: any) => {
        const dif = round4(Number(it.quantidade_fisica || 0) - Number(it.quantidade_sistema || 0));
        if (it.contado === false) return 'Não contado';
        if (it.contado === null || it.contado === undefined) {
          return Math.abs(dif) < 1e-6 ? 'Não comprovada' : dif > 0 ? 'Divergência (+)' : 'Divergência (-)';
        }
        if (Number(it.quantidade_fisica || 0) === 0) return dif < 0 ? 'Contado Zero (-)' : 'Contado Zero (=)';
        if (Math.abs(dif) < 1e-6) return 'Contado Conforme';
        return dif > 0 ? 'Divergência (+)' : 'Divergência (-)';
      };

      const COL_VAL: Record<string, { label: string; get: (it: any) => any; isText?: boolean }> = {
        codigo: { label: 'Código', get: (it) => String(it.produto_codigo || ''), isText: true },
        produto: { label: 'Produto', get: (it) => String(it.produto_nome || '') },
        grupo: { label: 'Grupo', get: (it) => String(it.grupo_nome || '') },
        subgrupo: { label: 'Subgrupo', get: (it) => String(it.subgrupo_nome || '') },
        lote: { label: 'Lote', get: (it) => String(it.numero_lote || 'S/ LOTE'), isText: true },
        validade: { label: 'Validade', get: (it) => (it.data_validade ? String(it.data_validade).slice(0, 10).split('-').reverse().join('/') : '-') },
        unidade: { label: 'Unidade', get: (it) => String(it.unidade_medida || '') },
        qtd_sistema: { label: 'Saldo Ref. Sistema', get: (it) => round4(Number(it.quantidade_sistema || 0)) },
        qtd_fisica: { label: 'Contagem Física', get: (it) => (it.contado === false ? '' : round4(Number(it.quantidade_fisica || 0))) },
        diferenca: { label: 'Diferença', get: (it) => (it.contado === false ? 0 : round4(Number(it.quantidade_fisica || 0) - Number(it.quantidade_sistema || 0))) },
        situacao_contagem: { label: 'Status Conferência', get: (it) => fmtSituacao(it) },
      };

      const colsUse = colunasInvAtivas.filter((c) => Boolean(COL_VAL[c]));
      const aoa: any[][] = [
        [`INVENTÁRIO DE ESTOQUE — ${formCodigo}`],
        [`Área: ${areaSigla} | Data: ${formData} ${formHora} | Situação: ${formFinalizado === 1 ? 'FINALIZADO' : 'RASCUNHO'}`],
        [`Total: ${resumoItens.total} | Contados: ${resumoItens.contados} | Zeros: ${resumoItens.zeros} | Não Contados: ${resumoItens.naoContados}`],
        ...(filtrosInvDescricao.length > 0 ? [[`Filtros: ${filtrosInvDescricao.join(' | ')}`]] : []),
        [],
        colsUse.map((c) => COL_VAL[c].label),
        ...itemsAll.map((it) => colsUse.map((c) => COL_VAL[c].get(it))),
      ];

      const slug = `inventario_${String(formCodigo || 'estoque').toLowerCase()}`;
      if (formato === 'xlsx') {
        const ws = XLSX.utils.aoa_to_sheet(aoa);
        const headerIdx = aoa.findIndex((r) => r[0] === COL_VAL[colsUse[0]]?.label);
        const range = XLSX.utils.decode_range(ws['!ref'] || 'A1');
        for (let R = headerIdx + 1; R <= range.e.r; ++R) {
          colsUse.forEach((cId, C) => {
            if (!COL_VAL[cId]?.isText) return;
            const ref = XLSX.utils.encode_cell({ r: R, c: C });
            if (ws[ref]) {
              ws[ref].t = 's';
              ws[ref].v = String(ws[ref].v ?? '');
              ws[ref].z = '@';
            }
          });
        }
        const wb = XLSX.utils.book_new();
        XLSX.utils.book_append_sheet(wb, ws, 'Inventario');
        XLSX.writeFile(wb, `${slug}.xlsx`);
        toast.success('XLSX Exportado', `Planilha com ${itemsAll.length} item(ns) gerada.`);
      } else {
        const csv = '\uFEFF' + aoa.map((row) => row.map((v) => `"${String(v ?? '').replace(/"/g, '""')}"`).join(';')).join('\r\n');
        const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `${slug}.csv`;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        URL.revokeObjectURL(url);
        toast.success('CSV Exportado', `Arquivo CSV com ${itemsAll.length} item(ns) gerado.`);
      }
    } catch (err: any) {
      toast.error('Erro na Exportação', err?.message || 'Falha ao exportar planilha.');
    }
  };

  // Opções auxiliares
  const totalPages = Math.ceil(inventarios.length / pageSize) || 1;
  const paginatedInventarios = useMemo(() => {
    const start = (currentPage - 1) * pageSize;
    return inventarios.slice(start, start + pageSize);
  }, [inventarios, currentPage, pageSize]);

  const filtroFinalizadoOptions: SearchableOption[] = [
    { value: 'TODOS', label: 'TODOS' },
    { value: 'SIM', label: 'SIM (Concluído)' },
    { value: 'NAO', label: 'NÃO (Em Aberto)' },
  ];

  const filtroCentroCustoOptions: SearchableOption[] = useMemo(
    () => [
      { value: '', label: 'TODOS OS CENTROS DE CUSTO' },
      ...centrosCusto.map((cc) => ({ value: String(cc.id), label: `${cc.codigo} - ${cc.nome}` })),
    ],
    [centrosCusto]
  );

  const formCentroCustoOptions: SearchableOption[] = useMemo(
    () => [
      { value: '', label: 'Selecione o Centro de Custo...' },
      ...centrosCusto.map((cc) => ({ value: cc.id, label: `${cc.codigo} - ${cc.nome} (${cc.departamento})` })),
    ],
    [centrosCusto]
  );

  const filtroItensGrupoOptions: SearchableOption[] = useMemo(
    () => [
      { value: 'todos', label: `Todos os Grupos (${resumoItens.total})` },
      ...grupos.map((g) => ({ value: String(g.id), label: g.nome })),
    ],
    [grupos, resumoItens.total]
  );

  const filtroItensSubgrupoOptions: SearchableOption[] = useMemo(
    () => [
      { value: 'todos', label: 'Todos os Subgrupos' },
      ...subgruposDisponiveis.map((sg) => ({ value: String(sg.id), label: sg.nome })),
    ],
    [subgruposDisponiveis]
  );

  const manualProdutoOptions: SearchableOption[] = useMemo(
    () => [
      { value: '', label: 'Selecione o produto...' },
      ...produtos.map((p) => ({ value: p.id, label: `${p.codigo} - ${p.nome} (${p.unidade_medida})` })),
    ],
    [produtos]
  );

  const conciliacaoLinhasFiltradas = useMemo(() => {
    if (!conciliacaoData?.linhas) return [];
    return conciliacaoData.linhas.filter((l: any) => {
      if (filtroConciliacaoStatus !== 'TODOS' && l.status_conciliacao !== filtroConciliacaoStatus) return false;
      if (filtroConciliacaoBusca.trim()) {
        const t = filtroConciliacaoBusca.trim().toLowerCase();
        const h = `${l.produto_codigo || ''} ${l.produto_nome || ''} ${l.numero_lote || ''} ${l.detalhe || ''}`.toLowerCase();
        if (!h.includes(t)) return false;
      }
      return true;
    });
  }, [conciliacaoData, filtroConciliacaoStatus, filtroConciliacaoBusca]);

  // =========================================================================
  // RENDERIZAÇÃO: 1. TELA DE CONSULTA
  // =========================================================================
  if (viewMode === 'consulta') {
    return (
      <div className="flex flex-col min-h-full space-y-5">
        <div className="bg-white p-5 rounded-xl border border-slate-200 shadow-sm flex flex-col md:flex-row md:items-center justify-between gap-4">
          <div className="flex items-center gap-3">
            <div className="p-2.5 rounded-lg bg-teal-50 border border-teal-200 text-teal-700">
              <Boxes className="w-6 h-6" />
            </div>
            <div>
              <h1 className="text-xl font-bold text-slate-800 tracking-tight flex items-center gap-2">
                Consulta de Inventário do Estoque
              </h1>
              <p className="text-xs text-slate-500">
                Auditoria, salvamento automático incremental, recontagem física e ajuste seguro de saldos ({areaSigla})
              </p>
            </div>
          </div>

          {onVoltar && (
            <button
              type="button"
              onClick={onVoltar}
              className="border border-slate-300 text-slate-600 hover:bg-slate-50 font-medium px-3.5 py-1.5 rounded text-xs flex items-center gap-1.5 transition-all self-start md:self-auto cursor-pointer"
            >
              <ArrowLeft className="w-4 h-4" />
              <span>VOLTAR AO PAINEL</span>
            </button>
          )}
        </div>

        {currentUser?.perfil === 'admin' && centrosCusto.filter((cc) => cc.ativo === 1).length === 0 && (
          <CentroCustoAlertBanner
            isAdmin={currentUser?.perfil === 'admin'}
            onCadastrarCentroCusto={() => onNavigate?.('centros-custo')}
            mensagemPersonalizada="Cadastre ao menos um Centro de Custo para começar a auditar inventários de estoque."
          />
        )}

        <div className="bg-white p-4 rounded-xl border border-slate-200 shadow-sm flex items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <div className="p-2 bg-teal-50 text-teal-800 rounded-lg">
              <Boxes className="w-5 h-5" />
            </div>
            <div>
              <h2 className="text-sm font-bold text-slate-800">Inventário do Estoque</h2>
              <p className="text-[11px] text-slate-500">Contagem física, conciliação consultiva e auditoria</p>
            </div>
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setIsFilterOpen(!isFilterOpen)}
              className={`px-3 py-2 rounded-lg text-xs font-semibold flex items-center gap-1.5 transition-all cursor-pointer border ${
                activeFiltersCount > 0
                  ? 'bg-teal-50 border-teal-300 text-teal-800 shadow-2xs'
                  : 'bg-white border-slate-300 text-slate-700 hover:bg-slate-50'
              }`}
            >
              <Search className="w-4 h-4 text-teal-600" />
              <span>FILTROS</span>
              {activeFiltersCount > 0 && (
                <span className="ml-1 bg-teal-600 text-white rounded-full px-1.5 py-0.2 text-[10px] font-bold">
                  {activeFiltersCount}
                </span>
              )}
            </button>

            <button
              type="button"
              onClick={handleNovoInventario}
              className="bg-emerald-600 hover:bg-emerald-700 active:bg-emerald-800 text-white font-medium px-4 py-2 rounded-lg text-xs flex items-center gap-1.5 transition-all shadow-sm uppercase tracking-wide cursor-pointer"
            >
              <Plus className="w-4 h-4" />
              <span>+ NOVO</span>
            </button>
          </div>
        </div>

        {isFilterOpen && (
          <div className="bg-white p-4 rounded-xl border border-teal-200 shadow-md space-y-4 animate-fadeIn">
            <div className="flex items-center justify-between border-b border-slate-100 pb-2">
              <span className="text-xs font-bold text-slate-700 uppercase tracking-wider">Painel de Pesquisa e Filtros</span>
              <button
                type="button"
                onClick={() => setIsFilterOpen(false)}
                className="text-slate-400 hover:text-slate-600 text-xs font-semibold cursor-pointer"
              >
                ✕ Fechar
              </button>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-5 gap-3">
              <div>
                <label className="block text-[11px] font-bold text-slate-600 uppercase tracking-wider mb-1">Código</label>
                <input
                  type="text"
                  value={filtroCodigo}
                  onChange={(e) => { setFiltroCodigo(e.target.value); setCurrentPage(1); }}
                  placeholder="ex: INV-2026-0001"
                  className="w-full px-3 py-2 bg-slate-50 border border-slate-300 rounded text-xs text-slate-800 font-mono"
                />
              </div>
              <div>
                <label className="block text-[11px] font-bold text-slate-600 uppercase tracking-wider mb-1">Data Inicial</label>
                <input
                  type="date"
                  value={filtroDataInicio}
                  onChange={(e) => { setFiltroDataInicio(e.target.value); setCurrentPage(1); }}
                  className="w-full px-3 py-2 bg-slate-50 border border-slate-300 rounded text-xs text-slate-800"
                />
              </div>
              <div>
                <label className="block text-[11px] font-bold text-slate-600 uppercase tracking-wider mb-1">Data Final</label>
                <input
                  type="date"
                  value={filtroDataFim}
                  onChange={(e) => { setFiltroDataFim(e.target.value); setCurrentPage(1); }}
                  className="w-full px-3 py-2 bg-slate-50 border border-slate-300 rounded text-xs text-slate-800"
                />
              </div>
              <div>
                <label className="block text-[11px] font-bold text-slate-600 uppercase tracking-wider mb-1">Finalizado</label>
                <SearchableSelect
                  options={filtroFinalizadoOptions}
                  value={filtroFinalizado}
                  onChange={(val) => { setFiltroFinalizado(val as any); setCurrentPage(1); }}
                  placeholder="Filtrar status..."
                />
              </div>
              <div>
                <label className="block text-[11px] font-bold text-slate-600 uppercase tracking-wider mb-1">Centro de Custo</label>
                <SearchableSelect
                  options={filtroCentroCustoOptions}
                  value={filtroCentroCustoId}
                  onChange={(val) => { setFiltroCentroCustoId(val ? String(val) : ''); setCurrentPage(1); }}
                  placeholder="Todos os Centros de Custo..."
                  allowClear
                />
              </div>
            </div>

            <div className="flex items-center justify-end gap-2 pt-2 border-t border-slate-100">
              <button
                type="button"
                onClick={handleLimparFiltros}
                className="py-1.5 px-3 rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-semibold border border-slate-300 flex items-center gap-1.5 cursor-pointer uppercase tracking-wider"
              >
                <RotateCcw className="w-3.5 h-3.5" />
                <span>LIMPAR FILTROS</span>
              </button>
              <button
                type="button"
                onClick={() => { setCurrentPage(1); carregarInventarios(); }}
                className="py-1.5 px-4 rounded-lg bg-teal-700 hover:bg-teal-800 text-white text-xs font-semibold flex items-center gap-1.5 cursor-pointer uppercase tracking-wider shadow-sm"
              >
                <Search className="w-3.5 h-3.5" />
                <span>APLICAR / PESQUISAR</span>
              </button>
            </div>
          </div>
        )}

        <div className="bg-white rounded-xl border border-slate-200 shadow-sm overflow-hidden flex flex-col flex-1">
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="bg-slate-100 text-slate-700 font-bold uppercase tracking-wider border-b border-slate-200">
                <tr>
                  <th className="py-2.5 px-3">Código</th>
                  <th className="py-2.5 px-3 text-center">Registrado</th>
                  <th className="py-2.5 px-3">Cód. Empresa</th>
                  <th className="py-2.5 px-3">Centro de Custo</th>
                  <th className="py-2.5 px-3">Data</th>
                  <th className="py-2.5 px-3 text-center">Finalizado</th>
                  <th className="py-2.5 px-3 text-right">Ações</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200">
                {isLoading ? (
                  <tr>
                    <td colSpan={7} className="text-center py-10 text-slate-400">
                      Carregando inventários de estoque...
                    </td>
                  </tr>
                ) : paginatedInventarios.length > 0 ? (
                  paginatedInventarios.map((inv) => (
                    <tr
                      key={inv.id}
                      onClick={() => handleAbrirInventario(inv)}
                      className="odd:bg-white even:bg-slate-50/70 hover:bg-teal-50/50 transition-colors cursor-pointer group"
                    >
                      <td className="py-2.5 px-3 font-mono font-semibold text-teal-800 flex items-center gap-2">
                        <FileText className="w-3.5 h-3.5 text-teal-600" />
                        <span>{inv.codigo}</span>
                      </td>
                      <td className="py-2.5 px-3 text-center">
                        <span className="inline-flex items-center gap-1 text-[11px] text-slate-600 bg-slate-100 px-2 py-0.5 rounded border border-slate-200">
                          <Calendar className="w-3 h-3 text-slate-500" />
                          <span>{inv.data ? `${inv.data.slice(8, 10)}/${inv.data.slice(5, 7)}/${inv.data.slice(0, 4)}` : '-'} {inv.hora ? inv.hora.slice(0, 5) : ''}</span>
                        </span>
                      </td>
                      <td className="py-2.5 px-3 font-mono text-slate-600">{inv.empresa_codigo || '001'}</td>
                      <td className="py-2.5 px-3 font-medium text-slate-800">
                        {inv.centro_custo_codigo ? `${inv.centro_custo_codigo} - ${inv.centro_custo_nome}` : (inv.centro_custo_nome || '-')}
                      </td>
                      <td className="py-2.5 px-3 text-slate-600">
                        {inv.data ? `${inv.data.slice(8, 10)}/${inv.data.slice(5, 7)}/${inv.data.slice(0, 4)}` : '-'}
                      </td>
                      <td className="py-2.5 px-3 text-center">
                        {inv.finalizado === 1 ? (
                          <span className="inline-flex items-center gap-1 text-emerald-700 font-bold bg-emerald-50 px-2 py-0.5 rounded text-[10px] border border-emerald-200">
                            <CheckCircle2 className="w-3 h-3 text-emerald-600" />
                            <span>SIM</span>
                          </span>
                        ) : (
                          <span className="inline-flex items-center gap-1 text-amber-700 font-bold bg-amber-50 px-2 py-0.5 rounded text-[10px] border border-amber-200">
                            <Clock className="w-3 h-3 text-amber-600" />
                            <span>NÃO</span>
                          </span>
                        )}
                      </td>
                      <td className="py-2.5 px-3 text-right" onClick={(e) => e.stopPropagation()}>
                        <div className="flex items-center justify-end gap-1.5">
                          <button
                            type="button"
                            onClick={() => handleAbrirInventario(inv)}
                            title={inv.finalizado === 1 ? 'Visualizar auditoria' : 'Editar inventário'}
                            className="p-1 rounded text-teal-700 hover:bg-teal-100 transition-colors"
                          >
                            {inv.finalizado === 1 ? <Eye className="w-4 h-4" /> : <Edit2 className="w-4 h-4" />}
                          </button>
                          {inv.finalizado === 0 && (
                            <button
                              type="button"
                              onClick={() => setConfirmDeleteInvId(inv.id)}
                              title="Excluir rascunho"
                              className="p-1 rounded text-rose-600 hover:bg-rose-100 transition-colors"
                            >
                              <Trash2 className="w-4 h-4" />
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  ))
                ) : (
                  <tr>
                    <td colSpan={7} className="text-center py-12 text-slate-500">
                      Nenhum inventário de estoque encontrado com os filtros selecionados.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>

          <div className="p-3 bg-slate-50 border-t border-slate-200 flex flex-col sm:flex-row items-center justify-between gap-3 text-xs text-slate-600 mt-auto">
            <div>
              <span className="font-semibold text-slate-800">{inventarios.length}</span> registro(s) encontrado(s)
            </div>
            <div className="flex items-center gap-1">
              <button type="button" onClick={() => setCurrentPage(1)} disabled={currentPage === 1} className="p-1.5 rounded border border-slate-300 bg-white hover:bg-slate-50 disabled:opacity-40 cursor-pointer"><ChevronsLeft className="w-4 h-4" /></button>
              <button type="button" onClick={() => setCurrentPage((p) => Math.max(1, p - 1))} disabled={currentPage === 1} className="p-1.5 rounded border border-slate-300 bg-white hover:bg-slate-50 disabled:opacity-40 cursor-pointer"><ChevronLeft className="w-4 h-4" /></button>
              <span className="px-3 py-1 font-semibold text-slate-700">Página {currentPage} de {totalPages}</span>
              <button type="button" onClick={() => setCurrentPage((p) => Math.min(totalPages, p + 1))} disabled={currentPage === totalPages} className="p-1.5 rounded border border-slate-300 bg-white hover:bg-slate-50 disabled:opacity-40 cursor-pointer"><ChevronRight className="w-4 h-4" /></button>
              <button type="button" onClick={() => setCurrentPage(totalPages)} disabled={currentPage === totalPages} className="p-1.5 rounded border border-slate-300 bg-white hover:bg-slate-50 disabled:opacity-40 cursor-pointer"><ChevronsRight className="w-4 h-4" /></button>
            </div>
          </div>
        </div>

        {/* Modal In-App de Confirmação de Exclusão de Rascunho */}
        {confirmDeleteInvId !== null && (
          <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
            <div className="bg-white rounded-xl border border-slate-200 shadow-2xl max-w-sm w-full p-5 space-y-4">
              <h3 className="text-sm font-bold text-slate-900">Excluir Rascunho de Inventário</h3>
              <p className="text-xs text-slate-600">
                Deseja excluir este rascunho em aberto? Essa ação não afeta o saldo atual do estoque, mas remove as contagens ainda não finalizadas.
              </p>
              <div className="flex justify-end gap-2">
                <button type="button" onClick={() => setConfirmDeleteInvId(null)} className="px-3 py-1.5 text-xs rounded border border-slate-300 text-slate-600 hover:bg-slate-50 cursor-pointer">
                  Cancelar
                </button>
                <button type="button" onClick={handleConfirmarExcluirRascunho} className="px-4 py-1.5 text-xs rounded bg-rose-600 hover:bg-rose-700 text-white font-bold cursor-pointer">
                  Excluir Rascunho
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    );
  }

  // =========================================================================
  // RENDERIZAÇÃO: 2. TELA DE CADASTRO / EDIÇÃO / AUDITORIA DE INVENTÁRIO
  // =========================================================================
  return (
    <div className="flex flex-col min-h-full space-y-4">
      {/* Cabeçalho da Visão */}
      <div className="bg-white p-5 rounded-xl border border-slate-200 shadow-sm flex flex-col md:flex-row md:items-center justify-between gap-4">
        <div className="flex items-center gap-3">
          <div className={`p-2.5 rounded-lg border ${formFinalizado === 1 ? 'bg-emerald-50 border-emerald-200 text-emerald-700' : 'bg-teal-50 border-teal-200 text-teal-700'}`}>
            <Boxes className="w-6 h-6" />
          </div>
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="text-xl font-bold text-slate-800 tracking-tight">
                {formMode === 'create' ? 'Novo Inventário do Estoque' : formFinalizado === 1 ? 'Visualização de Inventário Concluído' : 'Edição de Inventário do Estoque'}
              </h1>
              {formFinalizado === 1 ? (
                <span className="bg-emerald-100 text-emerald-800 border border-emerald-300 text-[10px] font-bold px-2 py-0.5 rounded uppercase flex items-center gap-1">
                  <Lock className="w-3 h-3" />
                  <span>Finalizado (Somente Leitura)</span>
                </span>
              ) : (
                <span className="bg-amber-100 text-amber-800 border border-amber-300 text-[10px] font-bold px-2 py-0.5 rounded uppercase flex items-center gap-1">
                  <Clock className="w-3 h-3" />
                  <span>Rascunho em Aberto</span>
                </span>
              )}
            </div>
            <p className="text-xs text-slate-500">
              Código: <strong className="font-mono">{formCodigo}</strong> · Salvamento incremental seguro para 5.000+ itens
            </p>
          </div>
        </div>

        <button
          type="button"
          onClick={handleTentarVoltar}
          className="border border-teal-600 text-teal-700 hover:bg-teal-50 font-medium px-3.5 py-1.5 rounded text-xs flex items-center gap-1.5 transition-all self-start md:self-auto cursor-pointer"
        >
          <ArrowLeft className="w-4 h-4" />
          <span>VOLTAR À LISTA</span>
        </button>
      </div>

      {/* BARRA PERMANENTE DE STATUS DE SALVAMENTO & PROGRESSO DA CONFERÊNCIA */}
      <div className="bg-white p-4 rounded-xl border border-slate-200 shadow-xs space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          {/* Status de Salvamento Incremental */}
          <div className="flex flex-wrap items-center gap-2">
            {formFinalizado === 1 ? (
              <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-bold bg-emerald-100 text-emerald-800 border border-emerald-200">
                <Lock className="w-3.5 h-3.5" /> Inventário Concluído (Imutável)
              </span>
            ) : saveStatus === 'salvo' ? (
              <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-bold bg-emerald-50 text-emerald-700 border border-emerald-200">
                <CheckCircle2 className="w-3.5 h-3.5" />
                {lastSavedTime ? `Salvo no servidor às ${lastSavedTime} (Seq #${serverSeq})` : 'Sincronizado'}
              </span>
            ) : saveStatus === 'salvando' ? (
              <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-bold bg-blue-50 text-blue-700 border border-blue-200">
                <RefreshCw className="w-3.5 h-3.5 animate-spin" /> Salvando alterações incrementais...
              </span>
            ) : saveStatus === 'offline' ? (
              <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-bold bg-amber-100 text-amber-900 border border-amber-300">
                <WifiOff className="w-3.5 h-3.5" /> Offline — fila local ({pendingDirtyCount} pend.)
              </span>
            ) : saveStatus === 'erro' ? (
              <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-bold bg-rose-100 text-rose-800 border border-rose-300">
                <AlertTriangle className="w-3.5 h-3.5" /> Erro ao salvar ({pendingDirtyCount} pend.)
              </span>
            ) : (
              <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-bold bg-amber-50 text-amber-800 border border-amber-200">
                <Clock className="w-3.5 h-3.5" /> Alterações pendentes ({pendingDirtyCount})
              </span>
            )}

            {formFinalizado === 0 && (pendingDirtyCount > 0 || saveStatus === 'erro' || saveStatus === 'pendente') && (
              <button
                type="button"
                onClick={() => flushPendingChanges('manual')}
                className="px-2.5 py-1 rounded-lg bg-slate-800 hover:bg-slate-900 text-white text-[11px] font-semibold cursor-pointer flex items-center gap-1"
              >
                <RefreshCw className="w-3 h-3" />
                <span>Sincronizar Agora</span>
              </button>
            )}

            {saveErrorDetail && (
              <span className="text-[11px] text-rose-700 font-medium">{saveErrorDetail}</span>
            )}
          </div>

          {/* Barra de Progresso Numérica e Visual */}
          <div className="flex items-center gap-3 text-xs">
            <div className="w-36 h-2.5 bg-slate-100 rounded-full overflow-hidden border border-slate-200">
              <div
                className="h-full bg-teal-600 transition-all duration-300"
                style={{ width: `${resumoItens.percentualContado}%` }}
              />
            </div>
            <span className="font-mono font-bold text-slate-800">
              {resumoItens.contados}/{resumoItens.total} ({resumoItens.percentualContado}%)
            </span>
          </div>
        </div>

        {/* Métricas Permanentes da Conferência */}
        <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-8 gap-2 text-xs">
          <div className="px-3 py-2 rounded-lg bg-slate-50 border border-slate-200">
            <span className="text-[10px] font-bold text-slate-500 uppercase block">Total Itens</span>
            <span className="font-mono font-bold text-slate-900 text-sm">{resumoItens.total}</span>
          </div>
          <div className="px-3 py-2 rounded-lg bg-teal-50 border border-teal-200">
            <span className="text-[10px] font-bold text-teal-800 uppercase block">Contados</span>
            <span className="font-mono font-bold text-teal-900 text-sm">{resumoItens.contados}</span>
          </div>
          <div className="px-3 py-2 rounded-lg bg-amber-50 border border-amber-200">
            <span className="text-[10px] font-bold text-amber-800 uppercase block">Contados Zero (=0)</span>
            <span className="font-mono font-bold text-amber-900 text-sm">{resumoItens.zeros}</span>
          </div>
          <div className="px-3 py-2 rounded-lg bg-slate-100 border border-slate-300">
            <span className="text-[10px] font-bold text-slate-600 uppercase block">Não Contados</span>
            <span className="font-mono font-bold text-slate-800 text-sm">{resumoItens.naoContados}</span>
          </div>
          <div className="px-3 py-2 rounded-lg bg-amber-50/70 border border-amber-300">
            <span className="text-[10px] font-bold text-amber-900 uppercase block">Não Comprovadas</span>
            <span className="font-mono font-bold text-amber-950 text-sm">{resumoItens.naoComprovados}</span>
          </div>
          <div className="px-3 py-2 rounded-lg bg-blue-50 border border-blue-200">
            <span className="text-[10px] font-bold text-blue-800 uppercase block">Conformes (=)</span>
            <span className="font-mono font-bold text-blue-900 text-sm">{resumoItens.conformes}</span>
          </div>
          <div className="px-3 py-2 rounded-lg bg-emerald-50 border border-emerald-200">
            <span className="text-[10px] font-bold text-emerald-700 uppercase block">Divergência (+)</span>
            <span className="font-mono font-bold text-emerald-800 text-sm">{resumoItens.entradas}</span>
          </div>
          <div className="px-3 py-2 rounded-lg bg-rose-50 border border-rose-200">
            <span className="text-[10px] font-bold text-rose-700 uppercase block">Divergência (-)</span>
            <span className="font-mono font-bold text-rose-800 text-sm">{resumoItens.saidas}</span>
          </div>
        </div>

        {/* Banner de Recuperação de Rascunho Local (quando houver rascunho local mais novo que servidor) */}
        {localRecoveryOffer && formFinalizado === 0 && (
          <div className="p-3 rounded-lg bg-amber-50 border border-amber-300 flex flex-wrap items-center justify-between gap-3 text-xs">
            <div className="flex items-center gap-2 text-amber-950">
              <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0" />
              <span>
                Encontramos um backup local de alterações não sincronizadas ({(localRecoveryOffer.dirtyItems || []).length} item(ns), salvo em{' '}
                {localRecoveryOffer.updatedAt ? new Date(localRecoveryOffer.updatedAt).toLocaleString('pt-BR') : 'sessão anterior'}). Deseja recuperar?
              </span>
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={handleDescartarRascunhoLocal}
                className="px-3 py-1.5 rounded border border-amber-400 text-amber-900 hover:bg-amber-100 font-semibold cursor-pointer"
              >
                Descartar Backup
              </button>
              <button
                type="button"
                onClick={handleAplicarRascunhoLocal}
                className="px-3 py-1.5 rounded bg-amber-600 hover:bg-amber-700 text-white font-bold cursor-pointer"
              >
                Recuperar Alterações Locais
              </button>
            </div>
          </div>
        )}
      </div>

      {/* Conteúdo Principal do Formulário */}
      <div className="bg-white rounded-xl border border-slate-200 shadow-sm overflow-hidden flex flex-col">
        {/* Barra de Abas */}
        <div className="flex flex-wrap border-b border-slate-200 bg-slate-50/80 px-4 pt-2 gap-2">
          <button
            type="button"
            onClick={() => setActiveTab('dados_principais')}
            className={`px-5 py-2.5 text-xs font-bold uppercase tracking-wider border-b-2 transition-all cursor-pointer flex items-center gap-2 ${
              activeTab === 'dados_principais'
                ? 'border-teal-600 text-teal-700 bg-white rounded-t shadow-sm'
                : 'border-transparent text-slate-500 hover:text-slate-700'
            }`}
          >
            <Building2 className="w-4 h-4" />
            <span>1. Dados Principais & Configuração</span>
          </button>

          <button
            type="button"
            onClick={() => setActiveTab('itens')}
            className={`px-5 py-2.5 text-xs font-bold uppercase tracking-wider border-b-2 transition-all cursor-pointer flex items-center gap-2 ${
              activeTab === 'itens'
                ? 'border-teal-600 text-teal-700 bg-white rounded-t shadow-sm'
                : 'border-transparent text-slate-500 hover:text-slate-700'
            }`}
          >
            <ClipboardCheck className="w-4 h-4" />
            <span>2. Grade de Itens & Recontagem Física</span>
            <span className="bg-slate-200 text-slate-700 text-[10px] px-1.5 py-0.2 rounded-full font-mono">
              {formItens.length}
            </span>
          </button>

          <button
            type="button"
            onClick={() => setActiveTab('auditoria')}
            className={`px-5 py-2.5 text-xs font-bold uppercase tracking-wider border-b-2 transition-all cursor-pointer flex items-center gap-2 ${
              activeTab === 'auditoria'
                ? 'border-teal-600 text-teal-700 bg-white rounded-t shadow-sm'
                : 'border-transparent text-slate-500 hover:text-slate-700'
            }`}
          >
            <History className="w-4 h-4" />
            <span>3. Histórico, Movimentações e Auditoria</span>
          </button>
        </div>

        <div className="p-6 space-y-6">
          {/* =================================================================
              ABA 1: DADOS PRINCIPAIS
             ================================================================= */}
          {activeTab === 'dados_principais' && (
            <div className="space-y-6">
              <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-4 gap-4">
                <div>
                  <label className="block text-[11px] font-bold text-slate-600 uppercase tracking-wider mb-1">Código (Automático)</label>
                  <input type="text" value={formCodigo} readOnly className="w-full px-3 py-2 bg-slate-100 border border-slate-300 rounded text-xs text-slate-800 font-mono font-bold cursor-not-allowed" />
                </div>

                <div>
                  <label className="block text-[11px] font-bold text-slate-600 uppercase tracking-wider mb-1">Data da Contagem *</label>
                  <input
                    type="date"
                    value={formData}
                    onChange={(e) => {
                      setFormData(e.target.value);
                      markHeaderDirty();
                      scheduleIncrementalSave(600, 'auto_incremental');
                    }}
                    disabled={formFinalizado === 1}
                    className="w-full px-3 py-2 bg-[#f1f3f5] border border-slate-300 rounded text-xs text-slate-800 focus:bg-white focus:border-teal-500"
                    required
                  />
                </div>

                <div>
                  <label className="block text-[11px] font-bold text-slate-600 uppercase tracking-wider mb-1">Hora da Contagem *</label>
                  <input
                    type="time"
                    step="1"
                    value={formHora}
                    onChange={(e) => {
                      setFormHora(e.target.value);
                      markHeaderDirty();
                      scheduleIncrementalSave(600, 'auto_incremental');
                    }}
                    disabled={formFinalizado === 1}
                    className="w-full px-3 py-2 bg-[#f1f3f5] border border-slate-300 rounded text-xs text-slate-800 focus:bg-white focus:border-teal-500"
                    required
                  />
                </div>

                <div>
                  <label className="block text-[11px] font-bold text-slate-600 uppercase tracking-wider mb-1">Empresa / Unidade</label>
                  <input type="text" value={formEmpresaNome} readOnly className="w-full px-3 py-2 bg-slate-100 border border-slate-300 rounded text-xs text-slate-700 cursor-not-allowed" />
                </div>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <div>
                  <label className="block text-[11px] font-bold text-slate-600 uppercase tracking-wider mb-1">Centro de Custo (Local da Contagem) *</label>
                  <SearchableSelect
                    options={formCentroCustoOptions}
                    value={formCentroCustoId}
                    onChange={(val) => {
                      setFormCentroCustoId(val ? Number(val) : '');
                      markHeaderDirty();
                      if (val) scheduleIncrementalSave(300, 'auto_incremental');
                    }}
                    disabled={formFinalizado === 1}
                    placeholder="Selecione o Centro de Custo..."
                  />
                  <p className="text-[11px] text-slate-500 mt-1">
                    O Centro de Custo é necessário para iniciar a gravação automática em nuvem/servidor.
                  </p>
                </div>

                <div className="bg-slate-50 p-4 rounded-lg border border-slate-200 space-y-3">
                  <div className="text-[11px] font-bold text-slate-700 uppercase tracking-wider">Configuração de Ajuste Automático</div>

                  <label className="flex items-center justify-between cursor-pointer">
                    <div className="pr-3">
                      <div className="text-xs font-semibold text-slate-800">Zera estoque de produtos por Lote</div>
                      <div className="text-[11px] text-slate-500">
                        Lotes com saldo positivo que não receberem contagem física serão zerados ao finalizar.
                      </div>
                    </div>
                    <button
                      type="button"
                      disabled={formFinalizado === 1}
                      onClick={() => {
                        setFormZeraPorLote((prev) => !prev);
                        markHeaderDirty();
                        scheduleIncrementalSave(300, 'auto_incremental');
                      }}
                      className={`relative inline-flex h-6 w-11 shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors ${
                        formZeraPorLote ? 'bg-teal-600' : 'bg-slate-300'
                      } ${formFinalizado === 1 ? 'opacity-50 cursor-not-allowed' : ''}`}
                    >
                      <span className={`inline-block h-5 w-5 transform rounded-full bg-white shadow transition ${formZeraPorLote ? 'translate-x-5' : 'translate-x-0'}`} />
                    </button>
                  </label>

                  <div className="border-t border-slate-200" />

                  <label className="flex items-center justify-between cursor-pointer">
                    <div className="pr-3">
                      <div className="text-xs font-semibold text-slate-800">Zera estoque de produtos não listados</div>
                      <div className="text-[11px] text-slate-500">
                        Produtos ativos do catálogo não contados terão saldo zerado via saída de ajuste.
                      </div>
                    </div>
                    <button
                      type="button"
                      disabled={formFinalizado === 1}
                      onClick={() => {
                        setFormZeraNaoListados((prev) => !prev);
                        markHeaderDirty();
                        scheduleIncrementalSave(300, 'auto_incremental');
                      }}
                      className={`relative inline-flex h-6 w-11 shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors ${
                        formZeraNaoListados ? 'bg-teal-600' : 'bg-slate-300'
                      } ${formFinalizado === 1 ? 'opacity-50 cursor-not-allowed' : ''}`}
                    >
                      <span className={`inline-block h-5 w-5 transform rounded-full bg-white shadow transition ${formZeraNaoListados ? 'translate-x-5' : 'translate-x-0'}`} />
                    </button>
                  </label>

                  <div className="border-t border-slate-200" />

                  <label className="flex items-center justify-between cursor-pointer">
                    <div className="pr-3">
                      <div className="text-xs font-semibold text-slate-800 flex items-center gap-1.5">
                        <span>Exibir itens com estoque zerado e validade vencida</span>
                        <span className="text-[10px] bg-amber-100 text-amber-900 border border-amber-300 font-bold px-1.5 py-0.2 rounded uppercase">
                          Ocultos por padrão
                        </span>
                      </div>
                      <div className="text-[11px] text-slate-500">
                        Ative caso precise recontar lotes simultaneamente zerados e vencidos.
                      </div>
                    </div>
                    <button
                      type="button"
                      disabled={formFinalizado === 1}
                      onClick={() => handleToggleIncluirZeradosVencidos(!formIncluirZeradosVencidos)}
                      className={`relative inline-flex h-6 w-11 shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors ${
                        formIncluirZeradosVencidos ? 'bg-teal-600' : 'bg-slate-300'
                      } ${formFinalizado === 1 ? 'opacity-50 cursor-not-allowed' : ''}`}
                    >
                      <span className={`inline-block h-5 w-5 transform rounded-full bg-white shadow transition ${formIncluirZeradosVencidos ? 'translate-x-5' : 'translate-x-0'}`} />
                    </button>
                  </label>
                </div>
              </div>

              <div>
                <label className="block text-[11px] font-bold text-slate-600 uppercase tracking-wider mb-1">Observação / Notas de Auditoria</label>
                <textarea
                  rows={3}
                  value={formObservacao}
                  onChange={(e) => {
                    setFormObservacao(e.target.value);
                    markHeaderDirty();
                    scheduleIncrementalSave(800, 'auto_incremental');
                  }}
                  disabled={formFinalizado === 1}
                  placeholder="Informe detalhes sobre o inventário, equipe de conferência, motivos de divergência..."
                  className="w-full px-3 py-2 bg-[#f1f3f5] border border-slate-300 rounded text-xs text-slate-800 focus:bg-white focus:border-teal-500"
                />
              </div>

              <div className="p-4 bg-teal-50/60 rounded-lg border border-teal-200 flex flex-col sm:flex-row items-center justify-between gap-3">
                <div className="text-xs text-teal-800">
                  <span className="font-bold">Pronto para a contagem:</span> A contagem física representa a quantidade total existente (Ajuste = Física − Saldo de Referência). Itens não contados preservam o saldo atual ao finalizar.
                </div>
                <button
                  type="button"
                  onClick={() => setActiveTab('itens')}
                  className="bg-teal-600 hover:bg-teal-700 text-white font-medium px-4 py-2 rounded text-xs flex items-center gap-1.5 transition-all shadow cursor-pointer whitespace-nowrap"
                >
                  <span>IR PARA GRADE DE ITENS</span>
                  <ChevronRight className="w-4 h-4" />
                </button>
              </div>
            </div>
          )}

          {/* =================================================================
              ABA 2: GRADE DE ITENS & RECONTAGEM FÍSICA
             ================================================================= */}
          {activeTab === 'itens' && (
            <div className="space-y-4">
              {/* Barra Superior: Filtros Combináveis + Colunas + Botão Adição Manual */}
              <div className="p-4 bg-slate-50 rounded-xl border border-slate-200 space-y-3">
                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-6 gap-2.5">
                  <div className="lg:col-span-2 relative">
                    <Search className="w-4 h-4 text-slate-400 absolute left-2.5 top-2.5" />
                    <input
                      type="text"
                      value={filtroItensBusca}
                      onChange={(e) => setFiltroItensBusca(e.target.value)}
                      placeholder="Buscar código, produto, subgrupo ou lote..."
                      className="w-full pl-8 pr-3 py-1.5 bg-white border border-slate-300 rounded text-xs text-slate-800"
                    />
                  </div>

                  <div>
                    <SearchableSelect
                      options={filtroItensGrupoOptions}
                      value={filtroItensGrupo}
                      onChange={(val) => {
                        setFiltroItensGrupo(val ? String(val) : 'todos');
                        setFiltroItensSubgrupo('todos');
                      }}
                      placeholder="Grupo..."
                    />
                  </div>

                  <div>
                    <SearchableSelect
                      options={filtroItensSubgrupoOptions}
                      value={filtroItensSubgrupo}
                      onChange={(val) => setFiltroItensSubgrupo(val ? String(val) : 'todos')}
                      placeholder="Subgrupo..."
                    />
                  </div>

                  <div>
                    <input
                      type="text"
                      value={filtroItensLote}
                      onChange={(e) => setFiltroItensLote(e.target.value)}
                      placeholder="Filtrar Lote..."
                      className="w-full px-3 py-1.5 bg-white border border-slate-300 rounded text-xs text-slate-800 font-mono"
                    />
                  </div>

                  {/* Multi-select de Status */}
                  <div className="relative">
                    <button
                      type="button"
                      onClick={() => setIsStatusDropdownOpen((o) => !o)}
                      className="w-full px-3 py-1.5 bg-white border border-slate-300 rounded text-xs text-left flex items-center justify-between hover:border-teal-500 cursor-pointer"
                    >
                      <span className="truncate font-semibold text-slate-700">
                        {filtroStatusMulti.length === 0
                          ? 'Todos os Status'
                          : `${filtroStatusMulti.length} status sel.`}
                      </span>
                      <ChevronDown className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                    </button>

                    {isStatusDropdownOpen && (
                      <div className="absolute right-0 z-30 mt-1 w-64 bg-white border border-slate-200 rounded-xl shadow-xl p-2 space-y-2">
                        <div className="flex items-center justify-between border-b border-slate-100 pb-1.5 px-1 text-[11px]">
                          <button
                            type="button"
                            onClick={() => setFiltroStatusMulti(STATUS_ITENS_OPCOES.map((o) => o.id))}
                            className="font-bold text-teal-700 hover:underline cursor-pointer"
                          >
                            Selecionar todos
                          </button>
                          <button
                            type="button"
                            onClick={() => setFiltroStatusMulti([])}
                            className="font-bold text-slate-600 hover:underline cursor-pointer"
                          >
                            Limpar seleção
                          </button>
                          <button type="button" onClick={() => setIsStatusDropdownOpen(false)} className="text-slate-400 hover:text-slate-700 cursor-pointer">
                            OK
                          </button>
                        </div>
                        <div className="space-y-1">
                          {STATUS_ITENS_OPCOES.map((opt) => {
                            const checked = filtroStatusMulti.includes(opt.id);
                            return (
                              <label
                                key={opt.id}
                                className={`flex items-center gap-2 px-2 py-1 rounded text-xs cursor-pointer ${checked ? 'bg-teal-50 font-semibold text-teal-900' : 'hover:bg-slate-50 text-slate-700'}`}
                              >
                                <input
                                  type="checkbox"
                                  checked={checked}
                                  onChange={() =>
                                    setFiltroStatusMulti((prev) =>
                                      prev.includes(opt.id) ? prev.filter((s) => s !== opt.id) : [...prev, opt.id]
                                    )
                                  }
                                  className="rounded border-slate-300 text-teal-600"
                                />
                                <span>{opt.label}</span>
                              </label>
                            );
                          })}
                        </div>
                      </div>
                    )}
                  </div>
                </div>

                {/* Linha 2 da Barra de Filtros: Validade, Colunas e Ações */}
                <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-slate-200">
                  <div className="flex flex-wrap items-center gap-2 text-xs">
                    <span className="text-[11px] font-bold text-slate-500">Validade:</span>
                    <input type="date" value={filtroItensValIni} onChange={(e) => setFiltroItensValIni(e.target.value)} className="px-2 py-1 bg-white border border-slate-300 rounded text-xs" />
                    <span className="text-slate-400">até</span>
                    <input type="date" value={filtroItensValFim} onChange={(e) => setFiltroItensValFim(e.target.value)} className="px-2 py-1 bg-white border border-slate-300 rounded text-xs" />

                    {(filtroItensBusca || filtroItensGrupo !== 'todos' || filtroItensSubgrupo !== 'todos' || filtroItensLote || filtroItensValIni || filtroItensValFim || filtroStatusMulti.length > 0) && (
                      <button
                        type="button"
                        onClick={() => {
                          setFiltroItensBusca('');
                          setFiltroItensGrupo('todos');
                          setFiltroItensSubgrupo('todos');
                          setFiltroItensLote('');
                          setFiltroItensValIni('');
                          setFiltroItensValFim('');
                          setFiltroStatusMulti([]);
                        }}
                        className="px-2.5 py-1 rounded bg-slate-200 hover:bg-slate-300 text-slate-700 text-[11px] font-semibold cursor-pointer flex items-center gap-1"
                      >
                        <RotateCcw className="w-3 h-3" /> Limpar Filtros
                      </button>
                    )}
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      onClick={() => setIsInvColunasOpen((v) => !v)}
                      className="px-3 py-1.5 rounded bg-white hover:bg-slate-100 border border-slate-300 text-slate-700 text-xs font-semibold flex items-center gap-1.5 cursor-pointer"
                    >
                      <Columns className="w-3.5 h-3.5" />
                      <span>Colunas ({colunasInvAtivas.length})</span>
                    </button>

                    {formFinalizado === 0 && (
                      <>
                        <button
                          type="button"
                          onClick={handleConfirmarFiltradosComSaldoSistema}
                          title="Marca os itens filtrados ainda não contados como conferidos com o saldo do sistema"
                          className="px-3 py-1.5 rounded bg-blue-50 hover:bg-blue-100 border border-blue-300 text-blue-800 text-xs font-semibold flex items-center gap-1 cursor-pointer"
                        >
                          <Check className="w-3.5 h-3.5" />
                          <span>Confirmar Saldo Filtrados</span>
                        </button>

                        <button
                          type="button"
                          onClick={() => setIsAddManualModalOpen(true)}
                          className="bg-teal-600 hover:bg-teal-700 text-white font-medium px-3 py-1.5 rounded text-xs flex items-center gap-1.5 shadow cursor-pointer"
                        >
                          <PlusCircle className="w-4 h-4" />
                          <span>+ PRODUTO / LOTE</span>
                        </button>
                      </>
                    )}
                  </div>
                </div>

                {/* Painel de Colunas Customizáveis */}
                {isInvColunasOpen && (
                  <div className="p-3 bg-white rounded-lg border border-teal-200 space-y-2">
                    <div className="flex items-center justify-between text-xs border-b border-slate-100 pb-1.5">
                      <span className="font-bold text-slate-800 uppercase">Colunas na Grade, PDF, Impressão e XLSX</span>
                      <button
                        type="button"
                        onClick={() => {
                          setInvColunasOrdem(INVENTARIO_PDF_COLUNAS_DEFAULT);
                          setInvColunasVisiveis(new Set(INVENTARIO_PDF_COLUNAS_DEFAULT));
                        }}
                        className="text-[11px] font-semibold text-teal-700 hover:underline cursor-pointer"
                      >
                        Restaurar padrão
                      </button>
                    </div>
                    <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-4 gap-2">
                      {invColunasOrdem.map((colId, idx) => {
                        const def = INV_COLUNAS_CATALOGO.find((c) => c.id === colId);
                        if (!def) return null;
                        const checked = invColunasVisiveis.has(colId);
                        return (
                          <div key={colId} className={`flex items-center justify-between px-2 py-1 rounded border text-xs ${checked ? 'border-teal-300 bg-teal-50/40' : 'border-slate-200'}`}>
                            <label className="flex items-center gap-1.5 cursor-pointer truncate">
                              <input
                                type="checkbox"
                                checked={checked}
                                onChange={() => {
                                  setInvColunasVisiveis((prev) => {
                                    const next = new Set(prev);
                                    if (next.has(colId)) {
                                      if (next.size <= 3) return prev;
                                      next.delete(colId);
                                    } else {
                                      next.add(colId);
                                    }
                                    return next;
                                  });
                                }}
                                className="rounded border-slate-300 text-teal-600"
                              />
                              <span className="truncate">{def.label}</span>
                            </label>
                            <div className="flex items-center gap-0.5 ml-1">
                              <button type="button" onClick={() => moverColunaInv(colId, 'up')} disabled={idx === 0} className="p-0.5 text-slate-500 disabled:opacity-30"><ArrowUp className="w-3 h-3" /></button>
                              <button type="button" onClick={() => moverColunaInv(colId, 'down')} disabled={idx === invColunasOrdem.length - 1} className="p-0.5 text-slate-500 disabled:opacity-30"><ArrowDown className="w-3 h-3" /></button>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}
              </div>

              {/* Alertas de Integridade / Rastreio Legado na Grade */}
              {conflitosDuplicidade.length > 0 && (
                <div className="p-3 rounded-lg bg-rose-50 border border-rose-300 text-xs text-rose-900 space-y-1">
                  <div className="font-bold flex items-center gap-1.5">
                    <ShieldAlert className="w-4 h-4 text-rose-600" />
                    Conflito de Duplicidade ({conflitosDuplicidade.length} item(ns)): remova as linhas duplicadas divergentes usando o ícone da lixeira antes de finalizar.
                  </div>
                  <ul className="list-disc list-inside text-[11px] text-rose-800">
                    {conflitosDuplicidade.slice(0, 5).map((c: any, i: number) => (
                      <li key={i}>
                        {c.produto_codigo || `#${c.produto_id}`} {c.produto_nome ? `— ${c.produto_nome}` : ''} (Lote: {c.numero_lote}{c.data_validade ? ` | Val: ${c.data_validade}` : ''}) — quantidades encontradas: {(c.quantidades || []).join(', ')}
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              {!rastreioContagemDisponivel && (
                <div className="p-3 rounded-lg bg-amber-50 border border-amber-300 text-xs text-amber-950 flex items-center gap-2">
                  <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0" />
                  <span>
                    Registro sem metadados de rastreio individual de contagem: itens sem confirmação explícita aparecem como <strong>Não comprovada</strong> e preservam o saldo atual ao finalizar até que sejam conferidos manualmente.
                  </span>
                </div>
              )}

              {/* Paginação da Grade + Contagem Filtrada */}
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-600 px-1">
                <div>
                  Exibindo <strong>{paginatedFormItens.length}</strong> nesta página de <strong>{itensFiltrados.length}</strong> item(ns) filtrado(s) (Total geral: <strong>{formItens.length}</strong> — Exportações sempre incluem todos os {itensFiltrados.length} filtrados).
                </div>
                <div className="flex items-center gap-2">
                  <span>Itens/página:</span>
                  <select
                    value={itensPageSize}
                    onChange={(e) => setItensPageSize(Number(e.target.value))}
                    className="px-2 py-1 border border-slate-300 rounded bg-white text-xs font-semibold"
                  >
                    <option value={50}>50</option>
                    <option value={100}>100</option>
                    <option value={250}>250</option>
                    <option value={500}>500</option>
                  </select>
                  <button type="button" onClick={() => setItensPage((p) => Math.max(1, p - 1))} disabled={itensPage === 1} className="px-2 py-1 rounded border border-slate-300 bg-white disabled:opacity-40 cursor-pointer">Anterior</button>
                  <span className="font-mono font-bold">Pág {itensPage}/{totalItensPages}</span>
                  <button type="button" onClick={() => setItensPage((p) => Math.min(totalItensPages, p + 1))} disabled={itensPage === totalItensPages} className="px-2 py-1 rounded border border-slate-300 bg-white disabled:opacity-40 cursor-pointer">Próxima</button>
                </div>
              </div>

              {/* Tabela de Itens */}
              <div className="border border-slate-200 rounded-lg overflow-hidden bg-white shadow-sm">
                <div className="overflow-x-auto max-h-[540px]">
                  <table className="w-full text-left text-xs">
                    <thead className="bg-slate-100 text-slate-700 font-bold uppercase tracking-wider border-b border-slate-200 sticky top-0 z-10">
                      <tr>
                        {colunasInvAtivas.map((colId) => {
                          const def = INV_COLUNAS_CATALOGO.find((c) => c.id === colId);
                          const isRight = colId === 'qtd_sistema' || colId === 'qtd_fisica' || colId === 'diferenca';
                          const isCenter = colId === 'unidade' || colId === 'situacao_contagem';
                          return (
                            <th key={colId} className={`py-2.5 px-3 ${isRight ? 'text-right' : isCenter ? 'text-center' : ''}`}>
                              {def?.label || colId}
                            </th>
                          );
                        })}
                        {formFinalizado === 0 && <th className="py-2.5 px-3 text-center w-20">Ações</th>}
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-200">
                      {paginatedFormItens.length > 0 ? (() => {
                        const rowDupCounter = new Map<string, number>();
                        return paginatedFormItens.map((it) => {
                          const diferenca = round4(Number(it.quantidade_fisica || 0) - Number(it.quantidade_sistema || 0));
                          const itemKey = getCanonicalItemKey(it);
                          const dupSeq = rowDupCounter.get(itemKey) || 0;
                          rowDupCounter.set(itemKey, dupSeq + 1);
                          const stableRowKey = `${itemKey}::row-${dupSeq}`;
                          const contadoState = isItemCounted(it);
                          const rawVal =
                            rawContagens[itemKey] !== undefined
                              ? rawContagens[itemKey]
                              : contadoState === false
                              ? ''
                              : String(it.quantidade_fisica);

                          return (
                            <tr
                              key={stableRowKey}
                              className={`transition-colors ${
                                contadoState === false
                                  ? 'bg-slate-50/40 hover:bg-amber-50/30'
                                  : contadoState === null
                                  ? 'bg-amber-50/30 hover:bg-amber-50/50'
                                  : Number(it.quantidade_fisica || 0) === 0
                                  ? 'bg-amber-50/40 hover:bg-amber-50/60'
                                  : 'odd:bg-white even:bg-slate-50/70 hover:bg-teal-50/40'
                              }`}
                            >
                              {colunasInvAtivas.map((colId) => {
                                switch (colId) {
                                  case 'codigo':
                                    return <td key={colId} className="py-2 px-3 font-mono font-semibold text-slate-700 whitespace-nowrap">{it.produto_codigo}</td>;
                                  case 'produto':
                                    return (
                                      <td key={colId} className="py-2 px-3 font-medium text-slate-800 max-w-sm">
                                        <div className="font-semibold text-slate-900 break-words whitespace-normal leading-snug">{it.produto_nome}</div>
                                      </td>
                                    );
                                  case 'grupo':
                                    return <td key={colId} className="py-2 px-3 text-slate-600">{it.grupo_nome || '—'}</td>;
                                  case 'subgrupo':
                                    return <td key={colId} className="py-2 px-3 text-slate-600">{(it as any).subgrupo_nome || '—'}</td>;
                                  case 'lote':
                                    return <td key={colId} className="py-2 px-3 font-mono text-slate-600 whitespace-nowrap">{it.numero_lote || 'S/ LOTE'}</td>;
                                  case 'validade':
                                    return (
                                      <td key={colId} className="py-2 px-3 text-slate-600 whitespace-nowrap font-mono">
                                        {it.data_validade ? `${it.data_validade.slice(8, 10)}/${it.data_validade.slice(5, 7)}/${it.data_validade.slice(0, 4)}` : '—'}
                                      </td>
                                    );
                                  case 'unidade':
                                    return <td key={colId} className="py-2 px-3 text-center font-bold text-slate-500">{it.unidade_medida}</td>;
                                  case 'qtd_sistema':
                                    return (
                                      <td key={colId} className="py-2 px-3 text-right font-mono text-slate-700 font-medium">
                                        {Number(it.quantidade_sistema || 0).toLocaleString('pt-BR', { minimumFractionDigits: 0, maximumFractionDigits: 4 })}
                                      </td>
                                    );
                                  case 'qtd_fisica':
                                    return (
                                      <td key={colId} className="py-2 px-3 text-right w-40">
                                        {formFinalizado === 1 ? (
                                          <span className="font-mono font-bold text-slate-800">
                                            {contadoState === false ? 'Não contado' : Number(it.quantidade_fisica || 0).toLocaleString('pt-BR', { minimumFractionDigits: 0, maximumFractionDigits: 4 })}
                                          </span>
                                        ) : (
                                          <input
                                            type="text"
                                            inputMode="decimal"
                                            value={rawVal}
                                            placeholder={`Ref: ${it.quantidade_sistema}`}
                                            onBlur={() => {
                                              if (dirtyItemsMapRef.current.has(itemKey)) {
                                                flushPendingChanges('blur');
                                              }
                                            }}
                                            onChange={(e) => handleUpdateContagemFisica(it, e.target.value)}
                                            className={`w-full text-right px-2.5 py-1 font-mono font-bold rounded focus:outline-none focus:ring-2 ${
                                              contadoState === false
                                                ? 'bg-slate-50 text-slate-500 border border-slate-300 focus:border-teal-500 focus:bg-white'
                                                : 'bg-white text-slate-900 border border-teal-500 focus:ring-teal-400 shadow-2xs'
                                            }`}
                                          />
                                        )}
                                      </td>
                                    );
                                  case 'diferenca':
                                    return (
                                      <td key={colId} className="py-2 px-3 text-right font-mono">
                                        {contadoState === false ? (
                                          <span className="text-slate-400 text-[11px]">Preservado</span>
                                        ) : diferenca > 0 ? (
                                          <span className="inline-flex items-center gap-1 font-bold text-emerald-700 bg-emerald-50 px-2 py-0.5 rounded border border-emerald-200 text-xs">
                                            <TrendingUp className="w-3 h-3 text-emerald-600" />
                                            <span>+{diferenca.toLocaleString('pt-BR', { maximumFractionDigits: 4 })}</span>
                                          </span>
                                        ) : diferenca < 0 ? (
                                          <span className="inline-flex items-center gap-1 font-bold text-rose-700 bg-rose-50 px-2 py-0.5 rounded border border-rose-200 text-xs">
                                            <TrendingDown className="w-3 h-3 text-rose-600" />
                                            <span>{diferenca.toLocaleString('pt-BR', { maximumFractionDigits: 4 })}</span>
                                          </span>
                                        ) : (
                                          <span className="inline-flex items-center gap-1 text-slate-600 bg-slate-100 px-2 py-0.5 rounded border border-slate-200 text-xs">
                                            <Equal className="w-3 h-3 text-slate-400" />
                                            <span>0</span>
                                          </span>
                                        )}
                                      </td>
                                    );
                                  case 'situacao_contagem':
                                    return (
                                      <td key={colId} className="py-2 px-3 text-center">
                                        {contadoState === false ? (
                                          <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-slate-100 text-slate-500 border border-slate-200 whitespace-nowrap">
                                            Não contado
                                          </span>
                                        ) : contadoState === null ? (
                                          <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-amber-50 text-amber-800 border border-amber-200 whitespace-nowrap">
                                            Não comprovada
                                          </span>
                                        ) : Number(it.quantidade_fisica || 0) === 0 ? (
                                          <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-amber-100 text-amber-900 border border-amber-300 whitespace-nowrap">
                                            Contado Zero
                                          </span>
                                        ) : Math.abs(diferenca) < 1e-6 ? (
                                          <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-blue-50 text-blue-800 border border-blue-200 whitespace-nowrap">
                                            Conforme
                                          </span>
                                        ) : diferenca > 0 ? (
                                          <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-emerald-50 text-emerald-800 border border-emerald-200 whitespace-nowrap">
                                            Divergência (+)
                                          </span>
                                        ) : (
                                          <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-rose-50 text-rose-800 border border-rose-200 whitespace-nowrap">
                                            Divergência (-)
                                          </span>
                                        )}
                                      </td>
                                    );
                                  default:
                                    return <td key={colId} className="py-2 px-3">—</td>;
                                }
                              })}
                              {formFinalizado === 0 && (
                                <td className="py-2 px-3 text-center whitespace-nowrap">
                                  <div className="inline-flex items-center gap-1">
                                    <button
                                      type="button"
                                      onClick={() => handleConfirmarSaldoItem(it)}
                                      title="Confirmar saldo atual do sistema como contagem física"
                                      className="p-1 rounded text-teal-700 hover:bg-teal-100 transition-colors cursor-pointer"
                                    >
                                      <Check className="w-3.5 h-3.5" />
                                    </button>
                                    <button
                                      type="button"
                                      onClick={() => handleRemoverItem(it)}
                                      title="Remover item da contagem"
                                      className="p-1 text-slate-400 hover:text-rose-600 transition-colors cursor-pointer"
                                    >
                                      <Trash2 className="w-3.5 h-3.5" />
                                    </button>
                                  </div>
                                </td>
                              )}
                            </tr>
                          );
                        });
                      })() : (
                        <tr>
                          <td colSpan={colunasInvAtivas.length + (formFinalizado === 0 ? 1 : 0)} className="text-center py-10 text-slate-400">
                            Nenhum item na grade para os filtros selecionados.
                          </td>
                        </tr>
                      )}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          )}

          {/* =================================================================
              ABA 3: HISTÓRICO REAL, MOVIMENTAÇÕES E CONCILIAÇÃO CONSULTIVA
             ================================================================= */}
          {activeTab === 'auditoria' && (
            <div className="space-y-6">
              {!editingInvId ? (
                <div className="p-6 bg-slate-50 border border-slate-200 rounded-xl text-xs text-slate-600 flex items-center gap-3">
                  <Clock className="w-5 h-5 text-slate-400 shrink-0" />
                  <span>
                    Salve este inventário como rascunho ou informe o Centro de Custo e altere um item para habilitar a auditoria persistida no servidor.
                  </span>
                </div>
              ) : (
                <>
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div>
                      <h3 className="text-sm font-bold text-slate-800 uppercase tracking-wide">
                        Auditoria Real, Histórico de Salvamentos & Movimentações Kardex
                      </h3>
                      <p className="text-xs text-slate-500">
                        Consulta direta ao banco operacional e registros complementares de sincronização
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={() => carregarAuditoriaEConciliacao(editingInvId)}
                      disabled={loadingAuditoria}
                      className="px-3 py-1.5 rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-semibold flex items-center gap-1.5 border border-slate-300 cursor-pointer"
                    >
                      <RefreshCw className={`w-3.5 h-3.5 ${loadingAuditoria ? 'animate-spin' : ''}`} />
                      <span>Atualizar Auditoria</span>
                    </button>
                  </div>

                  {/* Limitações estruturais transparentes */}
                  {auditoriaData?.limitacoes_auditoria && auditoriaData.limitacoes_auditoria.length > 0 && (
                    <div className="p-4 bg-amber-50 border border-amber-200 rounded-xl space-y-1 text-xs text-amber-900">
                      <div className="font-bold uppercase text-[11px] flex items-center gap-1.5">
                        <ShieldAlert className="w-4 h-4 text-amber-600" /> Limitações de Rastreabilidade Histórica (Schema Preservado)
                      </div>
                      <ul className="list-disc list-inside space-y-0.5 text-[11px]">
                        {auditoriaData.limitacoes_auditoria.map((lim: string, idx: number) => (
                          <li key={idx}>{lim}</li>
                        ))}
                      </ul>
                    </div>
                  )}

                  {/* Cards de Auditoria Real */}
                  <div className="grid grid-cols-1 sm:grid-cols-4 gap-3 text-xs">
                    <div className="p-3.5 bg-slate-50 rounded-xl border border-slate-200">
                      <span className="block text-[10px] font-bold text-slate-400 uppercase">Criador do Inventário</span>
                      <span className="font-bold text-slate-800 block mt-1">
                        {auditoriaData?.inventario?.usuario_criador_nome || 'Não comprovada'}
                      </span>
                      <span className="text-[10px] text-slate-500">
                        Abertura: {auditoriaData?.inventario?.criado_em || `${formData} ${formHora}`}
                      </span>
                    </div>
                    <div className="p-3.5 bg-slate-50 rounded-xl border border-slate-200">
                      <span className="block text-[10px] font-bold text-slate-400 uppercase">Documento Kardex</span>
                      <span className="font-mono font-bold text-teal-800 block mt-1">
                        {auditoriaData?.documento_referencia || `Inventário Nº ${formCodigo}`}
                      </span>
                      <span className="text-[10px] text-slate-500">
                        Ajustes gerados: {auditoriaData?.movimentacoes_inventario?.length ?? 0}
                      </span>
                    </div>
                    <div className="p-3.5 bg-slate-50 rounded-xl border border-slate-200">
                      <span className="block text-[10px] font-bold text-slate-400 uppercase">Rastreio de Contagens</span>
                      <span className="font-bold text-slate-800 block mt-1">
                        {auditoriaData?.rastreio_contagem_disponivel ? 'Ativo (Etapa 2)' : 'Não comprovada (Legado)'}
                      </span>
                      <span className="text-[10px] text-slate-500">
                        {auditoriaData?.rastreio_contagem_disponivel
                          ? `${auditoriaData?.total_itens_rastreados_contados ?? 0} item(ns) rastreados`
                          : 'Registro criado sem rastreio granular'}
                      </span>
                    </div>
                    <div className="p-3.5 bg-slate-50 rounded-xl border border-slate-200">
                      <span className="block text-[10px] font-bold text-slate-400 uppercase">Movimentações Concorrentes</span>
                      <span className={`font-bold block mt-1 ${(auditoriaData?.total_concorrentes ?? auditoriaData?.movimentacoes_concorrentes?.length ?? 0) > 0 ? 'text-amber-700' : 'text-emerald-700'}`}>
                        {auditoriaData?.total_concorrentes ?? auditoriaData?.movimentacoes_concorrentes?.length ?? 0} ocorrência(s)
                      </span>
                      <span className="text-[10px] text-slate-500 block">
                        {auditoriaData?.possui_mais_concorrentes
                          ? `Exibindo ${auditoriaData?.total_exibido} de ${auditoriaData?.total_concorrentes}`
                          : 'Movimentações físicas após abertura'}
                      </span>
                      {(auditoriaData?.requisicoes_abertas_nao_efetivas || 0) > 0 && (
                        <span className="text-[10px] text-slate-500 block">
                          {auditoriaData.requisicoes_abertas_nao_efetivas} requisição(ões) aberta(s) sem baixa física
                        </span>
                      )}
                    </div>
                  </div>

                  {/* Histórico Real de Salvamentos */}
                  <div className="border border-slate-200 rounded-xl overflow-hidden">
                    <div className="px-4 py-2.5 bg-slate-100 border-b border-slate-200 text-xs font-bold text-slate-800 uppercase flex flex-wrap items-center justify-between gap-2">
                      <span>
                        Histórico Real de Sincronizações e Salvamentos ({auditoriaData?.historico_total_eventos ?? auditoriaData?.historico_salvamentos?.length ?? 0})
                      </span>
                      {(auditoriaData?.historico_incompleto || historicoIncompleto) && (
                        <span className="text-[10px] font-bold px-2 py-0.5 rounded bg-amber-100 text-amber-900 border border-amber-300">
                          Histórico legado parcialmente truncado (Seq inicial #{auditoriaData?.historico_primeiro_seq ?? '?'})
                        </span>
                      )}
                    </div>
                    <div className="overflow-x-auto max-h-52">
                      <table className="w-full text-left text-xs">
                        <thead className="bg-slate-50 text-slate-600 text-[11px] uppercase border-b border-slate-200">
                          <tr>
                            <th className="py-2 px-3">Seq</th>
                            <th className="py-2 px-3">Data / Hora</th>
                            <th className="py-2 px-3">Operador</th>
                            <th className="py-2 px-3">Origem</th>
                            <th className="py-2 px-3 text-right">Itens Alterados</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-100">
                          {auditoriaData?.historico_salvamentos?.length > 0 ? (
                            [...auditoriaData.historico_salvamentos].reverse().map((h: any, idx: number) => (
                              <tr key={idx}>
                                <td className="py-1.5 px-3 font-mono font-bold">#{h.seq}</td>
                                <td className="py-1.5 px-3 font-mono">
                                  {h.timestamp || h.saved_at ? new Date(h.timestamp || h.saved_at).toLocaleString('pt-BR') : '—'}
                                </td>
                                <td className="py-1.5 px-3">{h.usuario_nome || 'Operador'}</td>
                                <td className="py-1.5 px-3 uppercase text-[10px] font-bold text-teal-800">{h.source}</td>
                                <td className="py-1.5 px-3 text-right font-mono">{h.updated_count ?? 0}</td>
                              </tr>
                            ))
                          ) : (
                            <tr>
                              <td colSpan={5} className="py-4 text-center text-slate-400 italic">
                                Sem histórico complementar registrado (inventário legado ou ainda sem sincronização incremental).
                              </td>
                            </tr>
                          )}
                        </tbody>
                      </table>
                    </div>
                  </div>

                  {/* Movimentações de Ajuste Geradas no Kardex */}
                  <div className="border border-slate-200 rounded-xl overflow-hidden">
                    <div className="px-4 py-2.5 bg-slate-100 border-b border-slate-200 text-xs font-bold text-slate-800 uppercase">
                      Movimentações de Ajuste Vinculadas no Kardex ({auditoriaData?.movimentacoes_inventario?.length ?? 0})
                    </div>
                    <div className="overflow-x-auto max-h-64">
                      <table className="w-full text-left text-xs">
                        <thead className="bg-slate-50 text-slate-600 text-[11px] uppercase border-b border-slate-200">
                          <tr>
                            <th className="py-2 px-3">Data/Hora</th>
                            <th className="py-2 px-3">Produto</th>
                            <th className="py-2 px-3">Lote</th>
                            <th className="py-2 px-3">Operação</th>
                            <th className="py-2 px-3 text-right">Qtd</th>
                            <th className="py-2 px-3">Operador</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-100">
                          {auditoriaData?.movimentacoes_inventario?.length > 0 ? (
                            auditoriaData.movimentacoes_inventario.map((m: any) => (
                              <tr key={m.id}>
                                <td className="py-1.5 px-3 font-mono whitespace-nowrap">{m.data_movimentacao}</td>
                                <td className="py-1.5 px-3">{m.produto_codigo} — {m.produto_nome}</td>
                                <td className="py-1.5 px-3 font-mono">{m.numero_lote || 'S/ LOTE'}</td>
                                <td className="py-1.5 px-3 font-semibold">{m.motivo_diverso || m.tipo}</td>
                                <td className={`py-1.5 px-3 text-right font-mono font-bold ${m.tipo === 'entrada' ? 'text-emerald-700' : 'text-rose-700'}`}>
                                  {m.tipo === 'entrada' ? `+${m.quantidade}` : `-${m.quantidade}`}
                                </td>
                                <td className="py-1.5 px-3">{m.operador_nome || 'Sistema'}</td>
                              </tr>
                            ))
                          ) : (
                            <tr>
                              <td colSpan={6} className="py-4 text-center text-slate-400 italic">
                                Nenhuma movimentação de ajuste registrada no Kardex para este inventário.
                              </td>
                            </tr>
                          )}
                        </tbody>
                      </table>
                    </div>
                  </div>

                  {/* CONCILIAÇÃO CONSULTIVA SOMENTE LEITURA */}
                  {conciliacaoData && (
                    <div className="border border-teal-200 rounded-xl overflow-hidden bg-teal-50/20 p-4 space-y-4">
                      <div className="flex flex-wrap items-center justify-between gap-3">
                        <div>
                          <h4 className="text-xs font-bold uppercase text-teal-900">
                            Conciliação Consultiva Somente Leitura (Inventário × Kardex × Saldo Atual)
                          </h4>
                          <p className="text-[11px] text-slate-600">
                            Diagnóstico não destrutivo — não altera nenhum registro nem reprocessa saldos.
                          </p>
                        </div>
                        <div className="flex items-center gap-2">
                          <select
                            value={filtroConciliacaoStatus}
                            onChange={(e) => setFiltroConciliacaoStatus(e.target.value)}
                            className="px-2.5 py-1.5 bg-white border border-slate-300 rounded text-xs"
                          >
                            <option value="TODOS">Todos os Status ({conciliacaoData.resumo?.total ?? 0})</option>
                            <option value="CONFORMIDADE_SEM_AJUSTE">Conformidade ({conciliacaoData.resumo?.CONFORMIDADE_SEM_AJUSTE ?? 0})</option>
                            <option value="AJUSTE_POS_REALIZADO">Ajuste (+) Realizado ({conciliacaoData.resumo?.AJUSTE_POS_REALIZADO ?? 0})</option>
                            <option value="AJUSTE_NEG_REALIZADO">Ajuste (-) Realizado ({conciliacaoData.resumo?.AJUSTE_NEG_REALIZADO ?? 0})</option>
                            <option value="NAO_CONTADO_SEM_MOVIMENTO">Não Contado s/ Mov. ({conciliacaoData.resumo?.NAO_CONTADO_SEM_MOVIMENTO ?? 0})</option>
                            <option value="AJUSTE_NAO_LOCALIZADO">Ajuste Não Localizado ({conciliacaoData.resumo?.AJUSTE_NAO_LOCALIZADO ?? 0})</option>
                            <option value="POSSIVEL_DUPLICIDADE">Possível Duplicidade ({conciliacaoData.resumo?.POSSIVEL_DUPLICIDADE ?? 0})</option>
                            <option value="DIVERGENCIA_QUANTIDADE_CONFERENCIA">Divergência Conferência ({conciliacaoData.resumo?.DIVERGENCIA_QUANTIDADE_CONFERENCIA ?? 0})</option>
                          </select>
                          <input
                            type="text"
                            value={filtroConciliacaoBusca}
                            onChange={(e) => setFiltroConciliacaoBusca(e.target.value)}
                            placeholder="Buscar na conciliação..."
                            className="px-2.5 py-1.5 bg-white border border-slate-300 rounded text-xs"
                          />
                        </div>
                      </div>

                      <div className="overflow-x-auto bg-white rounded-lg border border-slate-200 max-h-80">
                        <table className="w-full text-left text-xs">
                          <thead className="bg-slate-100 text-slate-700 text-[10px] font-bold uppercase border-b border-slate-200 sticky top-0">
                            <tr>
                              <th className="py-2 px-2.5">Produto</th>
                              <th className="py-2 px-2.5">Lote</th>
                              <th className="py-2 px-2.5 text-right">Qtd Sis.</th>
                              <th className="py-2 px-2.5 text-right">Qtd Fís.</th>
                              <th className="py-2 px-2.5 text-right">Dif. Inv.</th>
                              <th className="py-2 px-2.5 text-right">Kardex Líq.</th>
                              <th className="py-2 px-2.5 text-right">Saldo Atual</th>
                              <th className="py-2 px-2.5">Status Conciliação</th>
                              <th className="py-2 px-2.5">Detalhe</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-slate-100">
                            {conciliacaoLinhasFiltradas.slice(0, 300).map((row: any, rIdx: number) => (
                              <tr key={rIdx} className="hover:bg-slate-50">
                                <td className="py-1.5 px-2.5 font-medium">{row.produto_codigo} — {row.produto_nome}</td>
                                <td className="py-1.5 px-2.5 font-mono">{row.numero_lote}</td>
                                <td className="py-1.5 px-2.5 text-right font-mono">{row.quantidade_sistema ?? '—'}</td>
                                <td className="py-1.5 px-2.5 text-right font-mono">{row.quantidade_fisica ?? '—'}</td>
                                <td className="py-1.5 px-2.5 text-right font-mono font-bold">{row.diferenca}</td>
                                <td className="py-1.5 px-2.5 text-right font-mono">{row.kardex_liquido}</td>
                                <td className="py-1.5 px-2.5 text-right font-mono">{row.saldo_atual_sistema ?? '—'}</td>
                                <td className="py-1.5 px-2.5">
                                  <span
                                    className={`px-1.5 py-0.5 rounded text-[10px] font-bold whitespace-nowrap ${
                                      row.status_conciliacao === 'POSSIVEL_DUPLICIDADE' || row.status_conciliacao === 'AJUSTE_NAO_LOCALIZADO'
                                        ? 'bg-rose-100 text-rose-800'
                                        : row.status_conciliacao === 'DIVERGENCIA_QUANTIDADE_CONFERENCIA'
                                        ? 'bg-amber-100 text-amber-800'
                                        : 'bg-teal-50 text-teal-800'
                                    }`}
                                  >
                                    {row.status_conciliacao}
                                  </span>
                                </td>
                                <td className="py-1.5 px-2.5 text-[11px] text-slate-600">{row.detalhe}</td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    </div>
                  )}
                </>
              )}
            </div>
          )}

          {/* =================================================================
              RODAPÉ DE AÇÕES (EXPORTAÇÕES COMPLETAS + SALVAR + FECHAR)
             ================================================================= */}
          <div className="pt-4 border-t border-slate-200 flex flex-col lg:flex-row items-center justify-between gap-3">
            <button
              type="button"
              onClick={handleTentarVoltar}
              className="bg-teal-600 hover:bg-teal-700 text-white font-medium px-5 py-2.5 rounded text-xs flex items-center gap-2 transition-all shadow uppercase tracking-wider cursor-pointer w-full lg:w-auto justify-center"
            >
              <ArrowLeft className="w-4 h-4" />
              <span>VOLTAR</span>
            </button>

            <div className="flex flex-wrap items-center gap-2 w-full lg:w-auto justify-end">
              <button
                type="button"
                onClick={() => handleExportarPlanilhaInventario('csv')}
                className="bg-slate-100 hover:bg-slate-200 text-slate-700 border border-slate-300 font-semibold px-3 py-2.5 rounded text-xs flex items-center gap-1.5 cursor-pointer"
                title={`Exportar todos os ${itensFiltrados.length} itens filtrados para CSV`}
              >
                <FileText className="w-4 h-4" />
                <span>CSV ({itensFiltrados.length})</span>
              </button>

              <button
                type="button"
                onClick={() => handleExportarPlanilhaInventario('xlsx')}
                className="bg-emerald-50 hover:bg-emerald-100 text-emerald-800 border border-emerald-300 font-semibold px-3 py-2.5 rounded text-xs flex items-center gap-1.5 cursor-pointer"
                title={`Exportar todos os ${itensFiltrados.length} itens filtrados para Excel`}
              >
                <FileSpreadsheet className="w-4 h-4" />
                <span>XLSX ({itensFiltrados.length})</span>
              </button>

              <button
                type="button"
                onClick={() => handleGerarPdfInventario('download')}
                className="bg-rose-600 hover:bg-rose-700 text-white font-medium px-3.5 py-2.5 rounded text-xs flex items-center gap-1.5 shadow uppercase tracking-wider cursor-pointer"
              >
                <FileText className="w-4 h-4" />
                <span>GERAR PDF</span>
              </button>

              <button
                type="button"
                onClick={() => handleGerarPdfInventario('print')}
                className="bg-[#00237D] hover:bg-[#001858] text-white font-medium px-3.5 py-2.5 rounded text-xs flex items-center gap-1.5 shadow uppercase tracking-wider cursor-pointer"
              >
                <Printer className="w-4 h-4" />
                <span>IMPRIMIR PDF</span>
              </button>

              {formFinalizado === 0 && (
                <>
                  <button
                    type="button"
                    onClick={handleLimparContagens}
                    disabled={isSaving}
                    className="bg-cyan-600 hover:bg-cyan-700 text-white font-medium px-3.5 py-2.5 rounded text-xs flex items-center gap-1.5 shadow uppercase tracking-wider cursor-pointer disabled:opacity-50"
                  >
                    <Brush className="w-4 h-4" />
                    <span>LIMPAR</span>
                  </button>

                  <button
                    type="button"
                    onClick={handleSalvarManual}
                    disabled={isSaving}
                    className="bg-emerald-600 hover:bg-emerald-700 text-white font-medium px-4 py-2.5 rounded text-xs flex items-center gap-1.5 shadow uppercase tracking-wider cursor-pointer disabled:opacity-50"
                  >
                    <Save className="w-4 h-4" />
                    <span>{isSaving ? 'SALVANDO...' : 'SALVAR'}</span>
                  </button>

                  <button
                    type="button"
                    onClick={handleAbrirConfirmacaoFechamento}
                    disabled={isSaving}
                    className="bg-emerald-900 hover:bg-emerald-950 text-white font-bold px-4 py-2.5 rounded text-xs flex items-center gap-1.5 shadow-md uppercase tracking-wider cursor-pointer disabled:opacity-50"
                  >
                    <CheckCircle2 className="w-4 h-4 text-emerald-400" />
                    <span>SALVAR E FECHAR</span>
                  </button>
                </>
              )}
            </div>
          </div>
        </div>
      </div>

      {/* MODAL: ADICIONAR PRODUTO / LOTE MANUALMENTE */}
      {isAddManualModalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm p-4">
          <div className="bg-white rounded-xl shadow-2xl border border-slate-200 w-full max-w-lg overflow-hidden space-y-4 p-6">
            <div className="flex items-center justify-between border-b border-slate-200 pb-3">
              <div className="flex items-center gap-2">
                <PlusCircle className="w-5 h-5 text-teal-600" />
                <h3 className="font-bold text-sm text-slate-800 uppercase tracking-wide">
                  Adicionar Produto / Lote Manualmente
                </h3>
              </div>
              <button type="button" onClick={() => setIsAddManualModalOpen(false)} className="text-slate-400 hover:text-slate-600 p-1 rounded">✕</button>
            </div>

            <div className="space-y-4 text-xs">
              <div>
                <label className="block text-[11px] font-bold text-slate-600 uppercase tracking-wider mb-1">Produto do Catálogo *</label>
                <SearchableSelect
                  options={manualProdutoOptions}
                  value={manualProdutoId}
                  onChange={(val) => setManualProdutoId(val ? Number(val) : '')}
                  placeholder="Selecione o produto..."
                />
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-[11px] font-bold text-slate-600 uppercase tracking-wider mb-1">Número do Lote</label>
                  <input
                    type="text"
                    value={manualNumeroLote}
                    onChange={(e) => setManualNumeroLote(e.target.value)}
                    placeholder="ex: LOT-2026-X"
                    className="w-full px-3 py-2 bg-[#f1f3f5] border border-slate-300 rounded text-xs uppercase font-mono"
                  />
                </div>
                <div>
                  <label className="block text-[11px] font-bold text-slate-600 uppercase tracking-wider mb-1">Validade do Lote</label>
                  <input
                    type="date"
                    value={manualDataValidade}
                    onChange={(e) => setManualDataValidade(e.target.value)}
                    className="w-full px-3 py-2 bg-[#f1f3f5] border border-slate-300 rounded text-xs"
                  />
                </div>
              </div>

              <div>
                <label className="block text-[11px] font-bold text-slate-600 uppercase tracking-wider mb-1">Contagem Física Apurada *</label>
                <input
                  type="number"
                  min="0"
                  step="any"
                  value={manualQuantidadeFisica}
                  onChange={(e) => setManualQuantidadeFisica(e.target.value ? round4(parseDecimal(e.target.value, 0)) : '')}
                  className="w-full px-3 py-2 bg-white border border-teal-500 rounded text-xs font-mono font-bold text-slate-800"
                />
              </div>
            </div>

            <div className="pt-3 border-t border-slate-200 flex items-center justify-end gap-2">
              <button type="button" onClick={() => setIsAddManualModalOpen(false)} className="px-4 py-2 rounded text-xs border border-slate-300 text-slate-600 hover:bg-slate-50 font-medium cursor-pointer">CANCELAR</button>
              <button type="button" onClick={handleSalvarItemManual} className="px-4 py-2 rounded text-xs bg-teal-600 hover:bg-teal-700 text-white font-medium cursor-pointer shadow">ADICIONAR À CONTAGEM</button>
            </div>
          </div>
        </div>
      )}

      {/* MODAL: CONFIRMAÇÃO SEGURA DE FECHAMENTO */}
      {isConfirmFecharModalOpen && (() => {
        const conflitosModal = resumoFechamentoData?.conflitos_duplicidade?.length
          ? resumoFechamentoData.conflitos_duplicidade
          : conflitosDuplicidade;
        const precisaConfirmarZeramento = formZeraPorLote || formZeraNaoListados;
        const precisaConfirmarLegado = !rastreioContagemDisponivel;
        const bloqueadoConfirmar =
          isSaving ||
          loadingResumoFechamento ||
          conflitosModal.length > 0 ||
          (precisaConfirmarZeramento && !confirmarZeramentoCheck) ||
          (precisaConfirmarLegado && !confirmarLegadoSemRastreioCheck);

        return (
          <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm p-4">
            <div className="bg-white rounded-xl shadow-2xl border border-slate-200 w-full max-w-lg overflow-hidden space-y-4 p-6">
              <div className="flex items-center gap-3 text-emerald-800">
                <div className="p-2.5 rounded-full bg-emerald-100 text-emerald-700">
                  <CheckCircle2 className="w-6 h-6" />
                </div>
                <div>
                  <h3 className="font-bold text-sm text-slate-900 uppercase tracking-wide">
                    Concluir e Fechar Inventário ({formCodigo})
                  </h3>
                  <p className="text-xs text-slate-500">
                    Ajustes serão gravados no Kardex e o inventário será bloqueado em modo somente leitura.
                  </p>
                </div>
              </div>

              <div className="bg-slate-50 p-4 rounded-lg border border-slate-200 space-y-2 text-xs">
                <div className="font-semibold text-slate-700">Resumo Pré-Fechamento:</div>
                <ul className="space-y-1 text-slate-600">
                  <li className="flex justify-between"><span>Itens efetivamente contados:</span><strong className="text-teal-800">{resumoItens.contados}</strong></li>
                  <li className="flex justify-between"><span>Itens com contagem zero (=0):</span><strong className="text-amber-800">{resumoItens.zeros}</strong></li>
                  <li className="flex justify-between"><span>Itens não contados (saldo preservado):</span><strong>{resumoItens.naoContados}</strong></li>
                  {resumoItens.naoComprovados > 0 && (
                    <li className="flex justify-between"><span>Itens sem comprovação individual ("Não comprovada"):</span><strong className="text-amber-900">{resumoItens.naoComprovados}</strong></li>
                  )}
                  <li className="flex justify-between"><span>Ajustes positivos (+):</span><strong className="text-emerald-700">{resumoItens.entradas}</strong></li>
                  <li className="flex justify-between"><span>Ajustes negativos (-):</span><strong className="text-rose-700">{resumoItens.saidas}</strong></li>
                  <li className="flex justify-between"><span>Zerar lotes não contados:</span><strong>{formZeraPorLote ? 'SIM' : 'NÃO'}</strong></li>
                  <li className="flex justify-between"><span>Zerar produtos não listados:</span><strong>{formZeraNaoListados ? 'SIM' : 'NÃO'}</strong></li>
                </ul>

                {conflitosModal.length > 0 && (
                  <div className="mt-2 p-2.5 rounded bg-rose-50 border border-rose-300 text-[11px] text-rose-900 space-y-1">
                    <div className="font-bold flex items-center gap-1">
                      <ShieldAlert className="w-3.5 h-3.5 text-rose-600" />
                      Fechamento bloqueado: {conflitosModal.length} conflito(s) de duplicidade com contagens divergentes!
                    </div>
                    <p>Volte à grade de itens e remova a linha duplicada incorreta antes de concluir o inventário.</p>
                  </div>
                )}

                {loadingResumoFechamento ? (
                  <div className="text-[11px] text-slate-500 pt-2">Verificando movimentações concorrentes no período...</div>
                ) : resumoFechamentoData && (resumoFechamentoData.total_concorrentes > 0 || resumoFechamentoData.requisicoes_abertas_nao_efetivas > 0) ? (
                  <div className="mt-2 p-2.5 rounded bg-amber-50 border border-amber-300 text-[11px] text-amber-950 space-y-1">
                    {resumoFechamentoData.total_concorrentes > 0 && (
                      <>
                        <div className="font-bold flex items-center gap-1">
                          <AlertTriangle className="w-3.5 h-3.5 text-amber-600" />
                          Atenção: {resumoFechamentoData.total_concorrentes} movimentação(ões) física(s) após a abertura!
                          {resumoFechamentoData.possui_mais_concorrentes && (
                            <span className="font-normal"> (mostrando {resumoFechamentoData.total_exibido} de {resumoFechamentoData.total_concorrentes})</span>
                          )}
                        </div>
                        <p>Os itens NÃO contados preservarão o saldo real atualizado. Os itens explicitamente contados aplicarão a contagem física apurada (Ajuste = Contagem Física − Saldo Atual).</p>
                      </>
                    )}
                    {resumoFechamentoData.requisicoes_abertas_nao_efetivas > 0 && (
                      <p className="text-slate-700">
                        Observação: existem {resumoFechamentoData.requisicoes_abertas_nao_efetivas} requisição(ões) aberta(s) sem baixa física efetiva no período (não alteram o estoque até o atendimento).
                      </p>
                    )}
                  </div>
                ) : null}
              </div>

              {precisaConfirmarZeramento && (
                <label className="flex items-start gap-2 p-3 rounded-lg bg-rose-50 border border-rose-200 text-xs text-rose-950 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={confirmarZeramentoCheck}
                    onChange={(e) => setConfirmarZeramentoCheck(e.target.checked)}
                    className="mt-0.5 rounded border-rose-400 text-rose-600"
                  />
                  <span>
                    <strong>Confirmação obrigatória de zeramento:</strong> estou ciente de que a configuração ativa zerará o saldo dos lotes e/ou produtos não contados.
                  </span>
                </label>
              )}

              {precisaConfirmarLegado && (
                <label className="flex items-start gap-2 p-3 rounded-lg bg-amber-50 border border-amber-300 text-xs text-amber-950 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={confirmarLegadoSemRastreioCheck}
                    onChange={(e) => setConfirmarLegadoSemRastreioCheck(e.target.checked)}
                    className="mt-0.5 rounded border-amber-500 text-amber-700"
                  />
                  <span>
                    <strong>Revisão obrigatória (inventário sem rastreio):</strong> revisei os itens marcados como "Não comprovada" e confirmo que somente itens explicitamente conferidos devem ajustar o estoque.
                  </span>
                </label>
              )}

              <div className="flex items-center justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setIsConfirmFecharModalOpen(false)}
                  disabled={isSaving}
                  className="px-4 py-2 rounded text-xs border border-slate-300 text-slate-600 hover:bg-slate-50 font-medium cursor-pointer"
                >
                  VOLTAR
                </button>
                <button
                  type="button"
                  onClick={handleConfirmarFechamentoDefinitivo}
                  disabled={bloqueadoConfirmar}
                  className="px-5 py-2 rounded text-xs bg-emerald-800 hover:bg-emerald-900 text-white font-bold cursor-pointer shadow-md disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  {isSaving ? 'PROCESSANDO AJUSTES...' : 'CONFIRMAR E FECHAR INVENTÁRIO'}
                </button>
              </div>
            </div>
          </div>
        );
      })()}

      {/* MODAL IN-APP: CONFIRMAÇÃO DE SAÍDA COM PENDÊNCIAS */}
      {confirmVoltarOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
          <div className="bg-white rounded-xl border border-slate-200 shadow-2xl max-w-md w-full p-5 space-y-4">
            <h3 className="text-sm font-bold text-slate-900 flex items-center gap-2">
              <AlertTriangle className="w-4 h-4 text-amber-600" /> Existem alterações ainda não sincronizadas
            </h3>
            <p className="text-xs text-slate-600">
              Há alterações pendentes ({pendingDirtyCount}) ou não confirmadas no servidor. Deseja sincronizar antes de voltar ou sair mantendo o backup local?
            </p>
            <div className="flex flex-wrap justify-end gap-2">
              <button type="button" onClick={() => setConfirmVoltarOpen(false)} className="px-3 py-1.5 text-xs rounded border border-slate-300 text-slate-600 hover:bg-slate-50 cursor-pointer">
                Continuar Editando
              </button>
              <button
                type="button"
                onClick={() => {
                  persistLocalDraft(editingInvId);
                  setConfirmVoltarOpen(false);
                  setViewMode('consulta');
                }}
                className="px-3 py-1.5 text-xs rounded bg-amber-600 hover:bg-amber-700 text-white font-semibold cursor-pointer"
              >
                Sair (Manter Backup Local)
              </button>
              <button
                type="button"
                onClick={async () => {
                  const ok = await flushPendingChanges('manual');
                  if (ok) {
                    setConfirmVoltarOpen(false);
                    setViewMode('consulta');
                  }
                }}
                className="px-4 py-1.5 text-xs rounded bg-emerald-700 hover:bg-emerald-800 text-white font-bold cursor-pointer"
              >
                Sincronizar e Voltar
              </button>
            </div>
          </div>
        </div>
      )}

      {/* MODAL IN-APP: CONFERÊNCIA DE CONFLITO DE VERSÃO (ORIGINAL × LOCAL × SERVIDOR) */}
      {syncConflictModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/65 backdrop-blur-sm p-4">
          <div className="bg-white rounded-xl border border-slate-200 shadow-2xl w-full max-w-4xl max-h-[90vh] flex flex-col overflow-hidden">
            <div className="px-6 py-4 bg-amber-50 border-b border-amber-200 flex items-start justify-between gap-3">
              <div className="flex items-start gap-3">
                <div className="p-2 rounded-full bg-amber-100 text-amber-700 mt-0.5">
                  <ShieldAlert className="w-5 h-5" />
                </div>
                <div>
                  <h3 className="text-sm font-bold text-slate-900 uppercase tracking-wide">
                    Conflito de Edição Simultânea (Versão Atual no Servidor: #{syncConflictModal.serverSeq})
                  </h3>
                  <p className="text-xs text-slate-700 mt-0.5">
                    Estes itens foram alterados nesta tela e também gravados por outra sessão
                    {syncConflictModal.lastSavedBy ? ` (${syncConflictModal.lastSavedBy})` : ''}. Escolha manualmente qual valor deve prevalecer antes de salvar.
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => {
                  setSyncConflictModal(null);
                  syncConflictsActiveRef.current = false;
                }}
                className="text-slate-400 hover:text-slate-700 p-1 rounded cursor-pointer"
                title="Fechar painel mantendo backup local"
              >
                ✕
              </button>
            </div>

            <div className="px-6 py-3 bg-slate-50 border-b border-slate-200 flex flex-wrap items-center justify-between gap-2 text-xs">
              <span className="font-semibold text-slate-700">
                {syncConflictModal.items.length} item(ns) com divergência Real:
              </span>
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={() =>
                    setSyncConflictModal((prev) =>
                      prev ? { ...prev, items: prev.items.map((it) => ({ ...it, resolution: 'server' })), headerResolution: 'server' } : prev
                    )
                  }
                  className="px-2.5 py-1 rounded border border-slate-300 bg-white hover:bg-slate-100 text-slate-700 font-semibold cursor-pointer"
                >
                  Selecionar Tudo do Servidor
                </button>
                <button
                  type="button"
                  onClick={() =>
                    setSyncConflictModal((prev) =>
                      prev ? { ...prev, items: prev.items.map((it) => ({ ...it, resolution: 'local' })), headerResolution: 'local' } : prev
                    )
                  }
                  className="px-2.5 py-1 rounded border border-teal-400 bg-teal-50 hover:bg-teal-100 text-teal-900 font-semibold cursor-pointer"
                >
                  Manter Todas as Minhas Contagens
                </button>
              </div>
            </div>

            <div className="flex-1 overflow-y-auto p-6 space-y-4">
              {syncConflictModal.headerConflict && (
                <div className="p-3.5 rounded-lg border border-amber-300 bg-amber-50/50 text-xs space-y-2">
                  <div className="font-bold text-slate-900 uppercase">Conflito no Cabeçalho do Inventário</div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <label
                      className={`p-2.5 rounded border cursor-pointer flex items-start gap-2 ${
                        syncConflictModal.headerResolution === 'server' ? 'border-teal-600 bg-teal-50/60' : 'border-slate-200 bg-white'
                      }`}
                    >
                      <input
                        type="radio"
                        name="header_res"
                        checked={syncConflictModal.headerResolution === 'server'}
                        onChange={() => setSyncConflictModal((prev) => (prev ? { ...prev, headerResolution: 'server' } : prev))}
                      />
                      <div>
                        <div className="font-bold text-slate-800">Usar Cabeçalho do Servidor</div>
                        <div className="text-[11px] text-slate-600">
                          Obs: {syncConflictModal.headerConflict.serverHeader.observacao || '—'} · Zera Lote:{' '}
                          {syncConflictModal.headerConflict.serverHeader.zera_por_lote ? 'SIM' : 'NÃO'}
                        </div>
                      </div>
                    </label>
                    <label
                      className={`p-2.5 rounded border cursor-pointer flex items-start gap-2 ${
                        syncConflictModal.headerResolution === 'local' ? 'border-teal-600 bg-teal-50/60' : 'border-slate-200 bg-white'
                      }`}
                    >
                      <input
                        type="radio"
                        name="header_res"
                        checked={syncConflictModal.headerResolution === 'local'}
                        onChange={() => setSyncConflictModal((prev) => (prev ? { ...prev, headerResolution: 'local' } : prev))}
                      />
                      <div>
                        <div className="font-bold text-slate-800">Manter Meu Cabeçalho</div>
                        <div className="text-[11px] text-slate-600">
                          Obs: {syncConflictModal.headerConflict.localHeader.observacao || '—'} · Zera Lote:{' '}
                          {syncConflictModal.headerConflict.localHeader.zera_por_lote ? 'SIM' : 'NÃO'}
                        </div>
                      </div>
                    </label>
                  </div>
                </div>
              )}

              {syncConflictModal.items.length > 0 && (
                <div className="border border-slate-200 rounded-lg overflow-hidden">
                  <table className="w-full text-left text-xs">
                    <thead className="bg-slate-100 text-slate-700 text-[11px] uppercase border-b border-slate-200">
                      <tr>
                        <th className="py-2 px-3">Produto / Lote</th>
                        <th className="py-2 px-3 text-right">Original</th>
                        <th className="py-2 px-3 text-right">Sua Contagem (Local)</th>
                        <th className="py-2 px-3 text-right">Servidor (#{syncConflictModal.serverSeq})</th>
                        <th className="py-2 px-3 text-center">Decisão</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-200">
                      {syncConflictModal.items.map((c, idx) => {
                        const formatVal = (
                          exists: boolean,
                          contado: boolean | null,
                          qtd: number | undefined | null,
                          desconhecida?: boolean
                        ) => {
                          if (desconhecida) return 'Desconhecido (rascunho antigo)';
                          if (!exists) return 'Não existia / Removido';
                          if (contado === false) return 'Não contado';
                          if (contado === null) return `Não comprovada (${Number(qtd ?? 0)})`;
                          return String(Number(qtd ?? 0));
                        };

                        return (
                          <tr key={c.key} className="hover:bg-slate-50">
                            <td className="py-2.5 px-3">
                              <div className="font-bold text-slate-900">
                                {c.produto_codigo} — {c.produto_nome}
                              </div>
                              <div className="text-[11px] font-mono text-slate-500">
                                Lote: {c.numero_lote}
                                {c.data_validade ? ` · Val: ${c.data_validade}` : ''} · {c.unidade_medida}
                              </div>
                            </td>
                            <td className="py-2.5 px-3 text-right font-mono text-slate-500">
                              {formatVal(c.base.existeNoServidor, c.base.contado, c.base.quantidade_fisica, c.base.desconhecida)}
                            </td>
                            <td className="py-2.5 px-3 text-right font-mono font-bold text-teal-800">
                              {c.localDeleted
                                ? 'Remover item'
                                : formatVal(true, c.localItem?.contado ?? null, c.localItem?.quantidade_fisica)}
                            </td>
                            <td className="py-2.5 px-3 text-right font-mono font-bold text-indigo-800">
                              {c.serverItem
                                ? formatVal(true, c.serverCounted, c.serverItem.quantidade_fisica)
                                : 'Removido no servidor'}
                            </td>
                            <td className="py-2.5 px-3 text-center">
                              <div className="inline-flex rounded-md border border-slate-300 overflow-hidden text-[11px] font-semibold">
                                <button
                                  type="button"
                                  onClick={() =>
                                    setSyncConflictModal((prev) =>
                                      prev
                                        ? {
                                            ...prev,
                                            items: prev.items.map((item, i) =>
                                              i === idx ? { ...item, resolution: 'local' } : item
                                            ),
                                          }
                                        : prev
                                    )
                                  }
                                  className={`px-2.5 py-1 cursor-pointer ${
                                    c.resolution === 'local'
                                      ? 'bg-teal-700 text-white'
                                      : 'bg-white text-slate-700 hover:bg-slate-100'
                                  }`}
                                >
                                  Manter Minha
                                </button>
                                <button
                                  type="button"
                                  onClick={() =>
                                    setSyncConflictModal((prev) =>
                                      prev
                                        ? {
                                            ...prev,
                                            items: prev.items.map((item, i) =>
                                              i === idx ? { ...item, resolution: 'server' } : item
                                            ),
                                          }
                                        : prev
                                    )
                                  }
                                  className={`px-2.5 py-1 cursor-pointer border-l border-slate-300 ${
                                    c.resolution === 'server'
                                      ? 'bg-indigo-700 text-white'
                                      : 'bg-white text-slate-700 hover:bg-slate-100'
                                  }`}
                                >
                                  Usar Servidor
                                </button>
                              </div>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </div>

            <div className="px-6 py-4 bg-slate-50 border-t border-slate-200 flex items-center justify-between gap-3">
              <span className="text-[11px] text-slate-500">
                Seu backup local continua protegido até a confirmação final do servidor.
              </span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => {
                    setSyncConflictModal(null);
                    syncConflictsActiveRef.current = false;
                  }}
                  className="px-4 py-2 rounded text-xs border border-slate-300 text-slate-700 hover:bg-slate-100 font-semibold cursor-pointer"
                >
                  Cancelar (Manter Backup Local)
                </button>
                <button
                  type="button"
                  onClick={handleAplicarResolucaoConflitos}
                  className="px-5 py-2 rounded text-xs bg-emerald-700 hover:bg-emerald-800 text-white font-bold shadow cursor-pointer"
                >
                  Aplicar Escolhas e Sincronizar
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

import React, { useState, useMemo, useEffect, useCallback, useRef } from 'react';
import {
  PackagePlus,
  Plus,
  Search,
  RotateCcw,
  CheckCircle2,
  AlertTriangle,
  ArrowLeft,
  ChevronsLeft,
  ChevronLeft,
  ChevronRight,
  ChevronsRight,
  ChevronDown,
  ChevronUp,
  Save,
  Building2,
  Calendar,
  DollarSign,
  Printer,
  Download,
  Truck,
  Package,
  Tag,
  Lock,
  Unlock,
  Eye,
  Trash2,
  History,
  X,
  FileText,
  AlertCircle,
  HelpCircle,
} from 'lucide-react';
import type {
  Produto,
  Fornecedor,
  Usuario,
  Movimentacao,
  EmpresaUnidade,
  CentroCusto,
  NotaFiscal,
  NotaFiscalItem,
  HistoricoNotaFiscal,
  DiagnosticoInconsistenciaNota,
} from '../types/index.ts';
import {
  generateComprovanteNotaFiscalPDF,
  generateRelatorioMovimentacoesTelaPDF,
  type PdfGeneratedDocument,
} from '../utils/pdfGenerator.ts';
import { PdfPrintModal } from './PdfPrintModal.tsx';
import { HelpFloatingModal } from './HelpFloatingModal.tsx';
import { CentroCustoAlertBanner } from './CentroCustoAlertBanner.tsx';
import { SearchableSelect, type SearchableOption } from './SearchableSelect.tsx';
import { useToast } from '../context/ToastContext.tsx';
import { getAuthHeaders } from '../utils/apiUtils.ts';
import { useFormDraft } from '../hooks/useFormDraft.ts';
import {
  FormDraftResumeBanner,
  FormDraftStatusIndicator,
  FormDraftSaveButton,
} from './FormDraftBanner.tsx';
import { round4, parseDecimal, formatCurrency4 } from '../utils/numberUtils.ts';

interface EntradasViewProps {
  produtos: Produto[];
  fornecedores?: Fornecedor[];
  centrosCusto?: CentroCusto[];
  movimentacoes: Movimentacao[];
  currentUser: Usuario | null;
  activeUnidade?: EmpresaUnidade | null;
  onRefresh: () => void;
  isCreateModalOpen?: boolean;
  setIsCreateModalOpen?: (open: boolean) => void;
  onVoltar?: () => void;
  onNavigate?: (tab: string) => void;
}

// Formata data e hora para o padrão de Brasília (dd/mm/aaaa HH:mm:ss, sem fuso)
function formatBrasiliaDateTime(dateStr?: string | null): string {
  if (!dateStr) return '—';
  try {
    const d = new Date(dateStr);
    if (isNaN(d.getTime())) return String(dateStr);
    const day = String(d.getDate()).padStart(2, '0');
    const month = String(d.getMonth() + 1).padStart(2, '0');
    const year = d.getFullYear();
    const hours = String(d.getHours()).padStart(2, '0');
    const minutes = String(d.getMinutes()).padStart(2, '0');
    const seconds = String(d.getSeconds()).padStart(2, '0');
    return `${day}/${month}/${year} ${hours}:${minutes}:${seconds}`;
  } catch {
    return String(dateStr);
  }
}

function formatDataValidade(dateStr?: string | null): string {
  if (!dateStr) return '—';
  try {
    const clean = dateStr.slice(0, 10);
    const parts = clean.split('-');
    if (parts.length === 3) {
      return `${parts[2]}/${parts[1]}/${parts[0]}`;
    }
    return clean;
  } catch {
    return String(dateStr);
  }
}

function normalizeText(text: string): string {
  return (text || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();
}

export const EntradasView: React.FC<EntradasViewProps> = ({
  produtos,
  fornecedores = [],
  centrosCusto = [],
  movimentacoes,
  currentUser,
  activeUnidade,
  onRefresh,
  isCreateModalOpen = false,
  setIsCreateModalOpen,
  onVoltar,
  onNavigate,
}) => {
  const { toast } = useToast();
  const canManage = currentUser && (currentUser.perfil === 'admin' || currentUser.perfil === 'almoxarife');

  // Estado da listagem de Notas Fiscais agrupadas (A.1)
  const [notasList, setNotasList] = useState<NotaFiscal[]>([]);
  const [isLoadingNotas, setIsLoadingNotas] = useState(false);

  // Filtros de busca da tela
  const [filtroDoc, setFiltroDoc] = useState('');
  const [filtroProdutoTexto, setFiltroProdutoTexto] = useState('');
  const [filtroProdutoId, setFiltroProdutoId] = useState<number | null>(null);
  const [isProdutoDropdownOpen, setIsProdutoDropdownOpen] = useState(false);
  const produtoInputRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const handleOutsideClick = (e: PointerEvent) => {
      if (produtoInputRef.current && !produtoInputRef.current.contains(e.target as Node)) {
        setIsProdutoDropdownOpen(false);
      }
    };
    document.addEventListener('pointerdown', handleOutsideClick);
    return () => document.removeEventListener('pointerdown', handleOutsideClick);
  }, []);

  const filteredProdutosForSuggestions = useMemo(() => {
    const activeProds = produtos.filter((p) => p.ativo === 1);
    if (!filtroProdutoTexto.trim() || filtroProdutoId !== null) {
      return activeProds.slice(0, 30);
    }
    const termNorm = normalizeText(filtroProdutoTexto);
    const tokens = termNorm.split(/\s+/).filter(Boolean);
    return activeProds.filter((p) => {
      const target = normalizeText(`${p.codigo} ${p.nome} ${p.descricao || ''}`);
      return tokens.every((token) => target.includes(token));
    });
  }, [produtos, filtroProdutoTexto, filtroProdutoId]);

  const [filtroSituacao, setFiltroSituacao] = useState<'todas' | 'RASCUNHO' | 'ABERTA' | 'FECHADA'>('todas');
  const [isFilterOpen, setIsFilterOpen] = useState(false);

  const activeFiltersCount = useMemo(() => {
    let count = 0;
    if (filtroDoc.trim()) count++;
    if (filtroProdutoTexto.trim() || filtroProdutoId !== null) count++;
    if (filtroSituacao !== 'todas') count++;
    return count;
  }, [filtroDoc, filtroProdutoTexto, filtroProdutoId, filtroSituacao]);

  const handleLimparFiltros = () => {
    setFiltroDoc('');
    setFiltroProdutoTexto('');
    setFiltroProdutoId(null);
    setIsProdutoDropdownOpen(false);
    setFiltroSituacao('todas');
    setCurrentPage(1);
  };

  // Paginação da listagem
  const [currentPage, setCurrentPage] = useState(1);
  const pageSize = 10;

  // Estado do Modal de Detalhe / Edição de Nota (A.2, A.3, A.4)
  const [selectedNotaId, setSelectedNotaId] = useState<number | null>(null);
  const [detalheNota, setDetalheNota] = useState<NotaFiscal | null>(null);
  const [detalheItens, setDetalheItens] = useState<NotaFiscalItem[]>([]);
  const [detalheItensOriginais, setDetalheItensOriginais] = useState<NotaFiscalItem[]>([]);
  const [detalheHistorico, setDetalheHistorico] = useState<HistoricoNotaFiscal[]>([]);
  const [detalheDiagnostico, setDetalheDiagnostico] = useState<DiagnosticoInconsistenciaNota | null>(null);
  const [isLoadingDetalhe, setIsLoadingDetalhe] = useState(false);
  const [isEditingNota, setIsEditingNota] = useState(false);
  const [isConfirmingImpacto, setIsConfirmingImpacto] = useState(false);
  const [isConfirmingFechar, setIsConfirmingFechar] = useState(false);
  const [isConfirmingReabrir, setIsConfirmingReabrir] = useState(false);
  const [motivoReabertura, setMotivoReabertura] = useState('');
  const [impactoSummary, setImpactoSummary] = useState<string[]>([]);
  const [validationError, setValidationError] = useState<string | null>(null);

  // Estado do Formulário de Criação de Nova Nota Fiscal
  const [isNewNotaOpen, setIsNewNotaOpen] = useState(isCreateModalOpen);
  const [newNotaDoc, setNewNotaDoc] = useState('');
  const [newNotaFornecedorId, setNewNotaFornecedorId] = useState<number>(0);
  const [newNotaCentroCustoId, setNewNotaCentroCustoId] = useState<number>(0);
  const [newNotaObservacao, setNewNotaObservacao] = useState('');
  interface EntradasNotaDraftItem {
    tempId: string;
    produto_id: number;
    produto_codigo?: string;
    produto_nome?: string;
    unidade_medida?: string;
    numero_lote: string;
    data_validade: string;
    quantidade: number;
    valor_total: number;
    valor_unitario: number;
    marca: string;
    nomenclatura_fornecedor: string;
  }

  const [newNotaItens, setNewNotaItens] = useState<EntradasNotaDraftItem[]>([]);
  const [expandedItemIds, setExpandedItemIds] = useState<Record<string, boolean>>({});

  const toggleExpandItem = (tempId: string) => {
    setExpandedItemIds((prev) => ({
      ...prev,
      [tempId]: !prev[tempId],
    }));
  };

  // Rascunho automático e manual vinculado ao usuário, área e módulo
  interface EntradasNotaDraftData {
    newNotaDoc: string;
    newNotaFornecedorId: number;
    newNotaCentroCustoId: number;
    newNotaObservacao: string;
    newNotaItens: EntradasNotaDraftItem[];
    expandedItemIds: Record<string, boolean>;
  }

  const isItemPreenchido = useCallback((it: any) => {
    if (!it) return false;
    return (
      Number(it.produto_id) > 0 ||
      (typeof it.numero_lote === 'string' && it.numero_lote.trim().length > 0) ||
      (typeof it.data_validade === 'string' && it.data_validade.trim().length > 0) ||
      parseDecimal(it.quantidade, 0) > 0 ||
      parseDecimal(it.valor_total, 0) > 0 ||
      parseDecimal(it.valor_unitario, 0) > 0 ||
      (typeof it.marca === 'string' && it.marca.trim().length > 0) ||
      (typeof it.nomenclatura_fornecedor === 'string' && it.nomenclatura_fornecedor.trim().length > 0)
    );
  }, []);

  const restaurarDadosRascunho = useCallback(
    (data: EntradasNotaDraftData) => {
      if (!data) return;
      setNewNotaDoc(typeof data.newNotaDoc === 'string' ? data.newNotaDoc : '');
      setNewNotaFornecedorId(Number(data.newNotaFornecedorId) || 0);
      setNewNotaCentroCustoId(Number(data.newNotaCentroCustoId) || 0);
      setNewNotaObservacao(typeof data.newNotaObservacao === 'string' ? data.newNotaObservacao : '');

      if (Array.isArray(data.newNotaItens) && data.newNotaItens.length > 0) {
        const preenchidos = data.newNotaItens.filter(isItemPreenchido);
        const baseItens = preenchidos.length > 0 ? preenchidos : [data.newNotaItens[0]];
        const itensNormalizados: EntradasNotaDraftItem[] = baseItens.map((it, idx) => {
          const qtd = parseDecimal(it.quantidade, 0);
          const valTot = parseDecimal(it.valor_total, 0);
          const valUnit = parseDecimal(it.valor_unitario, 0);
          const computedTotal = valTot > 0 ? valTot : qtd > 0 && valUnit > 0 ? round4(qtd * valUnit) : 0;
          const computedUnit = valUnit > 0 ? valUnit : qtd > 0 && computedTotal > 0 ? round4(computedTotal / qtd) : 0;

          return {
            tempId: String(it.tempId || `${Date.now()}_${idx}`),
            produto_id: Number(it.produto_id) || 0,
            produto_codigo: typeof it.produto_codigo === 'string' ? it.produto_codigo : undefined,
            produto_nome: typeof it.produto_nome === 'string' ? it.produto_nome : undefined,
            unidade_medida: typeof it.unidade_medida === 'string' ? it.unidade_medida : undefined,
            numero_lote: typeof it.numero_lote === 'string' ? it.numero_lote : '',
            data_validade: typeof it.data_validade === 'string' ? it.data_validade : '',
            quantidade: qtd > 0 ? qtd : ('' as any),
            valor_total: computedTotal > 0 ? computedTotal : ('' as any),
            valor_unitario: computedUnit,
            marca: typeof it.marca === 'string' ? it.marca : '',
            nomenclatura_fornecedor: typeof it.nomenclatura_fornecedor === 'string' ? it.nomenclatura_fornecedor : '',
          };
        });

        setNewNotaItens(itensNormalizados);

        const savedExpanded = data.expandedItemIds || {};
        const matchingTempId = itensNormalizados.find((it) => savedExpanded[it.tempId])?.tempId;
        if (matchingTempId) {
          setExpandedItemIds({ [matchingTempId]: true });
        } else {
          const lastId = itensNormalizados[itensNormalizados.length - 1]?.tempId;
          setExpandedItemIds(lastId ? { [lastId]: true } : {});
        }
      }
    },
    [isItemPreenchido]
  );

  const draft = useFormDraft<EntradasNotaDraftData>({
    modulo: 'entradas_nota',
    isOpen: isNewNotaOpen,
    onRestore: restaurarDadosRascunho,
  });

  // Recarrega rascunho se a área ativa mudar
  useEffect(() => {
    draft.loadDraft();
  }, [currentUser?.area_sigla, draft.loadDraft]);

  const hasSavedDraft = useMemo(() => {
    const d = draft.draftData;
    if (!d) return false;
    return (
      (typeof d.newNotaDoc === 'string' && d.newNotaDoc.trim().length > 0) ||
      (typeof d.newNotaFornecedorId === 'number' && d.newNotaFornecedorId > 0) ||
      (typeof d.newNotaCentroCustoId === 'number' && d.newNotaCentroCustoId > 0) ||
      (typeof d.newNotaObservacao === 'string' && d.newNotaObservacao.trim().length > 0) ||
      (Array.isArray(d.newNotaItens) && d.newNotaItens.some(isItemPreenchido))
    );
  }, [draft.draftData, isItemPreenchido]);

  // Se o formulário abriu em branco enquanto o rascunho ainda carregava do servidor, hidrata automaticamente
  useEffect(() => {
    if (!isNewNotaOpen || !hasSavedDraft || !draft.draftData) return;
    const isFormCurrentlyBlank =
      !newNotaDoc.trim() &&
      newNotaFornecedorId === 0 &&
      newNotaCentroCustoId === 0 &&
      !newNotaObservacao.trim() &&
      !newNotaItens.some(isItemPreenchido);

    if (isFormCurrentlyBlank) {
      restaurarDadosRascunho(draft.draftData);
      draft.applyDraft(true, draft.draftData);
    }
  }, [
    isNewNotaOpen,
    hasSavedDraft,
    draft.draftData,
    newNotaDoc,
    newNotaFornecedorId,
    newNotaCentroCustoId,
    newNotaObservacao,
    newNotaItens,
    isItemPreenchido,
    restaurarDadosRascunho,
    draft.applyDraft,
  ]);

  // Salva rascunho de nota fiscal automaticamente com debounce
  useEffect(() => {
    if (!isNewNotaOpen) return;
    const preenchidosAtuais = newNotaItens.filter(isItemPreenchido);
    const hasAnyContent =
      newNotaDoc.trim().length > 0 ||
      newNotaFornecedorId > 0 ||
      newNotaCentroCustoId > 0 ||
      newNotaObservacao.trim().length > 0 ||
      preenchidosAtuais.length > 0;

    if (hasAnyContent) {
      // Proteção: se os itens atuais estão vazios mas o rascunho carregado já tinha itens preenchidos,
      // preserva os itens preenchidos do rascunho para nunca perdê-los por auto-save parcial
      const preenchidosSalvos = Array.isArray(draft.draftData?.newNotaItens)
        ? draft.draftData!.newNotaItens.filter(isItemPreenchido)
        : [];
      const itensParaRascunho =
        preenchidosAtuais.length > 0
          ? preenchidosAtuais
          : preenchidosSalvos.length > 0
          ? preenchidosSalvos
          : newNotaItens;

      draft.scheduleAutoSave({
        newNotaDoc,
        newNotaFornecedorId,
        newNotaCentroCustoId,
        newNotaObservacao,
        newNotaItens: itensParaRascunho,
        expandedItemIds,
      });
    }
  }, [
    isNewNotaOpen,
    newNotaDoc,
    newNotaFornecedorId,
    newNotaCentroCustoId,
    newNotaObservacao,
    newNotaItens,
    expandedItemIds,
    isItemPreenchido,
    draft.draftData,
    draft.scheduleAutoSave,
  ]);

  const handleSalvarRascunhoManual = async () => {
    const preenchidos = newNotaItens.filter(isItemPreenchido);
    const itensParaSalvar = preenchidos.length > 0 ? preenchidos : newNotaItens;
    const lastId = itensParaSalvar[itensParaSalvar.length - 1]?.tempId;
    const expandedParaSalvar =
      itensParaSalvar.some((it) => expandedItemIds[it.tempId])
        ? expandedItemIds
        : lastId
        ? { [lastId]: true }
        : expandedItemIds;

    const ok = await draft.saveDraft(
      {
        newNotaDoc,
        newNotaFornecedorId,
        newNotaCentroCustoId,
        newNotaObservacao,
        newNotaItens: itensParaSalvar,
        expandedItemIds: expandedParaSalvar,
      },
      true
    );
    if (ok) {
      setIsNewNotaOpen(false);
      if (setIsCreateModalOpen) setIsCreateModalOpen(false);
    }
  };

  const handleContinuarRascunho = async () => {
    const latestServerData = await draft.loadDraft();
    const data = latestServerData || draft.draftData;
    if (data) {
      restaurarDadosRascunho(data);
      draft.applyDraft(true, data);
    }
    setIsNewNotaOpen(true);
  };

  // Preview de PDF
  const [pdfPreviewDoc, setPdfPreviewDoc] = useState<PdfGeneratedDocument | null>(null);
  const [isGeneratingPdf, setIsGeneratingPdf] = useState(false);
  const [isProcessingAction, setIsProcessingAction] = useState(false);

  // Sincroniza abertura do modal externo se passado via prop (ex: botão "+ Criar" da TopBar)
  useEffect(() => {
    if (isCreateModalOpen) {
      handleAbrirNovaNota(false);
      if (setIsCreateModalOpen) setIsCreateModalOpen(false);
    }
  }, [isCreateModalOpen]);

  // Carrega lista de Notas Fiscais da API
  const carregarNotas = useCallback(async () => {
    if (!canManage) return;
    setIsLoadingNotas(true);
    try {
      const params = new URLSearchParams();
      if (filtroDoc.trim()) params.append('busca', filtroDoc.trim());
      if (filtroProdutoId !== null) {
        params.append('produto_id', String(filtroProdutoId));
      } else if (filtroProdutoTexto.trim()) {
        params.append('produto_busca', filtroProdutoTexto.trim());
      }
      if (filtroSituacao !== 'todas' && filtroSituacao !== 'RASCUNHO') {
        params.append('situacao', filtroSituacao);
      }

      const res = await fetch(`/api/notas-fiscais?${params.toString()}`, {
        headers: getAuthHeaders(),
      });
      if (res.ok) {
        const data = await res.json();
        setNotasList(Array.isArray(data) ? data : []);
      }
    } catch (err) {
      console.error('Erro ao carregar notas fiscais:', err);
    } finally {
      setIsLoadingNotas(false);
    }
  }, [canManage, filtroDoc, filtroProdutoId, filtroProdutoTexto, filtroSituacao]);

  useEffect(() => {
    carregarNotas();
  }, [carregarNotas]);

  // Carrega os detalhes completos de uma nota específica (A.2)
  const carregarDetalheNota = async (notaId: number, autoPromptReopen = false) => {
    setIsLoadingDetalhe(true);
    setValidationError(null);
    try {
      const res = await fetch(`/api/notas-fiscais/${notaId}`, {
        headers: getAuthHeaders(),
      });
      if (!res.ok) {
        const errData = await res.json();
        throw new Error(errData.error || 'Erro ao carregar detalhes da nota fiscal.');
      }
      const data = await res.json();
      setDetalheNota(data.nota);
      const loadedItens = data.itens || [];
      setDetalheItens(loadedItens);
      setDetalheItensOriginais(loadedItens.map((it: NotaFiscalItem) => ({ ...it })));
      setDetalheHistorico(data.historico || []);
      setDetalheDiagnostico(data.diagnostico_inconsistencias || null);
      setSelectedNotaId(notaId);
      setIsEditingNota(data.nota?.situacao === 'ABERTA' && !autoPromptReopen);
      setIsConfirmingImpacto(false);
      setIsConfirmingFechar(false);
      setIsConfirmingReabrir(autoPromptReopen && data.nota?.situacao === 'FECHADA');
      setMotivoReabertura('');
    } catch (err: any) {
      toast.error('Erro ao Abrir Nota', err.message);
    } finally {
      setIsLoadingDetalhe(false);
    }
  };

  // Prepara opções para o SearchableSelect
  const fornecedoresOptions: SearchableOption[] = useMemo(() => {
    return fornecedores
      .filter((f) => f.ativo === 1)
      .map((f) => ({
        value: f.id,
        label: `${f.codigo} - ${f.nome_fantasia || f.razao_social}`,
        secondaryLabel: f.cnpj ? `CNPJ: ${f.cnpj}` : undefined,
        keywords: `${f.razao_social} ${f.nome_fantasia || ''} ${f.cnpj || ''}`,
      }));
  }, [fornecedores]);

  const centrosCustoOptions: SearchableOption[] = useMemo(() => {
    return centrosCusto
      .filter((c) => c.ativo !== 0)
      .map((c) => ({
        value: c.id,
        label: `${c.codigo} - ${c.nome}`,
        secondaryLabel: c.departamento ? `(${c.departamento})` : undefined,
      }));
  }, [centrosCusto]);

  const produtosOptions: SearchableOption[] = useMemo(() => {
    return produtos
      .filter((p) => p.ativo === 1)
      .map((p) => ({
        value: p.id,
        label: `${p.codigo} - ${p.nome}`,
        secondaryLabel: `${p.unidade_medida} • Saldo: ${p.quantidade_atual}`,
        badge: p.tipo === 'consumivel' ? 'Consumível' : 'Patrimônio',
        badgeVariant: p.tipo === 'consumivel' ? 'info' : 'regular',
        keywords: `${p.codigo} ${p.nome} ${p.descricao || ''}`,
      }));
  }, [produtos]);

  const situacaoOptions: SearchableOption[] = [
    { value: 'todas', label: 'Todas as Situações' },
    { value: 'RASCUNHO', label: 'RASCUNHO (Salvo / Em Preenchimento)', badge: 'Rascunho', badgeVariant: 'info' },
    { value: 'ABERTA', label: 'ABERTA (Em Conferência / Editável)', badge: 'Aberta', badgeVariant: 'warning' },
    { value: 'FECHADA', label: 'FECHADA (Concluída / Bloqueada)', badge: 'Fechada', badgeVariant: 'regular' },
  ];

  // Paginação de notas
  const totalPages = Math.ceil(notasList.length / pageSize) || 1;
  const paginatedNotas = useMemo(() => {
    const start = (currentPage - 1) * pageSize;
    return notasList.slice(start, start + pageSize);
  }, [notasList, currentPage, pageSize]);

  // Abertura do formulário de criação de nova nota fiscal (ou retomada do rascunho ativo)
  const handleAbrirNovaNota = (forceBlank: boolean = false) => {
    if (!forceBlank && hasSavedDraft && draft.draftData) {
      restaurarDadosRascunho(draft.draftData);
      draft.applyDraft(true, draft.draftData);
      setIsNewNotaOpen(true);
      return;
    }

    setNewNotaDoc('');
    setNewNotaFornecedorId(0);
    setNewNotaCentroCustoId(0);
    setNewNotaObservacao('');

    const initialTempId = String(Date.now());
    // Inicializa com 1 item totalmente em branco
    setNewNotaItens([
      {
        tempId: initialTempId,
        produto_id: 0,
        numero_lote: '',
        data_validade: '',
        quantidade: '' as any,
        valor_total: '' as any,
        valor_unitario: 0,
        marca: '',
        nomenclatura_fornecedor: '',
      },
    ]);
    setExpandedItemIds({ [initialTempId]: true });

    setIsNewNotaOpen(true);
  };

  const handleAddNewItemToNewNota = () => {
    const newTempId = String(Date.now() + Math.random());

    setNewNotaItens((prev) => [
      ...prev,
      {
        tempId: newTempId,
        produto_id: 0,
        numero_lote: '',
        data_validade: '',
        quantidade: '' as any,
        valor_total: '' as any,
        valor_unitario: 0,
        marca: '',
        nomenclatura_fornecedor: '',
      },
    ]);

    // Minimiza os itens anteriores e abre o novo item adicionado
    setExpandedItemIds({ [newTempId]: true });
  };

  const handleRemoveItemFromNewNota = (tempId: string) => {
    if (newNotaItens.length <= 1) {
      toast.warning('Aviso', 'A nota fiscal deve conter ao menos 1 item.');
      return;
    }
    setNewNotaItens((prev) => prev.filter((it) => it.tempId !== tempId));
  };

  const handleSalvarNovaNota = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newNotaDoc.trim()) {
      toast.error('Campo Obrigatório', 'Informe o número do documento / NF.');
      return;
    }
    if (!newNotaFornecedorId) {
      toast.error('Campo Obrigatório', 'Selecione o Fornecedor da Nota Fiscal.');
      return;
    }
    if (!newNotaCentroCustoId) {
      toast.error('Campo Obrigatório', 'Selecione o Centro de Custo (Local de Estocagem).');
      return;
    }

    // Se houver itens preenchidos e algum item extra totalmente em branco (adicionado pelo botão "+ Incluir..."), ignora o item em branco
    const itensPreenchidos = newNotaItens.filter(isItemPreenchido);
    const itensParaValidar = itensPreenchidos.length > 0 ? itensPreenchidos : newNotaItens;

    if (itensParaValidar.length === 0) {
      toast.error('Itens Obrigatórios', 'Adicione ao menos um item à Nota Fiscal.');
      return;
    }

    // Valida cada item
    for (const [idx, it] of itensParaValidar.entries()) {
      if (!it.produto_id) {
        toast.error('Item Inválido', `Selecione o produto no Item #${idx + 1}.`);
        return;
      }
      if (!it.quantidade || Number(it.quantidade) <= 0) {
        toast.error('Item Inválido', `Informe uma quantidade válida para o Item #${idx + 1}.`);
        return;
      }
      if (!it.valor_total || Number(it.valor_total) <= 0) {
        toast.error('Item Inválido', `Informe o custo total da NF para o Item #${idx + 1}.`);
        return;
      }
    }

    setIsProcessingAction(true);
    try {
      const res = await fetch('/api/entradas', {
        method: 'POST',
        headers: getAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          documento_referencia: newNotaDoc.trim().toUpperCase(),
          fornecedor_id: newNotaFornecedorId,
          centro_custo_id: newNotaCentroCustoId || null,
          observacao: newNotaObservacao.trim() || null,
          itens: itensParaValidar.map((it) => {
            const qtd = Number(it.quantidade) || 1;
            const valTotal = Number(it.valor_total) || 0;
            const valUnit = valTotal > 0 ? valTotal / qtd : (Number(it.valor_unitario) || 0);
            return {
              produto_id: it.produto_id,
              quantidade: qtd,
              numero_lote: it.numero_lote.trim() ? it.numero_lote.trim().toUpperCase() : 'SEM LOTE',
              data_validade: it.data_validade.trim() ? it.data_validade.trim() : null,
              valor_total: valTotal,
              valor_unitario: valUnit,
              marca: it.marca ? it.marca.trim() : null,
              nomenclatura_fornecedor: it.nomenclatura_fornecedor ? it.nomenclatura_fornecedor.trim() : null,
            };
          }),
        }),
      });

      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || 'Erro ao registrar Nota Fiscal.');
      }

      toast.success(
        'Nota Fiscal Registrada (ABERTA)',
        `Documento ${newNotaDoc.trim().toUpperCase()} registrado com ${itensParaValidar.length} item(ns).`
      );

      await draft.clearDraftOnSubmit();

      setIsNewNotaOpen(false);
      if (setIsCreateModalOpen) setIsCreateModalOpen(false);
      onRefresh();
      carregarNotas();
    } catch (err: any) {
      toast.error('Falha ao Registrar Nota', err.message);
    } finally {
      setIsProcessingAction(false);
    }
  };

  // Manipulação de Edição na Nota Aberta (A.3)
  const handleAddNewItemToDetalhe = () => {
    const defaultProdId = produtos[0]?.id || 0;
    const defaultProd = produtos.find((p) => p.id === defaultProdId);
    setDetalheItens((prev) => [
      ...prev,
      {
        produto_id: defaultProdId,
        produto_codigo: defaultProd?.codigo || 'MAT-NOVO',
        produto_nome: defaultProd?.nome || 'Novo Material',
        unidade_medida: defaultProd?.unidade_medida || 'UN',
        numero_lote: `LT-${Math.floor(1000 + Math.random() * 9000)}`,
        data_validade: '2027-12-31',
        quantidade: 10,
        valor_unitario: 0,
        marca: '',
        nomenclatura_fornecedor: '',
        saldo_atual_lote: 0,
        saldo_atual_produto: 0,
        consumido_lote: 0,
        consumo_historico_lote: 0,
        consumo_anterior_lote: 0,
        consumo_posterior_lote: 0,
        consumo_concorrente_lote: 0,
        quantidade_minima_permitida: 0,
        pode_remover_item: true,
        rastreabilidade_completa_nf: true,
        motivo_limitacao_rastreabilidade: null,
      },
    ]);
  };

  const handleRemoveItemFromDetalhe = (index: number) => {
    const targetItem = detalheItens[index];
    if (detalheItens.length <= 1) {
      toast.warning('Aviso', 'A nota fiscal deve possuir ao menos um item.');
      return;
    }

    const minPermitida = round4(Number(targetItem.quantidade_minima_permitida ?? targetItem.consumido_lote ?? 0));
    const podeRemover =
      targetItem.pode_remover_item !== undefined ? targetItem.pode_remover_item : minPermitida <= 0.0001;

    // Mesma regra do backend: bloqueia remoção se houver consumo atribuível ou risco de estoque negativo
    if (!podeRemover) {
      const consumido = round4(Number(targetItem.consumido_lote || 0));
      const msg =
        consumido > 0.0001
          ? `Correção bloqueada: O lote "${targetItem.numero_lote || '—'}" do produto "${targetItem.produto_codigo} - ${targetItem.produto_nome}" já teve ${consumido} unidades efetivamente consumidas/dispensadas neste recebimento. Este item não pode ser removido da nota fiscal.`
          : `Correção bloqueada: O item "${targetItem.produto_codigo} - ${targetItem.produto_nome}" (lote "${targetItem.numero_lote || '—'}") não pode ser removido pois o saldo disponível (${targetItem.saldo_atual_lote ?? 0} un.) é inferior à quantidade da nota, o que geraria estoque negativo.`;
      setValidationError(msg);
      toast.error('Bloqueio por Consumo / Saldo', msg);
      return;
    }

    setDetalheItens((prev) => prev.filter((_, i) => i !== index));
    setValidationError(null);
  };

  // Prepara resumo do impacto no saldo antes de confirmar a correção (A.3)
  const handlePrepararImpacto = () => {
    if (!detalheNota) return;
    setValidationError(null);

    const originaisMap = new Map<number, NotaFiscalItem>();
    for (const orig of detalheItensOriginais) {
      if (orig.movimentacao_id) {
        originaisMap.set(Number(orig.movimentacao_id), orig);
      }
    }

    // Validação de IDs duplicados, saldo negativo, consumo atribuível, troca de lote e múltiplas linhas no mesmo lote
    const seenMovIds = new Set<number>();
    for (const it of detalheItens) {
      if (it.movimentacao_id) {
        const mId = Number(it.movimentacao_id);
        if (seenMovIds.has(mId)) {
          setValidationError(`Identificador de movimentação duplicado (#${mId}) nos itens da nota fiscal.`);
          return;
        }
        seenMovIds.add(mId);
      }
      if (!it.produto_id || Number(it.quantidade) <= 0) {
        setValidationError('Todos os itens devem ter produto válido e quantidade maior que zero.');
        return;
      }

      if (it.movimentacao_id) {
        const orig = originaisMap.get(Number(it.movimentacao_id));
        const minPermitida = round4(Number(it.quantidade_minima_permitida ?? it.consumido_lote ?? 0));
        const podeAlterarLote = it.pode_remover_item !== undefined ? it.pode_remover_item : minPermitida <= 0.0001;

        if (orig) {
          const origLoteNorm = orig.numero_lote ? String(orig.numero_lote).trim().toUpperCase() : null;
          const novoLoteNorm = it.numero_lote ? String(it.numero_lote).trim().toUpperCase() : origLoteNorm;
          if (novoLoteNorm !== origLoteNorm && !podeAlterarLote) {
            const msg = `Correção bloqueada: Não é possível alterar o lote "${orig.numero_lote || '—'}" do produto "${it.produto_codigo} - ${it.produto_nome}" porque há consumo vinculado ou saldo insuficiente no lote original (mínimo exigido: ${minPermitida} un.).`;
            setValidationError(msg);
            toast.error('Bloqueio de Alteração de Lote', msg);
            return;
          }
        }

        if (Number(it.quantidade) < minPermitida - 0.0001) {
          const consumido = round4(Number(it.consumido_lote || 0));
          const msg =
            consumido > 0.0001 && minPermitida <= consumido + 0.0001
              ? `Correção bloqueada: O lote "${it.numero_lote || '—'}" do produto "${it.produto_codigo} - ${it.produto_nome}" já teve ${consumido} unidades consumidas/dispensadas neste recebimento. A nova quantidade não pode ser menor que ${minPermitida}.`
              : `Correção bloqueada: A quantidade do produto "${it.produto_codigo} - ${it.produto_nome}" (lote "${it.numero_lote || '—'}") não pode ser menor que ${minPermitida}, considerando o saldo disponível e o histórico do lote.`;
          setValidationError(msg);
          toast.error('Bloqueio de Saldo Negativo', msg);
          return;
        }
      }
    }

    // Simulação cumulativa por lote e produto (mesma regra do backend para múltiplos itens no mesmo lote)
    const simLoteSaldo = new Map<number, number>();
    const simProdSaldo = new Map<number, number>();
    for (const orig of detalheItensOriginais) {
      if (!orig.movimentacao_id) continue;
      if (orig.lote_id && !simLoteSaldo.has(Number(orig.lote_id))) {
        simLoteSaldo.set(Number(orig.lote_id), round4(Number(orig.saldo_atual_lote ?? 0)));
      }
      if (!simProdSaldo.has(Number(orig.produto_id))) {
        const prodCatalog = produtos.find((p) => Number(p.id) === Number(orig.produto_id));
        simProdSaldo.set(
          Number(orig.produto_id),
          round4(Number(orig.saldo_atual_produto ?? prodCatalog?.quantidade_atual ?? 0))
        );
      }
    }

    for (const orig of detalheItensOriginais) {
      if (!orig.movimentacao_id) continue;
      const atual = detalheItens.find(
        (n) => n.movimentacao_id && Number(n.movimentacao_id) === Number(orig.movimentacao_id)
      );
      const qtdOrig = round4(Number(orig.quantidade || 0));

      if (!atual) {
        if (orig.lote_id) {
          const nextLote = round4((simLoteSaldo.get(Number(orig.lote_id)) ?? 0) - qtdOrig);
          if (nextLote < -0.0001) {
            const msg = `Correção bloqueada: A remoção combinada dos itens do lote "${orig.numero_lote || '—'}" (${orig.produto_codigo} - ${orig.produto_nome}) deixaria o saldo do lote negativo.`;
            setValidationError(msg);
            toast.error('Bloqueio de Saldo Negativo', msg);
            return;
          }
          simLoteSaldo.set(Number(orig.lote_id), Math.max(0, nextLote));
        }
        const nextProd = round4((simProdSaldo.get(Number(orig.produto_id)) ?? 0) - qtdOrig);
        if (nextProd < -0.0001) {
          const msg = `Correção bloqueada: A remoção combinada do produto "${orig.produto_codigo} - ${orig.produto_nome}" deixaria o saldo geral negativo.`;
          setValidationError(msg);
          toast.error('Bloqueio de Saldo Negativo', msg);
          return;
        }
        simProdSaldo.set(Number(orig.produto_id), Math.max(0, nextProd));
      } else {
        const novaQtd = round4(Number(atual.quantidade || 0));
        const origLoteNorm = orig.numero_lote ? String(orig.numero_lote).trim().toUpperCase() : null;
        const novoLoteNorm = atual.numero_lote ? String(atual.numero_lote).trim().toUpperCase() : origLoteNorm;
        const deltaQtd = novoLoteNorm === origLoteNorm ? round4(novaQtd - qtdOrig) : -qtdOrig;

        if (orig.lote_id) {
          const nextLote = round4((simLoteSaldo.get(Number(orig.lote_id)) ?? 0) + deltaQtd);
          if (nextLote < -0.0001) {
            const msg = `Correção bloqueada: A alteração combinada do lote "${orig.numero_lote || '—'}" (${orig.produto_codigo} - ${orig.produto_nome}) deixaria o saldo do lote negativo.`;
            setValidationError(msg);
            toast.error('Bloqueio de Saldo Negativo', msg);
            return;
          }
          simLoteSaldo.set(Number(orig.lote_id), Math.max(0, nextLote));
        }
        const deltaProd = round4(novaQtd - qtdOrig);
        const nextProd = round4((simProdSaldo.get(Number(orig.produto_id)) ?? 0) + deltaProd);
        if (nextProd < -0.0001) {
          const msg = `Correção bloqueada: A alteração combinada do produto "${orig.produto_codigo} - ${orig.produto_nome}" deixaria o saldo geral negativo.`;
          setValidationError(msg);
          toast.error('Bloqueio de Saldo Negativo', msg);
          return;
        }
        simProdSaldo.set(Number(orig.produto_id), Math.max(0, nextProd));
      }
    }

    // Monta resumo do impacto
    const summary: string[] = [];
    for (const it of detalheItens) {
      const prod = produtos.find((p) => p.id === it.produto_id);
      const prodLabel = `${it.produto_codigo || prod?.codigo} - ${it.produto_nome || prod?.nome}`;
      if (!it.movimentacao_id) {
        summary.push(`+ Novo item: ${prodLabel} (+${it.quantidade} ${it.unidade_medida}, Lote: ${it.numero_lote || '—'})`);
      } else {
        const minPermitida = round4(Number(it.quantidade_minima_permitida ?? it.consumido_lote ?? 0));
        const consumoAnt = round4(Number(it.consumo_anterior_lote || 0));
        if (it.rastreabilidade_completa_nf === false) {
          summary.push(
            `• Item ${prodLabel}: lote "${it.numero_lote || '—'}" com ${it.quantidade} ${it.unidade_medida} (histórico total do lote: ${it.consumo_historico_lote || 0} un.; mínimo permitido: ${minPermitida} un. — lote compartilhado)`
          );
        } else if (consumoAnt > 0) {
          summary.push(
            `• Item ${prodLabel}: lote "${it.numero_lote || '—'}" com ${it.quantidade} ${it.unidade_medida} (consumido neste recebimento: ${it.consumido_lote || 0} un.; histórico anterior do lote: ${consumoAnt} un.)`
          );
        } else {
          summary.push(
            `• Item ${prodLabel}: lote "${it.numero_lote || '—'}" com ${it.quantidade} ${it.unidade_medida} (consumido neste recebimento: ${it.consumido_lote || 0} un.)`
          );
        }
      }
    }

    setImpactoSummary(summary);
    setIsConfirmingImpacto(true);
  };

  // Salva correção da Nota Fiscal (A.3)
  const handleSalvarCorrecaoNota = async () => {
    if (!detalheNota) return;
    setIsProcessingAction(true);
    setValidationError(null);

    const expectedMovimentacaoIds = detalheItensOriginais
      .filter((it) => it.movimentacao_id && Number(it.movimentacao_id) > 0)
      .map((it) => Number(it.movimentacao_id));

    try {
      const res = await fetch(`/api/notas-fiscais/${detalheNota.id}`, {
        method: 'PUT',
        headers: getAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          numero_documento: detalheNota.numero_documento.trim().toUpperCase(),
          fornecedor_id: detalheNota.fornecedor_id || null,
          centro_custo_id: detalheNota.centro_custo_id || null,
          observacao: detalheNota.observacao || null,
          expected_movimentacao_ids: expectedMovimentacaoIds,
          itens: detalheItens.map((it) => ({
            movimentacao_id: it.movimentacao_id,
            produto_id: it.produto_id,
            quantidade: Number(it.quantidade),
            numero_lote: it.numero_lote ? String(it.numero_lote).trim().toUpperCase() : null,
            data_validade: it.data_validade ? String(it.data_validade).trim().slice(0, 10) : null,
            valor_unitario: Number(it.valor_unitario) || 0,
            marca: it.marca ? String(it.marca).trim() : null,
            nomenclatura_fornecedor: it.nomenclatura_fornecedor ? String(it.nomenclatura_fornecedor).trim() : null,
          })),
        }),
      });

      const data = await res.json();
      if (!res.ok) {
        if (res.status === 409) {
          setIsConfirmingImpacto(false);
          await carregarDetalheNota(detalheNota.id);
        }
        throw new Error(data.error || 'Erro ao salvar correções da nota fiscal.');
      }

      toast.success('Nota Fiscal Corrigida', 'Correções salvas com geração automática de estorno e nova entrada.');
      setIsConfirmingImpacto(false);
      setIsEditingNota(false);
      onRefresh();
      carregarNotas();
      carregarDetalheNota(detalheNota.id);
    } catch (err: any) {
      setValidationError(err.message);
      toast.error('Erro na Correção', err.message);
    } finally {
      setIsProcessingAction(false);
    }
  };

  // Fechamento da Nota Fiscal (A.4)
  const handleFecharNota = async () => {
    if (!detalheNota) return;

    setIsProcessingAction(true);
    try {
      const res = await fetch(`/api/notas-fiscais/${detalheNota.id}/fechar`, {
        method: 'POST',
        headers: getAuthHeaders(),
      });

      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || 'Erro ao fechar nota fiscal.');
      }

      toast.success(
        'Nota Fiscal FECHADA',
        `Nota ${detalheNota.numero_documento} fechada. Caso necessário, ela poderá ser reaberta com registro na auditoria.`
      );

      setIsEditingNota(false);
      setIsConfirmingImpacto(false);
      setIsConfirmingFechar(false);
      onRefresh();
      carregarNotas();
      carregarDetalheNota(detalheNota.id);
    } catch (err: any) {
      toast.error('Erro ao Fechar Nota', err.message);
    } finally {
      setIsProcessingAction(false);
    }
  };

  // Reabertura de Nota Fiscal Fechada
  const handleReabrirNota = async (abrirEmModoEdicao = true) => {
    if (!detalheNota) return;

    setIsProcessingAction(true);
    try {
      const res = await fetch(`/api/notas-fiscais/${detalheNota.id}/reabrir`, {
        method: 'POST',
        headers: getAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          motivo: motivoReabertura.trim() || undefined,
        }),
      });

      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || 'Erro ao reabrir nota fiscal.');
      }

      toast.success(
        'Nota Fiscal REABERTA',
        `Nota ${detalheNota.numero_documento} foi reaberta e liberada para conferência/edição.`
      );

      setIsConfirmingReabrir(false);
      setMotivoReabertura('');
      onRefresh();
      carregarNotas();
      await carregarDetalheNota(detalheNota.id);
      if (abrirEmModoEdicao) {
        setIsEditingNota(true);
      }
    } catch (err: any) {
      toast.error('Erro ao Reabrir Nota', err.message);
    } finally {
      setIsProcessingAction(false);
    }
  };

  // Gera comprovante PDF da Nota Fiscal
  const handleGerarPdfNota = async (nota: NotaFiscal, mode: 'print' | 'download' = 'print') => {
    setIsGeneratingPdf(true);
    try {
      // Se já temos os itens da nota selecionada em memória, usamos diretamente
      let itensNota = detalheItens;
      if (!detalheNota || detalheNota.id !== nota.id) {
        const res = await fetch(`/api/notas-fiscais/${nota.id}`, {
          headers: getAuthHeaders(),
        });
        if (res.ok) {
          const data = await res.json();
          itensNota = data.itens || [];
        }
      }

      const doc = await generateComprovanteNotaFiscalPDF({
        nota,
        itens: itensNota,
        currentUser,
        activeUnidade,
        mode,
      });

      if (mode === 'print') {
        toast.success('Impressão Solicitada', `Nota Fiscal ${nota.numero_documento} enviada diretamente para a impressão do navegador.`);
      } else {
        toast.success('Download Concluído', `PDF da Nota Fiscal ${nota.numero_documento} baixado.`);
      }
    } catch (err: any) {
      toast.error('Erro ao Gerar PDF', err.message);
    } finally {
      setIsGeneratingPdf(false);
    }
  };

  // Se o usuário for requisitante, bloqueia acesso a esta tela (A.2)
  if (!canManage) {
    return (
      <div className="bg-white p-8 rounded-xl border border-slate-200 shadow-sm text-center space-y-3">
        <div className="p-3 bg-rose-50 text-rose-700 w-12 h-12 rounded-full mx-auto flex items-center justify-center">
          <Lock className="w-6 h-6" />
        </div>
        <h2 className="text-base font-bold text-slate-800">Acesso Restrito ao Almoxarifado</h2>
        <p className="text-xs text-slate-500 max-w-md mx-auto">
          Usuários com perfil Requisitante não possuem acesso ao módulo de Entrada de Estoque por Nota Fiscal.
          Utilize o módulo &ldquo;Requisição&rdquo; para solicitar materiais.
        </p>
        {onVoltar && (
          <button
            type="button"
            onClick={onVoltar}
            className="mt-2 bg-teal-600 hover:bg-teal-700 text-white font-medium px-4 py-2 rounded text-xs inline-flex items-center gap-1.5 transition-all shadow cursor-pointer"
          >
            <ArrowLeft className="w-4 h-4" />
            <span>Voltar ao Painel Principal</span>
          </button>
        )}
      </div>
    );
  }

  return (
    <div className="flex-1 flex flex-col gap-4 w-full min-h-[calc(100vh-104px)]">
      {/* Cabeçalho Compacto */}
      <div className="bg-white px-5 py-3.5 rounded-xl border border-slate-200 shadow-sm flex flex-wrap items-center justify-between gap-3 shrink-0">
        <div className="flex items-center gap-3">
          <div className="p-2 bg-teal-100 text-teal-800 rounded-lg">
            <PackagePlus className="w-5 h-5" />
          </div>
          <div>
            <h1 className="text-lg font-bold text-slate-800 tracking-tight">Entrada de Estoque por Nota Fiscal</h1>
            <p className="text-xs text-slate-500">
              Gestão por Documento Fiscal: Abertura, Conferência, Correção, Fechamento e Reabertura Auditada
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2">
          <HelpFloatingModal
            title="Ajuda — Entrada por Nota Fiscal"
            subtitle="Regras de Abertura, Correção e Fechamento de Notas"
            currentStep={3}
            onNavigate={onNavigate}
            sections={[
              {
                title: 'Listagem por Nota Fiscal',
                badge: 'A.1 Agrupado',
                tone: 'teal',
                description:
                  'A listagem exibe uma linha por Documento Fiscal, indicando a Situação (ABERTA em amarelo ou FECHADA em verde), quantidade de itens e responsável.',
              },
              {
                title: 'Correção de Notas Abertas',
                badge: 'A.3 Imutabilidade',
                tone: 'amber',
                description:
                  'Enquanto ABERTA, a nota permite correções de cabeçalho e de itens. Cada alteração que afete o saldo gera automaticamente um estorno do lançamento anterior e nova entrada. A redução abaixo do saldo consumido é sumariamente bloqueada.',
              },
              {
                title: 'Fechamento e Reabertura Auditada',
                badge: 'A.4 Controle e Auditoria',
                tone: 'blue',
                description:
                  'Ao clicar em "FECHAR NOTA", a situação muda para FECHADA e os campos ficam bloqueados. Caso necessário corrigir posteriormente, Almoxarifes e Administradores podem clicar em "REABRIR NOTA FISCAL", ficando a reabertura registrada na trilha de auditoria.',
              },
            ]}
          />

          {onVoltar && (
            <button
              type="button"
              onClick={onVoltar}
              className="bg-teal-600 hover:bg-teal-700 text-white font-medium px-4 py-2 rounded text-xs flex items-center gap-1.5 transition-all shadow uppercase tracking-wide cursor-pointer"
            >
              <ArrowLeft className="w-4 h-4" />
              <span>VOLTAR AO PAINEL</span>
            </button>
          )}
        </div>
      </div>

      {/* Alerta de Centro de Custo Vazio */}
      {currentUser?.perfil === 'admin' && centrosCusto.filter((cc) => cc.ativo === 1).length === 0 && (
        <CentroCustoAlertBanner
          isAdmin={currentUser?.perfil === 'admin'}
          onCadastrarCentroCusto={() => onNavigate?.('centros-custo')}
          mensagemPersonalizada="Cadastre ao menos um Centro de Custo para começar a receber notas e estocar materiais."
        />
      )}

      {/* ========================================================================= */}
      {/* 1. VISÃO DE LISTAGEM (EXIBIDA QUANDO NÃO ESTÁ CRIANDO NEM VENDO DETALHE)  */}
      {/* ========================================================================= */}
      {!isNewNotaOpen && !(selectedNotaId && detalheNota) && (
        <div className="flex-1 flex flex-col gap-4">
          {/* Top Action Bar: + NOVA NOTA FISCAL e 🔍 FILTROS */}
          <div className="bg-white p-4 rounded-xl border border-slate-200 shadow-sm flex flex-wrap items-center justify-between gap-3 shrink-0">
        <div className="flex items-center gap-2">
          <div className="p-2 bg-teal-50 text-teal-800 rounded-lg">
            <PackagePlus className="w-5 h-5" />
          </div>
          <div>
            <h2 className="text-sm font-bold text-slate-800">Entradas por Nota Fiscal</h2>
            <p className="text-[11px] text-slate-500">Lançamento de notas fiscais e recebimento de materiais</p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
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
            onClick={() => handleAbrirNovaNota(false)}
            className="bg-emerald-600 hover:bg-emerald-700 active:bg-emerald-800 text-white font-medium px-4 py-2 rounded-lg text-xs flex items-center gap-1.5 transition-all shadow-sm uppercase tracking-wide cursor-pointer"
          >
            <Plus className="w-4 h-4" />
            <span className="font-bold">NOVA NOTA FISCAL</span>
          </button>
        </div>
      </div>

      {/* Painel de Filtros Retrátil (Colapsável) */}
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

          <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
            <div>
              <label className="block text-[11px] font-bold text-slate-500 uppercase tracking-wider mb-1">
                Documento / NF ou Fornecedor
              </label>
              <input
                type="text"
                value={filtroDoc}
                onChange={(e) => {
                  setFiltroDoc(e.target.value);
                  setCurrentPage(1);
                }}
                placeholder="Pesquisar por NF, fornecedor, CNPJ..."
                className="w-full px-3 py-2 bg-slate-50 border border-slate-300 rounded text-xs text-slate-800 focus:bg-white focus:border-teal-500 shadow-inner"
              />
            </div>

            <div className="relative" ref={produtoInputRef}>
              <div className="flex items-center justify-between mb-1">
                <label className="block text-[11px] font-bold text-slate-500 uppercase tracking-wider">
                  Produto contido na Nota
                </label>
                {filtroProdutoId !== null ? (
                  <span className="text-[10px] font-bold text-teal-700 bg-teal-50 border border-teal-200 px-1.5 py-0.5 rounded flex items-center gap-1">
                    <span>✓ Produto Selecionado</span>
                    <button
                      type="button"
                      onClick={() => {
                        setFiltroProdutoId(null);
                        setFiltroProdutoTexto('');
                        setIsProdutoDropdownOpen(false);
                        setCurrentPage(1);
                      }}
                      className="text-teal-800 hover:text-teal-950 font-bold ml-0.5 cursor-pointer"
                      title="Remover seleção"
                    >
                      ×
                    </button>
                  </span>
                ) : filtroProdutoTexto.trim() ? (
                  <span className="text-[10px] font-bold text-amber-800 bg-amber-50 border border-amber-200 px-1.5 py-0.5 rounded">
                    🔍 Modo de Texto Livre
                  </span>
                ) : null}
              </div>

              <div className="relative flex items-center">
                <Search className="absolute left-3 w-3.5 h-3.5 text-slate-400 pointer-events-none" />
                <input
                  type="text"
                  value={filtroProdutoTexto}
                  onFocus={() => setIsProdutoDropdownOpen(true)}
                  onChange={(e) => {
                    const val = e.target.value;
                    setFiltroProdutoTexto(val);
                    if (filtroProdutoId !== null) {
                      setFiltroProdutoId(null);
                    }
                    setIsProdutoDropdownOpen(true);
                    setCurrentPage(1);
                  }}
                  placeholder="Código ou nome do produto na NF..."
                  className="w-full pl-9 pr-8 py-2 bg-slate-50 border border-slate-300 rounded text-xs text-slate-800 focus:bg-white focus:border-teal-500 shadow-inner"
                />
                {(filtroProdutoTexto || filtroProdutoId !== null) && (
                  <button
                    type="button"
                    onClick={() => {
                      setFiltroProdutoTexto('');
                      setFiltroProdutoId(null);
                      setIsProdutoDropdownOpen(false);
                      setCurrentPage(1);
                    }}
                    className="absolute right-2.5 p-1 text-slate-400 hover:text-slate-600 cursor-pointer"
                    title="Limpar campo"
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                )}
              </div>

              {/* Lista de Sugestões */}
              {isProdutoDropdownOpen && (
                <div className="absolute z-50 left-0 right-0 mt-1 bg-white border border-slate-300 rounded-xl shadow-2xl max-h-72 overflow-y-auto divide-y divide-slate-100">
                  {filteredProdutosForSuggestions.length > 0 ? (
                    filteredProdutosForSuggestions.map((prod) => (
                      <div
                        key={prod.id}
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() => {
                          setFiltroProdutoId(prod.id);
                          setFiltroProdutoTexto(`${prod.codigo} - ${prod.nome}`);
                          setIsProdutoDropdownOpen(false);
                          setCurrentPage(1);
                        }}
                        className="p-3 hover:bg-teal-50/80 cursor-pointer transition-colors flex flex-col gap-1 min-w-0"
                      >
                        <div className="font-mono font-bold text-teal-800 text-xs">{prod.codigo}</div>
                        <div className="text-slate-900 text-xs whitespace-normal break-words leading-snug min-w-0">
                          {prod.nome}
                        </div>
                        <div className="text-[10px] text-slate-500 flex items-center gap-2">
                          <span>Unidade: {prod.unidade_medida}</span>
                          <span>•</span>
                          <span>Saldo: {prod.quantidade_atual}</span>
                          {prod.tipo === 'consumivel' && (
                            <>
                              <span>•</span>
                              <span className="text-teal-700 font-semibold">Consumível</span>
                            </>
                          )}
                        </div>
                      </div>
                    ))
                  ) : (
                    <div className="p-4 text-center text-xs text-slate-500 space-y-1">
                      <p className="font-semibold text-slate-700">Nenhum produto correspondente encontrado no catálogo.</p>
                      <p className="text-[11px] text-slate-400">
                        A busca continuará em modo de texto livre para &ldquo;{filtroProdutoTexto}&rdquo;.
                      </p>
                    </div>
                  )}
                </div>
              )}
            </div>

            <div>
              <label className="block text-[11px] font-bold text-slate-500 uppercase tracking-wider mb-1">
                Situação da Nota Fiscal
              </label>
              <SearchableSelect
                options={situacaoOptions}
                value={filtroSituacao}
                onChange={(val) => {
                  setFiltroSituacao(val || 'todas');
                  setCurrentPage(1);
                }}
                placeholder="Filtrar por situação..."
                allowClear={false}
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
              onClick={() => setCurrentPage(1)}
              className="py-1.5 px-4 rounded-lg bg-teal-700 hover:bg-teal-800 text-white text-xs font-semibold flex items-center gap-1.5 cursor-pointer uppercase tracking-wider shadow-sm"
            >
              <Search className="w-3.5 h-3.5" />
              <span>APLICAR / PESQUISAR</span>
            </button>

            <button
              type="button"
              onClick={() => setIsFilterOpen(false)}
              className="py-1.5 px-4 rounded-lg bg-slate-700 hover:bg-slate-800 text-white text-xs font-semibold flex items-center gap-1.5 cursor-pointer uppercase tracking-wider shadow-sm"
            >
              <span>FECHAR</span>
            </button>
          </div>
        </div>
      )}

      {/* Grid de Notas Fiscais Agrupadas por Nota (A.1) */}
      <div className="bg-white rounded-xl border border-slate-200 shadow-sm overflow-hidden flex-1 flex flex-col justify-between">
        <div className="overflow-x-auto flex-1">
          <table className="w-full text-left text-xs">
            <thead className="bg-slate-100 text-slate-700 font-bold uppercase tracking-wider border-b border-slate-200">
              <tr>
                <th className="py-2.5 px-3">Data / Hora Lançamento</th>
                <th className="py-2.5 px-3">Documento / NF</th>
                <th className="py-2.5 px-3">Fornecedor</th>
                <th className="py-2.5 px-3 text-center">Qtd de Itens</th>
                <th className="py-2.5 px-3">Responsável</th>
                <th className="py-2.5 px-3 text-center">Situação</th>
                <th className="py-2.5 px-3 text-right">Ações & Comprovante PDF</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-200">
              {/* Linha de Rascunho Salvo (quando existente) */}
              {hasSavedDraft &&
                draft.draftData &&
                currentPage === 1 &&
                (filtroSituacao === 'todas' || filtroSituacao === 'RASCUNHO') && (() => {
                  const d = draft.draftData;
                  const forn = fornecedores.find((f) => Number(f.id) === Number(d.newNotaFornecedorId));
                  const qtdItensPreenchidos = Array.isArray(d.newNotaItens)
                    ? d.newNotaItens.filter(isItemPreenchido).length || d.newNotaItens.length
                    : 0;

                  return (
                    <tr
                      onClick={handleContinuarRascunho}
                      className="bg-amber-50/70 hover:bg-amber-100/70 transition-colors cursor-pointer border-l-4 border-l-amber-500"
                    >
                      <td className="py-2.5 px-3 text-amber-900 font-mono text-[11px]">
                        {draft.draftDate ? formatBrasiliaDateTime(draft.draftDate) : 'Em preenchimento'}
                      </td>
                      <td className="py-2.5 px-3 font-mono font-bold text-slate-900">
                        <div className="flex items-center gap-1.5">
                          <FileText className="w-3.5 h-3.5 text-amber-600" />
                          <span>{d.newNotaDoc?.trim() || 'RASCUNHO (Sem nº NF)'}</span>
                        </div>
                      </td>
                      <td className="py-2.5 px-3 font-medium text-slate-800 max-w-xs truncate">
                        <div>{forn ? `${forn.codigo} - ${forn.nome_fantasia || forn.razao_social}` : 'Fornecedor em definição...'}</div>
                        {forn?.cnpj && (
                          <div className="text-[10px] text-slate-500 font-mono">CNPJ: {forn.cnpj}</div>
                        )}
                      </td>
                      <td className="py-2.5 px-3 text-center font-bold text-slate-700">
                        <span className="px-2 py-0.5 rounded-full bg-white text-amber-900 border border-amber-300">
                          {qtdItensPreenchidos} item(ns)
                        </span>
                      </td>
                      <td className="py-2.5 px-3 text-slate-700 font-medium">
                        {currentUser?.nome || 'Operador Atual'}
                      </td>
                      <td className="py-2.5 px-3 text-center">
                        <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[10px] font-bold bg-amber-200/80 text-amber-900 border border-amber-400">
                          RASCUNHO
                        </span>
                      </td>
                      <td className="py-2.5 px-3 text-right whitespace-nowrap" onClick={(e) => e.stopPropagation()}>
                        <div className="inline-flex items-center justify-end gap-1.5">
                          <button
                            type="button"
                            onClick={handleContinuarRascunho}
                            className="px-2.5 py-1 text-[11px] font-bold text-white bg-amber-600 hover:bg-amber-700 rounded border border-amber-700 inline-flex items-center gap-1 cursor-pointer transition-colors shadow-2xs"
                            title="Retomar preenchimento deste rascunho de nota fiscal"
                          >
                            <RotateCcw className="w-3 h-3" />
                            <span>Continuar Preenchimento</span>
                          </button>

                          <button
                            type="button"
                            onClick={() => draft.discardDraft()}
                            className="p-1 text-rose-600 hover:text-rose-800 bg-white hover:bg-rose-50 rounded border border-rose-200 cursor-pointer"
                            title="Descartar rascunho"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })()}

              {isLoadingNotas ? (
                <tr>
                  <td colSpan={7} className="py-10 text-center text-slate-500">
                    <div className="inline-block animate-spin w-5 h-5 border-2 border-teal-600 border-t-transparent rounded-full mr-2" />
                    Carregando notas fiscais...
                  </td>
                </tr>
              ) : filtroSituacao !== 'RASCUNHO' && paginatedNotas.length > 0 ? (
                paginatedNotas.map((nota) => {
                  const isFechada = nota.situacao === 'FECHADA';
                  return (
                    <tr
                      key={nota.id}
                      onClick={() => carregarDetalheNota(nota.id)}
                      className="odd:bg-white even:bg-slate-50/70 hover:bg-teal-50/50 transition-colors cursor-pointer"
                    >
                      <td className="py-2 px-3 text-slate-600 font-mono text-[11px]">
                        {formatBrasiliaDateTime(nota.data_emissao)}
                      </td>
                      <td className="py-2 px-3 font-mono font-bold text-slate-900">
                        <div className="flex items-center gap-1.5">
                          <FileText className="w-3.5 h-3.5 text-teal-600" />
                          <span>{nota.numero_documento}</span>
                        </div>
                      </td>
                      <td className="py-2 px-3 font-medium text-slate-800 max-w-xs truncate">
                        <div>{nota.fornecedor_nome || '—'}</div>
                        {nota.fornecedor_cnpj && (
                          <div className="text-[10px] text-slate-400 font-mono">CNPJ: {nota.fornecedor_cnpj}</div>
                        )}
                      </td>
                      <td className="py-2 px-3 text-center font-bold text-slate-700">
                        <span className="px-2 py-0.5 rounded-full bg-slate-100 text-slate-800 border border-slate-200">
                          {nota.total_itens || 0} item(ns)
                        </span>
                      </td>
                      <td className="py-2 px-3 text-slate-600">{nota.responsavel_nome}</td>
                      <td className="py-2 px-3 text-center">
                        {isFechada ? (
                          <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[10px] font-bold bg-emerald-100 text-emerald-800 border border-emerald-300">
                            <Lock className="w-3 h-3" />
                            FECHADA
                          </span>
                        ) : (
                          <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[10px] font-bold bg-amber-100 text-amber-800 border border-amber-300 animate-pulse">
                            <Unlock className="w-3 h-3" />
                            ABERTA
                          </span>
                        )}
                      </td>
                      <td className="py-2 px-3 text-right whitespace-nowrap" onClick={(e) => e.stopPropagation()}>
                        <div className="inline-flex items-center justify-end gap-1.5">
                          <button
                            type="button"
                            onClick={() => carregarDetalheNota(nota.id)}
                            className="px-2.5 py-1 text-[11px] font-semibold text-slate-700 bg-white hover:bg-slate-100 rounded border border-slate-300 inline-flex items-center gap-1 cursor-pointer transition-colors"
                            title="Abrir detalhe da nota fiscal"
                          >
                            <Eye className="w-3 h-3 text-slate-500" />
                            <span>Detalhes</span>
                          </button>

                          {isFechada && (
                            <button
                              type="button"
                              onClick={() => carregarDetalheNota(nota.id, true)}
                              className="px-2.5 py-1 text-[11px] font-semibold text-amber-800 bg-amber-50 hover:bg-amber-100 rounded border border-amber-300 inline-flex items-center gap-1 cursor-pointer transition-colors"
                              title="Reabrir nota fiscal fechada para edição"
                            >
                              <Unlock className="w-3 h-3 text-amber-700" />
                              <span>Reabrir</span>
                            </button>
                          )}

                          <button
                            type="button"
                            disabled={isGeneratingPdf}
                            onClick={() => handleGerarPdfNota(nota, 'print')}
                            className="px-2.5 py-1 text-[11px] font-semibold text-teal-800 bg-teal-50 hover:bg-teal-100 rounded border border-teal-200 inline-flex items-center gap-1 cursor-pointer transition-colors"
                            title="Imprimir comprovante da nota em PDF"
                          >
                            <Printer className="w-3 h-3 text-teal-700" />
                            <span>Imprimir</span>
                          </button>

                          <button
                            type="button"
                            disabled={isGeneratingPdf}
                            onClick={() => handleGerarPdfNota(nota, 'download')}
                            className="p-1 text-slate-600 hover:text-blue-700 bg-slate-100 hover:bg-blue-50 rounded border border-slate-200 cursor-pointer"
                            title="Baixar comprovante PDF"
                          >
                            <Download className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })
              ) : !hasSavedDraft ? (
                <tr>
                  <td colSpan={7} className="py-8 text-center text-slate-500">
                    Nenhuma nota fiscal localizada com os filtros selecionados.
                  </td>
                </tr>
              ) : null}
            </tbody>
          </table>
        </div>

        {/* Rodapé de Paginação */}
        <div className="px-4 py-3 bg-slate-50 border-t border-slate-200 flex flex-col sm:flex-row items-center justify-between gap-3 text-xs text-slate-600">
          <div>
            Página <strong>{currentPage}</strong> de <strong>{totalPages}</strong> ({notasList.length} notas gravadas{hasSavedDraft ? ' + 1 rascunho salvo' : ''})
          </div>

          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={() => setCurrentPage(1)}
              disabled={currentPage === 1}
              className="p-1.5 rounded border border-slate-300 bg-white hover:bg-slate-50 disabled:opacity-40 transition-all cursor-pointer"
            >
              <ChevronsLeft className="w-4 h-4" />
            </button>
            <button
              type="button"
              onClick={() => setCurrentPage((p) => Math.max(1, p - 1))}
              disabled={currentPage === 1}
              className="p-1.5 rounded border border-slate-300 bg-white hover:bg-slate-50 disabled:opacity-40 transition-all cursor-pointer"
            >
              <ChevronLeft className="w-4 h-4" />
            </button>
            <span className="px-3 py-1 font-semibold text-slate-700">
              {currentPage} / {totalPages}
            </span>
            <button
              type="button"
              onClick={() => setCurrentPage((p) => Math.min(totalPages, p + 1))}
              disabled={currentPage === totalPages}
              className="p-1.5 rounded border border-slate-300 bg-white hover:bg-slate-50 disabled:opacity-40 transition-all cursor-pointer"
            >
              <ChevronRight className="w-4 h-4" />
            </button>
            <button
              type="button"
              onClick={() => setCurrentPage(totalPages)}
              disabled={currentPage === totalPages}
              className="p-1.5 rounded border border-slate-300 bg-white hover:bg-slate-50 disabled:opacity-40 transition-all cursor-pointer"
            >
              <ChevronsRight className="w-4 h-4" />
            </button>
          </div>
        </div>
      </div>
        </div>
      )}

      {/* ========================================================================= */}
      {/* 2. PAINEL EM TELA CHEIA: DETALHE / EDIÇÃO / REABERTURA DA NOTA FISCAL     */}
      {/* ========================================================================= */}
      {selectedNotaId && detalheNota && (
        <div className="w-full flex-1 flex flex-col bg-white rounded-xl border border-slate-200 shadow-sm overflow-hidden animate-fadeIn">
            {/* Cabeçalho do Painel de Detalhes */}
            <div className="px-6 py-4 bg-slate-50 border-b border-slate-200 flex flex-wrap items-center justify-between gap-3 shrink-0">
              <div className="flex items-center gap-3">
                <div
                  className={`p-2.5 rounded-xl ${
                    detalheNota.situacao === 'FECHADA'
                      ? 'bg-emerald-100 text-emerald-800'
                      : 'bg-amber-100 text-amber-800'
                  }`}
                >
                  <FileText className="w-5 h-5" />
                </div>
                <div>
                  <div className="flex items-center gap-2.5">
                    <h2 className="text-base font-bold text-slate-900">
                      Nota Fiscal: {detalheNota.numero_documento}
                    </h2>
                    {detalheNota.situacao === 'FECHADA' ? (
                      <span className="px-2.5 py-0.5 rounded-full text-[10px] font-bold bg-emerald-100 text-emerald-800 border border-emerald-300">
                        FECHADA (Somente Leitura)
                      </span>
                    ) : (
                      <span className="px-2.5 py-0.5 rounded-full text-[10px] font-bold bg-amber-100 text-amber-800 border border-amber-300">
                        ABERTA (Editável)
                      </span>
                    )}
                  </div>
                  <p className="text-xs text-slate-500">
                    Lançada em {formatBrasiliaDateTime(detalheNota.data_emissao)} por {detalheNota.responsavel_nome}
                  </p>
                </div>
              </div>

              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => handleGerarPdfNota(detalheNota, 'print')}
                  className="px-3.5 py-2 text-xs font-semibold text-teal-800 bg-teal-50 hover:bg-teal-100 rounded-lg border border-teal-200 inline-flex items-center gap-1.5 cursor-pointer"
                >
                  <Printer className="w-4 h-4" />
                  <span>Imprimir PDF</span>
                </button>

                <button
                  type="button"
                  onClick={() => setSelectedNotaId(null)}
                  className="px-3.5 py-2 text-xs font-semibold text-slate-700 bg-white hover:bg-slate-100 rounded-lg border border-slate-300 inline-flex items-center gap-1.5 cursor-pointer"
                >
                  <ArrowLeft className="w-4 h-4" />
                  <span>Voltar para Listagem</span>
                </button>
              </div>
            </div>

            {/* Conteúdo ocupando toda a largura da área de trabalho */}
            <div className="p-6 space-y-6 flex-1 text-xs">
              {validationError && (
                <div className="p-3 bg-rose-50 border border-rose-300 rounded-lg text-rose-800 flex items-start gap-2">
                  <AlertCircle className="w-4 h-4 text-rose-600 shrink-0 mt-0.5" />
                  <div className="flex-1">{validationError}</div>
                </div>
              )}

              {detalheDiagnostico?.inconsistente && detalheDiagnostico.achados.length > 0 && (
                <div className="p-3 bg-amber-50 border border-amber-300 rounded-xl text-amber-900 space-y-1.5 text-[11px]">
                  <div className="flex items-center gap-2 font-bold">
                    <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0" />
                    <span>Diagnóstico somente leitura: divergência histórica detectada nesta Nota Fiscal</span>
                  </div>
                  <ul className="list-disc pl-5 space-y-0.5 text-amber-800">
                    {detalheDiagnostico.achados.map((a, idx) => (
                      <li key={idx}>{a.detalhes}</li>
                    ))}
                  </ul>
                </div>
              )}

              {/* Banner de Fechamento se a Nota estiver FECHADA */}
              {detalheNota.situacao === 'FECHADA' && (
                <div className="p-3.5 bg-emerald-50 border border-emerald-200 rounded-xl text-emerald-900 flex flex-wrap items-center justify-between gap-3">
                  <div className="flex items-center gap-2.5">
                    <CheckCircle2 className="w-4 h-4 text-emerald-700 shrink-0" />
                    <span className="font-medium">
                      Nota fechada em {formatBrasiliaDateTime(detalheNota.fechada_em)} por{' '}
                      <strong>{detalheNota.fechada_por_nome || 'Almoxarife'}</strong>. Todos os campos estão em modo
                      somente leitura.
                    </span>
                  </div>
                  {!isConfirmingReabrir && (
                    <button
                      type="button"
                      onClick={() => setIsConfirmingReabrir(true)}
                      className="px-3 py-1.5 bg-amber-600 hover:bg-amber-700 text-white font-bold rounded-lg text-xs inline-flex items-center gap-1.5 shadow-2xs cursor-pointer shrink-0"
                    >
                      <Unlock className="w-3.5 h-3.5" />
                      <span>Reabrir Nota Fiscal</span>
                    </button>
                  )}
                </div>
              )}

              {/* Caixa de Confirmação de Reabertura */}
              {detalheNota.situacao === 'FECHADA' && isConfirmingReabrir && (
                <div className="p-4 bg-amber-50 border border-amber-300 rounded-xl space-y-3 animate-fadeIn">
                  <div className="flex items-center gap-2 text-amber-900 font-bold">
                    <Unlock className="w-4 h-4 text-amber-700" />
                    <span>Reabrir Nota Fiscal {detalheNota.numero_documento}</span>
                  </div>
                  <p className="text-xs text-amber-800">
                    Ao reabrir esta Nota Fiscal, ela voltará para a situação <strong>ABERTA</strong>, permitindo editar cabeçalho, lotes, validades, quantidades ou custos (com estorno automático e auditoria).
                  </p>
                  <div>
                    <label className="block text-[10px] font-bold text-amber-900 uppercase tracking-wider mb-1">
                      Motivo / Justificativa da Reabertura (Opcional — registrado no histórico)
                    </label>
                    <input
                      type="text"
                      value={motivoReabertura}
                      onChange={(e) => setMotivoReabertura(e.target.value)}
                      placeholder="Ex: Correção de lote, ajuste de quantidade ou custo unitário..."
                      className="w-full px-3 py-1.5 bg-white border border-amber-300 rounded text-xs text-slate-800"
                    />
                  </div>
                  <div className="flex items-center justify-end gap-2 pt-1">
                    <button
                      type="button"
                      onClick={() => {
                        setIsConfirmingReabrir(false);
                        setMotivoReabertura('');
                      }}
                      className="px-3 py-1.5 bg-white border border-slate-300 rounded text-xs font-semibold text-slate-700 hover:bg-slate-100 cursor-pointer"
                    >
                      Cancelar
                    </button>
                    <button
                      type="button"
                      disabled={isProcessingAction}
                      onClick={() => handleReabrirNota(true)}
                      className="px-4 py-1.5 bg-amber-600 hover:bg-amber-700 text-white rounded text-xs font-bold shadow inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                    >
                      <Unlock className="w-3.5 h-3.5" />
                      <span>{isProcessingAction ? 'Reabrindo...' : 'Confirmar Reabertura e Liberar Edição'}</span>
                    </button>
                  </div>
                </div>
              )}

              {/* Caixa de Confirmação de Fechamento */}
              {detalheNota.situacao === 'ABERTA' && isConfirmingFechar && (
                <div className="p-4 bg-rose-50 border border-rose-300 rounded-xl space-y-3 animate-fadeIn">
                  <div className="flex items-center gap-2 text-rose-900 font-bold">
                    <Lock className="w-4 h-4 text-rose-700" />
                    <span>Confirmar Fechamento da Nota Fiscal {detalheNota.numero_documento}</span>
                  </div>
                  <p className="text-xs text-rose-800">
                    Ao fechar a nota, todos os campos ficarão bloqueados como somente leitura para evitar alterações acidentais. Caso precise corrigir algum dado depois, você poderá reabri-la.
                  </p>
                  <div className="flex items-center justify-end gap-2 pt-1">
                    <button
                      type="button"
                      onClick={() => setIsConfirmingFechar(false)}
                      className="px-3 py-1.5 bg-white border border-slate-300 rounded text-xs font-semibold text-slate-700 hover:bg-slate-100 cursor-pointer"
                    >
                      Cancelar
                    </button>
                    <button
                      type="button"
                      disabled={isProcessingAction}
                      onClick={handleFecharNota}
                      className="px-4 py-1.5 bg-rose-600 hover:bg-rose-700 text-white rounded text-xs font-bold shadow inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                    >
                      <Lock className="w-3.5 h-3.5" />
                      <span>{isProcessingAction ? 'Fechando...' : 'Confirmar e Fechar Nota'}</span>
                    </button>
                  </div>
                </div>
              )}

              {/* Informações do Cabeçalho da Nota (A.2) */}
              <div className="bg-slate-50/70 p-4 rounded-xl border border-slate-200 space-y-3">
                <div className="flex items-center justify-between border-b border-slate-200 pb-2">
                  <span className="text-[11px] font-bold uppercase tracking-wider text-slate-700">
                    Dados do Cabeçalho Fiscal
                  </span>
                  {detalheNota.situacao === 'ABERTA' && !isEditingNota && (
                    <button
                      type="button"
                      onClick={() => setIsEditingNota(true)}
                      className="text-teal-700 hover:text-teal-900 font-semibold underline cursor-pointer text-xs"
                    >
                      Habilitar Edição da Nota
                    </button>
                  )}
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-4 gap-4">
                  {/* Número da NF */}
                  <div>
                    <label className="block text-[10px] font-bold text-slate-500 uppercase tracking-wider mb-1">
                      Número do Documento / NF
                    </label>
                    {isEditingNota ? (
                      <input
                        type="text"
                        value={detalheNota.numero_documento}
                        onChange={(e) =>
                          setDetalheNota({ ...detalheNota, numero_documento: e.target.value.toUpperCase() })
                        }
                        className="w-full px-2.5 py-1.5 bg-white border border-slate-300 rounded text-xs font-mono font-bold"
                      />
                    ) : (
                      <div className="font-mono font-bold text-slate-800 text-sm">
                        {detalheNota.numero_documento}
                      </div>
                    )}
                  </div>

                  {/* Fornecedor */}
                  <div className="md:col-span-2">
                    <label className="block text-[10px] font-bold text-slate-500 uppercase tracking-wider mb-1">
                      Fornecedor / Entidade
                    </label>
                    {isEditingNota ? (
                      <SearchableSelect
                        options={fornecedoresOptions}
                        value={detalheNota.fornecedor_id || 0}
                        onChange={(val, opt) =>
                          setDetalheNota({
                            ...detalheNota,
                            fornecedor_id: Number(val),
                            fornecedor_nome: opt?.label || detalheNota.fornecedor_nome,
                          })
                        }
                        placeholder="Selecione o fornecedor..."
                      />
                    ) : (
                      <div className="font-medium text-slate-800">
                        {detalheNota.fornecedor_nome || '—'}
                      </div>
                    )}
                  </div>

                  {/* Centro de Custo */}
                  <div>
                    <label className="block text-[10px] font-bold text-slate-500 uppercase tracking-wider mb-1">
                      Centro de Custo
                    </label>
                    {isEditingNota ? (
                      <SearchableSelect
                        options={centrosCustoOptions}
                        value={detalheNota.centro_custo_id || 0}
                        onChange={(val, opt) =>
                          setDetalheNota({
                            ...detalheNota,
                            centro_custo_id: Number(val),
                            centro_custo_nome: opt?.label || detalheNota.centro_custo_nome,
                          })
                        }
                        placeholder="Selecione o centro de custo..."
                      />
                    ) : (
                      <div className="text-slate-800 font-medium">
                        {detalheNota.centro_custo_nome || 'Almoxarifado Central'}
                      </div>
                    )}
                  </div>

                  {/* Observação */}
                  <div className="md:col-span-4">
                    <label className="block text-[10px] font-bold text-slate-500 uppercase tracking-wider mb-1">
                      Observações de Recebimento
                    </label>
                    {isEditingNota ? (
                      <input
                        type="text"
                        value={detalheNota.observacao || ''}
                        onChange={(e) => setDetalheNota({ ...detalheNota, observacao: e.target.value })}
                        className="w-full px-2.5 py-1.5 bg-white border border-slate-300 rounded text-xs"
                        placeholder="Observações..."
                      />
                    ) : (
                      <div className="text-slate-600 italic">
                        {detalheNota.observacao || 'Nenhuma observação registrada.'}
                      </div>
                    )}
                  </div>
                </div>
              </div>

              {/* Tabela de Itens da Nota Fiscal (A.2, A.3) */}
              <div className="space-y-3">
                <div className="flex items-center justify-between">
                  <span className="text-[11px] font-bold uppercase tracking-wider text-slate-700">
                    Itens Recebidos na Nota ({detalheItens.length})
                  </span>

                  {isEditingNota && (
                    <button
                      type="button"
                      onClick={handleAddNewItemToDetalhe}
                      className="px-2.5 py-1 text-xs font-semibold text-teal-800 bg-teal-50 hover:bg-teal-100 rounded border border-teal-200 inline-flex items-center gap-1 cursor-pointer"
                    >
                      <Plus className="w-3.5 h-3.5" />
                      <span>Adicionar Item à Nota</span>
                    </button>
                  )}
                </div>

                {/* Alerta de rastreabilidade compartilhada entre múltiplas NFs no mesmo lote */}
                {detalheItens.some((it) => it.rastreabilidade_completa_nf === false && it.motivo_limitacao_rastreabilidade) && (
                  <div className="p-3 bg-amber-50 border border-amber-200 rounded-xl text-amber-900 flex items-start gap-2.5 text-[11px]">
                    <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
                    <div className="space-y-1">
                      <div className="font-bold">Rastreabilidade compartilhada em lote com múltiplos recebimentos</div>
                      <p className="text-amber-800">
                        Um ou mais itens desta nota compartilham o mesmo lote com outros recebimentos e possuem saídas posteriores.
                        O sistema não atribui consumo individual artificial entre notas: a edição e a remoção são validadas pelo saldo disponível atual e pelo histórico líquido do lote para impedir estoque negativo.
                      </p>
                    </div>
                  </div>
                )}

                <div className="border border-slate-200 rounded-xl overflow-hidden">
                  <table className="w-full text-left text-xs">
                    <thead className="bg-slate-100 text-slate-700 font-bold uppercase tracking-wider border-b border-slate-200">
                      <tr>
                        <th className="py-2 px-3">Código Único / Produto</th>
                        <th className="py-2 px-3 text-center">Lote</th>
                        <th className="py-2 px-3 text-center">Validade</th>
                        <th className="py-2 px-3 text-center">UN</th>
                        <th className="py-2 px-3 text-right">Quantidade</th>
                        <th className="py-2 px-3">Marca / NF</th>
                        <th className="py-2 px-3 text-right">Custo Unit. (R$)</th>
                        {isEditingNota && <th className="py-2 px-3 text-center">Remover</th>}
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-200">
                      {detalheItens.map((it, idx) => {
                        const jaConsumido = round4(Number(it.consumido_lote || 0));
                        const minPermitida = round4(Number(it.quantidade_minima_permitida ?? jaConsumido));
                        const consumoAnterior = round4(Number(it.consumo_anterior_lote || 0));
                        const podeRemover = it.pode_remover_item !== undefined ? it.pode_remover_item : minPermitida <= 0.0001;
                        const loteBloqueadoPorConsumo = Boolean(it.movimentacao_id && minPermitida > 0.0001);

                        return (
                          <tr key={idx} className="hover:bg-slate-50 transition-colors">
                            {/* Produto */}
                            <td className="py-2 px-3">
                              {isEditingNota && !it.movimentacao_id ? (
                                <SearchableSelect
                                  options={produtosOptions}
                                  value={it.produto_id}
                                  onChange={(val, opt) => {
                                    const p = produtos.find((x) => x.id === Number(val));
                                    const next = [...detalheItens];
                                    next[idx].produto_id = Number(val);
                                    next[idx].produto_codigo = p?.codigo || '';
                                    next[idx].produto_nome = p?.nome || '';
                                    next[idx].unidade_medida = p?.unidade_medida || 'UN';
                                    setDetalheItens(next);
                                  }}
                                  placeholder="Selecione o produto..."
                                />
                              ) : (
                                <div className="space-y-0.5">
                                  <div>
                                    <span className="font-mono font-semibold text-teal-800">
                                      {it.produto_codigo}
                                    </span>{' '}
                                    - <span className="font-medium text-slate-800">{it.produto_nome}</span>
                                  </div>
                                  {consumoAnterior > 0 && (
                                    <div className="text-[10px] text-slate-500">
                                      Histórico anterior do lote: {consumoAnterior} un. (não atribuído a esta NF)
                                    </div>
                                  )}
                                  {it.rastreabilidade_completa_nf === false && it.motivo_limitacao_rastreabilidade && (
                                    <div className="text-[10px] text-amber-700 font-medium">
                                      Lote compartilhado: {it.motivo_limitacao_rastreabilidade}
                                    </div>
                                  )}
                                </div>
                              )}
                            </td>

                            {/* Lote */}
                            <td className="py-2 px-3 text-center">
                              {isEditingNota ? (
                                <input
                                  type="text"
                                  disabled={loteBloqueadoPorConsumo}
                                  title={
                                    loteBloqueadoPorConsumo
                                      ? 'Lote bloqueado para alteração pois há consumo vinculado ou saldo insuficiente no lote original.'
                                      : undefined
                                  }
                                  value={it.numero_lote || ''}
                                  onChange={(e) => {
                                    const next = [...detalheItens];
                                    next[idx].numero_lote = e.target.value.toUpperCase();
                                    setDetalheItens(next);
                                  }}
                                  className={`w-24 px-2 py-1 border rounded font-mono text-center text-xs ${
                                    loteBloqueadoPorConsumo
                                      ? 'border-slate-200 bg-slate-100 text-slate-500 cursor-not-allowed'
                                      : 'border-slate-300'
                                  }`}
                                />
                              ) : (
                                <span className="font-mono font-bold text-slate-700">
                                  {it.numero_lote || '—'}
                                </span>
                              )}
                            </td>

                            {/* Validade */}
                            <td className="py-2 px-3 text-center">
                              {isEditingNota ? (
                                <input
                                  type="date"
                                  value={it.data_validade ? it.data_validade.slice(0, 10) : ''}
                                  onChange={(e) => {
                                    const next = [...detalheItens];
                                    next[idx].data_validade = e.target.value;
                                    setDetalheItens(next);
                                  }}
                                  className="px-2 py-1 border border-slate-300 rounded text-center text-xs"
                                />
                              ) : (
                                <span className="font-mono text-slate-700">
                                  {formatDataValidade(it.data_validade)}
                                </span>
                              )}
                            </td>

                            {/* UN */}
                            <td className="py-2 px-3 text-center font-bold text-slate-600">
                              {it.unidade_medida}
                            </td>

                            {/* Quantidade */}
                            <td className="py-2 px-3 text-right">
                              {isEditingNota ? (
                                <div className="space-y-0.5">
                                  <input
                                    type="number"
                                    min={minPermitida}
                                    step="any"
                                    value={it.quantidade}
                                    onChange={(e) => {
                                      const next = [...detalheItens];
                                      next[idx].quantidade = Number(e.target.value);
                                      setDetalheItens(next);
                                    }}
                                    className={`w-20 px-2 py-1 border rounded text-right font-mono font-bold text-xs ${
                                      Number(it.quantidade) < minPermitida - 0.0001
                                        ? 'border-rose-500 bg-rose-50 text-rose-700'
                                        : 'border-slate-300'
                                    }`}
                                  />
                                  {minPermitida > 0 && (
                                    <div className="text-[10px] text-amber-700">
                                      {jaConsumido > 0 && minPermitida <= jaConsumido + 0.0001
                                        ? `Mín: ${minPermitida} (consumido nesta NF)`
                                        : `Mín: ${minPermitida} (limite de saldo/lote)`}
                                    </div>
                                  )}
                                </div>
                              ) : (
                                <div>
                                  <span className="font-mono font-bold text-emerald-700 text-sm">
                                    {it.quantidade}
                                  </span>
                                  {jaConsumido > 0 && (
                                    <div className="text-[10px] text-slate-500">
                                      Consumido nesta NF: {jaConsumido} un.
                                    </div>
                                  )}
                                  {it.rastreabilidade_completa_nf === false && (it.consumo_posterior_lote || 0) > 0 && (
                                    <div className="text-[10px] text-amber-700">
                                      Saídas posteriores no lote: {it.consumo_posterior_lote} un. (compart.)
                                    </div>
                                  )}
                                </div>
                              )}
                            </td>

                            {/* Marca / Nomenclatura */}
                            <td className="py-2 px-3 text-slate-600">
                              {isEditingNota ? (
                                <input
                                  type="text"
                                  value={it.marca || ''}
                                  placeholder="Marca..."
                                  onChange={(e) => {
                                    const next = [...detalheItens];
                                    next[idx].marca = e.target.value;
                                    setDetalheItens(next);
                                  }}
                                  className="w-full px-2 py-1 border border-slate-300 rounded text-xs"
                                />
                              ) : (
                                <span>{it.marca || it.nomenclatura_fornecedor || '—'}</span>
                              )}
                            </td>

                            {/* Custo Unitário */}
                            <td className="py-2 px-3 text-right font-mono">
                              {isEditingNota ? (
                                <input
                                  type="number"
                                  step="0.0001"
                                  min="0"
                                  value={it.valor_unitario ?? 0}
                                  onChange={(e) => {
                                    const next = [...detalheItens];
                                    next[idx].valor_unitario = round4(parseDecimal(e.target.value, 0));
                                    setDetalheItens(next);
                                  }}
                                  className="w-24 px-2 py-1 border border-slate-300 rounded text-right font-mono text-xs"
                                />
                              ) : (
                                <span>
                                  {it.valor_unitario
                                    ? formatCurrency4(Number(it.valor_unitario))
                                    : '—'}
                                </span>
                              )}
                            </td>

                            {/* Remover item */}
                            {isEditingNota && (
                              <td className="py-2 px-3 text-center">
                                <button
                                  type="button"
                                  onClick={() => handleRemoveItemFromDetalhe(idx)}
                                  className={`p-1 rounded cursor-pointer ${
                                    podeRemover
                                      ? 'text-rose-500 hover:text-rose-700 hover:bg-rose-50'
                                      : 'text-slate-300 hover:text-rose-500 hover:bg-rose-50'
                                  }`}
                                  title={
                                    podeRemover
                                      ? 'Remover item da nota'
                                      : `Remoção bloqueada (mínimo exigido: ${minPermitida} un.)`
                                  }
                                >
                                  <Trash2 className="w-3.5 h-3.5" />
                                </button>
                              </td>
                            )}
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </div>

              {/* Trilha de Auditoria da Nota Fiscal (A.3) */}
              <div className="bg-slate-50 p-4 rounded-xl border border-slate-200 space-y-2">
                <div className="flex items-center gap-2 text-slate-800 font-bold text-xs uppercase tracking-wider">
                  <History className="w-4 h-4 text-teal-700" />
                  <span>Trilha de Auditoria e Histórico da Nota Fiscal</span>
                </div>
                <div className="divide-y divide-slate-200 max-h-44 overflow-y-auto">
                  {detalheHistorico.length > 0 ? (
                    detalheHistorico.map((h) => (
                      <div key={h.id} className="py-2 text-[11px] flex items-start justify-between gap-3">
                        <div>
                          <span className="font-semibold text-slate-800">{h.usuario_nome}: </span>
                          <span className="text-slate-600">{h.detalhes}</span>
                        </div>
                        <span className="text-[10px] text-slate-400 font-mono shrink-0">
                          {formatBrasiliaDateTime(h.data_registro)}
                        </span>
                      </div>
                    ))
                  ) : (
                    <div className="py-2 text-slate-400 text-center text-[11px]">
                      Nenhum histórico registrado até o momento.
                    </div>
                  )}
                </div>
              </div>

              {/* Modal de Confirmação do Impacto no Saldo (A.3) */}
              {isConfirmingImpacto && (
                <div className="p-4 bg-teal-50 border border-teal-300 rounded-xl space-y-3 animate-fadeIn">
                  <div className="flex items-center gap-2 text-teal-900 font-bold">
                    <AlertTriangle className="w-4 h-4 text-amber-600" />
                    <span>Confirmar Impacto no Saldo de Estoque</span>
                  </div>
                  <p className="text-xs text-teal-800">
                    Como as movimentações são imutáveis, a confirmação gerará automaticamente um estorno dos
                    lançamentos anteriores e nova entrada com os valores corrigidos:
                  </p>
                  <ul className="list-disc pl-5 space-y-1 text-xs text-slate-700">
                    {impactoSummary.map((item, idx) => (
                      <li key={idx}>{item}</li>
                    ))}
                  </ul>
                  <div className="flex items-center justify-end gap-2 pt-2 border-t border-teal-200">
                    <button
                      type="button"
                      onClick={() => setIsConfirmingImpacto(false)}
                      className="px-3 py-1.5 bg-white border border-slate-300 rounded text-xs font-semibold text-slate-700 hover:bg-slate-100 cursor-pointer"
                    >
                      Voltar e Ajustar
                    </button>
                    <button
                      type="button"
                      disabled={isProcessingAction}
                      onClick={handleSalvarCorrecaoNota}
                      className="px-4 py-1.5 bg-teal-700 hover:bg-teal-800 text-white rounded text-xs font-bold shadow cursor-pointer disabled:opacity-50"
                    >
                      {isProcessingAction ? 'Processando...' : 'Confirmar e Gravar Correções'}
                    </button>
                  </div>
                </div>
              )}
            </div>

            {/* Rodapé com Botões de Ação do Detalhe (A.4) */}
            <div className="px-5 py-3 bg-slate-50 border-t border-slate-200 flex flex-wrap items-center justify-between gap-3 shrink-0">
              <div className="flex items-center gap-2">
                {detalheNota.situacao === 'ABERTA' ? (
                  <button
                    type="button"
                    disabled={isProcessingAction}
                    onClick={() => setIsConfirmingFechar(true)}
                    className="px-4 py-2 bg-rose-600 hover:bg-rose-700 active:bg-rose-800 text-white font-bold rounded text-xs flex items-center gap-1.5 shadow uppercase tracking-wide cursor-pointer disabled:opacity-50"
                  >
                    <Lock className="w-4 h-4" />
                    <span>FECHAR NOTA FISCAL</span>
                  </button>
                ) : (
                  <button
                    type="button"
                    disabled={isProcessingAction}
                    onClick={() => setIsConfirmingReabrir(true)}
                    className="px-4 py-2 bg-amber-600 hover:bg-amber-700 active:bg-amber-800 text-white font-bold rounded text-xs flex items-center gap-1.5 shadow uppercase tracking-wide cursor-pointer disabled:opacity-50"
                  >
                    <Unlock className="w-4 h-4" />
                    <span>REABRIR NOTA FISCAL</span>
                  </button>
                )}
              </div>

              <div className="flex items-center gap-2">
                {isEditingNota ? (
                  <>
                    <button
                      type="button"
                      onClick={() => {
                        setIsEditingNota(false);
                        setIsConfirmingImpacto(false);
                        carregarDetalheNota(detalheNota.id);
                      }}
                      className="px-3.5 py-2 bg-white border border-slate-300 rounded text-xs font-semibold text-slate-700 hover:bg-slate-100 cursor-pointer"
                    >
                      Cancelar Edição
                    </button>
                    <button
                      type="button"
                      disabled={isProcessingAction}
                      onClick={isConfirmingImpacto ? handleSalvarCorrecaoNota : handlePrepararImpacto}
                      className="px-4 py-2 bg-teal-600 hover:bg-teal-700 text-white rounded text-xs font-bold shadow flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                    >
                      <Save className="w-4 h-4" />
                      <span>{isConfirmingImpacto ? 'Confirmar e Gravar Correções' : 'Verificar Impacto e Gravar'}</span>
                    </button>
                  </>
                ) : (
                  <button
                    type="button"
                    onClick={() => setSelectedNotaId(null)}
                    className="px-4 py-2 bg-white border border-slate-300 rounded text-xs font-semibold text-slate-700 hover:bg-slate-100 inline-flex items-center gap-1.5 cursor-pointer"
                  >
                    <ArrowLeft className="w-4 h-4" />
                    <span>Voltar para Listagem</span>
                  </button>
                )}
              </div>
            </div>
        </div>
      )}

      {/* ========================================================================= */}
      {/* 3. PAINEL EM TELA CHEIA: CRIAÇÃO DE NOVA NOTA FISCAL                      */}
      {/* ========================================================================= */}
      {isNewNotaOpen && (
        <div className="w-full flex-1 flex flex-col bg-white rounded-xl border border-slate-200 shadow-sm overflow-hidden animate-fadeIn">
          <div className="px-6 py-4 bg-slate-50 border-b border-slate-200 flex flex-wrap items-center justify-between gap-3 shrink-0">
            <div className="flex items-center gap-3">
              <div className="p-2.5 bg-teal-100 text-teal-800 rounded-xl">
                <PackagePlus className="w-5 h-5" />
              </div>
              <div>
                <h2 className="text-base font-bold text-slate-900">Registrar Entrada por Nota Fiscal</h2>
                <p className="text-xs text-slate-500">
                  Abertura da Nota Fiscal com lote, validade e múltiplos itens no Código Único de Estoque
                </p>
              </div>
            </div>

            <div className="flex items-center gap-2">
              {hasSavedDraft && (
                <button
                  type="button"
                  onClick={() => {
                    draft.discardDraft();
                    handleAbrirNovaNota(true);
                  }}
                  className="px-3 py-2 text-xs font-semibold text-rose-700 bg-rose-50 hover:bg-rose-100 rounded-lg border border-rose-200 inline-flex items-center gap-1.5 cursor-pointer"
                  title="Limpar rascunho atual e iniciar nova nota em branco"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                  <span>Limpar Rascunho</span>
                </button>
              )}

              <button
                type="button"
                onClick={() => {
                  setIsNewNotaOpen(false);
                  if (setIsCreateModalOpen) setIsCreateModalOpen(false);
                }}
                className="px-3.5 py-2 text-xs font-semibold text-slate-700 bg-white hover:bg-slate-100 rounded-lg border border-slate-300 inline-flex items-center gap-1.5 cursor-pointer"
              >
                <ArrowLeft className="w-4 h-4" />
                <span>Voltar para Listagem</span>
              </button>
            </div>
          </div>

          <form onSubmit={handleSalvarNovaNota} className="flex-1 flex flex-col justify-between text-xs">
            <div className="flex-1 p-6 space-y-5">
              {/* Banner de Rascunho Detectado */}
              <FormDraftResumeBanner
                hasDraft={draft.hasDraft}
                draftDate={draft.draftDate}
                onApply={() => draft.applyDraft(false, draft.draftData)}
                onDiscard={() => {
                  draft.discardDraft();
                  handleAbrirNovaNota(true);
                }}
                formTitle="lançamento de nota fiscal"
              />

              {/* Cabeçalho em largura total */}
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-12 gap-4 bg-slate-50/70 p-4 rounded-xl border border-slate-200">
                <div className="lg:col-span-2">
                  <label className="block text-[11px] font-bold text-slate-600 uppercase tracking-wider mb-1">
                    Número da NF / Documento *
                  </label>
                  <input
                    type="text"
                    required
                    value={newNotaDoc}
                    onChange={(e) => setNewNotaDoc(e.target.value.toUpperCase())}
                    placeholder="ex: NF-58492"
                    className="w-full px-3 py-2 bg-white border border-slate-300 rounded text-xs font-mono font-bold"
                  />
                </div>

                <div className="lg:col-span-4">
                  <label className="block text-[11px] font-bold text-slate-600 uppercase tracking-wider mb-1">
                    Fornecedor / Entidade Homologada *
                  </label>
                  <SearchableSelect
                    options={fornecedoresOptions}
                    value={newNotaFornecedorId}
                    onChange={(val) => setNewNotaFornecedorId(Number(val))}
                    placeholder="Busque por código, razão social ou CNPJ..."
                  />
                </div>

                <div className="lg:col-span-3">
                  <label className="block text-[11px] font-bold text-slate-600 uppercase tracking-wider mb-1">
                    Centro de Custo (Local de Estocagem) *
                  </label>
                  <SearchableSelect
                    options={centrosCustoOptions}
                    value={newNotaCentroCustoId}
                    onChange={(val) => setNewNotaCentroCustoId(Number(val))}
                    placeholder="Selecione o centro de custo..."
                  />
                </div>

                <div className="lg:col-span-3">
                  <label className="block text-[11px] font-bold text-slate-600 uppercase tracking-wider mb-1">
                    Observações de Recebimento
                  </label>
                  <input
                    type="text"
                    value={newNotaObservacao}
                    onChange={(e) => setNewNotaObservacao(e.target.value)}
                    placeholder="Condições de transporte, conferência de temperatura..."
                    className="w-full px-3 py-2 bg-white border border-slate-300 rounded text-xs"
                  />
                </div>
              </div>

              {/* Itens da Nota Fiscal */}
              <div className="space-y-4">
                <div className="flex items-center justify-between">
                  <span className="text-[11px] font-bold uppercase tracking-wider text-slate-700 flex items-center gap-2">
                    <PackagePlus className="w-4 h-4 text-[#00237D]" />
                    <span>Formulário de Inclusão de Item ({newNotaItens.length} no total)</span>
                  </span>
                  {newNotaItens.length > 1 && (
                    <span className="text-[10px] text-emerald-800 font-bold bg-emerald-50 border border-emerald-200 px-2 py-0.5 rounded-full">
                      {newNotaItens.length - 1} item(ns) salvos na lista abaixo
                    </span>
                  )}
                </div>

                {/* 1. FORMULÁRIO DE ITEM FIXO NA PARTE SUPERIOR */}
                {(() => {
                  const activeItemIndex = newNotaItens.findIndex((it) => expandedItemIds[it.tempId]);
                  const actualIndex = activeItemIndex >= 0 ? activeItemIndex : newNotaItens.length - 1;
                  const item = newNotaItens[actualIndex] || newNotaItens[0];

                  if (!item) return null;

                  const prod = produtos.find((p) => Number(p.id) === Number(item.produto_id));
                  const prodLabel = prod
                    ? `${prod.codigo} - ${prod.nome}`
                    : item.produto_codigo && item.produto_nome
                    ? `${item.produto_codigo} - ${item.produto_nome}`
                    : null;
                  const prodUnidade = prod?.unidade_medida || item.unidade_medida || 'UN';
                  const exigeLote = prod?.controla_validade === 1;
                  const unitarioCalc =
                    Number(item.quantidade) > 0 && Number(item.valor_total) > 0
                      ? Number(item.valor_total) / Number(item.quantidade)
                      : Number(item.valor_unitario) || 0;

                  return (
                    <div className="p-3.5 bg-slate-50/90 border-2 border-[#00237D]/30 rounded-xl shadow-xs space-y-3">
                      <div className="flex items-center justify-between pb-2 border-b border-slate-200">
                        <div className="flex items-center gap-2">
                          <span className="px-2 py-0.5 bg-[#00237D] text-white font-bold font-mono text-[10px] rounded uppercase">
                            ITEM ATIVO #{actualIndex + 1}
                          </span>
                          <span className="text-xs font-bold text-slate-900">
                            {prodLabel || 'Preencha os dados do produto para incluir na nota'}
                          </span>
                        </div>

                        {newNotaItens.length > 1 && (
                          <button
                            type="button"
                            onClick={() => handleRemoveItemFromNewNota(item.tempId)}
                            className="text-rose-600 hover:text-rose-800 text-xs font-semibold flex items-center gap-1 cursor-pointer"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                            <span>Remover Este Item</span>
                          </button>
                        )}
                      </div>

                      <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-6 gap-2.5">
                        <div className="md:col-span-3">
                          <label className="block text-[10px] font-bold text-slate-600 uppercase tracking-wider mb-0.5">
                            Produto (Código Único de Estoque) *
                          </label>
                          <SearchableSelect
                            options={produtosOptions}
                            value={item.produto_id}
                            onChange={(val) => {
                              const pId = Number(val);
                              const pObj = produtos.find((p) => Number(p.id) === pId);
                              const pUnit = round4(pObj?.valor_unitario || pObj?.custo_unitario || 0);
                              setNewNotaItens((prev) =>
                                prev.map((it, idx) => {
                                  if (idx !== actualIndex) return it;
                                  const qtd = round4(Number(it.quantidade) || 1);
                                  const nextTotal =
                                    Number(it.valor_total) > 0 && pUnit === 0
                                      ? Number(it.valor_total)
                                      : round4(qtd * pUnit);
                                  return {
                                    ...it,
                                    produto_id: pId,
                                    produto_codigo: pObj?.codigo || it.produto_codigo,
                                    produto_nome: pObj?.nome || it.produto_nome,
                                    unidade_medida: pObj?.unidade_medida || it.unidade_medida,
                                    valor_unitario: pUnit,
                                    valor_total: nextTotal > 0 ? nextTotal : ('' as any),
                                  };
                                })
                              );
                            }}
                            placeholder="Digite código ou nome do produto..."
                          />
                        </div>

                        <div>
                          <label className="block text-[10px] font-bold text-slate-600 uppercase tracking-wider mb-0.5">
                            Lote {exigeLote ? '*' : '(Opcional)'}
                          </label>
                          <input
                            type="text"
                            value={item.numero_lote}
                            onChange={(e) => {
                              const novoLote = e.target.value.toUpperCase();
                              setNewNotaItens((prev) =>
                                prev.map((it, idx) =>
                                  idx === actualIndex ? { ...it, numero_lote: novoLote } : it
                                )
                              );
                            }}
                            className="w-full px-2 py-1.5 bg-white border border-slate-300 rounded font-mono text-xs uppercase"
                            placeholder={exigeLote ? 'LOTE' : 'SEM LOTE'}
                          />
                        </div>

                        <div>
                          <label className="block text-[10px] font-bold text-slate-600 uppercase tracking-wider mb-0.5">
                            Validade {exigeLote ? '*' : '(Opcional)'}
                          </label>
                          <input
                            type="date"
                            value={item.data_validade}
                            onChange={(e) => {
                              const novaVal = e.target.value;
                              setNewNotaItens((prev) =>
                                prev.map((it, idx) =>
                                  idx === actualIndex ? { ...it, data_validade: novaVal } : it
                                )
                              );
                            }}
                            className="w-full px-2 py-1.5 bg-white border border-slate-300 rounded text-xs"
                          />
                        </div>

                        <div>
                          <label className="block text-[10px] font-bold text-slate-600 uppercase tracking-wider mb-0.5">
                            Quantidade ({prodUnidade}) *
                          </label>
                          <input
                            type="number"
                            min="0.0001"
                            step="any"
                            value={item.quantidade || ''}
                            onChange={(e) => {
                              const val = e.target.value;
                              const q = val === '' ? ('' as any) : round4(parseDecimal(val, 0));
                              setNewNotaItens((prev) =>
                                prev.map((it, idx) => {
                                  if (idx !== actualIndex) return it;
                                  const nextUnit =
                                    it.valor_total && Number(q) > 0
                                      ? round4(Number(it.valor_total) / Number(q))
                                      : it.valor_unitario;
                                  return {
                                    ...it,
                                    quantidade: q,
                                    valor_unitario: nextUnit,
                                  };
                                })
                              );
                            }}
                            placeholder="0"
                            className="w-full px-2 py-1.5 bg-white border border-slate-300 rounded font-mono font-bold text-right text-xs"
                          />
                        </div>

                        <div className="md:col-span-3">
                          <label className="block text-[10px] font-bold text-slate-600 uppercase tracking-wider mb-0.5">
                            Marca / Nomenclatura na NF (Opcional)
                          </label>
                          <input
                            type="text"
                            value={item.marca}
                            onChange={(e) => {
                              const novaMarca = e.target.value;
                              setNewNotaItens((prev) =>
                                prev.map((it, idx) =>
                                  idx === actualIndex ? { ...it, marca: novaMarca } : it
                                )
                              );
                            }}
                            placeholder="ex: Cremer, Descarpack..."
                            className="w-full px-2 py-1.5 bg-white border border-slate-300 rounded text-xs"
                          />
                        </div>

                        <div className="md:col-span-3">
                          <div className="flex items-center justify-between mb-0.5">
                            <label className="block text-[10px] font-bold text-slate-700 uppercase tracking-wider">
                              Custo Total da NF (R$) *
                            </label>
                            {Number(item.quantidade) > 0 && Number(item.valor_total) > 0 && (
                              <span className="text-[10px] font-mono text-[#00237D] font-bold bg-blue-50 px-1.5 py-0.5 rounded border border-blue-200">
                                Unit.: {formatCurrency4(unitarioCalc)} / {prodUnidade}
                              </span>
                            )}
                          </div>
                          <input
                            type="number"
                            step="0.0001"
                            min="0"
                            value={item.valor_total || ''}
                            onChange={(e) => {
                              const val = e.target.value;
                              const tot = val === '' ? ('' as any) : round4(parseDecimal(val, 0));
                              setNewNotaItens((prev) =>
                                prev.map((it, idx) => {
                                  if (idx !== actualIndex) return it;
                                  const q = round4(Number(it.quantidade) || 0);
                                  const nextUnit = q > 0 && tot ? round4(Number(tot) / q) : 0;
                                  return {
                                    ...it,
                                    valor_total: tot,
                                    valor_unitario: nextUnit,
                                  };
                                })
                              );
                            }}
                            placeholder="0,00"
                            className="w-full px-2 py-1.5 bg-white border border-slate-300 rounded font-mono font-bold text-right text-xs text-slate-900 focus:border-[#00237D] focus:ring-1 focus:ring-[#00237D]"
                          />
                          <div className="mt-1 flex items-center justify-between text-[10px] text-slate-500">
                            <span>Calculado automaticamente: Custo Total ÷ Quantidade</span>
                            <span className="font-mono text-slate-700 font-semibold">
                              Unitário: R$ {unitarioCalc.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 4 })}
                            </span>
                          </div>
                        </div>
                      </div>

                      {/* Botão de Adicionar / Confirmar Item Fixo no Topo */}
                      <div className="pt-2 border-t border-slate-200">
                        <button
                          type="button"
                          onClick={handleAddNewItemToNewNota}
                          className="w-full py-2 px-4 text-xs font-bold text-[#00237D] bg-blue-50 hover:bg-blue-100 border-2 border-dashed border-blue-300 hover:border-blue-500 rounded-xl inline-flex items-center justify-center gap-2 transition-all cursor-pointer shadow-2xs active:scale-[0.99]"
                        >
                          <Plus className="w-4 h-4 text-[#00237D]" />
                          <span>+ INCLUIR ESTE ITEM E ADICIONAR OUTRO ITEM À NOTA FISCAL</span>
                        </button>
                      </div>
                    </div>
                  );
                })()}

                {/* 2. LISTA DE ITENS CRIADA E ALIMENTADA ABAIXO */}
                <div className="space-y-2 pt-1">
                  <div className="text-[11px] font-bold text-slate-700 uppercase tracking-wider flex items-center justify-between">
                    <span>Itens Inseridos na Nota Fiscal ({newNotaItens.length})</span>
                    <span className="text-[10px] text-slate-500 font-normal">
                      (clique no item para editar no formulário superior)
                    </span>
                  </div>

                  <div className="space-y-2 max-h-[220px] overflow-y-auto pr-1">
                    {newNotaItens.map((item, index) => {
                      const prod = produtos.find((p) => Number(p.id) === Number(item.produto_id));
                      const prodLabel = prod
                        ? `${prod.codigo} - ${prod.nome}`
                        : item.produto_codigo && item.produto_nome
                        ? `${item.produto_codigo} - ${item.produto_nome}`
                        : null;
                      const prodUnidade = prod?.unidade_medida || item.unidade_medida || 'UN';
                      const isActive = expandedItemIds[item.tempId];

                      return (
                        <div
                          key={item.tempId}
                          onClick={() => setExpandedItemIds({ [item.tempId]: true })}
                          className={`p-2.5 rounded-xl border transition-all cursor-pointer flex flex-wrap items-center justify-between gap-2 text-xs shadow-2xs ${
                            isActive
                              ? 'bg-blue-50/90 border-[#00237D] ring-2 ring-blue-100'
                              : 'bg-white hover:bg-slate-50 border-slate-200 hover:border-slate-300'
                          }`}
                        >
                          <div className="flex items-center gap-2.5 min-w-0 flex-1">
                            <span className={`px-2 py-0.5 font-bold font-mono text-[10px] rounded shrink-0 ${
                              isActive ? 'bg-[#00237D] text-white' : 'bg-slate-100 text-slate-700'
                            }`}>
                              #{index + 1}
                            </span>
                            <div className="truncate min-w-0 flex items-center gap-1.5">
                              <span className="font-bold text-slate-800 truncate">
                                {prodLabel || 'Aguardando preenchimento...'}
                              </span>
                              {item.marca && (
                                <span className="text-[11px] text-slate-500 font-normal truncate hidden sm:inline">
                                  ({item.marca})
                                </span>
                              )}
                            </div>
                          </div>

                          <div className="flex items-center gap-2 shrink-0 text-[11px] font-mono">
                            <span className="hidden sm:inline-block bg-slate-50 px-2 py-0.5 rounded border border-slate-200 text-slate-600">
                              Lote: <strong className="text-slate-800">{item.numero_lote || 'SEM LOTE'}</strong>
                            </span>
                            <span className="hidden md:inline-block bg-slate-50 px-2 py-0.5 rounded border border-slate-200 text-slate-600">
                              Val: <strong className="text-slate-800">{item.data_validade ? formatDataValidade(item.data_validade) : '—'}</strong>
                            </span>
                            <span className="bg-slate-50 px-2 py-0.5 rounded border border-slate-200 text-slate-700">
                              Qtd: <strong className="text-teal-900">{item.quantidade || 0} {prodUnidade}</strong>
                            </span>
                            <span className="bg-blue-50 text-[#00237D] px-2 py-0.5 rounded border border-blue-200 font-bold">
                              R$ {item.valor_total ? Number(item.valor_total).toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : '0,00'}
                            </span>

                            <div className="flex items-center gap-1 pl-1 border-l border-slate-200">
                              {newNotaItens.length > 1 && (
                                <button
                                  type="button"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    handleRemoveItemFromNewNota(item.tempId);
                                  }}
                                  className="p-1 text-rose-500 hover:text-rose-700 hover:bg-rose-50 rounded cursor-pointer"
                                  title="Remover item"
                                >
                                  <Trash2 className="w-3.5 h-3.5" />
                                </button>
                              )}
                              {isActive && (
                                <span className="text-[10px] font-bold text-[#00237D] bg-blue-100 px-1.5 py-0.5 rounded">
                                  Editando no topo
                                </span>
                              )}
                            </div>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              </div>
              </div>

              {/* Botões do Formulário de Criação com Rascunho (Fixo no Rodapé do Modal) */}
              <div className="px-5 py-3 bg-slate-50 border-t border-slate-200 flex flex-wrap items-center justify-between gap-2 shrink-0">
                <div className="flex items-center gap-2">
                  <FormDraftStatusIndicator
                    status={draft.draftStatus}
                    lastSavedFormatted={draft.lastSavedFormatted}
                    errorMessage={draft.errorMessage}
                  />
                </div>

                <div className="flex items-center gap-2">
                  <FormDraftSaveButton
                    onSaveManual={handleSalvarRascunhoManual}
                    isSaving={draft.draftStatus === 'salvando'}
                  />

                  <button
                    type="button"
                    onClick={() => {
                      setIsNewNotaOpen(false);
                      if (setIsCreateModalOpen) setIsCreateModalOpen(false);
                    }}
                    className="px-4 py-2 bg-white border border-slate-300 rounded text-xs font-semibold text-slate-700 hover:bg-slate-100 cursor-pointer"
                  >
                    Cancelar
                  </button>

                  <button
                    type="submit"
                    disabled={isProcessingAction}
                    className="px-5 py-2 bg-emerald-600 hover:bg-emerald-700 text-white font-bold rounded text-xs shadow flex items-center gap-1.5 uppercase tracking-wide cursor-pointer disabled:opacity-50"
                  >
                    <Save className="w-4 h-4" />
                    <span>{isProcessingAction ? 'Gravando...' : 'Gravar Entrada da Nota'}</span>
                  </button>
                </div>
              </div>
          </form>
        </div>
      )}

      {/* Modal de Impressão Direta / Visualização PDF */}
      <PdfPrintModal pdfDoc={pdfPreviewDoc} onClose={() => setPdfPreviewDoc(null)} />
    </div>
  );
};

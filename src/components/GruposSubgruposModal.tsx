import React, { useState, useMemo, useEffect } from 'react';
import {
  FolderTree,
  Plus,
  Trash2,
  X,
  Layers,
  CheckCircle2,
  AlertCircle,
  AlertTriangle,
  Edit2,
  ArrowLeftRight,
  List,
  Search,
  Maximize2,
  Minimize2,
  GitMerge,
  ArrowUpDown,
  Loader2,
  RotateCcw,
  ShieldAlert,
  Info,
  Activity,
  ChevronLeft,
  ChevronRight,
  Lock,
} from 'lucide-react';
import type { GrupoProduto, SubgrupoProduto, Usuario, TipoProduto } from '../types/index.ts';
import { getAuthHeaders } from '../utils/apiUtils.ts';
import { useToast } from '../context/ToastContext.tsx';
import { TransferirProdutosGrupoModal } from './TransferirProdutosGrupoModal.tsx';
import { UnificarGruposModal } from './UnificarGruposModal.tsx';

interface GruposSubgruposModalProps {
  isOpen: boolean;
  onClose: () => void;
  grupos: GrupoProduto[];
  subgrupos: SubgrupoProduto[];
  onUpdated: () => void;
  canEdit: boolean;
  currentUser?: Usuario | null;
}

function makeModalIdempotencyKey(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

export const GruposSubgruposModal: React.FC<GruposSubgruposModalProps> = ({
  isOpen,
  onClose,
  grupos,
  subgrupos,
  onUpdated,
  canEdit,
  currentUser = null,
}) => {
  const { toast } = useToast();

  const [activeTab, setActiveTab] = useState<'grupos' | 'subgrupos'>('grupos');
  const [isMaximized, setIsMaximized] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  // Formulário Novo Grupo
  const [novoGrupoCodigo, setNovoGrupoCodigo] = useState('');
  const [novoGrupoNome, setNovoGrupoNome] = useState('');
  const [novoGrupoTipo, setNovoGrupoTipo] = useState<TipoProduto>('consumivel');

  // Formulário Novo Subgrupo
  const [novoSubgrupoGrupoId, setNovoSubgrupoGrupoId] = useState<string>('');
  const [novoSubgrupoCodigo, setNovoSubgrupoCodigo] = useState('');
  const [novoSubgrupoNome, setNovoSubgrupoNome] = useState('');

  // Filtros e ordenação da aba GRUPOS (§13)
  const [buscaGrupo, setBuscaGrupo] = useState('');
  const [filtroTipoGrupo, setFiltroTipoGrupo] = useState<'todos' | 'consumivel' | 'nao_consumivel'>('todos');
  const [filtroVinculoProdGrupo, setFiltroVinculoProdGrupo] = useState<'todos' | 'com_produtos' | 'sem_produtos'>('todos');
  const [filtroVinculoSubGrupo, setFiltroVinculoSubGrupo] = useState<'todos' | 'com_subgrupos' | 'sem_subgrupos'>('todos');
  const [sortGrupoField, setSortGrupoField] = useState<'nome' | 'codigo' | 'produtos'>('nome');
  const [sortGrupoDir, setSortGrupoDir] = useState<'asc' | 'desc'>('asc');

  // Filtros e ordenação da aba SUBGRUPOS (§13)
  const [buscaSubgrupo, setBuscaSubgrupo] = useState('');
  const [filtroPaiSubgrupo, setFiltroPaiSubgrupo] = useState<string>('todos');
  const [filtroVinculoProdSubgrupo, setFiltroVinculoProdSubgrupo] = useState<'todos' | 'com_produtos' | 'sem_produtos'>('todos');
  const [sortSubgrupoField, setSortSubgrupoField] = useState<'nome' | 'codigo' | 'grupo'>('grupo');
  const [sortSubgrupoDir, setSortSubgrupoDir] = useState<'asc' | 'desc'>('asc');

  // Modal de Edição de Grupo (§3 / Etapa 04)
  const [editingGrupo, setEditingGrupo] = useState<GrupoProduto | null>(null);
  const [editGrupoCodigo, setEditGrupoCodigo] = useState('');
  const [editGrupoNome, setEditGrupoNome] = useState('');
  const [editGrupoTipo, setEditGrupoTipo] = useState<TipoProduto>('consumivel');
  const [editGrupoImpacto, setEditGrupoImpacto] = useState<any | null>(null);
  const [editGrupoError, setEditGrupoError] = useState<string | null>(null);
  const [editGrupoRecoverable, setEditGrupoRecoverable] = useState(false);
  const [editGrupoIdempKey, setEditGrupoIdempKey] = useState('');

  // Modal de Edição de Subgrupo (§4 / Etapa 04)
  const [editingSubgrupo, setEditingSubgrupo] = useState<SubgrupoProduto | null>(null);
  const [editSubgrupoCodigo, setEditSubgrupoCodigo] = useState('');
  const [editSubgrupoNome, setEditSubgrupoNome] = useState('');
  const [editSubgrupoError, setEditSubgrupoError] = useState<string | null>(null);
  const [editSubgrupoRecoverable, setEditSubgrupoRecoverable] = useState(false);
  const [editSubgrupoIdempKey, setEditSubgrupoIdempKey] = useState('');

  // Modal de Transferência de Subgrupo entre Grupos (§7)
  const [transferSubgrupoTarget, setTransferSubgrupoTarget] = useState<SubgrupoProduto | null>(null);
  const [transferSubgrupoDestGrupoId, setTransferSubgrupoDestGrupoId] = useState<string>('');
  const [transferSubgrupoPreview, setTransferSubgrupoPreview] = useState<any | null>(null);
  const [isLoadingSubgrupoPreview, setIsLoadingSubgrupoPreview] = useState(false);
  const [transferSubgrupoError, setTransferSubgrupoError] = useState<string | null>(null);
  const [transferSubgrupoIdempKey, setTransferSubgrupoIdempKey] = useState('');

  // Modal de Exclusão Segura sem window.confirm (§9)
  const [deleteDialog, setDeleteDialog] = useState<{
    kind: 'grupo' | 'subgrupo';
    grupo?: GrupoProduto;
    subgrupo?: SubgrupoProduto;
    blockedMessage?: string | null;
  } | null>(null);

  // Modal de Transferência / Visualização de Produtos (§5 e §6)
  const [transferProdutosModal, setTransferProdutosModal] = useState<{
    isOpen: boolean;
    mode: 'transfer' | 'view';
    grupo: GrupoProduto | null;
    subgrupoFilterId: number | null;
  }>({
    isOpen: false,
    mode: 'transfer',
    grupo: null,
    subgrupoFilterId: null,
  });

  // Modal de Unificação de Grupos Duplicados (§8)
  const [unificarModalOpen, setUnificarModalOpen] = useState(false);
  const [unificarInitialOrigemId, setUnificarInitialOrigemId] = useState<number | null>(null);

  // Modal de Diagnóstico Somente Leitura (Acesso Administrativo — Etapa 03 §4)
  const [diagnosticoModalOpen, setDiagnosticoModalOpen] = useState(false);
  const [diagnosticoData, setDiagnosticoData] = useState<any | null>(null);
  const [diagnosticoLoading, setDiagnosticoLoading] = useState(false);
  const [diagnosticoError, setDiagnosticoError] = useState<string | null>(null);
  const [diagnosticoPage, setDiagnosticoPage] = useState(1);
  const [diagnosticoAreaFilter, setDiagnosticoAreaFilter] = useState('todas');
  const [diagnosticoTipoFilter, setDiagnosticoTipoFilter] = useState('todos');

  const isAdmin = Boolean(
    currentUser && (currentUser.perfil === 'admin' || currentUser.perfil === 'ti_dpo')
  );

  // Carrega diagnóstico somente leitura ao abrir ou paginar/filtrar
  useEffect(() => {
    const loadDiagnostico = async () => {
      if (!diagnosticoModalOpen || !isAdmin) return;
      try {
        setDiagnosticoLoading(true);
        setDiagnosticoError(null);
        const qs = new URLSearchParams({
          page: String(diagnosticoPage),
          page_size: '20',
          area_filtro: diagnosticoAreaFilter,
          tipo: diagnosticoTipoFilter,
        });
        const res = await fetch(`/api/grupos-produtos/diagnostico-divergencias?${qs.toString()}`, {
          headers: getAuthHeaders(),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          throw new Error(data.error || 'Erro ao consultar diagnóstico do catálogo.');
        }
        setDiagnosticoData(data);
      } catch (err: any) {
        setDiagnosticoError(err.message || 'Falha ao carregar diagnóstico de divergências.');
      } finally {
        setDiagnosticoLoading(false);
      }
    };
    loadDiagnostico();
  }, [diagnosticoModalOpen, isAdmin, diagnosticoPage, diagnosticoAreaFilter, diagnosticoTipoFilter]);

  // Carrega impacto detalhado ao abrir modal de Edição de Grupo
  useEffect(() => {
    const loadImpacto = async () => {
      if (!editingGrupo) {
        setEditGrupoImpacto(null);
        return;
      }
      try {
        const res = await fetch(`/api/grupos-produtos/${editingGrupo.id}/impacto`, {
          headers: getAuthHeaders(),
        });
        if (res.ok) {
          const data = await res.json().catch(() => null);
          setEditGrupoImpacto(data);
        }
      } catch {
        setEditGrupoImpacto(null);
      }
    };
    loadImpacto();
  }, [editingGrupo]);

  // Carrega prévia ao selecionar grupo de destino na Transferência de Subgrupo (§7)
  useEffect(() => {
    const loadPreviewSg = async () => {
      if (!transferSubgrupoTarget) {
        setTransferSubgrupoPreview(null);
        return;
      }
      try {
        setIsLoadingSubgrupoPreview(true);
        setTransferSubgrupoError(null);
        const qs = new URLSearchParams();
        if (transferSubgrupoDestGrupoId) {
          qs.set('grupo_destino_id', transferSubgrupoDestGrupoId);
        }
        const res = await fetch(
          `/api/subgrupos-produtos/${transferSubgrupoTarget.id}/preview-transferencia?${qs.toString()}`,
          { headers: getAuthHeaders() }
        );
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          throw new Error(data.error || 'Erro ao carregar prévia de transferência do subgrupo.');
        }
        setTransferSubgrupoPreview(data);
      } catch (err: any) {
        setTransferSubgrupoError(err.message || 'Falha ao consultar prévia.');
      } finally {
        setIsLoadingSubgrupoPreview(false);
      }
    };
    loadPreviewSg();
  }, [transferSubgrupoTarget, transferSubgrupoDestGrupoId]);

  const filteredGrupos = useMemo(() => {
    const term = buscaGrupo.trim().toUpperCase();
    const list = grupos.filter((g) => {
      if (term) {
        const matchNome = (g.nome || '').toUpperCase().includes(term);
        const matchCod = (g.codigo || '').toUpperCase().includes(term);
        if (!matchNome && !matchCod) return false;
      }
      if (filtroTipoGrupo !== 'todos' && g.tipo_padrao !== filtroTipoGrupo) {
        return false;
      }
      const totalProd = g.total_produtos_global ?? g.total_produtos ?? 0;
      if (filtroVinculoProdGrupo === 'com_produtos' && totalProd === 0) return false;
      if (filtroVinculoProdGrupo === 'sem_produtos' && totalProd > 0) return false;

      const totalSg = g.total_subgrupos ?? subgrupos.filter((s) => s.grupo_id === g.id).length;
      if (filtroVinculoSubGrupo === 'com_subgrupos' && totalSg === 0) return false;
      if (filtroVinculoSubGrupo === 'sem_subgrupos' && totalSg > 0) return false;

      return true;
    });

    return [...list].sort((a, b) => {
      let cmp = 0;
      if (sortGrupoField === 'codigo') {
        cmp = String(a.codigo || '').localeCompare(String(b.codigo || ''), 'pt-BR');
      } else if (sortGrupoField === 'produtos') {
        const pa = a.total_produtos_global ?? a.total_produtos ?? 0;
        const pb = b.total_produtos_global ?? b.total_produtos ?? 0;
        cmp = pa - pb;
      } else {
        cmp = String(a.nome || '').localeCompare(String(b.nome || ''), 'pt-BR');
      }
      return sortGrupoDir === 'asc' ? cmp : -cmp;
    });
  }, [
    grupos,
    subgrupos,
    buscaGrupo,
    filtroTipoGrupo,
    filtroVinculoProdGrupo,
    filtroVinculoSubGrupo,
    sortGrupoField,
    sortGrupoDir,
  ]);

  const filteredSubgrupos = useMemo(() => {
    const term = buscaSubgrupo.trim().toUpperCase();
    const list = subgrupos.filter((sg) => {
      if (term) {
        const matchNome = (sg.nome || '').toUpperCase().includes(term);
        const matchCod = (sg.codigo || '').toUpperCase().includes(term);
        const matchGrupo = (sg.grupo_nome || '').toUpperCase().includes(term);
        if (!matchNome && !matchCod && !matchGrupo) return false;
      }
      if (filtroPaiSubgrupo === 'sem_grupo') {
        if (sg.grupo_id) return false;
      } else if (filtroPaiSubgrupo !== 'todos') {
        if (Number(sg.grupo_id || 0) !== Number(filtroPaiSubgrupo)) return false;
      }

      const totalProd = sg.total_produtos_global ?? sg.total_produtos ?? 0;
      if (filtroVinculoProdSubgrupo === 'com_produtos' && totalProd === 0) return false;
      if (filtroVinculoProdSubgrupo === 'sem_produtos' && totalProd > 0) return false;

      return true;
    });

    return [...list].sort((a, b) => {
      let cmp = 0;
      if (sortSubgrupoField === 'codigo') {
        cmp = String(a.codigo || '').localeCompare(String(b.codigo || ''), 'pt-BR');
      } else if (sortSubgrupoField === 'nome') {
        cmp = String(a.nome || '').localeCompare(String(b.nome || ''), 'pt-BR');
      } else {
        cmp =
          String(a.grupo_nome || '').localeCompare(String(b.grupo_nome || ''), 'pt-BR') ||
          String(a.nome || '').localeCompare(String(b.nome || ''), 'pt-BR');
      }
      return sortSubgrupoDir === 'asc' ? cmp : -cmp;
    });
  }, [
    subgrupos,
    buscaSubgrupo,
    filtroPaiSubgrupo,
    filtroVinculoProdSubgrupo,
    sortSubgrupoField,
    sortSubgrupoDir,
  ]);

  if (!isOpen) return null;

  // ============================================================================
  // HANDLERS DE CADASTRO, EDIÇÃO, TRANSFERÊNCIA DE SUBGRUPO E EXCLUSÃO SEGURA
  // ============================================================================

  const handleSalvarGrupo = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!novoGrupoNome.trim()) {
      setErrorMsg('Informe o nome do grupo de produtos.');
      return;
    }

    try {
      setIsSubmitting(true);
      setErrorMsg(null);
      const res = await fetch('/api/grupos-produtos', {
        method: 'POST',
        headers: getAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          codigo: novoGrupoCodigo.trim() || undefined,
          nome: novoGrupoNome.trim(),
          tipo_padrao: novoGrupoTipo,
        }),
      });

      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data.error || 'Erro ao cadastrar grupo.');
      }

      toast.success('Grupo cadastrado com sucesso!');
      setNovoGrupoCodigo('');
      setNovoGrupoNome('');
      setNovoGrupoTipo('consumivel');
      onUpdated();
    } catch (err: any) {
      setErrorMsg(err.message || 'Erro ao salvar grupo.');
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleAbrirEdicaoGrupo = (grupo: GrupoProduto) => {
    setEditingGrupo(grupo);
    setEditGrupoCodigo(grupo.codigo || '');
    setEditGrupoNome(grupo.nome || '');
    setEditGrupoTipo(grupo.tipo_padrao || 'consumivel');
    setEditGrupoError(null);
    setEditGrupoRecoverable(false);
    setEditGrupoIdempKey(makeModalIdempotencyKey('EDT-GRP'));
  };

  const handleConfirmarEdicaoGrupo = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingGrupo || isSubmitting) return;
    if (!editGrupoNome.trim()) {
      setEditGrupoError('O nome do grupo não pode ficar vazio.');
      return;
    }

    try {
      setIsSubmitting(true);
      setEditGrupoError(null);
      setEditGrupoRecoverable(false);
      const officialCodigo =
        editingGrupo.codigo && editingGrupo.codigo.trim() ? editingGrupo.codigo.trim() : null;
      const res = await fetch(`/api/grupos-produtos/${editingGrupo.id}`, {
        method: 'PUT',
        headers: getAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          codigo: officialCodigo,
          nome: editGrupoNome.trim(),
          tipo_padrao: editGrupoTipo,
          expected_nome_anterior: editingGrupo.nome,
          expected_codigo: officialCodigo,
          idempotency_key: editGrupoIdempKey,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        if (data?.details?.recuperavel) {
          setEditGrupoRecoverable(true);
        }
        throw new Error(data.error || 'Erro ao atualizar grupo.');
      }

      toast.success(`Grupo "${data.nome || editGrupoNome.trim()}" atualizado com sucesso!`);
      setEditingGrupo(null);
      setEditGrupoRecoverable(false);
      onUpdated();
    } catch (err: any) {
      setEditGrupoError(err.message || 'Erro ao salvar alterações do grupo.');
      setEditGrupoIdempKey(makeModalIdempotencyKey('EDT-GRP'));
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleRecuperarSincronizacaoCatalogo = async (scope: 'grupo' | 'subgrupo') => {
    if (isSubmitting) return;
    try {
      setIsSubmitting(true);
      const res = await fetch('/api/grupos-produtos/sincronizar-espelhos', {
        method: 'POST',
        headers: getAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          idempotency_key: makeModalIdempotencyKey('REC-SYNC'),
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data.error || 'Falha ao reconciliar espelhos pendentes.');
      }
      toast.success(data.message || 'Catálogo reconciliado com sucesso entre as áreas!');
      if (scope === 'grupo') {
        setEditingGrupo(null);
        setEditGrupoRecoverable(false);
        setEditGrupoError(null);
      } else {
        setEditingSubgrupo(null);
        setEditSubgrupoRecoverable(false);
        setEditSubgrupoError(null);
      }
      onUpdated();
    } catch (err: any) {
      if (scope === 'grupo') {
        setEditGrupoError(err.message || 'Erro ao reconciliar espelhos do grupo.');
      } else {
        setEditSubgrupoError(err.message || 'Erro ao reconciliar espelhos do subgrupo.');
      }
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleSalvarSubgrupo = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!novoSubgrupoNome.trim()) {
      setErrorMsg('Informe o nome do subgrupo.');
      return;
    }
    if (!novoSubgrupoGrupoId) {
      setErrorMsg('Selecione o grupo pai ao qual o subgrupo ficará vinculado.');
      return;
    }

    try {
      setIsSubmitting(true);
      setErrorMsg(null);
      const res = await fetch('/api/subgrupos-produtos', {
        method: 'POST',
        headers: getAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          grupo_id: Number(novoSubgrupoGrupoId),
          codigo: novoSubgrupoCodigo.trim() || undefined,
          nome: novoSubgrupoNome.trim(),
        }),
      });

      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data.error || 'Erro ao cadastrar subgrupo.');
      }

      toast.success('Subgrupo cadastrado com sucesso!');
      setNovoSubgrupoCodigo('');
      setNovoSubgrupoNome('');
      onUpdated();
    } catch (err: any) {
      setErrorMsg(err.message || 'Erro ao salvar subgrupo.');
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleAbrirEdicaoSubgrupo = (sg: SubgrupoProduto) => {
    setEditingSubgrupo(sg);
    setEditSubgrupoCodigo(sg.codigo || '');
    setEditSubgrupoNome(sg.nome || '');
    setEditSubgrupoError(null);
    setEditSubgrupoRecoverable(false);
    setEditSubgrupoIdempKey(makeModalIdempotencyKey('EDT-SG'));
  };

  const handleConfirmarEdicaoSubgrupo = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingSubgrupo || isSubmitting) return;
    if (!editSubgrupoNome.trim()) {
      setEditSubgrupoError('O nome do subgrupo não pode ficar vazio.');
      return;
    }

    try {
      setIsSubmitting(true);
      setEditSubgrupoError(null);
      setEditSubgrupoRecoverable(false);
      const officialCodigo =
        editingSubgrupo.codigo && editingSubgrupo.codigo.trim() ? editingSubgrupo.codigo.trim() : null;
      const res = await fetch(`/api/subgrupos-produtos/${editingSubgrupo.id}`, {
        method: 'PUT',
        headers: getAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          codigo: officialCodigo,
          nome: editSubgrupoNome.trim(),
          expected_nome_anterior: editingSubgrupo.nome,
          expected_codigo: officialCodigo,
          idempotency_key: editSubgrupoIdempKey,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        if (data?.details?.recuperavel) {
          setEditSubgrupoRecoverable(true);
        }
        throw new Error(data.error || 'Erro ao atualizar subgrupo.');
      }

      toast.success(`Subgrupo "${data.nome || editSubgrupoNome.trim()}" atualizado com sucesso!`);
      setEditingSubgrupo(null);
      setEditSubgrupoRecoverable(false);
      onUpdated();
    } catch (err: any) {
      setEditSubgrupoError(err.message || 'Erro ao salvar alterações do subgrupo.');
      setEditSubgrupoIdempKey(makeModalIdempotencyKey('EDT-SG'));
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleAbrirTransferenciaSubgrupo = (sg: SubgrupoProduto) => {
    setTransferSubgrupoTarget(sg);
    setTransferSubgrupoDestGrupoId('');
    setTransferSubgrupoPreview(null);
    setTransferSubgrupoError(null);
    setTransferSubgrupoIdempKey(makeModalIdempotencyKey('TRF-SG'));
  };

  const handleConfirmarTransferenciaSubgrupo = async () => {
    if (!transferSubgrupoTarget || !transferSubgrupoDestGrupoId || isSubmitting) return;

    try {
      setIsSubmitting(true);
      setTransferSubgrupoError(null);
      const res = await fetch(`/api/subgrupos-produtos/${transferSubgrupoTarget.id}/transferir`, {
        method: 'POST',
        headers: getAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          grupo_destino_id: Number(transferSubgrupoDestGrupoId),
          confirmado: true,
          idempotency_key: transferSubgrupoIdempKey,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data.error || 'Erro ao transferir subgrupo.');
      }

      toast.success(data.message || 'Subgrupo transferido com sucesso!');
      setTransferSubgrupoTarget(null);
      onUpdated();
    } catch (err: any) {
      setTransferSubgrupoError(err.message || 'Erro ao transferir subgrupo.');
      setTransferSubgrupoIdempKey(makeModalIdempotencyKey('TRF-SG'));
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleSolicitarExclusaoGrupo = (grupo: GrupoProduto) => {
    const totalProd = (grupo.total_produtos_global ?? grupo.total_produtos ?? 0) + (grupo.total_historicos_global ?? 0);
    const totalSg = grupo.total_subgrupos ?? subgrupos.filter((s) => s.grupo_id === grupo.id).length;
    const totalLr = grupo.total_listas_reposicao_global ?? 0;

    let preBlocked: string | null = null;
    if (totalProd > 0 || totalSg > 0 || totalLr > 0) {
      preBlocked =
        'Não é possível excluir este grupo porque existem produtos ou subgrupos vinculados. Utilize a funcionalidade de transferência antes de solicitar a exclusão.';
    } else if (!isAdmin) {
      preBlocked = 'Apenas usuários com perfil Administrador podem executar a exclusão definitiva de grupos.';
    }

    setDeleteDialog({
      kind: 'grupo',
      grupo,
      blockedMessage: preBlocked,
    });
  };

  const handleSolicitarExclusaoSubgrupo = (sg: SubgrupoProduto) => {
    const totalProd = (sg.total_produtos_global ?? sg.total_produtos ?? 0) + (sg.total_historicos_global ?? 0);
    let preBlocked: string | null = null;
    if (totalProd > 0) {
      preBlocked =
        'Não é possível excluir este subgrupo porque existem produtos vinculados. Utilize a funcionalidade de transferência de produtos antes de solicitar a exclusão.';
    } else if (!isAdmin) {
      preBlocked = 'Apenas usuários com perfil Administrador podem executar a exclusão definitiva de subgrupos.';
    }

    setDeleteDialog({
      kind: 'subgrupo',
      subgrupo: sg,
      blockedMessage: preBlocked,
    });
  };

  const handleConfirmarExclusaoDefinitiva = async () => {
    if (!deleteDialog || isSubmitting) return;

    try {
      setIsSubmitting(true);
      const url =
        deleteDialog.kind === 'grupo'
          ? `/api/grupos-produtos/${deleteDialog.grupo!.id}`
          : `/api/subgrupos-produtos/${deleteDialog.subgrupo!.id}`;

      const res = await fetch(url, {
        method: 'DELETE',
        headers: getAuthHeaders(),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setDeleteDialog((prev) =>
          prev
            ? {
                ...prev,
                blockedMessage: data.error || 'Exclusão bloqueada por vínculos existentes.',
              }
            : null
        );
        return;
      }

      toast.success(data.message || 'Registro excluído com sucesso!');
      setDeleteDialog(null);
      onUpdated();
    } catch (err: any) {
      setDeleteDialog((prev) =>
        prev
          ? {
              ...prev,
              blockedMessage: err.message || 'Erro ao excluir registro.',
            }
          : null
      );
    } finally {
      setIsSubmitting(false);
    }
  };

  const toggleSortGrupo = (field: 'nome' | 'codigo' | 'produtos') => {
    if (sortGrupoField === field) {
      setSortGrupoDir((d) => (d === 'asc' ? 'desc' : 'asc'));
    } else {
      setSortGrupoField(field);
      setSortGrupoDir('asc');
    }
  };

  const toggleSortSubgrupo = (field: 'nome' | 'codigo' | 'grupo') => {
    if (sortSubgrupoField === field) {
      setSortSubgrupoDir((d) => (d === 'asc' ? 'desc' : 'asc'));
    } else {
      setSortSubgrupoField(field);
      setSortSubgrupoDir('asc');
    }
  };

  const handleAbrirProdutosDoSubgrupo = (sg: SubgrupoProduto, mode: 'transfer' | 'view') => {
    const parentGrupo = grupos.find((g) => g.id === sg.grupo_id) || null;
    if (!parentGrupo) {
      toast.error('Este subgrupo não possui um grupo pai ativo vinculado.');
      return;
    }
    setTransferProdutosModal({
      isOpen: true,
      mode,
      grupo: parentGrupo,
      subgrupoFilterId: sg.id,
    });
  };

  return (
    <>
      <div className="fixed inset-0 z-50 flex items-center justify-center p-2 sm:p-4 bg-slate-900/65 backdrop-blur-xs">
        <div
          className={`bg-white rounded-xl shadow-2xl border border-slate-200 flex flex-col overflow-hidden ${
            isMaximized
              ? 'w-[99vw] h-[97vh]'
              : 'w-[94vw] max-w-6xl h-[88vh]'
          }`}
        >
          {/* Cabeçalho Fixo */}
          <div className="px-6 py-4 bg-slate-900 text-white flex flex-wrap items-center justify-between gap-3 border-b border-slate-800 shrink-0">
            <div className="flex items-center gap-3 min-w-0">
              <div className="w-10 h-10 rounded-lg bg-teal-500/20 border border-teal-400/30 flex items-center justify-center text-teal-400 shrink-0">
                <FolderTree className="w-5 h-5" />
              </div>
              <div className="min-w-0">
                <h2 className="text-base font-bold text-white truncate">
                  Gestão de Grupos e Subgrupos de Produtos
                </h2>
                <p className="text-xs text-slate-300 truncate">
                  Catálogo compartilhado entre Almoxarifado (ALM), CAF e demais áreas operacionais
                </p>
              </div>
            </div>

            <div className="flex items-center gap-2">
              {isAdmin && (
                <button
                  type="button"
                  onClick={() => {
                    setDiagnosticoPage(1);
                    setDiagnosticoAreaFilter('todas');
                    setDiagnosticoTipoFilter('todos');
                    setDiagnosticoModalOpen(true);
                  }}
                  className="px-3 py-2 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-200 text-xs font-semibold flex items-center gap-1.5 transition-colors cursor-pointer whitespace-nowrap shrink-0"
                  title="Diagnóstico administrativo somente leitura de divergências entre banco central e áreas"
                >
                  <Activity className="w-4 h-4 text-teal-400" />
                  <span>DIAGNÓSTICO</span>
                </button>
              )}

              {canEdit && grupos.length >= 2 && (
                <button
                  type="button"
                  onClick={() => {
                    setUnificarInitialOrigemId(null);
                    setUnificarModalOpen(true);
                  }}
                  className="px-3.5 py-2 rounded-lg bg-teal-700 hover:bg-teal-600 text-white text-xs font-semibold flex items-center gap-1.5 transition-colors cursor-pointer whitespace-nowrap shrink-0"
                  title="Unificar grupos duplicados com mapeamento controlado de subgrupos"
                >
                  <GitMerge className="w-4 h-4" />
                  <span>UNIFICAR GRUPOS</span>
                </button>
              )}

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
                className="p-2 rounded-lg text-slate-300 hover:text-white hover:bg-slate-800 transition-colors cursor-pointer"
                title="Fechar"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
          </div>

          {/* Abas Principais */}
          <div className="bg-slate-100 px-6 pt-3 flex items-center justify-between gap-4 border-b border-slate-200 shrink-0">
            <div className="flex gap-2">
              <button
                type="button"
                onClick={() => {
                  setActiveTab('grupos');
                  setErrorMsg(null);
                }}
                className={`px-4 py-2 text-xs font-bold rounded-t-lg transition-colors flex items-center gap-2 cursor-pointer whitespace-nowrap shrink-0 tabular-nums ${
                  activeTab === 'grupos'
                    ? 'bg-white text-teal-800 border-t-2 border-x border-teal-600 border-b-white'
                    : 'text-slate-600 hover:text-slate-900 hover:bg-slate-200/70'
                }`}
              >
                <Layers className="w-4 h-4 text-teal-600" />
                <span>GRUPOS DE PRODUTOS ({grupos.length})</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  setActiveTab('subgrupos');
                  setErrorMsg(null);
                }}
                className={`px-4 py-2 text-xs font-bold rounded-t-lg transition-colors flex items-center gap-2 cursor-pointer whitespace-nowrap shrink-0 tabular-nums ${
                  activeTab === 'subgrupos'
                    ? 'bg-white text-teal-800 border-t-2 border-x border-teal-600 border-b-white'
                    : 'text-slate-600 hover:text-slate-900 hover:bg-slate-200/70'
                }`}
              >
                <FolderTree className="w-4 h-4 text-teal-600" />
                <span>SUBGRUPOS DE PRODUTOS ({subgrupos.length})</span>
              </button>
            </div>

            <div className="hidden md:flex items-center gap-2 pb-2 text-xs text-slate-500 tabular-nums">
              <span>Exibindo:</span>
              <strong className="text-slate-800">
                {activeTab === 'grupos'
                  ? `${filteredGrupos.length} de ${grupos.length} grupo(s)`
                  : `${filteredSubgrupos.length} de ${subgrupos.length} subgrupo(s)`}
              </strong>
            </div>
          </div>

          {/* Corpo com Rolagem */}
          <div className="flex-1 overflow-y-auto p-6 space-y-5">
            {errorMsg && (
              <div className="p-3 bg-rose-50 border border-rose-200 text-rose-800 rounded-lg text-xs flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <AlertCircle className="w-4 h-4 text-rose-600 shrink-0" />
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

            {activeTab === 'grupos' ? (
              <div className="space-y-5">
                {/* Formulário de Cadastro de Novo Grupo */}
                {canEdit && (
                  <form
                    onSubmit={handleSalvarGrupo}
                    className="p-4 bg-slate-50 rounded-xl border border-slate-200 space-y-3"
                  >
                    <div className="flex items-center gap-2 text-xs font-bold text-slate-800">
                      <Plus className="w-4 h-4 text-teal-700" />
                      <span>Cadastrar Novo Grupo de Produtos</span>
                    </div>
                    <div className="grid grid-cols-1 md:grid-cols-12 gap-3 items-end">
                      <div className="md:col-span-2">
                        <label className="block text-xs font-medium text-slate-600 mb-1">
                          Código (opcional)
                        </label>
                        <input
                          type="text"
                          value={novoGrupoCodigo}
                          onChange={(e) => setNovoGrupoCodigo(e.target.value.toUpperCase())}
                          placeholder="Ex: GRP-MED"
                          className="w-full px-3 py-1.5 bg-white border border-slate-300 rounded-lg text-xs uppercase font-mono text-slate-800 focus:border-teal-600 focus:outline-none"
                        />
                      </div>
                      <div className="md:col-span-5">
                        <label className="block text-xs font-medium text-slate-600 mb-1">
                          Nome do Grupo *
                        </label>
                        <input
                          type="text"
                          required
                          value={novoGrupoNome}
                          onChange={(e) => setNovoGrupoNome(e.target.value.toUpperCase())}
                          placeholder="Ex: MEDICAMENTOS, MATERIAIS MÉDICOS..."
                          className="w-full px-3 py-1.5 bg-white border border-slate-300 rounded-lg text-xs uppercase text-slate-800 font-semibold focus:border-teal-600 focus:outline-none"
                        />
                      </div>
                      <div className="md:col-span-3">
                        <label className="block text-xs font-medium text-slate-600 mb-1">
                          Tipo Padrão
                        </label>
                        <select
                          value={novoGrupoTipo}
                          onChange={(e) => setNovoGrupoTipo(e.target.value as TipoProduto)}
                          className="w-full px-3 py-1.5 bg-white border border-slate-300 rounded-lg text-xs text-slate-800 focus:border-teal-600 font-medium"
                        >
                          <option value="consumivel">Consumível</option>
                          <option value="nao_consumivel">Não Consumível</option>
                        </select>
                      </div>
                      <div className="md:col-span-2 flex justify-end">
                        <button
                          type="submit"
                          disabled={isSubmitting}
                          className="w-full px-4 py-1.5 bg-teal-700 hover:bg-teal-800 text-white text-xs font-semibold rounded-lg flex items-center justify-center gap-1.5 transition-colors cursor-pointer disabled:opacity-50 whitespace-nowrap"
                        >
                          <Plus className="w-3.5 h-3.5" />
                          <span>{isSubmitting ? 'SALVANDO...' : 'CADASTRAR'}</span>
                        </button>
                      </div>
                    </div>
                  </form>
                )}

                {/* Barra de Pesquisa e Filtros de Grupos (§13) */}
                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-12 gap-2.5 items-center">
                  <div className="lg:col-span-4 relative">
                    <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                    <input
                      type="text"
                      value={buscaGrupo}
                      onChange={(e) => setBuscaGrupo(e.target.value)}
                      placeholder="Pesquisar grupo por código ou nome..."
                      className="w-full pl-8 pr-3 py-1.5 bg-white border border-slate-300 rounded-lg text-xs text-slate-800 focus:border-teal-600 focus:outline-none"
                    />
                  </div>
                  <div className="lg:col-span-3">
                    <select
                      value={filtroTipoGrupo}
                      onChange={(e) => setFiltroTipoGrupo(e.target.value as any)}
                      className="w-full px-2.5 py-1.5 bg-white border border-slate-300 rounded-lg text-xs text-slate-800 focus:border-teal-600"
                    >
                      <option value="todos">Tipo padrão: Todos</option>
                      <option value="consumivel">Consumível</option>
                      <option value="nao_consumivel">Não Consumível</option>
                    </select>
                  </div>
                  <div className="lg:col-span-2">
                    <select
                      value={filtroVinculoProdGrupo}
                      onChange={(e) => setFiltroVinculoProdGrupo(e.target.value as any)}
                      className="w-full px-2.5 py-1.5 bg-white border border-slate-300 rounded-lg text-xs text-slate-800 focus:border-teal-600"
                    >
                      <option value="todos">Produtos: Todos</option>
                      <option value="com_produtos">Com produtos</option>
                      <option value="sem_produtos">Sem produtos</option>
                    </select>
                  </div>
                  <div className="lg:col-span-2">
                    <select
                      value={filtroVinculoSubGrupo}
                      onChange={(e) => setFiltroVinculoSubGrupo(e.target.value as any)}
                      className="w-full px-2.5 py-1.5 bg-white border border-slate-300 rounded-lg text-xs text-slate-800 focus:border-teal-600"
                    >
                      <option value="todos">Subgrupos: Todos</option>
                      <option value="com_subgrupos">Com subgrupos</option>
                      <option value="sem_subgrupos">Sem subgrupos</option>
                    </select>
                  </div>
                  <div className="lg:col-span-1 flex justify-end">
                    {(buscaGrupo ||
                      filtroTipoGrupo !== 'todos' ||
                      filtroVinculoProdGrupo !== 'todos' ||
                      filtroVinculoSubGrupo !== 'todos') && (
                      <button
                        type="button"
                        onClick={() => {
                          setBuscaGrupo('');
                          setFiltroTipoGrupo('todos');
                          setFiltroVinculoProdGrupo('todos');
                          setFiltroVinculoSubGrupo('todos');
                        }}
                        title="Limpar filtros"
                        className="p-1.5 rounded-lg border border-slate-300 bg-white hover:bg-slate-100 text-slate-600 cursor-pointer"
                      >
                        <RotateCcw className="w-3.5 h-3.5" />
                      </button>
                    )}
                  </div>
                </div>

                {/* Tabela de Grupos Cadastrados */}
                <div className="bg-white rounded-xl border border-slate-200 overflow-hidden">
                  <table className="w-full text-left text-xs border-collapse">
                    <thead className="bg-slate-100 text-slate-700 font-semibold border-b border-slate-200">
                      <tr>
                        <th className="py-2.5 px-3 w-32">
                          <button
                            type="button"
                            onClick={() => toggleSortGrupo('codigo')}
                            className="inline-flex items-center gap-1 hover:text-teal-800 cursor-pointer"
                          >
                            <span>Código</span>
                            <ArrowUpDown className="w-3.5 h-3.5 text-slate-400" />
                          </button>
                        </th>
                        <th className="py-2.5 px-3">
                          <button
                            type="button"
                            onClick={() => toggleSortGrupo('nome')}
                            className="inline-flex items-center gap-1 hover:text-teal-800 cursor-pointer"
                          >
                            <span>Nome do Grupo</span>
                            <ArrowUpDown className="w-3.5 h-3.5 text-slate-400" />
                          </button>
                        </th>
                        <th className="py-2.5 px-3 w-36">Tipo Padrão</th>
                        <th className="py-2.5 px-3 w-28 text-right">Subgrupos</th>
                        <th className="py-2.5 px-3 w-40 text-right">
                          <button
                            type="button"
                            onClick={() => toggleSortGrupo('produtos')}
                            className="inline-flex items-center gap-1 hover:text-teal-800 cursor-pointer"
                          >
                            <span>Produtos (Área / Total)</span>
                            <ArrowUpDown className="w-3.5 h-3.5 text-slate-400" />
                          </button>
                        </th>
                        <th className="py-2.5 px-3 w-40 text-right">Ações</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {filteredGrupos.length > 0 ? (
                        filteredGrupos.map((g) => {
                          const totalArea = g.total_produtos ?? 0;
                          const totalGlobal = g.total_produtos_global ?? totalArea;
                          const totalSg = g.total_subgrupos ?? subgrupos.filter((s) => s.grupo_id === g.id).length;
                          const areaBreakdown = (g.por_area || [])
                            .filter((pa) => pa.total > 0)
                            .map((pa) => `${pa.area_sigla}: ${pa.total}`)
                            .join(' · ');

                          return (
                            <tr key={g.id} className="hover:bg-slate-50 transition-colors">
                              <td className="py-2.5 px-3 font-mono font-semibold text-slate-700 tabular-nums whitespace-nowrap">
                                {g.codigo || `GRP-${g.id}`}
                              </td>
                              <td className="py-2.5 px-3">
                                <div className="font-semibold text-slate-900 uppercase">{g.nome}</div>
                                {areaBreakdown && (
                                  <div className="text-[11px] text-slate-500 tabular-nums mt-0.5">
                                    {areaBreakdown}
                                  </div>
                                )}
                              </td>
                              <td className="py-2.5 px-3 text-slate-700 whitespace-nowrap">
                                {g.tipo_padrao === 'consumivel' ? 'Consumível' : 'Não Consumível'}
                              </td>
                              <td className="py-2.5 px-3 text-right font-semibold text-slate-700 tabular-nums">
                                {totalSg}
                              </td>
                              <td className="py-2.5 px-3 text-right tabular-nums">
                                <span className="font-bold text-slate-900">{totalArea}</span>
                                {totalGlobal !== totalArea && (
                                  <span className="text-slate-500 ml-1">/ {totalGlobal} global</span>
                                )}
                              </td>
                              <td className="py-2.5 px-3 text-right">
                                <div className="inline-flex items-center justify-end gap-1">
                                  <button
                                    type="button"
                                    onClick={() =>
                                      setTransferProdutosModal({
                                        isOpen: true,
                                        mode: 'view',
                                        grupo: g,
                                        subgrupoFilterId: null,
                                      })
                                    }
                                    className="p-1.5 text-slate-600 hover:text-teal-800 hover:bg-slate-100 rounded-md transition-colors cursor-pointer"
                                    title="Visualizar produtos vinculados"
                                  >
                                    <List className="w-4 h-4" />
                                  </button>

                                  {canEdit && (
                                    <>
                                      <button
                                        type="button"
                                        onClick={() => handleAbrirEdicaoGrupo(g)}
                                        className="p-1.5 text-slate-600 hover:text-teal-800 hover:bg-teal-50 rounded-md transition-colors cursor-pointer"
                                        title="Editar grupo"
                                      >
                                        <Edit2 className="w-4 h-4" />
                                      </button>

                                      <button
                                        type="button"
                                        onClick={() =>
                                          setTransferProdutosModal({
                                            isOpen: true,
                                            mode: 'transfer',
                                            grupo: g,
                                            subgrupoFilterId: null,
                                          })
                                        }
                                        className="p-1.5 text-teal-700 hover:text-teal-900 hover:bg-teal-50 rounded-md transition-colors cursor-pointer"
                                        title="Transferir produtos deste grupo"
                                      >
                                        <ArrowLeftRight className="w-4 h-4" />
                                      </button>

                                      <button
                                        type="button"
                                        onClick={() => handleSolicitarExclusaoGrupo(g)}
                                        className="p-1.5 text-rose-600 hover:text-rose-800 hover:bg-rose-50 rounded-md transition-colors cursor-pointer"
                                        title="Excluir grupo"
                                      >
                                        <Trash2 className="w-4 h-4" />
                                      </button>
                                    </>
                                  )}
                                </div>
                              </td>
                            </tr>
                          );
                        })
                      ) : (
                        <tr>
                          <td colSpan={6} className="py-8 text-center text-slate-400">
                            Nenhum grupo de produtos encontrado para os critérios selecionados.
                          </td>
                        </tr>
                      )}
                    </tbody>
                  </table>
                </div>
              </div>
            ) : (
              <div className="space-y-5">
                {/* Formulário de Cadastro de Novo Subgrupo */}
                {canEdit && (
                  <form
                    onSubmit={handleSalvarSubgrupo}
                    className="p-4 bg-slate-50 rounded-xl border border-slate-200 space-y-3"
                  >
                    <div className="flex items-center gap-2 text-xs font-bold text-slate-800">
                      <Plus className="w-4 h-4 text-teal-700" />
                      <span>Cadastrar Novo Subgrupo de Produtos</span>
                    </div>
                    <div className="grid grid-cols-1 md:grid-cols-12 gap-3 items-end">
                      <div className="md:col-span-4">
                        <label className="block text-xs font-medium text-slate-600 mb-1">
                          Grupo Pai Vinculado *
                        </label>
                        <select
                          required
                          value={novoSubgrupoGrupoId}
                          onChange={(e) => setNovoSubgrupoGrupoId(e.target.value)}
                          className="w-full px-3 py-1.5 bg-white border border-slate-300 rounded-lg text-xs text-slate-800 focus:border-teal-600 font-medium"
                        >
                          <option value="">Selecione o Grupo Pai...</option>
                          {grupos.map((g) => (
                            <option key={g.id} value={g.id}>
                              {g.codigo ? `${g.codigo} — ` : ''}{g.nome}
                            </option>
                          ))}
                        </select>
                      </div>
                      <div className="md:col-span-2">
                        <label className="block text-xs font-medium text-slate-600 mb-1">
                          Código (opcional)
                        </label>
                        <input
                          type="text"
                          value={novoSubgrupoCodigo}
                          onChange={(e) => setNovoSubgrupoCodigo(e.target.value.toUpperCase())}
                          placeholder="Ex: SG-ANTIB"
                          className="w-full px-3 py-1.5 bg-white border border-slate-300 rounded-lg text-xs uppercase font-mono text-slate-800 focus:border-teal-600 focus:outline-none"
                        />
                      </div>
                      <div className="md:col-span-4">
                        <label className="block text-xs font-medium text-slate-600 mb-1">
                          Nome do Subgrupo *
                        </label>
                        <input
                          type="text"
                          required
                          value={novoSubgrupoNome}
                          onChange={(e) => setNovoSubgrupoNome(e.target.value.toUpperCase())}
                          placeholder="Ex: ANTIBIÓTICOS, SERINGAS..."
                          className="w-full px-3 py-1.5 bg-white border border-slate-300 rounded-lg text-xs uppercase text-slate-800 font-semibold focus:border-teal-600 focus:outline-none"
                        />
                      </div>
                      <div className="md:col-span-2 flex justify-end">
                        <button
                          type="submit"
                          disabled={isSubmitting}
                          className="w-full px-4 py-1.5 bg-teal-700 hover:bg-teal-800 text-white text-xs font-semibold rounded-lg flex items-center justify-center gap-1.5 transition-colors cursor-pointer disabled:opacity-50 whitespace-nowrap"
                        >
                          <Plus className="w-3.5 h-3.5" />
                          <span>{isSubmitting ? 'SALVANDO...' : 'CADASTRAR'}</span>
                        </button>
                      </div>
                    </div>
                  </form>
                )}

                {/* Barra de Pesquisa e Filtros de Subgrupos */}
                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-12 gap-2.5 items-center">
                  <div className="lg:col-span-5 relative">
                    <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                    <input
                      type="text"
                      value={buscaSubgrupo}
                      onChange={(e) => setBuscaSubgrupo(e.target.value)}
                      placeholder="Pesquisar subgrupo por código, nome ou grupo pai..."
                      className="w-full pl-8 pr-3 py-1.5 bg-white border border-slate-300 rounded-lg text-xs text-slate-800 focus:border-teal-600 focus:outline-none"
                    />
                  </div>
                  <div className="lg:col-span-4">
                    <select
                      value={filtroPaiSubgrupo}
                      onChange={(e) => setFiltroPaiSubgrupo(e.target.value)}
                      className="w-full px-2.5 py-1.5 bg-white border border-slate-300 rounded-lg text-xs text-slate-800 focus:border-teal-600"
                    >
                      <option value="todos">Grupo vinculado: Todos</option>
                      {grupos.map((g) => (
                        <option key={g.id} value={String(g.id)}>
                          {g.codigo ? `${g.codigo} — ` : ''}{g.nome}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="lg:col-span-2">
                    <select
                      value={filtroVinculoProdSubgrupo}
                      onChange={(e) => setFiltroVinculoProdSubgrupo(e.target.value as any)}
                      className="w-full px-2.5 py-1.5 bg-white border border-slate-300 rounded-lg text-xs text-slate-800 focus:border-teal-600"
                    >
                      <option value="todos">Produtos: Todos</option>
                      <option value="com_produtos">Com produtos</option>
                      <option value="sem_produtos">Sem produtos</option>
                    </select>
                  </div>
                  <div className="lg:col-span-1 flex justify-end">
                    {(buscaSubgrupo ||
                      filtroPaiSubgrupo !== 'todos' ||
                      filtroVinculoProdSubgrupo !== 'todos') && (
                      <button
                        type="button"
                        onClick={() => {
                          setBuscaSubgrupo('');
                          setFiltroPaiSubgrupo('todos');
                          setFiltroVinculoProdSubgrupo('todos');
                        }}
                        title="Limpar filtros"
                        className="p-1.5 rounded-lg border border-slate-300 bg-white hover:bg-slate-100 text-slate-600 cursor-pointer"
                      >
                        <RotateCcw className="w-3.5 h-3.5" />
                      </button>
                    )}
                  </div>
                </div>

                {/* Tabela de Subgrupos Cadastrados */}
                <div className="bg-white rounded-xl border border-slate-200 overflow-hidden">
                  <table className="w-full text-left text-xs border-collapse">
                    <thead className="bg-slate-100 text-slate-700 font-semibold border-b border-slate-200">
                      <tr>
                        <th className="py-2.5 px-3 w-32">
                          <button
                            type="button"
                            onClick={() => toggleSortSubgrupo('codigo')}
                            className="inline-flex items-center gap-1 hover:text-teal-800 cursor-pointer"
                          >
                            <span>Código</span>
                            <ArrowUpDown className="w-3.5 h-3.5 text-slate-400" />
                          </button>
                        </th>
                        <th className="py-2.5 px-3">
                          <button
                            type="button"
                            onClick={() => toggleSortSubgrupo('nome')}
                            className="inline-flex items-center gap-1 hover:text-teal-800 cursor-pointer"
                          >
                            <span>Nome do Subgrupo</span>
                            <ArrowUpDown className="w-3.5 h-3.5 text-slate-400" />
                          </button>
                        </th>
                        <th className="py-2.5 px-3 w-56">
                          <button
                            type="button"
                            onClick={() => toggleSortSubgrupo('grupo')}
                            className="inline-flex items-center gap-1 hover:text-teal-800 cursor-pointer"
                          >
                            <span>Grupo Vinculado</span>
                            <ArrowUpDown className="w-3.5 h-3.5 text-slate-400" />
                          </button>
                        </th>
                        <th className="py-2.5 px-3 w-40 text-right">Produtos (Área / Total)</th>
                        <th className="py-2.5 px-3 w-40 text-right">Ações</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {filteredSubgrupos.length > 0 ? (
                        filteredSubgrupos.map((sg) => {
                          const totalArea = sg.total_produtos ?? 0;
                          const totalGlobal = sg.total_produtos_global ?? totalArea;
                          const areaBreakdown = (sg.por_area || [])
                            .filter((pa) => pa.total > 0)
                            .map((pa) => `${pa.area_sigla}: ${pa.total}`)
                            .join(' · ');

                          return (
                            <tr key={sg.id} className="hover:bg-slate-50 transition-colors">
                              <td className="py-2.5 px-3 font-mono font-semibold text-slate-700 tabular-nums whitespace-nowrap">
                                {sg.codigo || `SGRP-${sg.id}`}
                              </td>
                              <td className="py-2.5 px-3">
                                <div className="font-semibold text-slate-900 uppercase">{sg.nome}</div>
                                {areaBreakdown && (
                                  <div className="text-[11px] text-slate-500 tabular-nums mt-0.5">
                                    {areaBreakdown}
                                  </div>
                                )}
                              </td>
                              <td className="py-2.5 px-3 text-slate-700 font-medium">
                                {sg.grupo_nome || 'Sem Grupo Específico'}
                              </td>
                              <td className="py-2.5 px-3 text-right tabular-nums">
                                <span className="font-bold text-slate-900">{totalArea}</span>
                                {totalGlobal !== totalArea && (
                                  <span className="text-slate-500 ml-1">/ {totalGlobal} global</span>
                                )}
                              </td>
                              <td className="py-2.5 px-3 text-right">
                                <div className="inline-flex items-center justify-end gap-1">
                                  {sg.grupo_id && (
                                    <button
                                      type="button"
                                      onClick={() => handleAbrirProdutosDoSubgrupo(sg, 'view')}
                                      className="p-1.5 text-slate-600 hover:text-teal-800 hover:bg-slate-100 rounded-md transition-colors cursor-pointer"
                                      title="Visualizar produtos deste subgrupo"
                                    >
                                      <List className="w-4 h-4" />
                                    </button>
                                  )}

                                  {canEdit && (
                                    <>
                                      <button
                                        type="button"
                                        onClick={() => handleAbrirEdicaoSubgrupo(sg)}
                                        className="p-1.5 text-slate-600 hover:text-teal-800 hover:bg-teal-50 rounded-md transition-colors cursor-pointer"
                                        title="Editar nome e código do subgrupo"
                                      >
                                        <Edit2 className="w-4 h-4" />
                                      </button>

                                      <button
                                        type="button"
                                        onClick={() => handleAbrirTransferenciaSubgrupo(sg)}
                                        className="p-1.5 text-teal-700 hover:text-teal-900 hover:bg-teal-50 rounded-md transition-colors cursor-pointer"
                                        title="Transferir subgrupo para outro grupo"
                                      >
                                        <ArrowLeftRight className="w-4 h-4" />
                                      </button>

                                      <button
                                        type="button"
                                        onClick={() => handleSolicitarExclusaoSubgrupo(sg)}
                                        className="p-1.5 text-rose-600 hover:text-rose-800 hover:bg-rose-50 rounded-md transition-colors cursor-pointer"
                                        title="Excluir subgrupo"
                                      >
                                        <Trash2 className="w-4 h-4" />
                                      </button>
                                    </>
                                  )}
                                </div>
                              </td>
                            </tr>
                          );
                        })
                      ) : (
                        <tr>
                          <td colSpan={5} className="py-8 text-center text-slate-400">
                            Nenhum subgrupo encontrado para os critérios selecionados.
                          </td>
                        </tr>
                      )}
                    </tbody>
                  </table>
                </div>
              </div>
            )}
          </div>

          {/* Rodapé Fixo */}
          <div className="bg-slate-50 px-6 py-3 border-t border-slate-200 flex flex-wrap items-center justify-between gap-2 text-xs shrink-0">
            <div className="text-slate-600 flex items-center gap-1.5">
              <CheckCircle2 className="w-4 h-4 text-teal-700 shrink-0" />
              <span>
                Catálogo compartilhado sincronizado automaticamente entre todas as áreas operacionais (ALM, CAF e demais).
              </span>
            </div>
            <button
              type="button"
              onClick={onClose}
              className="px-4 py-2 bg-slate-800 hover:bg-slate-900 text-white rounded-lg font-semibold transition-colors cursor-pointer"
            >
              FECHAR
            </button>
          </div>
        </div>
      </div>

      {/* ========================================================================
          MODAL §3: EDIÇÃO DE GRUPO EXISTENTE
      ======================================================================== */}
      {editingGrupo && (
        <div className="fixed inset-0 z-[65] flex items-center justify-center p-4 bg-slate-950/65 backdrop-blur-xs">
          <div className="bg-white rounded-xl shadow-2xl border border-slate-200 w-full max-w-lg overflow-hidden">
            <div className="px-5 py-3.5 bg-slate-900 text-white flex items-center justify-between border-b border-slate-800">
              <div className="flex items-center gap-2.5">
                <Edit2 className="w-4 h-4 text-teal-400" />
                <h3 className="text-sm font-bold">Editar Grupo de Produtos</h3>
              </div>
              <button
                type="button"
                onClick={() => setEditingGrupo(null)}
                disabled={isSubmitting}
                className="p-1 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <form onSubmit={handleConfirmarEdicaoGrupo} className="p-5 space-y-4 text-xs">
              {editGrupoError && (
                <div className="p-3 rounded-lg bg-rose-50 border border-rose-200 text-rose-800 space-y-2">
                  <div className="flex items-start gap-2">
                    <AlertCircle className="w-4 h-4 text-rose-600 shrink-0 mt-0.5" />
                    <span>{editGrupoError}</span>
                  </div>
                  {editGrupoRecoverable && (
                    <button
                      type="button"
                      disabled={isSubmitting}
                      onClick={() => handleRecuperarSincronizacaoCatalogo('grupo')}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-teal-700 hover:bg-teal-800 text-white font-semibold cursor-pointer disabled:opacity-50"
                    >
                      <RotateCcw className="w-3.5 h-3.5" />
                      <span>Reconciliar Áreas Pendentes</span>
                    </button>
                  )}
                </div>
              )}

              <div>
                <label className="block font-semibold text-slate-700 mb-1">
                  Código do Grupo (preservado)
                </label>
                <input
                  type="text"
                  readOnly
                  value={editGrupoCodigo}
                  className="w-full px-3 py-2 bg-slate-100 border border-slate-200 rounded-lg font-mono uppercase text-slate-600 cursor-not-allowed focus:outline-none"
                />
                <p className="mt-1 text-[11px] text-slate-500">
                  O código e o ID interno (#{editingGrupo.id}) permanecem preservados para manter integridade entre ALM e CAF.
                </p>
              </div>

              <div>
                <label className="block font-semibold text-slate-700 mb-1">
                  Nome do Grupo *
                </label>
                <input
                  type="text"
                  required
                  value={editGrupoNome}
                  onChange={(e) => setEditGrupoNome(e.target.value.toUpperCase())}
                  className="w-full px-3 py-2 bg-white border border-slate-300 rounded-lg uppercase font-semibold text-slate-900 focus:border-teal-600 focus:outline-none"
                />
              </div>

              <div>
                <label className="block font-semibold text-slate-700 mb-1">
                  Tipo Padrão para Novos Cadastros *
                </label>
                <select
                  value={editGrupoTipo}
                  onChange={(e) => setEditGrupoTipo(e.target.value as TipoProduto)}
                  className="w-full px-3 py-2 bg-white border border-slate-300 rounded-lg font-medium text-slate-900 focus:border-teal-600"
                >
                  <option value="consumivel">Consumível (Dispensação / Requisição)</option>
                  <option value="nao_consumivel">Não Consumível (Equipamento / Empréstimo)</option>
                </select>
              </div>

              {/* Aviso quando o tipo padrão é alterado (§3) */}
              {editGrupoTipo !== editingGrupo.tipo_padrao && (
                <div className="p-3 rounded-lg bg-amber-50 border border-amber-200 text-amber-950 flex items-start gap-2.5">
                  <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
                  <div className="space-y-1 leading-relaxed">
                    <p className="font-semibold">Aviso sobre alteração do Tipo Padrão</p>
                    <p>
                      A alteração do tipo padrão valerá apenas como sugestão para novos cadastros. Os{' '}
                      <strong>
                        {editGrupoImpacto?.total_produtos_global ?? editingGrupo.total_produtos_global ?? 0} produto(s)
                      </strong>{' '}
                      já vinculados a este grupo manterão seu tipo individual atual inalterado.
                    </p>
                  </div>
                </div>
              )}

              {/* Aviso de impacto multiárea no catálogo compartilhado (§11) */}
              {editGrupoImpacto && Array.isArray(editGrupoImpacto.areas_afetadas) && editGrupoImpacto.areas_afetadas.length > 0 && (
                <div className="p-3 rounded-lg bg-slate-50 border border-slate-200 text-slate-700 flex items-start gap-2">
                  <Info className="w-4 h-4 text-teal-700 shrink-0 mt-0.5" />
                  <div className="leading-relaxed">
                    Este grupo faz parte do catálogo compartilhado e possui produtos vinculados na(s) área(s):{' '}
                    <strong>{editGrupoImpacto.areas_afetadas.join(', ')}</strong> (ID interno #{editingGrupo.id},{' '}
                    {editGrupoImpacto.total_subgrupos ?? 0} subgrupo(s) preservado(s)).
                  </div>
                </div>
              )}

              <div className="pt-3 border-t border-slate-200 flex items-center justify-end gap-2.5">
                <button
                  type="button"
                  onClick={() => setEditingGrupo(null)}
                  disabled={isSubmitting}
                  className="px-4 py-2 rounded-lg border border-slate-300 text-slate-700 hover:bg-slate-100 font-semibold cursor-pointer"
                >
                  CANCELAR
                </button>
                <button
                  type="submit"
                  disabled={isSubmitting}
                  className="px-4 py-2 rounded-lg bg-teal-700 hover:bg-teal-800 text-white font-semibold flex items-center gap-2 cursor-pointer disabled:opacity-50"
                >
                  {isSubmitting ? (
                    <>
                      <Loader2 className="w-4 h-4 animate-spin" />
                      <span>SALVANDO...</span>
                    </>
                  ) : (
                    <span>SALVAR ALTERAÇÕES</span>
                  )}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* ========================================================================
          MODAL §4: EDIÇÃO DE SUBGRUPO EXISTENTE
      ======================================================================== */}
      {editingSubgrupo && (
        <div className="fixed inset-0 z-[65] flex items-center justify-center p-4 bg-slate-950/65 backdrop-blur-xs">
          <div className="bg-white rounded-xl shadow-2xl border border-slate-200 w-full max-w-lg overflow-hidden">
            <div className="px-5 py-3.5 bg-slate-900 text-white flex items-center justify-between border-b border-slate-800">
              <div className="flex items-center gap-2.5">
                <Edit2 className="w-4 h-4 text-teal-400" />
                <h3 className="text-sm font-bold">Editar Subgrupo de Produtos</h3>
              </div>
              <button
                type="button"
                onClick={() => setEditingSubgrupo(null)}
                disabled={isSubmitting}
                className="p-1 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <form onSubmit={handleConfirmarEdicaoSubgrupo} className="p-5 space-y-4 text-xs">
              {editSubgrupoError && (
                <div className="p-3 rounded-lg bg-rose-50 border border-rose-200 text-rose-800 space-y-2">
                  <div className="flex items-start gap-2">
                    <AlertCircle className="w-4 h-4 text-rose-600 shrink-0 mt-0.5" />
                    <span>{editSubgrupoError}</span>
                  </div>
                  {editSubgrupoRecoverable && (
                    <button
                      type="button"
                      disabled={isSubmitting}
                      onClick={() => handleRecuperarSincronizacaoCatalogo('subgrupo')}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-teal-700 hover:bg-teal-800 text-white font-semibold cursor-pointer disabled:opacity-50"
                    >
                      <RotateCcw className="w-3.5 h-3.5" />
                      <span>Reconciliar Áreas Pendentes</span>
                    </button>
                  )}
                </div>
              )}

              <div>
                <label className="block font-semibold text-slate-700 mb-1">
                  Grupo Pai Atual (somente leitura na edição simples)
                </label>
                <div className="flex items-center justify-between gap-2 px-3 py-2 rounded-lg bg-slate-100 border border-slate-200 text-slate-700">
                  <span className="font-semibold">{editingSubgrupo.grupo_nome || 'Geral'}</span>
                  <button
                    type="button"
                    onClick={() => {
                      const sg = editingSubgrupo;
                      setEditingSubgrupo(null);
                      handleAbrirTransferenciaSubgrupo(sg);
                    }}
                    className="text-teal-700 hover:text-teal-900 font-semibold underline cursor-pointer whitespace-nowrap"
                  >
                    Transferir Subgrupo
                  </button>
                </div>
              </div>

              <div>
                <label className="block font-semibold text-slate-700 mb-1">
                  Código do Subgrupo (preservado)
                </label>
                <input
                  type="text"
                  readOnly
                  value={editSubgrupoCodigo}
                  className="w-full px-3 py-2 bg-slate-100 border border-slate-200 rounded-lg font-mono uppercase text-slate-600 cursor-not-allowed focus:outline-none"
                />
                <p className="mt-1 text-[11px] text-slate-500">
                  O código e o ID interno (#{editingSubgrupo.id}) permanecem preservados para manter integridade entre ALM e CAF.
                </p>
              </div>

              <div>
                <label className="block font-semibold text-slate-700 mb-1">
                  Nome do Subgrupo *
                </label>
                <input
                  type="text"
                  required
                  value={editSubgrupoNome}
                  onChange={(e) => setEditSubgrupoNome(e.target.value.toUpperCase())}
                  className="w-full px-3 py-2 bg-white border border-slate-300 rounded-lg uppercase font-semibold text-slate-900 focus:border-teal-600 focus:outline-none"
                />
              </div>

              {(editingSubgrupo.areas_afetadas || []).length > 0 && (
                <div className="p-3 rounded-lg bg-slate-50 border border-slate-200 text-slate-700 flex items-start gap-2">
                  <Info className="w-4 h-4 text-teal-700 shrink-0 mt-0.5" />
                  <p className="leading-relaxed">
                    A atualização sincronizará automaticamente a nomenclatura nos{' '}
                    <strong>{editingSubgrupo.total_produtos_global ?? editingSubgrupo.total_produtos ?? 0}</strong>{' '}
                    produto(s) vinculado(s) na(s) área(s):{' '}
                    <strong>{(editingSubgrupo.areas_afetadas || []).join(', ')}</strong>.
                  </p>
                </div>
              )}

              <div className="pt-3 border-t border-slate-200 flex items-center justify-end gap-2.5">
                <button
                  type="button"
                  onClick={() => setEditingSubgrupo(null)}
                  disabled={isSubmitting}
                  className="px-4 py-2 rounded-lg border border-slate-300 text-slate-700 hover:bg-slate-100 font-semibold cursor-pointer"
                >
                  CANCELAR
                </button>
                <button
                  type="submit"
                  disabled={isSubmitting}
                  className="px-4 py-2 rounded-lg bg-teal-700 hover:bg-teal-800 text-white font-semibold flex items-center gap-2 cursor-pointer disabled:opacity-50"
                >
                  {isSubmitting ? (
                    <>
                      <Loader2 className="w-4 h-4 animate-spin" />
                      <span>SALVANDO...</span>
                    </>
                  ) : (
                    <span>SALVAR ALTERAÇÕES</span>
                  )}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* ========================================================================
          MODAL §7: TRANSFERÊNCIA DE SUBGRUPO ENTRE GRUPOS
      ======================================================================== */}
      {transferSubgrupoTarget && (
        <div className="fixed inset-0 z-[65] flex items-center justify-center p-4 bg-slate-950/65 backdrop-blur-xs">
          <div className="bg-white rounded-xl shadow-2xl border border-slate-200 w-full max-w-xl overflow-hidden">
            <div className="px-5 py-3.5 bg-slate-900 text-white flex items-center justify-between border-b border-slate-800">
              <div className="flex items-center gap-2.5">
                <ArrowLeftRight className="w-4 h-4 text-teal-400" />
                <h3 className="text-sm font-bold">Transferir Subgrupo para Outro Grupo</h3>
              </div>
              <button
                type="button"
                onClick={() => setTransferSubgrupoTarget(null)}
                disabled={isSubmitting}
                className="p-1 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-5 space-y-4 text-xs">
              {transferSubgrupoError && (
                <div className="p-3 rounded-lg bg-rose-50 border border-rose-200 text-rose-800 flex items-center gap-2">
                  <AlertCircle className="w-4 h-4 text-rose-600 shrink-0" />
                  <span>{transferSubgrupoError}</span>
                </div>
              )}

              <div className="rounded-lg border border-slate-200 bg-slate-50 p-3.5 space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-slate-500">Subgrupo selecionado:</span>
                  <span className="font-bold text-slate-900">
                    {transferSubgrupoTarget.codigo ? `${transferSubgrupoTarget.codigo} — ` : ''}
                    {transferSubgrupoTarget.nome}
                  </span>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <span className="text-slate-500">Grupo atual:</span>
                  <span className="font-semibold text-slate-800">
                    {transferSubgrupoTarget.grupo_nome || 'Sem Grupo'}
                  </span>
                </div>
                <div className="flex items-center justify-between gap-2 tabular-nums">
                  <span className="text-slate-500">Quantidade de produtos vinculados:</span>
                  <span className="font-bold text-slate-900">
                    {transferSubgrupoPreview?.total_produtos_vinculados ??
                      transferSubgrupoTarget.total_produtos_global ??
                      0}{' '}
                    produto(s)
                  </span>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <span className="text-slate-500">Áreas operacionais afetadas:</span>
                  <span className="font-semibold text-slate-900">
                    {(transferSubgrupoPreview?.areas_afetadas || transferSubgrupoTarget.areas_afetadas || []).length > 0
                      ? (transferSubgrupoPreview?.areas_afetadas || transferSubgrupoTarget.areas_afetadas).join(', ')
                      : 'Nenhum produto vinculado no momento'}
                  </span>
                </div>
              </div>

              <div>
                <label className="block font-semibold text-slate-700 mb-1">
                  Novo Grupo de Destino *
                </label>
                <select
                  value={transferSubgrupoDestGrupoId}
                  onChange={(e) => setTransferSubgrupoDestGrupoId(e.target.value)}
                  disabled={isSubmitting}
                  className="w-full px-3 py-2 bg-white border border-slate-300 rounded-lg font-medium text-slate-900 focus:border-teal-600"
                >
                  <option value="">Selecione o Grupo de Destino...</option>
                  {grupos
                    .filter((g) => g.id !== transferSubgrupoTarget.grupo_id)
                    .map((g) => (
                      <option key={g.id} value={String(g.id)}>
                        {g.codigo ? `${g.codigo} — ` : ''}{g.nome}
                      </option>
                    ))}
                </select>
              </div>

              {isLoadingSubgrupoPreview && (
                <div className="flex items-center gap-2 text-slate-500">
                  <Loader2 className="w-4 h-4 animate-spin text-teal-700" />
                  <span>Verificando compatibilidade e conflitos no grupo de destino...</span>
                </div>
              )}

              {transferSubgrupoPreview &&
                transferSubgrupoDestGrupoId &&
                (transferSubgrupoPreview.motivos_bloqueio || []).length > 0 && (
                  <div className="p-3 rounded-lg bg-rose-50 border border-rose-200 text-rose-900 space-y-1">
                    {transferSubgrupoPreview.motivos_bloqueio.map((m: string, idx: number) => (
                      <div key={idx} className="flex items-start gap-2">
                        <AlertTriangle className="w-4 h-4 text-rose-600 shrink-0 mt-0.5" />
                        <span>{m}</span>
                      </div>
                    ))}
                  </div>
                )}

              {transferSubgrupoPreview?.pode_transferir && (
                <div className="p-3.5 rounded-lg bg-teal-50/80 border border-teal-200 text-teal-950 flex items-start gap-2.5">
                  <CheckCircle2 className="w-4 h-4 text-teal-700 shrink-0 mt-0.5" />
                  <p className="leading-relaxed">
                    Ao confirmar, o subgrupo preservará seu identificador interno e todos os produtos a ele vinculados
                    terão seu <strong>grupo_id</strong> atualizado atomicamente para{' '}
                    <strong>{transferSubgrupoPreview.grupo_destino?.nome}</strong>, preservando códigos, saldos, lotes,
                    validades, custos e histórico operacional.
                  </p>
                </div>
              )}

              <div className="pt-3 border-t border-slate-200 flex items-center justify-end gap-2.5">
                <button
                  type="button"
                  onClick={() => setTransferSubgrupoTarget(null)}
                  disabled={isSubmitting}
                  className="px-4 py-2 rounded-lg border border-slate-300 text-slate-700 hover:bg-slate-100 font-semibold cursor-pointer"
                >
                  CANCELAR
                </button>
                <button
                  type="button"
                  disabled={
                    isSubmitting ||
                    isLoadingSubgrupoPreview ||
                    !transferSubgrupoDestGrupoId ||
                    !transferSubgrupoPreview?.pode_transferir
                  }
                  onClick={handleConfirmarTransferenciaSubgrupo}
                  className="px-4 py-2 rounded-lg bg-teal-700 hover:bg-teal-800 text-white font-semibold flex items-center gap-2 cursor-pointer disabled:opacity-50"
                >
                  {isSubmitting ? (
                    <>
                      <Loader2 className="w-4 h-4 animate-spin" />
                      <span>TRANSFERINDO...</span>
                    </>
                  ) : (
                    <span>CONFIRMAR TRANSFERÊNCIA</span>
                  )}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* ========================================================================
          MODAL §9: PROTEÇÃO CONTRA EXCLUSÕES INDEVIDAS / CONFIRMAÇÃO DE EXCLUSÃO
      ======================================================================== */}
      {deleteDialog && (
        <div className="fixed inset-0 z-[70] flex items-center justify-center p-4 bg-slate-950/65 backdrop-blur-xs">
          <div className="bg-white rounded-xl shadow-2xl border border-slate-200 w-full max-w-lg overflow-hidden">
            <div className="px-5 py-3.5 bg-slate-900 text-white flex items-center justify-between border-b border-slate-800">
              <div className="flex items-center gap-2.5">
                <ShieldAlert className="w-5 h-5 text-amber-400" />
                <h3 className="text-sm font-bold">
                  {deleteDialog.blockedMessage
                    ? 'Exclusão Bloqueada por Segurança'
                    : `Confirmar Exclusão de ${deleteDialog.kind === 'grupo' ? 'Grupo' : 'Subgrupo'}`}
                </h3>
              </div>
              <button
                type="button"
                onClick={() => setDeleteDialog(null)}
                disabled={isSubmitting}
                className="p-1 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-5 space-y-4 text-xs">
              <div className="rounded-lg border border-slate-200 bg-slate-50 p-3">
                <span className="text-slate-500 block">
                  {deleteDialog.kind === 'grupo' ? 'Grupo selecionado:' : 'Subgrupo selecionado:'}
                </span>
                <strong className="text-sm text-slate-900">
                  {deleteDialog.kind === 'grupo'
                    ? `${deleteDialog.grupo?.codigo || ''} — ${deleteDialog.grupo?.nome || ''}`
                    : `${deleteDialog.subgrupo?.codigo || ''} — ${deleteDialog.subgrupo?.nome || ''}`}
                </strong>
              </div>

              {deleteDialog.blockedMessage ? (
                <div className="p-3.5 rounded-lg bg-amber-50 border border-amber-200 text-amber-950 flex items-start gap-2.5">
                  <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
                  <p className="leading-relaxed font-medium">{deleteDialog.blockedMessage}</p>
                </div>
              ) : (
                <p className="text-slate-700 leading-relaxed">
                  Confirma que este {deleteDialog.kind === 'grupo' ? 'grupo' : 'subgrupo'} encontra-se totalmente sem
                  vínculos em todas as áreas operacionais e deseja excluí-lo definitivamente do catálogo compartilhado?
                </p>
              )}

              <div className="pt-3 border-t border-slate-200 flex flex-wrap items-center justify-between gap-2">
                <div>
                  {deleteDialog.blockedMessage && deleteDialog.kind === 'grupo' && deleteDialog.grupo && canEdit && (
                    <button
                      type="button"
                      onClick={() => {
                        const grp = deleteDialog.grupo!;
                        setDeleteDialog(null);
                        setTransferProdutosModal({
                          isOpen: true,
                          mode: 'transfer',
                          grupo: grp,
                          subgrupoFilterId: null,
                        });
                      }}
                      className="px-3.5 py-2 rounded-lg bg-teal-700 hover:bg-teal-800 text-white font-semibold flex items-center gap-1.5 cursor-pointer"
                    >
                      <ArrowLeftRight className="w-3.5 h-3.5" />
                      <span>Transferir Produtos</span>
                    </button>
                  )}
                </div>

                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => setDeleteDialog(null)}
                    disabled={isSubmitting}
                    className="px-4 py-2 rounded-lg border border-slate-300 text-slate-700 hover:bg-slate-100 font-semibold cursor-pointer"
                  >
                    {deleteDialog.blockedMessage ? 'FECHAR' : 'CANCELAR'}
                  </button>

                  {!deleteDialog.blockedMessage && (
                    <button
                      type="button"
                      disabled={isSubmitting}
                      onClick={handleConfirmarExclusaoDefinitiva}
                      className="px-4 py-2 rounded-lg bg-rose-600 hover:bg-rose-700 text-white font-semibold flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                    >
                      {isSubmitting ? (
                        <>
                          <Loader2 className="w-4 h-4 animate-spin" />
                          <span>EXCLUINDO...</span>
                        </>
                      ) : (
                        <>
                          <Trash2 className="w-4 h-4" />
                          <span>CONFIRMAR EXCLUSÃO</span>
                        </>
                      )}
                    </button>
                  )}
                </div>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* ========================================================================
          MODAL §5 & §6: TRANSFERÊNCIA / CONSULTA EM MASSA DE PRODUTOS DO GRUPO
      ======================================================================== */}
      {transferProdutosModal.isOpen && transferProdutosModal.grupo && (
        <TransferirProdutosGrupoModal
          isOpen={transferProdutosModal.isOpen}
          initialMode={transferProdutosModal.mode}
          grupoOrigem={transferProdutosModal.grupo}
          initialSubgrupoFilterId={transferProdutosModal.subgrupoFilterId}
          grupos={grupos}
          subgrupos={subgrupos}
          currentUser={currentUser}
          canEdit={canEdit}
          onClose={() =>
            setTransferProdutosModal((prev) => ({
              ...prev,
              isOpen: false,
            }))
          }
          onTransferSuccess={() => {
            onUpdated();
          }}
        />
      )}

      {/* ========================================================================
          MODAL §8: UNIFICAÇÃO CONTROLADA DE GRUPOS DUPLICADOS
      ======================================================================== */}
      {unificarModalOpen && (
        <UnificarGruposModal
          isOpen={unificarModalOpen}
          grupos={grupos}
          initialGrupoOrigemId={unificarInitialOrigemId}
          onClose={() => setUnificarModalOpen(false)}
          onUnified={() => {
            onUpdated();
          }}
        />
      )}

      {/* ========================================================================
          MODAL SOMENTE LEITURA: DIAGNÓSTICO DE DIVERGÊNCIAS DO CATÁLOGO
      ======================================================================== */}
      {diagnosticoModalOpen && isAdmin && (
        <div className="fixed inset-0 z-[75] flex items-center justify-center p-4 bg-slate-950/65 backdrop-blur-xs">
          <div className="bg-white rounded-xl shadow-2xl border border-slate-200 w-full max-w-5xl max-h-[88vh] flex flex-col overflow-hidden">
            <div className="px-5 py-3.5 bg-slate-900 text-white flex items-center justify-between border-b border-slate-800 shrink-0">
              <div className="flex items-center gap-2.5 min-w-0">
                <Activity className="w-5 h-5 text-teal-400 shrink-0" />
                <div className="min-w-0">
                  <h3 className="text-sm font-bold truncate">
                    Diagnóstico de Divergências do Catálogo (Somente Leitura)
                  </h3>
                  <p className="text-[11px] text-slate-300 truncate">
                    Auditoria entre banco central e bancos das áreas operacionais — nenhuma alteração automática é executada
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setDiagnosticoModalOpen(false)}
                className="p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 cursor-pointer"
                title="Fechar diagnóstico"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="flex-1 overflow-y-auto p-5 space-y-4 text-xs">
              <div className="p-3 rounded-lg bg-slate-50 border border-slate-200 text-slate-700 flex items-center gap-2">
                <Lock className="w-4 h-4 text-slate-600 shrink-0" />
                <span>
                  Modo exclusivamente <strong>somente leitura</strong>. As divergências listadas exigem análise administrativa e não sofrem correção automática.
                </span>
              </div>

              {diagnosticoError && (
                <div className="p-3 rounded-lg bg-rose-50 border border-rose-200 text-rose-800 flex items-center gap-2">
                  <AlertCircle className="w-4 h-4 text-rose-600 shrink-0" />
                  <span>{diagnosticoError}</span>
                </div>
              )}

              {diagnosticoData && (
                <>
                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 tabular-nums">
                    <div className="p-3 rounded-lg border border-slate-200 bg-white">
                      <div className="text-[11px] text-slate-500">Total de Divergências</div>
                      <div className="text-lg font-bold text-slate-900">
                        {diagnosticoData.total_divergencias ?? 0}
                      </div>
                    </div>
                    <div className="p-3 rounded-lg border border-slate-200 bg-white">
                      <div className="text-[11px] text-slate-500">Áreas Analisadas</div>
                      <div className="text-sm font-bold text-teal-800 mt-1">
                        {(diagnosticoData.areas_analisadas || []).length > 0
                          ? diagnosticoData.areas_analisadas.join(', ')
                          : 'Nenhuma'}
                      </div>
                    </div>
                    <div className="p-3 rounded-lg border border-slate-200 bg-white">
                      <div className="text-[11px] text-slate-500">Áreas Indisponíveis</div>
                      <div className="text-lg font-bold text-amber-700">
                        {(diagnosticoData.areas_indisponiveis || []).length}
                      </div>
                    </div>
                    <div className="p-3 rounded-lg border border-slate-200 bg-white">
                      <div className="text-[11px] text-slate-500">Áreas Sem Permissão</div>
                      <div className="text-lg font-bold text-slate-700">
                        {(diagnosticoData.areas_sem_permissao || []).length}
                      </div>
                    </div>
                  </div>

                  {(diagnosticoData.areas_indisponiveis || []).length > 0 && (
                    <div className="p-3 rounded-lg bg-amber-50 border border-amber-200 text-amber-950 space-y-1">
                      <div className="font-bold flex items-center gap-1.5">
                        <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0" />
                        <span>Áreas indisponíveis no momento:</span>
                      </div>
                      {diagnosticoData.areas_indisponiveis.map((ai: any) => (
                        <div key={ai.area_sigla} className="pl-5">
                          <strong>{ai.area_sigla}</strong> ({ai.area_nome}): {ai.motivo}
                        </div>
                      ))}
                    </div>
                  )}

                  <div className="flex flex-wrap items-center gap-3">
                    <select
                      value={diagnosticoAreaFilter}
                      onChange={(e) => {
                        setDiagnosticoAreaFilter(e.target.value);
                        setDiagnosticoPage(1);
                      }}
                      className="px-2.5 py-1.5 bg-white border border-slate-300 rounded-lg text-xs text-slate-800"
                    >
                      <option value="todas">Área: Todas permitidas</option>
                      {(diagnosticoData.areas_analisadas || []).map((sigla: string) => (
                        <option key={sigla} value={sigla}>
                          {sigla}
                        </option>
                      ))}
                    </select>

                    <select
                      value={diagnosticoTipoFilter}
                      onChange={(e) => {
                        setDiagnosticoTipoFilter(e.target.value);
                        setDiagnosticoPage(1);
                      }}
                      className="px-2.5 py-1.5 bg-white border border-slate-300 rounded-lg text-xs text-slate-800"
                    >
                      <option value="todos">Tipo: Todos</option>
                      <option value="grupo_ausente_area">Grupo ausente na área</option>
                      <option value="grupo_exclusivo_area">Grupo exclusivo da área</option>
                      <option value="subgrupo_ausente_area">Subgrupo ausente na área</option>
                      <option value="subgrupo_exclusivo_area">Subgrupo exclusivo da área</option>
                      <option value="divergencia_codigo">Divergência de grupo/código</option>
                      <option value="divergencia_subgrupo">Divergência de subgrupo</option>
                      <option value="subgrupo_grupo_inconsistente">Subgrupo com grupo pai inconsistente</option>
                      <option value="vinculo_produto_invalido">Vínculo de produto inválido</option>
                    </select>
                  </div>
                </>
              )}

              {diagnosticoLoading ? (
                <div className="py-10 flex items-center justify-center gap-2 text-slate-500">
                  <Loader2 className="w-5 h-5 animate-spin text-teal-700" />
                  <span>Analisando consistência do catálogo...</span>
                </div>
              ) : diagnosticoData && (diagnosticoData.divergencias || []).length > 0 ? (
                <div className="border border-slate-200 rounded-xl overflow-hidden">
                  <table className="w-full text-left text-xs border-collapse">
                    <thead className="bg-slate-100 text-slate-700 font-semibold border-b border-slate-200">
                      <tr>
                        <th className="py-2 px-3 w-20">Área</th>
                        <th className="py-2 px-3 w-48">Tipo</th>
                        <th className="py-2 px-3 w-36">Registro</th>
                        <th className="py-2 px-3">Descrição</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {diagnosticoData.divergencias.map((d: any, idx: number) => (
                        <tr key={`${d.area_sigla}-${d.tipo}-${d.entidade_id || idx}-${idx}`} className="hover:bg-slate-50">
                          <td className="py-2 px-3 font-bold text-slate-800">{d.area_sigla}</td>
                          <td className="py-2 px-3 font-mono text-[11px] text-slate-700">{d.tipo}</td>
                          <td className="py-2 px-3 font-mono text-slate-700">
                            {d.codigo || (d.entidade_id ? `#${d.entidade_id}` : '-')}
                          </td>
                          <td className="py-2 px-3 text-slate-700">{d.descricao}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : diagnosticoData ? (
                <div className="py-8 text-center rounded-xl border border-emerald-200 bg-emerald-50/70 text-emerald-900 font-medium">
                  Nenhuma divergência encontrada para os filtros selecionados.
                </div>
              ) : null}
            </div>

            <div className="px-5 py-3 bg-slate-50 border-t border-slate-200 flex items-center justify-between gap-3 text-xs shrink-0">
              <div className="text-slate-600 tabular-nums">
                {diagnosticoData?.paginacao
                  ? `Página ${diagnosticoData.paginacao.page} de ${diagnosticoData.paginacao.total_pages} · ${diagnosticoData.paginacao.total} ocorrência(s)`
                  : ''}
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={diagnosticoLoading || !diagnosticoData?.paginacao || diagnosticoData.paginacao.page <= 1}
                  onClick={() => setDiagnosticoPage((p) => Math.max(1, p - 1))}
                  className="px-3 py-1.5 rounded-lg border border-slate-300 bg-white hover:bg-slate-100 text-slate-700 font-semibold flex items-center gap-1 cursor-pointer disabled:opacity-40"
                >
                  <ChevronLeft className="w-3.5 h-3.5" />
                  <span>Anterior</span>
                </button>
                <button
                  type="button"
                  disabled={
                    diagnosticoLoading ||
                    !diagnosticoData?.paginacao ||
                    diagnosticoData.paginacao.page >= diagnosticoData.paginacao.total_pages
                  }
                  onClick={() => setDiagnosticoPage((p) => p + 1)}
                  className="px-3 py-1.5 rounded-lg border border-slate-300 bg-white hover:bg-slate-100 text-slate-700 font-semibold flex items-center gap-1 cursor-pointer disabled:opacity-40"
                >
                  <span>Próxima</span>
                  <ChevronRight className="w-3.5 h-3.5" />
                </button>
                <button
                  type="button"
                  onClick={() => setDiagnosticoModalOpen(false)}
                  className="px-4 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-900 text-white font-semibold cursor-pointer"
                >
                  FECHAR
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </>
  );
};

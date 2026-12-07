import React, { useState, useEffect, useRef, useMemo } from 'react';
import {
  PackageCheck,
  Plus,
  Printer,
  RotateCcw,
  Search,
  Filter,
  Calendar,
  AlertCircle,
  CheckCircle2,
  Eye,
  X,
  Download,
  Trash2,
  Loader2,
  RefreshCw,
} from 'lucide-react';
import type { Consumo, Produto, LoteEstoque, CentroCusto, Usuario } from '../types/index.ts';
import { SearchableSelect, type SearchableOption } from './SearchableSelect.tsx';
import { PdfPrintModal } from './PdfPrintModal.tsx';
import { useToast } from '../context/ToastContext.tsx';
import { getAuthHeaders } from '../utils/apiUtils.ts';
import { formatDateTimeBrasilia } from '../utils/dateUtils.ts';
import { round4, parseDecimal, parseDecimalNullable, hasSufficientStock } from '../utils/numberUtils.ts';
import {
  generateComprovanteConsumoPDF,
  type PdfGeneratedDocument,
  type PdfOutputMode,
} from '../utils/pdfGenerator.ts';

interface ConsumoViewProps {
  currentUser: Usuario;
  activeAreaSigla?: string;
  activeAreaNome?: string;
  centrosCusto: CentroCusto[];
  produtos: Produto[];
  onRefresh?: () => void;
}

interface NewConsumoItem {
  produto_id: number;
  produto_codigo: string;
  produto_nome: string;
  unidade_medida: string;
  lote_id: number;
  numero_lote: string;
  data_validade: string | null;
  saldo_disponivel: number;
  quantidade: number;
  custo_unitario: number;
}

function generateClientRequestId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `cons-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function formatHttpErrorMessage(status: number, rawBody: any, fallback: string): string {
  const serverMsg =
    rawBody && typeof rawBody === 'object' && typeof rawBody.error === 'string'
      ? rawBody.error.trim()
      : '';
  if (status === 401) {
    return serverMsg || 'Sessão expirada ou não autenticada (401). Faça login novamente; os dados preenchidos foram preservados.';
  }
  if (status === 403) {
    return serverMsg || 'Você não possui permissão para realizar esta operação nesta área (403).';
  }
  if (status >= 500) {
    return serverMsg
      ? `Erro interno no servidor (${status}): ${serverMsg}`
      : `Erro interno no servidor (${status}). Os dados preenchidos foram preservados; tente novamente.`;
  }
  return serverMsg || fallback;
}

export const ConsumoView: React.FC<ConsumoViewProps> = ({
  currentUser,
  activeAreaSigla = 'ALM',
  activeAreaNome = 'Almoxarifado',
  centrosCusto,
  produtos,
  onRefresh,
}) => {
  const { toast } = useToast();

  const [consumos, setConsumos] = useState<Consumo[]>([]);
  const [catalogoProdutos, setCatalogoProdutos] = useState<Produto[]>(produtos);
  const [loadingList, setLoadingList] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [isEstornando, setIsEstornando] = useState(false);
  const [isGeneratingPdf, setIsGeneratingPdf] = useState(false);

  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [successMsg, setSuccessMsg] = useState<string | null>(null);
  const [modalError, setModalError] = useState<string | null>(null);
  const [estornoError, setEstornoError] = useState<string | null>(null);

  // Recuperação caso o consumo seja salvo mas falhe a geração de PDF
  const [pendingReceiptConsumo, setPendingReceiptConsumo] = useState<Consumo | null>(null);
  const [receiptErrorMsg, setReceiptErrorMsg] = useState<string | null>(null);
  const [pdfPreviewDoc, setPdfPreviewDoc] = useState<PdfGeneratedDocument | null>(null);

  // Filtros
  const [searchTerm, setSearchTerm] = useState('');
  const [filtroCcId, setFiltroCcId] = useState<string>('');
  const [dataInicio, setDataInicio] = useState('');
  const [dataFim, setDataFim] = useState('');
  const [isFilterOpen, setIsFilterOpen] = useState(false);

  const activeFiltersCount = useMemo(() => {
    let count = 0;
    if (searchTerm.trim() !== '') count++;
    if (filtroCcId !== '') count++;
    if (dataInicio !== '') count++;
    if (dataFim !== '') count++;
    return count;
  }, [searchTerm, filtroCcId, dataInicio, dataFim]);

  // Modais
  const [isNovoModalOpen, setIsNovoModalOpen] = useState(false);
  const [isDetalhesModalOpen, setIsDetalhesModalOpen] = useState(false);
  const [isEstornoModalOpen, setIsEstornoModalOpen] = useState(false);

  // Dados do Consumo Selecionado / Detalhes
  const [selectedConsumo, setSelectedConsumo] = useState<Consumo | null>(null);
  const [justificativaEstorno, setJustificativaEstorno] = useState('');

  // Formulário Novo Consumo
  const [novoCentroCustoId, setNovoCentroCustoId] = useState<number>(0);
  const [novoResponsavel, setNovoResponsavel] = useState('');
  const [novaObservacao, setNovaObservacao] = useState('');
  const [itensNovoConsumo, setItensNovoConsumo] = useState<NewConsumoItem[]>([]);

  // Item sendo adicionado no formulário
  const [prodSelectId, setProdSelectId] = useState<number>(0);
  const [lotesProduto, setLotesProduto] = useState<LoteEstoque[]>([]);
  const [loteSelectId, setLoteSelectId] = useState<number>(0);
  const [itemQuantidadeInput, setItemQuantidadeInput] = useState<string>('1');
  const [loadingLotes, setLoadingLotes] = useState(false);

  // Travas síncronas contra clique duplo e chave idempotente para retentativas após queda de conexão
  const submittingRef = useRef(false);
  const estornandoRef = useRef(false);
  const clientRequestIdRef = useRef<string>('');

  const isAlmoxarifeOrAdmin =
    currentUser.perfil === 'admin' ||
    currentUser.perfil === 'ti_dpo' ||
    currentUser.perfil === 'almoxarife';

  const fetchConsumos = async () => {
    setLoadingList(true);
    try {
      let url = '/api/consumos?';
      if (filtroCcId) url += `centro_custo_id=${filtroCcId}&`;
      if (dataInicio) url += `data_inicio=${dataInicio}&`;
      if (dataFim) url += `data_fim=${dataFim}&`;
      if (searchTerm) url += `busca=${encodeURIComponent(searchTerm)}&`;

      const res = await fetch(url, {
        headers: getAuthHeaders({ 'X-Area-Sigla': activeAreaSigla }),
      });
      if (!res.ok) {
        let body: any = null;
        try { body = await res.json(); } catch {}
        throw new Error(formatHttpErrorMessage(res.status, body, 'Falha ao carregar registros de consumo.'));
      }
      const data = await res.json();
      setConsumos(Array.isArray(data) ? data : []);
    } catch (err: any) {
      setErrorMsg(err?.message || 'Falha de conexão ao listar consumos.');
    } finally {
      setLoadingList(false);
    }
  };

  useEffect(() => {
    setCatalogoProdutos(produtos);
  }, [produtos]);

  const fetchCatalogoProdutos = async () => {
    try {
      const res = await fetch('/api/produtos?apenas_ativos=false', {
        headers: getAuthHeaders({ 'X-Area-Sigla': activeAreaSigla }),
      });
      if (res.ok) {
        const data = await res.json();
        if (Array.isArray(data)) {
          setCatalogoProdutos(data);
        }
      }
    } catch {
      // fallback ao catálogo em memória
    }
  };

  useEffect(() => {
    fetchConsumos();
    fetchCatalogoProdutos();
  }, [activeAreaSigla, filtroCcId, dataInicio, dataFim]);

  useEffect(() => {
    if (isNovoModalOpen) {
      fetchCatalogoProdutos();
    }
  }, [isNovoModalOpen, activeAreaSigla]);

  const filterRealLotes = (rawLotes: LoteEstoque[] | undefined | null): LoteEstoque[] => {
    if (!Array.isArray(rawLotes)) return [];
    return rawLotes.filter((l) => {
      const saldo = round4(parseDecimal(l.quantidade_atual, 0));
      if (saldo <= 0) return false;
      const num = String(l.numero_lote || '').trim().toUpperCase();
      const hasRealNum =
        num !== '' &&
        num !== 'SEM LOTE' &&
        num !== 'S/ LOTE' &&
        num !== 'S/L' &&
        num !== 'N/A' &&
        num !== 'LOTE-PADRAO' &&
        num !== 'PADRAO-SEM-VALIDADE';
      const hasValidade = Boolean(l.data_validade && String(l.data_validade).trim() !== '');
      return hasRealNum || hasValidade;
    });
  };

  const formatValidadeShort = (val?: string | null): string => {
    if (!val) return 'S/V';
    const clean = String(val).trim().slice(0, 10);
    if (/^\d{4}-\d{2}-\d{2}$/.test(clean)) {
      const [y, m, d] = clean.split('-');
      return `${d}/${m}/${y}`;
    }
    return clean;
  };

  // Carrega lotes válidos quando o produto selecionado ou a área mudarem
  useEffect(() => {
    if (!prodSelectId) {
      setLotesProduto([]);
      setLoteSelectId(0);
      setLoadingLotes(false);
      return;
    }

    const hojeStr = new Date().toISOString().slice(0, 10);
    const prodLocal = catalogoProdutos.find((p) => Number(p.id) === Number(prodSelectId));
    const lotesLocais = filterRealLotes(prodLocal?.lotes);

    if (lotesLocais.length > 0) {
      setLotesProduto(lotesLocais);
      const primeiroValido =
        lotesLocais.find(
          (l) =>
            parseDecimal(l.quantidade_atual, 0) > 0 &&
            (!l.data_validade || String(l.data_validade).slice(0, 10) >= hojeStr)
        ) || lotesLocais[0];
      setLoteSelectId(primeiroValido ? Number(primeiroValido.id) : 0);
    } else {
      setLotesProduto([]);
      setLoteSelectId(0);
    }

    let cancelled = false;
    const loadLotes = async () => {
      if (lotesLocais.length === 0) {
        setLoadingLotes(true);
      }
      try {
        let res = await fetch(`/api/produtos/${prodSelectId}/lotes?apenas_com_saldo=true`, {
          headers: getAuthHeaders({ 'X-Area-Sigla': activeAreaSigla }),
        });
        if (!res.ok) {
          res = await fetch(`/api/lotes?produto_id=${prodSelectId}&apenas_com_saldo=true`, {
            headers: getAuthHeaders({ 'X-Area-Sigla': activeAreaSigla }),
          });
        }
        if (res.ok && !cancelled) {
          const data: LoteEstoque[] = await res.json();
          const reais = filterRealLotes(data);
          setLotesProduto(reais);
          if (reais.length > 0) {
            setLoteSelectId((prevId) => {
              if (prevId && reais.some((l) => Number(l.id) === Number(prevId))) {
                return prevId;
              }
              const primeiroValido =
                reais.find(
                  (l) =>
                    parseDecimal(l.quantidade_atual, 0) > 0 &&
                    (!l.data_validade || String(l.data_validade).slice(0, 10) >= hojeStr)
                ) || reais[0];
              return primeiroValido ? Number(primeiroValido.id) : 0;
            });
          } else {
            setLoteSelectId(0);
          }
        }
      } catch {
        if (!cancelled && lotesLocais.length === 0) {
          setLotesProduto([]);
          setLoteSelectId(0);
        }
      } finally {
        if (!cancelled) {
          setLoadingLotes(false);
        }
      }
    };

    loadLotes();
    return () => {
      cancelled = true;
    };
  }, [prodSelectId, activeAreaSigla]);

  const handleOpenNovoModal = () => {
    setErrorMsg(null);
    setModalError(null);
    clientRequestIdRef.current = generateClientRequestId();
    setIsNovoModalOpen(true);
  };

  const handleAddItem = () => {
    setModalError(null);
    if (!prodSelectId) {
      const msg = 'Selecione um produto antes de adicionar.';
      setModalError(msg);
      toast.error('Produto obrigatório', msg);
      return;
    }

    const qtdParsed = parseDecimalNullable(itemQuantidadeInput);
    if (qtdParsed === null || qtdParsed <= 0) {
      const msg = 'Informe uma quantidade válida maior que zero.';
      setModalError(msg);
      toast.error('Quantidade inválida', msg);
      return;
    }

    const prod = catalogoProdutos.find((p) => Number(p.id) === Number(prodSelectId));
    if (!prod) {
      const msg = 'Produto selecionado não localizado no catálogo da área.';
      setModalError(msg);
      return;
    }

    const hojeStr = new Date().toISOString().slice(0, 10);
    const jaAdicionadoTotalProd = round4(
      itensNovoConsumo
        .filter((i) => Number(i.produto_id) === Number(prod.id))
        .reduce((acc, curr) => acc + curr.quantidade, 0)
    );
    const saldoGeralDisponivel = round4(parseDecimal(prod.quantidade_atual, 0) - jaAdicionadoTotalProd);

    let lote: LoteEstoque | undefined;
    if (loteSelectId > 0) {
      lote = lotesProduto.find((l) => Number(l.id) === Number(loteSelectId));
      if (!lote) {
        const msg = 'Lote selecionado inválido ou sem saldo.';
        setModalError(msg);
        toast.error('Lote inválido', msg);
        return;
      }
      if (lote.data_validade && String(lote.data_validade).slice(0, 10) < hojeStr) {
        const msg = `O lote "${lote.numero_lote}" está VENCIDO (${formatValidadeShort(lote.data_validade)}) e não pode ser dispensado para consumo.`;
        setModalError(msg);
        toast.error('Lote vencido', msg);
        return;
      }

      const jaAdicionadoLote = round4(
        itensNovoConsumo
          .filter((i) => Number(i.lote_id) === Number(lote!.id))
          .reduce((acc, curr) => acc + curr.quantidade, 0)
      );
      const saldoLoteReal = round4(parseDecimal(lote.quantidade_atual, 0) - jaAdicionadoLote);

      if (!hasSufficientStock(saldoLoteReal, qtdParsed)) {
        const msg = `Saldo insuficiente no lote "${lote.numero_lote}". Disponível: ${saldoLoteReal} ${prod.unidade_medida}, Solicitado: ${qtdParsed} ${prod.unidade_medida}.`;
        setModalError(msg);
        toast.error('Saldo insuficiente no lote', msg);
        return;
      }

      if (!hasSufficientStock(saldoGeralDisponivel, qtdParsed)) {
        const msg = `Divergência entre saldo geral e lote para "${prod.codigo} - ${prod.nome}": saldo geral disponível é ${saldoGeralDisponivel} ${prod.unidade_medida}, mas o lote possui ${saldoLoteReal} ${prod.unidade_medida}.`;
        setModalError(msg);
        toast.error('Divergência de saldo', msg);
        return;
      }
    } else {
      // Sem lote específico selecionado: verifica se existem lotes reais cadastrados
      if (lotesProduto.length > 0) {
        const lotesValidos = lotesProduto.filter(
          (l) => !l.data_validade || String(l.data_validade).slice(0, 10) >= hojeStr
        );
        const jaAdicionadoSemLoteEsp = round4(
          itensNovoConsumo
            .filter((i) => Number(i.produto_id) === Number(prod.id))
            .reduce((acc, curr) => acc + curr.quantidade, 0)
        );
        const saldoValidoLotes = round4(
          lotesValidos.reduce((acc, l) => acc + parseDecimal(l.quantidade_atual, 0), 0) - jaAdicionadoSemLoteEsp
        );
        if (lotesValidos.length === 0) {
          const msg = `Todos os lotes ativos de "${prod.codigo} - ${prod.nome}" estão VENCIDOS e bloqueados para consumo.`;
          setModalError(msg);
          toast.error('Lote vencido', msg);
          return;
        }
        if (!hasSufficientStock(saldoValidoLotes, qtdParsed)) {
          const msg =
            Math.abs(saldoGeralDisponivel - saldoValidoLotes) > 0.0001
              ? `Divergência entre saldo geral (${saldoGeralDisponivel}) e lotes válidos (${saldoValidoLotes}) para "${prod.codigo} - ${prod.nome}". Solicitado: ${qtdParsed}.`
              : `Saldo insuficiente nos lotes válidos de "${prod.codigo} - ${prod.nome}". Disponível: ${saldoValidoLotes}, Solicitado: ${qtdParsed}.`;
          setModalError(msg);
          toast.error('Saldo insuficiente', msg);
          return;
        }
      }

      if (!hasSufficientStock(saldoGeralDisponivel, qtdParsed)) {
        const msg = `Saldo insuficiente no estoque geral de "${prod.codigo} - ${prod.nome}". Disponível: ${saldoGeralDisponivel} ${prod.unidade_medida}, Solicitado: ${qtdParsed} ${prod.unidade_medida}.`;
        setModalError(msg);
        toast.error('Saldo insuficiente', msg);
        return;
      }
    }

    const newItem: NewConsumoItem = {
      produto_id: prod.id,
      produto_codigo: prod.codigo,
      produto_nome: prod.nome,
      unidade_medida: prod.unidade_medida,
      lote_id: lote ? lote.id : 0,
      numero_lote: lote ? lote.numero_lote : lotesProduto.length > 0 ? 'FEFO AUTOMÁTICO' : 'SEM LOTE',
      data_validade: lote ? (lote.data_validade || null) : null,
      saldo_disponivel: lote
        ? round4(parseDecimal(lote.quantidade_atual, 0))
        : round4(parseDecimal(prod.quantidade_atual, 0)),
      quantidade: qtdParsed,
      custo_unitario: round4(prod.valor_unitario || prod.custo_unitario || 0),
    };

    // Rotaciona clientRequestId se o usuário editou os itens após erro de validação
    clientRequestIdRef.current = generateClientRequestId();
    setItensNovoConsumo((prev) => [...prev, newItem]);
    setProdSelectId(0);
    setLoteSelectId(0);
    setItemQuantidadeInput('1');
  };

  const handleRemoveItem = (index: number) => {
    setModalError(null);
    clientRequestIdRef.current = generateClientRequestId();
    setItensNovoConsumo((prev) => prev.filter((_, idx) => idx !== index));
  };

  const handleEmitirPdfConsumo = async (
    c: Consumo,
    mode: PdfOutputMode = 'print'
  ): Promise<boolean> => {
    setIsGeneratingPdf(true);
    setReceiptErrorMsg(null);
    try {
      let fullConsumo = c;
      if (!c.itens || c.itens.length === 0) {
        const res = await fetch(`/api/consumos/${c.id}`, {
          headers: getAuthHeaders({ 'X-Area-Sigla': activeAreaSigla }),
        });
        if (!res.ok) {
          let body: any = null;
          try { body = await res.json(); } catch {}
          throw new Error(formatHttpErrorMessage(res.status, body, 'Falha ao buscar itens do consumo para o comprovante.'));
        }
        fullConsumo = await res.json();
      }
      setSelectedConsumo(fullConsumo);
      const generated = await generateComprovanteConsumoPDF(
        fullConsumo,
        { sigla: activeAreaSigla, nome: activeAreaNome },
        mode
      );
      if (mode === 'print') {
        setPdfPreviewDoc(generated);
      }
      setPendingReceiptConsumo(null);
      setReceiptErrorMsg(null);
      return true;
    } catch (err: any) {
      console.error('Erro ao gerar PDF do consumo:', err);
      const msg = `O consumo ${c.numero_consumo} foi gravado com sucesso, mas houve falha ao gerar o comprovante PDF (${err?.message || 'erro desconhecido'}). Use o botão "Reemitir Comprovante" para gerar novamente sem nova baixa.`;
      setPendingReceiptConsumo(c);
      setReceiptErrorMsg(msg);
      toast.warning('Comprovante pendente de emissão', msg);
      return false;
    } finally {
      setIsGeneratingPdf(false);
    }
  };

  const handleCreateConsumo = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submittingRef.current || isSubmitting) return;

    setModalError(null);

    if (!novoCentroCustoId || Number(novoCentroCustoId) <= 0) {
      const msg = 'Selecione o Setor Atendido (Centro de Custo).';
      setModalError(msg);
      toast.error('Campo obrigatório', msg);
      return;
    }
    if (!novoResponsavel.trim()) {
      const msg = 'Informe o nome do Responsável pelo Recebimento.';
      setModalError(msg);
      toast.error('Campo obrigatório', msg);
      return;
    }
    if (itensNovoConsumo.length === 0) {
      const msg = prodSelectId
        ? 'Clique no botão "+" para incluir o produto selecionado na lista antes de confirmar a entrega.'
        : 'Adicione pelo menos 1 item à entrega antes de confirmar.';
      setModalError(msg);
      toast.error('Nenhum item na entrega', msg);
      return;
    }

    if (!clientRequestIdRef.current) {
      clientRequestIdRef.current = generateClientRequestId();
    }

    submittingRef.current = true;
    setIsSubmitting(true);
    setErrorMsg(null);

    let keepSameIdempotencyKey = false;

    try {
      const res = await fetch('/api/consumos', {
        method: 'POST',
        headers: getAuthHeaders({
          'Content-Type': 'application/json',
          'X-Area-Sigla': activeAreaSigla,
        }),
        body: JSON.stringify({
          centro_custo_id: novoCentroCustoId,
          responsavel_recebimento: novoResponsavel.trim(),
          observacao: novaObservacao.trim(),
          client_request_id: clientRequestIdRef.current,
          itens: itensNovoConsumo.map((i) => ({
            produto_id: i.produto_id,
            lote_id: i.lote_id,
            quantidade: i.quantidade,
            custo_unitario: i.custo_unitario,
          })),
        }),
      });

      let data: any = null;
      try {
        data = await res.json();
      } catch {
        data = null;
      }

      if (!res.ok) {
        if (res.status >= 500) {
          keepSameIdempotencyKey = true;
        }
        const errMessage = formatHttpErrorMessage(
          res.status,
          data,
          'Erro ao registrar entrega de consumo direto.'
        );
        throw new Error(errMessage);
      }

      if (!data || !data.id || !data.numero_consumo) {
        keepSameIdempotencyKey = true;
        throw new Error('Resposta inválida recebida do servidor ao confirmar consumo.');
      }

      // Entrega confirmada no banco: limpa formulário e fecha modal
      clientRequestIdRef.current = '';
      setSuccessMsg(`Consumo ${data.numero_consumo} registrado com sucesso! Estoque e Kardex atualizados.`);
      toast.success(
        'Entrega Confirmada',
        `Consumo ${data.numero_consumo} registrado com sucesso.`
      );
      setIsNovoModalOpen(false);
      setModalError(null);
      setNovoCentroCustoId(0);
      setNovoResponsavel('');
      setNovaObservacao('');
      setItensNovoConsumo([]);
      setProdSelectId(0);
      setLoteSelectId(0);
      setItemQuantidadeInput('1');

      setSelectedConsumo(data);
      fetchConsumos();
      fetchCatalogoProdutos();
      if (onRefresh) onRefresh();

      // Emissão isolada do comprovante PDF (se falhar, não desfaz nem duplica o consumo salvo)
      await handleEmitirPdfConsumo(data, 'print');
    } catch (err: any) {
      const isNetworkFailure =
        err instanceof TypeError ||
        /failed to fetch|networkerror|network request failed|load failed|aborted/i.test(String(err?.message || ''));

      if (isNetworkFailure) {
        keepSameIdempotencyKey = true;
      }

      const displayMsg = isNetworkFailure
        ? 'Falha de conexão com o servidor. Os dados preenchidos foram preservados; ao tentar novamente, o sistema evita baixas duplicadas.'
        : (err?.message || 'Erro inesperado ao registrar consumo.');

      setModalError(displayMsg);
      setErrorMsg(displayMsg);
      toast.error('Não foi possível confirmar a entrega', displayMsg);
    } finally {
      if (!keepSameIdempotencyKey && isNovoModalOpen) {
        // Em erros de regra de negócio (400), mantém chave nova se o usuário ajustar os itens
      }
      submittingRef.current = false;
      setIsSubmitting(false);
    }
  };

  const handleOpenDetalhes = async (c: Consumo) => {
    setErrorMsg(null);
    try {
      const res = await fetch(`/api/consumos/${c.id}`, {
        headers: getAuthHeaders({ 'X-Area-Sigla': activeAreaSigla }),
      });
      if (res.ok) {
        const fullConsumo = await res.json();
        setSelectedConsumo(fullConsumo);
        setIsDetalhesModalOpen(true);
        return;
      }
    } catch {
      // fallback abaixo
    }
    setSelectedConsumo(c);
    setIsDetalhesModalOpen(true);
  };

  const handleConfirmEstorno = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedConsumo || estornandoRef.current || isEstornando) return;
    setEstornoError(null);

    if (!justificativaEstorno.trim()) {
      const msg = 'A justificativa é obrigatória para confirmar o estorno.';
      setEstornoError(msg);
      toast.error('Campo obrigatório', msg);
      return;
    }

    estornandoRef.current = true;
    setIsEstornando(true);
    try {
      const res = await fetch(`/api/consumos/${selectedConsumo.id}/estorno`, {
        method: 'POST',
        headers: getAuthHeaders({
          'Content-Type': 'application/json',
          'X-Area-Sigla': activeAreaSigla,
        }),
        body: JSON.stringify({ justificativa: justificativaEstorno.trim() }),
      });

      let data: any = null;
      try { data = await res.json(); } catch {}
      if (!res.ok) {
        throw new Error(formatHttpErrorMessage(res.status, data, 'Erro ao estornar consumo.'));
      }

      const okMsg = `Consumo ${selectedConsumo.numero_consumo} estornado com sucesso. Saldo devolvido ao estoque e registrado no Kardex.`;
      setSuccessMsg(okMsg);
      toast.success('Estorno Concluído', okMsg);
      setIsEstornoModalOpen(false);
      setEstornoError(null);
      setJustificativaEstorno('');
      fetchConsumos();
      fetchCatalogoProdutos();
      if (onRefresh) onRefresh();
    } catch (err: any) {
      const msg =
        err instanceof TypeError
          ? 'Falha de conexão ao tentar estornar o consumo.'
          : (err?.message || 'Erro ao estornar.');
      setEstornoError(msg);
      toast.error('Falha no estorno', msg);
    } finally {
      estornandoRef.current = false;
      setIsEstornando(false);
    }
  };

  const productOptions: SearchableOption[] = catalogoProdutos
    .filter((p) => p.ativo)
    .map((p) => {
      const lotesReais = filterRealLotes(p.lotes);
      return {
        value: p.id,
        label: `${p.codigo} - ${p.nome}`,
        secondaryLabel: `Saldo: ${round4(p.quantidade_atual)} ${p.unidade_medida}${
          lotesReais.length > 0 ? ` • ${lotesReais.length} lote(s)` : ''
        }${p.controla_validade === 1 ? ' • Validade controlada' : ''}`,
      };
    });

  const ccOptions: SearchableOption[] = centrosCusto
    .filter((cc) => cc.ativo)
    .map((cc) => ({
      value: cc.id,
      label: `${cc.codigo} - ${cc.nome}`,
      secondaryLabel: cc.departamento,
    }));

  return (
    <div className="p-6 max-w-7xl mx-auto space-y-6">
      {/* Topo do Módulo */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 pb-4 border-b border-slate-200">
        <div>
          <div className="flex items-center gap-2">
            <span className="p-2 bg-[#00237D]/10 text-[#00237D] rounded-lg">
              <PackageCheck className="w-5 h-5" />
            </span>
            <h1 className="text-xl font-bold text-slate-900 tracking-tight">
              Módulo de Consumo Direto
            </h1>
            <span className="text-[11px] font-bold uppercase tracking-wider bg-slate-100 text-[#00237D] px-2 py-0.5 rounded border border-slate-200 font-mono">
              Área: {activeAreaSigla} ({activeAreaNome})
            </span>
          </div>
          <p className="text-xs text-slate-500 mt-1">
            Entrega direta de {activeAreaSigla === 'CAF' ? 'medicamentos' : 'insumos e materiais'} para um setor assistencial, com responsável pelo recebimento, sem requisição prévia.
          </p>
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => setIsFilterOpen(!isFilterOpen)}
            className={`px-3.5 py-2 text-xs font-bold uppercase tracking-wider rounded-lg flex items-center gap-1.5 shadow-xs transition-all cursor-pointer ${
              isFilterOpen || activeFiltersCount > 0
                ? 'bg-[#00237D] text-white'
                : 'bg-slate-100 text-slate-700 hover:bg-slate-200 border border-slate-300'
            }`}
          >
            <Filter className="w-4 h-4" />
            <span>FILTROS</span>
            {activeFiltersCount > 0 && (
              <span className="ml-1 px-1.5 py-0.2 bg-amber-400 text-slate-900 font-extrabold text-[10px] rounded-full">
                {activeFiltersCount}
              </span>
            )}
          </button>

          {isAlmoxarifeOrAdmin && (
            <button
              type="button"
              onClick={handleOpenNovoModal}
              className="flex items-center gap-1.5 px-3.5 py-2 bg-[#00237D] hover:bg-[#001c66] text-white text-xs font-semibold rounded-lg shadow-sm transition-all cursor-pointer"
            >
              <Plus className="w-4 h-4" />
              <span>Novo Consumo</span>
            </button>
          )}
        </div>
      </div>

      {/* Alertas na listagem */}
      {errorMsg && !isNovoModalOpen && (
        <div className="p-3.5 bg-rose-50 border border-rose-200 rounded-lg text-rose-700 text-xs flex items-start justify-between gap-2">
          <div className="flex items-start gap-2">
            <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
            <span>{errorMsg}</span>
          </div>
          <button
            type="button"
            onClick={() => setErrorMsg(null)}
            className="text-rose-400 hover:text-rose-600 cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}
      {successMsg && (
        <div className="p-3.5 bg-emerald-50 border border-emerald-200 rounded-lg text-emerald-800 text-xs flex items-start justify-between gap-2">
          <div className="flex items-start gap-2">
            <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5" />
            <span>{successMsg}</span>
          </div>
          <button
            type="button"
            onClick={() => setSuccessMsg(null)}
            className="text-emerald-500 hover:text-emerald-700 cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {/* Recuperação de comprovante sem nova baixa de estoque */}
      {pendingReceiptConsumo && receiptErrorMsg && (
        <div className="p-4 bg-amber-50 border border-amber-300 rounded-xl text-amber-900 text-xs flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="flex items-start gap-2.5">
            <AlertCircle className="w-4 h-4 shrink-0 mt-0.5 text-amber-700" />
            <div>
              <div className="font-bold">Comprovante pendente — Consumo {pendingReceiptConsumo.numero_consumo} já registrado</div>
              <div className="mt-0.5">{receiptErrorMsg}</div>
            </div>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              disabled={isGeneratingPdf}
              onClick={() => handleEmitirPdfConsumo(pendingReceiptConsumo, 'print')}
              className="px-3 py-1.5 bg-[#00237D] hover:bg-[#001c66] text-white font-bold rounded-lg flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
            >
              {isGeneratingPdf ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <RefreshCw className="w-3.5 h-3.5" />}
              <span>Reemitir Comprovante</span>
            </button>
            <button
              type="button"
              disabled={isGeneratingPdf}
              onClick={() => handleEmitirPdfConsumo(pendingReceiptConsumo, 'download')}
              className="px-3 py-1.5 bg-white border border-amber-300 hover:bg-amber-100 text-amber-900 font-bold rounded-lg flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
            >
              <Download className="w-3.5 h-3.5" />
              <span>Baixar PDF</span>
            </button>
          </div>
        </div>
      )}

      {/* Barra de Filtros Retrátil */}
      {isFilterOpen && (
        <div className="bg-white p-4 rounded-xl border border-slate-200 shadow-sm space-y-4 animate-fadeIn">
          <div className="flex items-center justify-between border-b border-slate-100 pb-2">
            <span className="text-xs font-bold uppercase text-slate-700 tracking-wider flex items-center gap-1.5">
              <Filter className="w-4 h-4 text-[#00237D]" />
              Painel de Filtros e Pesquisa
            </span>
            <button
              type="button"
              onClick={() => setIsFilterOpen(false)}
              className="text-xs text-slate-400 hover:text-slate-600 cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
            <div className="relative">
              <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={searchTerm}
                onChange={(e) => setSearchTerm(e.target.value)}
                placeholder="Buscar por número, setor ou recebedor..."
                className="w-full pl-9 pr-3 py-1.5 bg-slate-50 border border-slate-200 rounded-lg text-xs focus:outline-none focus:border-[#00237D]"
              />
            </div>

            <div>
              <select
                value={filtroCcId}
                onChange={(e) => setFiltroCcId(e.target.value)}
                className="w-full px-2.5 py-1.5 bg-slate-50 border border-slate-200 rounded-lg text-xs text-slate-700 focus:outline-none focus:border-[#00237D]"
              >
                <option value="">Todos os Setores (Centros de Custo)</option>
                {centrosCusto.map((cc) => (
                  <option key={cc.id} value={cc.id}>
                    {cc.codigo} - {cc.nome}
                  </option>
                ))}
              </select>
            </div>

            <div className="flex items-center gap-2 text-xs text-slate-500">
              <Calendar className="w-3.5 h-3.5 shrink-0" />
              <input
                type="date"
                value={dataInicio}
                onChange={(e) => setDataInicio(e.target.value)}
                className="px-2 py-1 bg-slate-50 border border-slate-200 rounded text-xs w-full"
              />
              <span>até</span>
              <input
                type="date"
                value={dataFim}
                onChange={(e) => setDataFim(e.target.value)}
                className="px-2 py-1 bg-slate-50 border border-slate-200 rounded text-xs w-full"
              />
            </div>
          </div>

          <div className="flex items-center justify-end gap-2 pt-2 border-t border-slate-100">
            <button
              type="button"
              onClick={() => {
                setSearchTerm('');
                setFiltroCcId('');
                setDataInicio('');
                setDataFim('');
              }}
              className="px-3.5 py-1.5 bg-slate-100 hover:bg-slate-200 text-slate-700 font-bold text-xs rounded-lg transition-colors cursor-pointer"
            >
              LIMPAR FILTROS
            </button>
            <button
              type="button"
              onClick={() => {
                fetchConsumos();
                setIsFilterOpen(false);
              }}
              className="px-4 py-1.5 bg-[#00237D] hover:bg-[#001c66] text-white font-bold text-xs rounded-lg shadow-xs transition-colors cursor-pointer uppercase tracking-wider"
            >
              PESQUISAR / APLICAR
            </button>
            <button
              type="button"
              onClick={() => setIsFilterOpen(false)}
              className="px-3.5 py-1.5 bg-slate-200 hover:bg-slate-300 text-slate-700 font-bold text-xs rounded-lg transition-colors cursor-pointer"
            >
              FECHAR
            </button>
          </div>
        </div>
      )}

      {/* Tabela de Consumos */}
      <div className="bg-white border border-slate-200 rounded-xl shadow-2xs overflow-hidden">
        <table className="w-full text-left border-collapse">
          <thead>
            <tr className="bg-slate-50/80 border-b border-slate-200 text-[11px] font-bold text-slate-600 uppercase tracking-wider">
              <th className="px-4 py-3">Número</th>
              <th className="px-4 py-3">Data e Hora</th>
              <th className="px-4 py-3">Setor Atendido</th>
              <th className="px-4 py-3">Recebido por</th>
              <th className="px-4 py-3">Entregue por</th>
              <th className="px-4 py-3 text-center">Itens</th>
              <th className="px-4 py-3 text-right">Ações</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100 text-xs text-slate-700">
            {consumos.length === 0 ? (
              <tr>
                <td colSpan={7} className="px-4 py-10 text-center text-slate-400">
                  {loadingList ? 'Carregando entregas de consumo...' : 'Nenhum registro de consumo localizado para a área ativa.'}
                </td>
              </tr>
            ) : (
              consumos.map((c) => (
                <tr key={c.id} className="hover:bg-slate-50/60 transition-colors">
                  <td className="px-4 py-3 font-mono font-bold text-[#00237D]">
                    <div className="flex items-center gap-2">
                      <span>{c.numero_consumo}</span>
                      {c.estornado && (
                        <span className="px-1.5 py-0.5 text-[10px] font-sans font-bold uppercase bg-rose-100 text-rose-700 border border-rose-200 rounded">
                          Estornado
                        </span>
                      )}
                    </div>
                  </td>
                  <td className="px-4 py-3 text-slate-600">
                    {formatDateTimeBrasilia(c.data_consumo, { hideSeconds: true })}
                  </td>
                  <td className="px-4 py-3 font-semibold text-slate-900">
                    {c.centro_custo_nome || '—'}
                    {c.centro_custo_codigo && (
                      <span className="text-[10px] text-slate-400 font-mono ml-1">
                        ({c.centro_custo_codigo})
                      </span>
                    )}
                  </td>
                  <td className="px-4 py-3 text-slate-800">
                    <span className="font-medium">{c.responsavel_recebimento}</span>
                  </td>
                  <td className="px-4 py-3 text-slate-600">
                    {c.usuario_nome || 'Almoxarife'}
                  </td>
                  <td className="px-4 py-3 text-center">
                    <span className="inline-block px-2 py-0.5 bg-slate-100 rounded text-[11px] font-bold text-slate-700">
                      {c.total_itens || 0}
                    </span>
                  </td>
                  <td className="px-4 py-3 text-right space-x-1">
                    <button
                      type="button"
                      onClick={() => handleOpenDetalhes(c)}
                      className="p-1.5 text-slate-600 hover:text-blue-700 hover:bg-blue-50 rounded transition-colors cursor-pointer"
                      title="Ver Detalhes"
                    >
                      <Eye className="w-4 h-4 inline" />
                    </button>

                    <button
                      type="button"
                      disabled={isGeneratingPdf}
                      onClick={() => handleEmitirPdfConsumo(c, 'print')}
                      className="p-1.5 text-slate-600 hover:text-[#00237D] hover:bg-slate-100 rounded transition-colors cursor-pointer disabled:opacity-50"
                      title="Imprimir Comprovante em PDF"
                    >
                      <Printer className="w-4 h-4 inline" />
                    </button>

                    <button
                      type="button"
                      disabled={isGeneratingPdf}
                      onClick={() => handleEmitirPdfConsumo(c, 'download')}
                      className="p-1.5 text-slate-600 hover:text-teal-700 hover:bg-teal-50 rounded transition-colors cursor-pointer disabled:opacity-50"
                      title="Baixar Comprovante em PDF"
                    >
                      <Download className="w-4 h-4 inline" />
                    </button>

                    {isAlmoxarifeOrAdmin && !c.estornado && (
                      <button
                        type="button"
                        onClick={() => {
                          setSelectedConsumo(c);
                          setEstornoError(null);
                          setJustificativaEstorno('');
                          setIsEstornoModalOpen(true);
                        }}
                        className="p-1.5 text-slate-400 hover:text-rose-600 hover:bg-rose-50 rounded transition-colors cursor-pointer"
                        title="Estornar Entrega"
                      >
                        <RotateCcw className="w-4 h-4 inline" />
                      </button>
                    )}
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>

      {/* Modal Novo Consumo */}
      {isNovoModalOpen && (
        <div className="fixed inset-0 bg-slate-900/50 backdrop-blur-xs flex items-center justify-center p-4 z-50 animate-fadeIn overflow-y-auto">
          <div className="bg-white rounded-xl shadow-2xl max-w-3xl w-full p-6 border border-slate-200 my-8">
            <div className="flex items-center justify-between pb-3 border-b border-slate-200 mb-4">
              <div>
                <h3 className="text-base font-bold text-slate-900">
                  Registrar Entrega de Consumo Direto ({activeAreaSigla})
                </h3>
                <p className="text-xs text-slate-500">
                  Baixa direta do estoque com lote FEFO e bloqueio automático de vencidos.
                </p>
              </div>
              <button
                type="button"
                disabled={isSubmitting}
                onClick={() => {
                  setModalError(null);
                  setIsNovoModalOpen(false);
                }}
                className="text-slate-400 hover:text-slate-600 cursor-pointer disabled:opacity-40"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            {/* Banner de erro visível DENTRO do modal */}
            {modalError && (
              <div
                role="alert"
                className="mb-4 p-3.5 bg-rose-50 border border-rose-300 rounded-lg text-rose-800 text-xs flex items-start justify-between gap-2"
              >
                <div className="flex items-start gap-2">
                  <AlertCircle className="w-4 h-4 shrink-0 mt-0.5 text-rose-600" />
                  <span className="font-medium leading-relaxed">{modalError}</span>
                </div>
                <button
                  type="button"
                  onClick={() => setModalError(null)}
                  className="text-rose-400 hover:text-rose-700 cursor-pointer shrink-0"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
            )}

            <form onSubmit={handleCreateConsumo} noValidate className="space-y-4">
              {/* Setor e Recebedor */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div>
                  <label className="block text-[11px] font-bold text-slate-600 uppercase tracking-wider mb-1">
                    Setor Atendido (Centro de Custo) *
                  </label>
                  <SearchableSelect
                    options={ccOptions}
                    value={novoCentroCustoId}
                    onChange={(val) => {
                      setModalError(null);
                      setNovoCentroCustoId(Number(val) || 0);
                    }}
                    placeholder="Selecione o Setor / Centro de Custo..."
                    disabled={isSubmitting}
                  />
                </div>

                <div>
                  <label className="block text-[11px] font-bold text-slate-600 uppercase tracking-wider mb-1">
                    Responsável pelo Recebimento *
                  </label>
                  <input
                    type="text"
                    value={novoResponsavel}
                    onChange={(e) => {
                      setModalError(null);
                      setNovoResponsavel(e.target.value);
                    }}
                    disabled={isSubmitting}
                    placeholder="Nome de quem recebeu o material no setor"
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg text-xs focus:outline-none focus:border-[#00237D] disabled:bg-slate-100"
                  />
                </div>
              </div>

              <div>
                <label className="block text-[11px] font-bold text-slate-600 uppercase tracking-wider mb-1">
                  Observações Gerais (Opcional)
                </label>
                <input
                  type="text"
                  value={novaObservacao}
                  onChange={(e) => setNovaObservacao(e.target.value)}
                  disabled={isSubmitting}
                  placeholder="Ex: Entrega urgente para plantão, reposição emergencial..."
                  className="w-full px-3 py-1.5 border border-slate-300 rounded-lg text-xs focus:outline-none focus:border-[#00237D] disabled:bg-slate-100"
                />
              </div>

              {/* Seção Adicionar Itens */}
              <div className="p-3.5 bg-slate-50 rounded-xl border border-slate-200 space-y-3">
                <div className="text-[11px] font-bold text-slate-700 uppercase tracking-wider">
                  Adicionar Item do Catálogo da Área ({activeAreaSigla})
                </div>

                <div className="grid grid-cols-1 md:grid-cols-12 gap-3 items-end">
                  <div className="md:col-span-5">
                    <label className="block text-[10px] font-bold text-slate-500 uppercase tracking-wider mb-1">
                      Produto
                    </label>
                    <SearchableSelect
                      options={productOptions}
                      value={prodSelectId}
                      onChange={(val) => {
                        setModalError(null);
                        setProdSelectId(Number(val) || 0);
                      }}
                      placeholder="Buscar produto..."
                      disabled={isSubmitting}
                    />
                  </div>

                  <div className="md:col-span-4">
                    <label className="block text-[10px] font-bold text-slate-500 uppercase tracking-wider mb-1 flex items-center justify-between">
                      <span>Lote (FEFO)</span>
                      {prodSelectId > 0 && (
                        <span className="text-[10px] font-semibold text-[#00237D]">
                          {loadingLotes
                            ? 'Carregando lotes...'
                            : lotesProduto.length > 0
                            ? `${lotesProduto.length} lote(s) disponível(is)`
                            : 'Produto sem lote'}
                        </span>
                      )}
                    </label>
                    <select
                      value={loteSelectId}
                      onChange={(e) => {
                        setModalError(null);
                        setLoteSelectId(Number(e.target.value));
                      }}
                      disabled={loadingLotes || isSubmitting}
                      className="w-full px-2.5 py-1.5 bg-white border border-slate-300 rounded text-xs focus:outline-none focus:border-[#00237D] disabled:bg-slate-100"
                    >
                      {lotesProduto.map((l) => {
                        const saldoExibido = round4(parseDecimal(l.quantidade_atual, 0));
                        return (
                          <option key={l.id} value={l.id}>
                            Lote: {l.numero_lote} | Val: {formatValidadeShort(l.data_validade)} | Saldo: {saldoExibido}
                          </option>
                        );
                      })}
                      <option value="0">
                        {lotesProduto.length === 0
                          ? 'Sem Lote / Baixa Geral no Estoque'
                          : '— Baixa Geral / FEFO Automático —'}
                      </option>
                    </select>
                  </div>

                  <div className="md:col-span-2">
                    <label className="block text-[10px] font-bold text-slate-500 uppercase tracking-wider mb-1">
                      Quantidade
                    </label>
                    <input
                      type="text"
                      inputMode="decimal"
                      value={itemQuantidadeInput}
                      onChange={(e) => {
                        setModalError(null);
                        setItemQuantidadeInput(e.target.value);
                      }}
                      disabled={isSubmitting}
                      placeholder="1"
                      className="w-full px-2.5 py-1.5 bg-white border border-slate-300 rounded text-xs focus:outline-none focus:border-[#00237D] disabled:bg-slate-100"
                    />
                  </div>

                  <div className="md:col-span-1">
                    <button
                      type="button"
                      disabled={isSubmitting}
                      onClick={handleAddItem}
                      className="w-full py-1.5 bg-slate-900 hover:bg-[#00237D] text-white rounded text-xs font-bold transition-colors cursor-pointer disabled:opacity-50"
                      title="Incluir Item"
                    >
                      +
                    </button>
                  </div>
                </div>
              </div>

              {/* Lista de Itens a Entregar */}
              <div className="border border-slate-200 rounded-lg overflow-hidden">
                <table className="w-full text-left text-xs">
                  <thead className="bg-slate-100 text-[10px] font-bold text-slate-600 uppercase">
                    <tr>
                      <th className="px-3 py-2">Item</th>
                      <th className="px-3 py-2">Lote</th>
                      <th className="px-3 py-2">Validade</th>
                      <th className="px-3 py-2 text-right">Qtd</th>
                      <th className="px-3 py-2 text-center w-12">Remover</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {itensNovoConsumo.length === 0 ? (
                      <tr>
                        <td colSpan={5} className="px-3 py-6 text-center text-slate-400">
                          Nenhum item adicionado à entrega.
                        </td>
                      </tr>
                    ) : (
                      itensNovoConsumo.map((item, idx) => (
                        <tr key={idx} className="hover:bg-slate-50">
                          <td className="px-3 py-2">
                            <div className="font-semibold text-slate-900">{item.produto_nome}</div>
                            <div className="text-[10px] text-slate-400 font-mono">{item.produto_codigo}</div>
                          </td>
                          <td className="px-3 py-2 font-mono">{item.numero_lote}</td>
                          <td className="px-3 py-2">{item.data_validade ? formatValidadeShort(item.data_validade) : 'SEM VALIDADE'}</td>
                          <td className="px-3 py-2 text-right font-bold text-slate-900">
                            {item.quantidade} {item.unidade_medida}
                          </td>
                          <td className="px-3 py-2 text-center">
                            <button
                              type="button"
                              disabled={isSubmitting}
                              onClick={() => handleRemoveItem(idx)}
                              className="text-slate-400 hover:text-rose-600 p-1 cursor-pointer disabled:opacity-40"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          </td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>

              {/* Botões do Formulário */}
              <div className="flex justify-end gap-2 pt-4 border-t border-slate-200">
                <button
                  type="button"
                  disabled={isSubmitting}
                  onClick={() => {
                    setModalError(null);
                    setIsNovoModalOpen(false);
                  }}
                  className="px-3.5 py-2 text-xs text-slate-600 hover:bg-slate-100 rounded-lg transition-colors cursor-pointer disabled:opacity-40"
                >
                  Cancelar
                </button>
                <button
                  type="submit"
                  disabled={isSubmitting}
                  className="px-5 py-2 text-xs font-bold text-white bg-[#00237D] hover:bg-[#001c66] rounded-lg transition-colors shadow-sm cursor-pointer disabled:opacity-60 flex items-center gap-2"
                >
                  {isSubmitting && <Loader2 className="w-4 h-4 animate-spin" />}
                  <span>
                    {isSubmitting ? 'Processando baixa...' : 'Confirmar Entrega e Gerar Comprovante'}
                  </span>
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Modal Detalhes */}
      {isDetalhesModalOpen && selectedConsumo && (
        <div className="fixed inset-0 bg-slate-900/50 backdrop-blur-xs flex items-center justify-center p-4 z-50 animate-fadeIn">
          <div className="bg-white rounded-xl shadow-2xl max-w-2xl w-full p-6 border border-slate-200">
            <div className="flex items-center justify-between pb-3 border-b border-slate-200 mb-4">
              <div>
                <div className="flex items-center gap-2">
                  <h3 className="text-base font-bold font-mono text-[#00237D]">
                    {selectedConsumo.numero_consumo}
                  </h3>
                  {selectedConsumo.estornado && (
                    <span className="px-1.5 py-0.5 text-[10px] font-bold uppercase bg-rose-100 text-rose-700 border border-rose-200 rounded">
                      Estornado
                    </span>
                  )}
                </div>
                <p className="text-xs text-slate-500">
                  Data: {formatDateTimeBrasilia(selectedConsumo.data_consumo)}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setIsDetalhesModalOpen(false)}
                className="text-slate-400 hover:text-slate-600 cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="grid grid-cols-2 gap-4 mb-4 text-xs">
              <div className="p-3 bg-slate-50 rounded-lg border border-slate-200">
                <div className="text-[10px] font-bold text-slate-500 uppercase">Setor Atendido</div>
                <div className="font-semibold text-slate-800 text-sm mt-0.5">
                  {selectedConsumo.centro_custo_nome}
                </div>
              </div>

              <div className="p-3 bg-slate-50 rounded-lg border border-slate-200">
                <div className="text-[10px] font-bold text-slate-500 uppercase">Responsável pelo Recebimento</div>
                <div className="font-semibold text-slate-800 text-sm mt-0.5">
                  {selectedConsumo.responsavel_recebimento}
                </div>
              </div>
            </div>

            {selectedConsumo.observacao && (
              <div className="p-3 bg-amber-50/60 border border-amber-200 rounded-lg text-xs text-amber-900 mb-4">
                <strong>Observações:</strong> {selectedConsumo.observacao}
              </div>
            )}

            <div className="border border-slate-200 rounded-lg overflow-hidden mb-4">
              <table className="w-full text-left text-xs">
                <thead className="bg-slate-100 text-[10px] font-bold text-slate-600 uppercase">
                  <tr>
                    <th className="px-3 py-2">Produto</th>
                    <th className="px-3 py-2">Lote</th>
                    <th className="px-3 py-2">Validade</th>
                    <th className="px-3 py-2 text-right">Qtd Entregue</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {selectedConsumo.itens?.map((it, i) => (
                    <tr key={i}>
                      <td className="px-3 py-2 font-medium text-slate-900">
                        {it.produto_nome || `Produto #${it.produto_id}`}
                      </td>
                      <td className="px-3 py-2 font-mono">{it.numero_lote || '—'}</td>
                      <td className="px-3 py-2">{it.data_validade ? formatValidadeShort(it.data_validade) : 'SEM VALIDADE'}</td>
                      <td className="px-3 py-2 text-right font-bold text-slate-900">
                        {it.quantidade} {it.unidade_medida || 'UN'}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <div className="flex justify-end gap-2 pt-2 border-t border-slate-100">
              <button
                type="button"
                disabled={isGeneratingPdf}
                onClick={() => handleEmitirPdfConsumo(selectedConsumo, 'print')}
                className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-lg transition-colors cursor-pointer disabled:opacity-50"
                title="Imprimir Comprovante em PDF"
              >
                <Printer className="w-4 h-4" />
                <span>Imprimir PDF</span>
              </button>
              <button
                type="button"
                disabled={isGeneratingPdf}
                onClick={() => handleEmitirPdfConsumo(selectedConsumo, 'download')}
                className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-teal-800 bg-teal-50 hover:bg-teal-100 border border-teal-200 rounded-lg transition-colors cursor-pointer disabled:opacity-50"
                title="Baixar Arquivo PDF do Comprovante"
              >
                <Download className="w-4 h-4" />
                <span>Baixar PDF</span>
              </button>
              <button
                type="button"
                onClick={() => setIsDetalhesModalOpen(false)}
                className="px-4 py-1.5 text-xs text-slate-600 hover:bg-slate-100 rounded-lg transition-colors cursor-pointer"
              >
                Fechar
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Modal Estorno */}
      {isEstornoModalOpen && selectedConsumo && (
        <div className="fixed inset-0 bg-slate-900/50 backdrop-blur-xs flex items-center justify-center p-4 z-50 animate-fadeIn">
          <div className="bg-white rounded-xl shadow-2xl max-w-md w-full p-6 border border-slate-200">
            <h3 className="text-base font-bold text-slate-900 mb-1">
              Estorno de Consumo Direto
            </h3>
            <p className="text-xs text-slate-500 mb-4">
              Consumo: <strong className="font-mono">{selectedConsumo.numero_consumo}</strong>
            </p>

            {estornoError && (
              <div
                role="alert"
                className="mb-3 p-3 bg-rose-50 border border-rose-200 rounded-lg text-rose-800 text-xs flex items-start gap-2"
              >
                <AlertCircle className="w-4 h-4 shrink-0 mt-0.5 text-rose-600" />
                <span>{estornoError}</span>
              </div>
            )}

            <form onSubmit={handleConfirmEstorno} noValidate className="space-y-4">
              <div>
                <label className="block text-[11px] font-bold text-slate-600 uppercase tracking-wider mb-1">
                  Justificativa Obrigatória do Estorno *
                </label>
                <textarea
                  rows={3}
                  value={justificativaEstorno}
                  onChange={(e) => {
                    setEstornoError(null);
                    setJustificativaEstorno(e.target.value);
                  }}
                  disabled={isEstornando}
                  placeholder="Explique o motivo do cancelamento ou estorno da entrega..."
                  className="w-full px-3 py-2 border border-slate-300 rounded-lg text-xs focus:outline-none focus:border-[#00237D] disabled:bg-slate-100"
                />
              </div>

              <div className="p-3 bg-amber-50 border border-amber-200 rounded-lg text-amber-900 text-xs flex items-start gap-2">
                <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                <span>
                  O estorno devolverá a quantidade de cada item de volta ao lote e estoque original, gerando movimentação de estorno imutável.
                </span>
              </div>

              <div className="flex justify-end gap-2 pt-2 border-t border-slate-200">
                <button
                  type="button"
                  disabled={isEstornando}
                  onClick={() => {
                    setEstornoError(null);
                    setIsEstornoModalOpen(false);
                  }}
                  className="px-3 py-1.5 text-xs text-slate-600 hover:bg-slate-100 rounded-lg transition-colors cursor-pointer disabled:opacity-40"
                >
                  Cancelar
                </button>
                <button
                  type="submit"
                  disabled={isEstornando}
                  className="px-4 py-1.5 text-xs font-bold text-white bg-rose-600 hover:bg-rose-700 rounded-lg transition-colors cursor-pointer disabled:opacity-50 flex items-center gap-1.5"
                >
                  {isEstornando && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                  <span>{isEstornando ? 'Processando...' : 'Confirmar Estorno'}</span>
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Visualizador Oficial de PDF do Comprovante (Permite reimpressão e download) */}
      <PdfPrintModal
        pdfDoc={pdfPreviewDoc}
        onClose={() => {
          if (pdfPreviewDoc?.blobUrl) {
            try { URL.revokeObjectURL(pdfPreviewDoc.blobUrl); } catch {}
          }
          setPdfPreviewDoc(null);
        }}
      />
    </div>
  );
};

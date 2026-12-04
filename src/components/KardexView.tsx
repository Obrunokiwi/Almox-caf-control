import React, { useState, useEffect, useCallback, useMemo } from 'react';
import {
  BookOpen,
  Search,
  Printer,
  FileText,
  Calendar,
  ArrowLeft,
  Package,
  RefreshCw,
  ArrowUpRight,
  ArrowDownLeft,
  AlertTriangle,
  RotateCcw,
  ListFilter,
  Columns,
  ChevronDown,
  ArrowUp,
  ArrowDown,
  ClipboardCheck,
  Filter,
} from 'lucide-react';
import type { Usuario, Produto, EmpresaUnidade, GrupoProduto, SubgrupoProduto } from '../types/index.ts';
import { AutocompleteSelect, type AutocompleteOption } from './AutocompleteSelect.tsx';
import { generateKardexPDF, KARDEX_PDF_COLUNAS_DEFAULT } from '../utils/pdfGenerator.ts';
import { useToast } from '../context/ToastContext.tsx';

interface KardexViewProps {
  produtos: Produto[];
  currentUser: Usuario | null;
  activeUnidade?: EmpresaUnidade | null;
  onVoltar: () => void;
  onNavigate?: (tab: string) => void;
}

export interface KardexCategoriaOption {
  id: string;
  label: string;
  grupo?: string;
}

export const KARDEX_CATEGORIAS_FALLBACK: KardexCategoriaOption[] = [
  { id: 'entrada_nf', label: 'Entrada por Nota Fiscal', grupo: 'Entradas' },
  { id: 'ajuste_inventario_pos', label: 'Ajuste de Inventário (+)', grupo: 'Ajustes de Estoque' },
  { id: 'ajuste_inventario_neg', label: 'Ajuste de Inventário (-)', grupo: 'Ajustes de Estoque' },
  { id: 'outros_ajustes_pos', label: 'Outros Ajustes / Entradas Diversas (+)', grupo: 'Ajustes de Estoque' },
  { id: 'outros_ajustes_neg', label: 'Outros Ajustes / Perda / Descarte (-)', grupo: 'Ajustes de Estoque' },
  { id: 'saida_requisicao', label: 'Saída por Requisição', grupo: 'Saídas' },
  { id: 'consumo_direto', label: 'Consumo Direto', grupo: 'Saídas' },
  { id: 'devolucao_setor', label: 'Devolução de Setor', grupo: 'Entradas / Retornos' },
  { id: 'emprestimo', label: 'Empréstimo / Doação', grupo: 'Empréstimos' },
  { id: 'transferencia', label: 'Transferência', grupo: 'Transferências' },
  { id: 'estorno_entrada', label: 'Estorno de Entrada', grupo: 'Estornos' },
  { id: 'estorno_saida', label: 'Estorno de Saída', grupo: 'Estornos' },
];

export const KARDEX_COLUNAS_CATALOGO: Array<{ id: string; label: string }> = [
  { id: 'data_hora', label: 'Data / Hora' },
  { id: 'categoria', label: 'Categoria' },
  { id: 'operacao', label: 'Tipo / Operação' },
  { id: 'documento', label: 'Documento Ref.' },
  { id: 'lote_validade', label: 'Lote & Validade' },
  { id: 'cc_fornecedor', label: 'Centro Custo / Fornecedor' },
  { id: 'operador', label: 'Operador' },
  { id: 'entrada', label: 'Entrada (+)' },
  { id: 'saida', label: 'Saída (-)' },
  { id: 'saldo_apos', label: 'Saldo Pós Hist.' },
];

// Formata data e hora no horário brasileiro com segundos (dd/mm/aaaa HH:mm:ss)
export function formatDataHoraBrasilia(dataStr: string): string {
  if (!dataStr) return '-';
  try {
    const cleaned = dataStr.includes('T') ? dataStr : dataStr.replace(' ', 'T');
    const d = new Date(cleaned);
    if (isNaN(d.getTime())) return dataStr;
    const dia = String(d.getDate()).padStart(2, '0');
    const mes = String(d.getMonth() + 1).padStart(2, '0');
    const ano = d.getFullYear();
    const hora = String(d.getHours()).padStart(2, '0');
    const min = String(d.getMinutes()).padStart(2, '0');
    const seg = String(d.getSeconds()).padStart(2, '0');
    return `${dia}/${mes}/${ano} ${hora}:${min}:${seg}`;
  } catch {
    return dataStr;
  }
}

export const KardexView: React.FC<KardexViewProps> = ({
  produtos = [],
  currentUser,
  activeUnidade,
  onVoltar,
}) => {
  const { toast } = useToast();

  const getAuthHeaders = useCallback(() => {
    const token = sessionStorage.getItem('multi_almox_token') || localStorage.getItem('multi_almox_token') || localStorage.getItem('token') || `user:${currentUser?.id || 1}`;
    const areaSigla = sessionStorage.getItem('multi_almox_area_sigla') || localStorage.getItem('multi_almox_area_sigla') || currentUser?.area_sigla || 'ALM';
    return {
      Authorization: token.startsWith('user:') ? token : `Bearer ${token}`,
      'X-Area-Sigla': areaSigla,
    };
  }, [currentUser?.id, currentUser?.area_sigla]);

  const get30DaysAgo = () => {
    const d = new Date();
    d.setDate(d.getDate() - 30);
    const ano = d.getFullYear();
    const mes = String(d.getMonth() + 1).padStart(2, '0');
    const dia = String(d.getDate()).padStart(2, '0');
    return `${ano}-${mes}-${dia}`;
  };

  const getToday = () => {
    const d = new Date();
    const ano = d.getFullYear();
    const mes = String(d.getMonth() + 1).padStart(2, '0');
    const dia = String(d.getDate()).padStart(2, '0');
    return `${ano}-${mes}-${dia}`;
  };

  const [modoConsulta, setModoConsulta] = useState<'individual' | 'geral'>('individual');
  const [selectedProdutoId, setSelectedProdutoId] = useState<number | null>(
    produtos[0]?.id || null
  );
  const [dataInicio, setDataInicio] = useState<string>(get30DaysAgo());
  const [dataFim, setDataFim] = useState<string>(getToday());

  // Filtros canônicos do Kardex (Individual e Geral)
  const [selectedCategorias, setSelectedCategorias] = useState<string[]>([]);
  const [isCatDropdownOpen, setIsCatDropdownOpen] = useState(false);
  const [documentoInventario, setDocumentoInventario] = useState<string>('');
  const [numeroLote, setNumeroLote] = useState<string>('');
  const [buscaTexto, setBuscaTexto] = useState<string>('');
  const [filtroGrupoId, setFiltroGrupoId] = useState<string>('');
  const [filtroSubgrupoId, setFiltroSubgrupoId] = useState<string>('');
  const [filtroGeralProdutoId, setFiltroGeralProdutoId] = useState<number | null>(null);

  // Metadados auxiliares (grupos, subgrupos, referências de inventário)
  const [grupos, setGrupos] = useState<GrupoProduto[]>([]);
  const [subgrupos, setSubgrupos] = useState<SubgrupoProduto[]>([]);
  const [inventariosRefList, setInventariosRefList] = useState<Array<{ codigo: string; documento_referencia: string; data: string }>>([]);

  // Colunas configuráveis (ordem + visibilidade)
  const [colunasOrdem, setColunasOrdem] = useState<string[]>(KARDEX_PDF_COLUNAS_DEFAULT);
  const [colunasVisiveis, setColunasVisiveis] = useState<Set<string>>(new Set(KARDEX_PDF_COLUNAS_DEFAULT));
  const [isColunasOpen, setIsColunasOpen] = useState(false);

  const [kardexData, setKardexData] = useState<any | null>(null);
  const [kardexGeralData, setKardexGeralData] = useState<any | null>(null);
  const [loading, setLoading] = useState<boolean>(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  // Carrega grupos, subgrupos e inventários para filtros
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
    fetch('/api/inventarios', { headers })
      .then((r) => r.json())
      .then((data) => {
        if (Array.isArray(data)) {
          setInventariosRefList(
            data.slice(0, 80).map((inv: any) => ({
              codigo: inv.codigo,
              documento_referencia: `Inventário Nº ${inv.codigo}`,
              data: inv.data,
            }))
          );
        }
      })
      .catch(() => {});
  }, [getAuthHeaders]);

  const categoriasDisponiveis: KardexCategoriaOption[] = useMemo(() => {
    const fromServer = modoConsulta === 'individual'
      ? kardexData?.categorias_disponiveis
      : kardexGeralData?.categorias_disponiveis;
    if (Array.isArray(fromServer) && fromServer.length > 0) return fromServer;
    return KARDEX_CATEGORIAS_FALLBACK;
  }, [modoConsulta, kardexData?.categorias_disponiveis, kardexGeralData?.categorias_disponiveis]);

  const subgruposDisponiveis = useMemo(() => {
    if (!filtroGrupoId) return subgrupos;
    return subgrupos.filter((sg) => Number(sg.grupo_id) === Number(filtroGrupoId));
  }, [subgrupos, filtroGrupoId]);

  const colunasAtivasOrdenadas = useMemo(() => {
    return colunasOrdem.filter((id) => colunasVisiveis.has(id));
  }, [colunasOrdem, colunasVisiveis]);

  const moverColuna = (colId: string, dir: 'up' | 'down') => {
    setColunasOrdem((prev) => {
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

  // Consulta ao endpoint do Kardex Individual
  const fetchKardex = useCallback(async () => {
    if (!selectedProdutoId) return;
    setLoading(true);
    setErrorMsg(null);

    try {
      const queryParams = new URLSearchParams({
        produto_id: String(selectedProdutoId),
        data_inicio: dataInicio,
        data_fim: dataFim,
      });
      if (selectedCategorias.length > 0) queryParams.set('categorias', selectedCategorias.join(','));
      if (documentoInventario.trim()) queryParams.set('documento_inventario', documentoInventario.trim());
      if (numeroLote.trim()) queryParams.set('numero_lote', numeroLote.trim());
      if (buscaTexto.trim()) queryParams.set('busca', buscaTexto.trim());

      const res = await fetch(`/api/kardex?${queryParams.toString()}`, {
        headers: getAuthHeaders(),
      });

      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || 'Falha ao carregar Kardex do produto.');
      }

      setKardexData(data);
    } catch (err: any) {
      setErrorMsg(err.message || 'Erro ao carregar dados do Kardex.');
      setKardexData(null);
    } finally {
      setLoading(false);
    }
  }, [selectedProdutoId, dataInicio, dataFim, selectedCategorias, documentoInventario, numeroLote, buscaTexto, getAuthHeaders]);

  // Consulta ao endpoint do Kardex Geral por Período
  const fetchKardexGeral = useCallback(async () => {
    setLoading(true);
    setErrorMsg(null);

    try {
      const queryParams = new URLSearchParams({
        data_inicio: dataInicio,
        data_fim: dataFim,
      });
      if (selectedCategorias.length > 0) queryParams.set('categorias', selectedCategorias.join(','));
      if (documentoInventario.trim()) queryParams.set('documento_inventario', documentoInventario.trim());
      if (numeroLote.trim()) queryParams.set('numero_lote', numeroLote.trim());
      if (buscaTexto.trim()) queryParams.set('busca', buscaTexto.trim());
      if (filtroGrupoId) queryParams.set('grupo_id', filtroGrupoId);
      if (filtroSubgrupoId) queryParams.set('subgrupo_id', filtroSubgrupoId);
      if (filtroGeralProdutoId) queryParams.set('produto_id', String(filtroGeralProdutoId));

      const res = await fetch(`/api/kardex/geral?${queryParams.toString()}`, {
        headers: getAuthHeaders(),
      });

      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || 'Falha ao carregar Kardex geral do período.');
      }

      setKardexGeralData(data);
    } catch (err: any) {
      setErrorMsg(err.message || 'Erro ao carregar dados do Kardex geral.');
      setKardexGeralData(null);
    } finally {
      setLoading(false);
    }
  }, [dataInicio, dataFim, selectedCategorias, documentoInventario, numeroLote, buscaTexto, filtroGrupoId, filtroSubgrupoId, filtroGeralProdutoId, getAuthHeaders]);

  // Carrega automaticamente ao alterar parâmetros
  useEffect(() => {
    if (modoConsulta === 'individual') {
      if (selectedProdutoId) {
        fetchKardex();
      }
    } else {
      fetchKardexGeral();
    }
  }, [modoConsulta, selectedProdutoId, fetchKardex, fetchKardexGeral]);

  const produtoOptions: AutocompleteOption[] = useMemo(() => {
    return produtos.map((p) => ({
      value: p.id,
      label: `${p.codigo} — ${p.nome}`,
      secondaryLabel: `UND: ${p.unidade_medida} · Saldo em Estoque: ${p.quantidade_atual}`,
      badge: p.quantidade_atual <= 0 ? 'Sem Saldo' : `Saldo: ${p.quantidade_atual}`,
      badgeVariant: p.quantidade_atual <= 0 ? 'danger' : 'regular',
      keywords: `${p.codigo} ${p.nome} ${p.unidade_medida}`,
    }));
  }, [produtos]);

  const filtrosDescricao = useMemo(() => {
    const desc: string[] = [];
    if (selectedCategorias.length > 0) {
      const labels = selectedCategorias
        .map((id) => categoriasDisponiveis.find((c) => c.id === id)?.label || id);
      desc.push(`Categorias: ${labels.join(', ')}`);
    } else {
      desc.push('Categorias: Todas');
    }
    if (documentoInventario.trim()) desc.push(`Inventário/Doc: ${documentoInventario.trim()}`);
    if (numeroLote.trim()) desc.push(`Lote: ${numeroLote.trim()}`);
    if (buscaTexto.trim()) desc.push(`Busca: "${buscaTexto.trim()}"`);
    if (modoConsulta === 'geral') {
      if (filtroGrupoId) {
        const g = grupos.find((x) => Number(x.id) === Number(filtroGrupoId));
        if (g) desc.push(`Grupo: ${g.nome}`);
      }
      if (filtroSubgrupoId) {
        const sg = subgrupos.find((x) => Number(x.id) === Number(filtroSubgrupoId));
        if (sg) desc.push(`Subgrupo: ${sg.nome}`);
      }
      if (filtroGeralProdutoId) {
        const pr = produtos.find((x) => Number(x.id) === Number(filtroGeralProdutoId));
        if (pr) desc.push(`Produto: ${pr.codigo}`);
      }
    }
    return desc;
  }, [selectedCategorias, categoriasDisponiveis, documentoInventario, numeroLote, buscaTexto, modoConsulta, filtroGrupoId, filtroSubgrupoId, filtroGeralProdutoId, grupos, subgrupos, produtos]);

  const handleLimparFiltrosKardex = () => {
    setSelectedCategorias([]);
    setDocumentoInventario('');
    setNumeroLote('');
    setBuscaTexto('');
    setFiltroGrupoId('');
    setFiltroSubgrupoId('');
    setFiltroGeralProdutoId(null);
  };

  // Exportar CSV respeitando filtros e colunas selecionadas
  const handleExportCSV = () => {
    try {
      const colsMeta: Record<string, { header: string; val: (m: any) => string }> = {
        data_hora: { header: 'Data/Hora', val: (m) => formatDataHoraBrasilia(m.data_movimentacao) },
        categoria: { header: 'Categoria', val: (m) => m.categoria_movimento_label || m.tipo || '-' },
        operacao: { header: 'Operação / Motivo', val: (m) => m.motivo_diverso || m.tipo || '-' },
        documento: { header: 'Documento', val: (m) => m.documento_referencia || '-' },
        lote_validade: { header: 'Lote / Validade', val: (m) => `${m.numero_lote || 'S/LOTE'}${m.data_validade ? ` (Val: ${m.data_validade.split('-').reverse().join('/')})` : ''}` },
        cc_fornecedor: { header: 'Setor / Fornecedor', val: (m) => m.centro_custo_nome || m.fornecedor_nome || '-' },
        operador: { header: 'Operador', val: (m) => m.usuario_nome || 'Sistema' },
        entrada: { header: 'Entrada (+)', val: (m) => String(m.entrada || 0) },
        saida: { header: 'Saída (-)', val: (m) => String(m.saida || 0) },
        saldo_apos: { header: 'Saldo Pós-Movimentação', val: (m) => String(m.saldo_apos ?? 0) },
      };

      const colsUse = colunasAtivasOrdenadas.filter((c) => Boolean(colsMeta[c]));

      if (modoConsulta === 'individual') {
        if (!kardexData || !kardexData.movimentacoes) return;
        const prod = kardexData.produto;
        const totG = kardexData.totais_gerais || kardexData;
        const lines = [
          `KARDEX INDIVIDUAL DO PRODUTO`,
          `Área:;${currentUser?.area_sigla || 'ALM'}`,
          `Unidade:;${activeUnidade ? `${activeUnidade.codigo} - ${activeUnidade.nome}` : 'Padrão'}`,
          `Produto:;${prod.codigo} - ${prod.nome}`,
          `Unidade de Medida:;${prod.unidade_medida}`,
          `Período Analisado:;${kardexData.periodo.data_inicio.split('-').reverse().join('/')} até ${kardexData.periodo.data_fim.split('-').reverse().join('/')}`,
          `Filtros Aplicados:;${filtrosDescricao.join(' | ')}`,
          `Saldo Anterior Real:;${totG.saldo_inicial ?? 0}`,
          `Entradas Reais no Período:;${totG.total_entradas ?? 0}`,
          `Saídas Reais no Período:;${totG.total_saidas ?? 0}`,
          `Saldo Final Real do Período:;${totG.saldo_final ?? 0}`,
          ...(kardexData.filtros_ativos && kardexData.totais_filtrados
            ? [`Totais Filtrados:;Entradas +${kardexData.totais_filtrados.total_entradas} | Saídas -${kardexData.totais_filtrados.total_saidas} (${kardexData.totais_filtrados.quantidade_movimentos} movs)`]
            : []),
          ``,
          colsUse.map((c) => colsMeta[c].header).join(';'),
        ];

        kardexData.movimentacoes.forEach((m: any) => {
          lines.push(
            colsUse
              .map((c) => {
                const v = colsMeta[c].val(m);
                if (c === 'entrada' || c === 'saida' || c === 'saldo_apos') return v;
                return `"${String(v).replace(/"/g, '""')}"`;
              })
              .join(';')
          );
        });

        lines.push(``, `Desenvolvido por Bruno Rocha - DPO`);
        const csvContent = '\uFEFF' + lines.join('\r\n');
        const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = url;
        link.setAttribute('download', `kardex_${prod.codigo}_${getToday()}.csv`);
        document.body.appendChild(link);
        link.click();
        document.body.removeChild(link);
        URL.revokeObjectURL(url);
        toast.success('CSV Exportado', 'Extrato individual do Kardex baixado com sucesso.');
      } else {
        if (!kardexGeralData || !kardexGeralData.produtos) return;
        const lines = [
          `KARDEX GERAL DE MOVIMENTAÇÕES POR PERÍODO`,
          `Área:;${currentUser?.area_sigla || 'ALM'}`,
          `Unidade:;${activeUnidade ? `${activeUnidade.codigo} - ${activeUnidade.nome}` : 'Padrão'}`,
          `Período Analisado:;${kardexGeralData.periodo.data_inicio.split('-').reverse().join('/')} até ${kardexGeralData.periodo.data_fim.split('-').reverse().join('/')}`,
          `Filtros Aplicados:;${filtrosDescricao.join(' | ')}`,
          `Total de Produtos Listados:;${kardexGeralData.total_produtos}`,
          ``,
          ['Código Produto', 'Descrição Produto', 'UND', 'Saldo Inicial Real', 'Saldo Final Real', ...colsUse.map((c) => colsMeta[c].header)].join(';'),
        ];

        kardexGeralData.produtos.forEach((item: any) => {
          const p = item.produto;
          if (!item.movimentacoes || item.movimentacoes.length === 0) {
            lines.push(`"${p.codigo}";"${p.nome}";"${p.unidade_medida}";${item.saldo_inicial};${item.saldo_final};${colsUse.map(() => '""').join(';')}`);
          } else {
            item.movimentacoes.forEach((m: any) => {
              lines.push(
                [
                  `"${p.codigo}"`,
                  `"${String(p.nome || '').replace(/"/g, '""')}"`,
                  `"${p.unidade_medida}"`,
                  String(item.saldo_inicial ?? 0),
                  String(item.saldo_final ?? 0),
                  ...colsUse.map((c) => {
                    const v = colsMeta[c].val(m);
                    if (c === 'entrada' || c === 'saida' || c === 'saldo_apos') return v;
                    return `"${String(v).replace(/"/g, '""')}"`;
                  }),
                ].join(';')
              );
            });
          }
        });

        lines.push(``, `Desenvolvido por Bruno Rocha - DPO`);
        const csvContent = '\uFEFF' + lines.join('\r\n');
        const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = url;
        link.setAttribute('download', `kardex_geral_${getToday()}.csv`);
        document.body.appendChild(link);
        link.click();
        document.body.removeChild(link);
        URL.revokeObjectURL(url);
        toast.success('CSV Exportado', 'Extrato geral do Kardex baixado com sucesso.');
      }
    } catch (err: any) {
      toast.error('Erro na Exportação CSV', err?.message || 'Falha ao exportar planilha CSV.');
    }
  };

  const handleExportPDF = async (mode: 'download' | 'print') => {
    try {
      await generateKardexPDF({
        kardexData,
        kardexGeralData,
        modo: modoConsulta,
        currentUser,
        activeUnidade,
        filtrosDescricao,
        colunasSelecionadas: colunasAtivasOrdenadas,
        mode,
      });
      toast.success(mode === 'print' ? 'Impressão Preparada' : 'PDF Gerado', `Relatório de Kardex ${modoConsulta === 'individual' ? 'Individual' : 'Geral'} gerado com sucesso.`);
    } catch (err: any) {
      console.error('Erro ao gerar PDF do Kardex:', err);
      toast.error('Erro ao Gerar PDF', err?.message || 'Não foi possível gerar o PDF do Kardex.');
    }
  };

  const applyPresetCategoria = (preset: 'todas' | 'inv' | 'todos_ajustes' | 'entradas_nf' | 'saidas_consumo' | 'estornos') => {
    if (preset === 'todas') {
      setSelectedCategorias([]);
    } else if (preset === 'inv') {
      setSelectedCategorias(['ajuste_inventario_pos', 'ajuste_inventario_neg']);
    } else if (preset === 'todos_ajustes') {
      setSelectedCategorias(['ajuste_inventario_pos', 'ajuste_inventario_neg', 'outros_ajustes_pos', 'outros_ajustes_neg']);
    } else if (preset === 'entradas_nf') {
      setSelectedCategorias(['entrada_nf']);
    } else if (preset === 'saidas_consumo') {
      setSelectedCategorias(['saida_requisicao', 'consumo_direto']);
    } else if (preset === 'estornos') {
      setSelectedCategorias(['estorno_entrada', 'estorno_saida', 'devolucao_setor']);
    }
  };

  const toggleCategoria = (catId: string) => {
    setSelectedCategorias((prev) =>
      prev.includes(catId) ? prev.filter((id) => id !== catId) : [...prev, catId]
    );
  };

  const activeProd = kardexData?.produto || produtos.find((p) => p.id === selectedProdutoId);

  const renderCellContent = (colId: string, m: any, prod?: any) => {
    const isEstorno = m.tipo?.startsWith('estorno_');
    const isInv = Boolean(m.is_ajuste_inventario);
    switch (colId) {
      case 'data_hora':
        return (
          <span className="font-mono text-[11px] text-slate-700 whitespace-nowrap">
            {m.data_hora_formatada || formatDataHoraBrasilia(m.data_movimentacao)}
          </span>
        );
      case 'categoria':
        return (
          <span
            className={`inline-block px-2 py-0.5 rounded text-[10px] font-bold border whitespace-nowrap ${
              isInv
                ? 'bg-teal-50 text-teal-800 border-teal-200'
                : isEstorno
                ? 'bg-amber-100 text-amber-900 border-amber-300'
                : m.entrada > 0
                ? 'bg-emerald-50 text-emerald-800 border-emerald-200'
                : 'bg-slate-100 text-slate-700 border-slate-200'
            }`}
          >
            {m.categoria_movimento_label || m.tipo}
          </span>
        );
      case 'operacao':
        return (
          <div>
            <div className="font-semibold flex items-center gap-1.5">
              <span>{m.motivo_diverso || m.tipo}</span>
              {isEstorno && (
                <span className="px-1.5 py-0.2 rounded text-[9px] font-extrabold bg-amber-200 text-amber-900 border border-amber-300">
                  ESTORNO
                </span>
              )}
            </div>
            {m.observacao && (
              <div className="text-[10px] text-slate-400 font-normal italic truncate max-w-xs" title={m.observacao}>
                {m.observacao}
              </div>
            )}
          </div>
        );
      case 'documento':
        return (
          <span className="font-mono font-medium text-slate-600 whitespace-nowrap">
            {m.documento_referencia || '-'}
          </span>
        );
      case 'lote_validade':
        return (
          <div className="whitespace-nowrap">
            <span className="font-semibold text-slate-800">{m.numero_lote || 'S/LOTE'}</span>
            {m.data_validade && (
              <span className="text-[10px] text-slate-400 block font-mono">
                Val: {m.data_validade.split('-').reverse().join('/')}
              </span>
            )}
          </div>
        );
      case 'cc_fornecedor':
        return (
          <span className="text-slate-600">
            {m.centro_custo_nome ? m.centro_custo_nome : m.fornecedor_nome ? m.fornecedor_nome : '—'}
          </span>
        );
      case 'operador':
        return (
          <span className="text-slate-700 font-medium whitespace-nowrap">
            {m.usuario_nome || 'Sistema'}
          </span>
        );
      case 'entrada':
        return (
          <span className="font-bold text-emerald-700 whitespace-nowrap font-mono block text-right">
            {m.entrada > 0 ? `+${m.entrada}` : '-'}
          </span>
        );
      case 'saida':
        return (
          <span className="font-bold text-rose-700 whitespace-nowrap font-mono block text-right">
            {m.saida > 0 ? `-${m.saida}` : '-'}
          </span>
        );
      case 'saldo_apos':
        return (
          <span className="font-black text-slate-900 whitespace-nowrap font-mono block text-right">
            {m.saldo_apos} {prod?.unidade_medida || ''}
          </span>
        );
      default:
        return '-';
    }
  };

  return (
    <div className="space-y-5 animate-fadeIn pb-12">
      {/* Cabeçalho da Tela */}
      <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4 bg-white p-5 rounded-2xl border border-slate-200 shadow-xs print:hidden">
        <div className="flex items-center gap-3">
          <button
            type="button"
            onClick={onVoltar}
            className="p-2 text-slate-500 hover:text-slate-800 hover:bg-slate-100 rounded-xl transition-colors cursor-pointer"
            title="Voltar ao Painel"
          >
            <ArrowLeft className="w-5 h-5" />
          </button>
          <div className="p-2.5 bg-indigo-50 text-indigo-700 rounded-xl border border-indigo-100">
            <BookOpen className="w-6 h-6" />
          </div>
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="text-lg font-bold text-slate-900">Kardex do Produto / Estoque</h1>
              <span className="px-2 py-0.5 rounded text-[10px] font-extrabold uppercase bg-indigo-100 text-indigo-800 border border-indigo-200">
                Somente Leitura
              </span>
              <span className="px-2 py-0.5 rounded text-[10px] font-extrabold uppercase bg-teal-100 text-teal-800 border border-teal-200">
                Área: {currentUser?.area_sigla || 'ALM'}
              </span>
              {activeUnidade && (
                <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-slate-100 text-slate-700 border border-slate-200">
                  {activeUnidade.codigo} - {activeUnidade.nome}
                </span>
              )}
            </div>
            <p className="text-xs text-slate-500 mt-0.5">
              Extrato cronológico auditável por produto ou consolidado por período com filtros de ajustes, categorias e inventário
            </p>
          </div>
        </div>

        {/* Ações de Impressão e Exportação */}
        <div className="flex flex-wrap items-center gap-2 w-full sm:w-auto justify-end">
          <button
            type="button"
            onClick={() => setIsColunasOpen((v) => !v)}
            className="px-3 py-2 bg-slate-100 hover:bg-slate-200 text-slate-700 font-semibold text-xs rounded-xl border border-slate-300 transition-colors flex items-center gap-1.5 cursor-pointer"
            title="Personalizar colunas exibidas na tela, CSV e PDF"
          >
            <Columns className="w-4 h-4" />
            <span>Colunas ({colunasAtivasOrdenadas.length})</span>
          </button>

          <button
            type="button"
            onClick={handleExportCSV}
            disabled={
              modoConsulta === 'individual'
                ? (!kardexData || !kardexData.movimentacoes || kardexData.movimentacoes.length === 0)
                : (!kardexGeralData || !kardexGeralData.produtos || kardexGeralData.produtos.length === 0)
            }
            className="px-3.5 py-2 bg-emerald-600 hover:bg-emerald-700 disabled:opacity-40 disabled:cursor-not-allowed text-white font-semibold text-xs rounded-xl transition-colors shadow-2xs flex items-center gap-1.5 cursor-pointer"
            title="Exportar dados do Kardex para CSV"
          >
            <FileText className="w-4 h-4" />
            <span>Exportar CSV</span>
          </button>

          <button
            type="button"
            onClick={() => handleExportPDF('download')}
            disabled={modoConsulta === 'individual' ? !kardexData : !kardexGeralData}
            className="px-3.5 py-2 bg-rose-600 hover:bg-rose-700 disabled:opacity-40 disabled:cursor-not-allowed text-white font-semibold text-xs rounded-xl transition-colors shadow-2xs flex items-center gap-1.5 cursor-pointer"
            title="Baixar relatório oficial do Kardex em PDF"
          >
            <FileText className="w-4 h-4" />
            <span>Baixar PDF</span>
          </button>

          <button
            type="button"
            onClick={() => handleExportPDF('print')}
            disabled={modoConsulta === 'individual' ? !kardexData : !kardexGeralData}
            className="px-3.5 py-2 bg-[#00237D] hover:bg-[#001858] disabled:opacity-40 disabled:cursor-not-allowed text-white font-semibold text-xs rounded-xl transition-colors shadow-2xs flex items-center gap-1.5 cursor-pointer"
            title="Imprimir relatório analítico do Kardex em PDF"
          >
            <Printer className="w-4 h-4" />
            <span>Imprimir PDF</span>
          </button>
        </div>
      </div>

      {/* PAINEL DE COLUNAS PERSONALIZÁVEIS */}
      {isColunasOpen && (
        <div className="bg-white rounded-2xl border border-indigo-200 p-4 shadow-sm space-y-3 print:hidden">
          <div className="flex items-center justify-between border-b border-slate-100 pb-2">
            <span className="text-xs font-bold text-slate-800 uppercase">Colunas Exibidas e Ordem (Tela, CSV e PDF)</span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => {
                  setColunasOrdem(KARDEX_PDF_COLUNAS_DEFAULT);
                  setColunasVisiveis(new Set(KARDEX_PDF_COLUNAS_DEFAULT));
                }}
                className="text-[11px] font-semibold text-indigo-700 hover:underline cursor-pointer"
              >
                Restaurar padrão
              </button>
              <button
                type="button"
                onClick={() => setIsColunasOpen(false)}
                className="text-xs font-semibold text-slate-500 hover:text-slate-800 cursor-pointer"
              >
                Fechar
              </button>
            </div>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-5 gap-2">
            {colunasOrdem.map((colId, idx) => {
              const def = KARDEX_COLUNAS_CATALOGO.find((c) => c.id === colId);
              if (!def) return null;
              const checked = colunasVisiveis.has(colId);
              return (
                <div key={colId} className={`flex items-center justify-between px-2.5 py-1.5 rounded-lg border text-xs ${checked ? 'border-indigo-300 bg-indigo-50/50' : 'border-slate-200 bg-slate-50'}`}>
                  <label className="flex items-center gap-1.5 cursor-pointer truncate">
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={() => {
                        setColunasVisiveis((prev) => {
                          const next = new Set(prev);
                          if (next.has(colId)) {
                            if (next.size <= 2) return prev;
                            next.delete(colId);
                          } else {
                            next.add(colId);
                          }
                          return next;
                        });
                      }}
                      className="rounded border-slate-300 text-indigo-600"
                    />
                    <span className="truncate font-medium text-slate-800">{def.label}</span>
                  </label>
                  <div className="flex items-center gap-0.5 ml-1">
                    <button type="button" onClick={() => moverColuna(colId, 'up')} disabled={idx === 0} className="p-0.5 text-slate-500 hover:text-slate-900 disabled:opacity-30">
                      <ArrowUp className="w-3 h-3" />
                    </button>
                    <button type="button" onClick={() => moverColuna(colId, 'down')} disabled={idx === colunasOrdem.length - 1} className="p-0.5 text-slate-500 hover:text-slate-900 disabled:opacity-30">
                      <ArrowDown className="w-3 h-3" />
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* SELETOR DE MODO DE CONSULTA */}
      <div className="bg-white rounded-2xl border border-slate-200 p-4 shadow-xs print:hidden flex flex-wrap items-center justify-between gap-4">
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => setModoConsulta('individual')}
            className={`px-4 py-2 text-xs font-bold rounded-xl transition-all flex items-center gap-2 cursor-pointer ${
              modoConsulta === 'individual'
                ? 'bg-[#00237D] text-white shadow-md'
                : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
            }`}
          >
            <Package className="w-4 h-4" />
            <span>Kardex Individual por Produto</span>
          </button>

          <button
            type="button"
            onClick={() => setModoConsulta('geral')}
            className={`px-4 py-2 text-xs font-bold rounded-xl transition-all flex items-center gap-2 cursor-pointer ${
              modoConsulta === 'geral'
                ? 'bg-[#00237D] text-white shadow-md'
                : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
            }`}
          >
            <ListFilter className="w-4 h-4" />
            <span>Geral por Período (Todos os Produtos Movimentados)</span>
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <span className="text-[11px] font-bold text-slate-500 mr-1">Atalhos rápidos:</span>
          <button
            type="button"
            onClick={() => applyPresetCategoria('todas')}
            className={`px-2.5 py-1 rounded-lg text-[11px] font-semibold border cursor-pointer ${selectedCategorias.length === 0 ? 'bg-indigo-600 text-white border-indigo-600' : 'bg-slate-50 text-slate-700 border-slate-200 hover:bg-slate-100'}`}
          >
            Todas
          </button>
          <button
            type="button"
            onClick={() => applyPresetCategoria('inv')}
            className={`px-2.5 py-1 rounded-lg text-[11px] font-semibold border cursor-pointer ${selectedCategorias.length === 2 && selectedCategorias.includes('ajuste_inventario_pos') && selectedCategorias.includes('ajuste_inventario_neg') ? 'bg-teal-600 text-white border-teal-600' : 'bg-teal-50 text-teal-800 border-teal-200 hover:bg-teal-100'}`}
          >
            Ajustes de Inventário (+/-)
          </button>
          <button
            type="button"
            onClick={() => applyPresetCategoria('todos_ajustes')}
            className={`px-2.5 py-1 rounded-lg text-[11px] font-semibold border cursor-pointer ${selectedCategorias.length === 4 && selectedCategorias.includes('outros_ajustes_pos') ? 'bg-teal-700 text-white border-teal-700' : 'bg-slate-50 text-slate-700 border-slate-200 hover:bg-slate-100'}`}
          >
            Todos Ajustes
          </button>
          <button
            type="button"
            onClick={() => applyPresetCategoria('entradas_nf')}
            className={`px-2.5 py-1 rounded-lg text-[11px] font-semibold border cursor-pointer ${selectedCategorias.length === 1 && selectedCategorias[0] === 'entrada_nf' ? 'bg-emerald-600 text-white border-emerald-600' : 'bg-slate-50 text-slate-700 border-slate-200 hover:bg-slate-100'}`}
          >
            Entradas NF
          </button>
          <button
            type="button"
            onClick={() => applyPresetCategoria('saidas_consumo')}
            className={`px-2.5 py-1 rounded-lg text-[11px] font-semibold border cursor-pointer ${selectedCategorias.length === 2 && selectedCategorias.includes('saida_requisicao') ? 'bg-rose-600 text-white border-rose-600' : 'bg-slate-50 text-slate-700 border-slate-200 hover:bg-slate-100'}`}
          >
            Saídas Req/Consumo
          </button>
          <button
            type="button"
            onClick={() => applyPresetCategoria('estornos')}
            className={`px-2.5 py-1 rounded-lg text-[11px] font-semibold border cursor-pointer ${selectedCategorias.includes('estorno_entrada') ? 'bg-amber-600 text-white border-amber-600' : 'bg-slate-50 text-slate-700 border-slate-200 hover:bg-slate-100'}`}
          >
            Estornos/Devoluções
          </button>
        </div>
      </div>

      {/* 1. PAINEL DE SELEÇÃO E FILTROS COMBINÁVEIS */}
      <div className="bg-white rounded-2xl border border-slate-200 p-5 shadow-xs space-y-4 print:hidden">
        <div className="grid grid-cols-1 md:grid-cols-12 gap-4 items-end">
          {modoConsulta === 'individual' ? (
            <div className="md:col-span-5 space-y-1">
              <label className="text-xs font-bold text-slate-700 flex items-center gap-1.5">
                <Package className="w-3.5 h-3.5 text-indigo-600" />
                <span>Produto do Catálogo ({currentUser?.area_sigla || 'ALM'}) *</span>
              </label>
              <AutocompleteSelect
                options={produtoOptions}
                value={selectedProdutoId}
                onChange={(val) => setSelectedProdutoId(val ? Number(val) : null)}
                placeholder="Digite código ou qualquer parte da descrição..."
                emptyCatalogMessage="Nenhum produto cadastrado no catálogo desta área."
                emptyMessage="Nenhum produto encontrado com esse código ou descrição."
              />
            </div>
          ) : (
            <div className="md:col-span-5 space-y-1">
              <label className="text-xs font-bold text-slate-700 flex items-center gap-1.5">
                <Package className="w-3.5 h-3.5 text-indigo-600" />
                <span>Filtrar Produto Específico (Opcional)</span>
              </label>
              <AutocompleteSelect
                options={produtoOptions}
                value={filtroGeralProdutoId}
                onChange={(val) => setFiltroGeralProdutoId(val ? Number(val) : null)}
                placeholder="Todos os produtos movimentados..."
                emptyCatalogMessage="Nenhum produto cadastrado."
                emptyMessage="Produto não encontrado."
              />
            </div>
          )}

          {/* Data Início */}
          <div className="md:col-span-2 space-y-1">
            <label className="text-xs font-bold text-slate-700 flex items-center gap-1.5">
              <Calendar className="w-3.5 h-3.5 text-slate-500" />
              <span>Data Início *</span>
            </label>
            <input
              type="date"
              value={dataInicio}
              onChange={(e) => setDataInicio(e.target.value)}
              className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg text-xs font-medium focus:outline-none focus:bg-white focus:border-indigo-600"
            />
          </div>

          {/* Data Fim */}
          <div className="md:col-span-2 space-y-1">
            <label className="text-xs font-bold text-slate-700 flex items-center gap-1.5">
              <Calendar className="w-3.5 h-3.5 text-slate-500" />
              <span>Data Fim *</span>
            </label>
            <input
              type="date"
              value={dataFim}
              onChange={(e) => setDataFim(e.target.value)}
              className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg text-xs font-medium focus:outline-none focus:bg-white focus:border-indigo-600"
            />
          </div>

          {/* Botão Consultar Kardex */}
          <div className="md:col-span-3 flex items-end gap-2">
            <button
              type="button"
              onClick={modoConsulta === 'individual' ? fetchKardex : fetchKardexGeral}
              disabled={loading || (modoConsulta === 'individual' && !selectedProdutoId)}
              className="flex-1 py-2.5 px-4 bg-[#00237D] hover:bg-[#001c66] disabled:opacity-40 disabled:cursor-not-allowed text-white text-xs font-bold rounded-lg transition-all shadow-md flex items-center justify-center gap-2 cursor-pointer min-h-[42px]"
            >
              <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} />
              <span>{loading ? 'Consultando...' : 'Consultar'}</span>
            </button>
            <button
              type="button"
              onClick={handleLimparFiltrosKardex}
              title="Limpar filtros avançados"
              className="py-2.5 px-3 bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-semibold rounded-lg border border-slate-200 min-h-[42px] cursor-pointer"
            >
              <RotateCcw className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Linha 2 de Filtros: Categorias (Multi-select), Inventário/Doc, Lote, Busca, e Grupo/Subgrupo (no Geral) */}
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 pt-3 border-t border-slate-100">
          {/* Categorias Multi-select */}
          <div className="relative space-y-1">
            <label className="text-[11px] font-bold text-slate-600 uppercase flex items-center gap-1">
              <Filter className="w-3 h-3 text-indigo-600" />
              <span>Categorias de Movimentação</span>
            </label>
            <button
              type="button"
              onClick={() => setIsCatDropdownOpen((o) => !o)}
              className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg text-xs text-left flex items-center justify-between hover:bg-white cursor-pointer"
            >
              <span className="truncate font-medium text-slate-700">
                {selectedCategorias.length === 0
                  ? 'Todas as categorias'
                  : `${selectedCategorias.length} categoria(s) selecionada(s)`}
              </span>
              <ChevronDown className="w-4 h-4 text-slate-400 shrink-0" />
            </button>

            {isCatDropdownOpen && (
              <div className="absolute z-30 mt-1 w-full min-w-[270px] bg-white border border-slate-200 rounded-xl shadow-xl p-2 space-y-2">
                <div className="flex items-center justify-between border-b border-slate-100 pb-1.5 px-1">
                  <button
                    type="button"
                    onClick={() => setSelectedCategorias(categoriasDisponiveis.map((c) => c.id))}
                    className="text-[11px] font-bold text-indigo-700 hover:underline cursor-pointer"
                  >
                    Selecionar todos
                  </button>
                  <button
                    type="button"
                    onClick={() => setSelectedCategorias([])}
                    className="text-[11px] font-bold text-slate-600 hover:underline cursor-pointer"
                  >
                    Limpar seleção
                  </button>
                  <button
                    type="button"
                    onClick={() => setIsCatDropdownOpen(false)}
                    className="text-[11px] font-semibold text-slate-400 hover:text-slate-700 cursor-pointer"
                  >
                    OK
                  </button>
                </div>
                <div className="max-h-56 overflow-y-auto space-y-1">
                  {categoriasDisponiveis.map((cat) => {
                    const checked = selectedCategorias.includes(cat.id);
                    return (
                      <label
                        key={cat.id}
                        className={`flex items-center gap-2 px-2 py-1 rounded text-xs cursor-pointer ${checked ? 'bg-indigo-50 font-semibold text-indigo-900' : 'hover:bg-slate-50 text-slate-700'}`}
                      >
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() => toggleCategoria(cat.id)}
                          className="rounded border-slate-300 text-indigo-600"
                        />
                        <span className="flex-1 truncate">{cat.label}</span>
                      </label>
                    );
                  })}
                </div>
              </div>
            )}
          </div>

          {/* Filtro por Inventário / Documento */}
          <div className="space-y-1">
            <label className="text-[11px] font-bold text-slate-600 uppercase flex items-center gap-1">
              <ClipboardCheck className="w-3 h-3 text-teal-600" />
              <span>Inventário / Documento Ref.</span>
            </label>
            <input
              type="text"
              list="kardex-inv-refs"
              value={documentoInventario}
              onChange={(e) => setDocumentoInventario(e.target.value)}
              placeholder="Ex: INV-2026-0001 ou NF..."
              className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg text-xs focus:bg-white focus:border-indigo-600"
            />
            <datalist id="kardex-inv-refs">
              {inventariosRefList.map((inv) => (
                <option key={inv.codigo} value={inv.codigo}>
                  {inv.documento_referencia} ({inv.data})
                </option>
              ))}
            </datalist>
          </div>

          {/* Filtro por Lote */}
          <div className="space-y-1">
            <label className="text-[11px] font-bold text-slate-600 uppercase">Lote</label>
            <input
              type="text"
              value={numeroLote}
              onChange={(e) => setNumeroLote(e.target.value)}
              placeholder="Filtrar número do lote..."
              className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg text-xs font-mono focus:bg-white focus:border-indigo-600"
            />
          </div>

          {/* Busca Livre */}
          <div className="space-y-1">
            <label className="text-[11px] font-bold text-slate-600 uppercase">Busca Textual</label>
            <div className="relative">
              <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-2.5" />
              <input
                type="text"
                value={buscaTexto}
                onChange={(e) => setBuscaTexto(e.target.value)}
                placeholder="Motivo, operador, setor, obs..."
                className="w-full pl-8 pr-3 py-2 bg-slate-50 border border-slate-200 rounded-lg text-xs focus:bg-white focus:border-indigo-600"
              />
            </div>
          </div>

          {modoConsulta === 'geral' && (
            <>
              <div className="space-y-1">
                <label className="text-[11px] font-bold text-slate-600 uppercase">Grupo de Produtos</label>
                <select
                  value={filtroGrupoId}
                  onChange={(e) => {
                    setFiltroGrupoId(e.target.value);
                    setFiltroSubgrupoId('');
                  }}
                  className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg text-xs focus:bg-white"
                >
                  <option value="">Todos os grupos</option>
                  {grupos.map((g) => (
                    <option key={g.id} value={String(g.id)}>
                      {g.nome}
                    </option>
                  ))}
                </select>
              </div>
              <div className="space-y-1">
                <label className="text-[11px] font-bold text-slate-600 uppercase">Subgrupo de Produtos</label>
                <select
                  value={filtroSubgrupoId}
                  onChange={(e) => setFiltroSubgrupoId(e.target.value)}
                  className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg text-xs focus:bg-white"
                >
                  <option value="">Todos os subgrupos</option>
                  {subgruposDisponiveis.map((sg) => (
                    <option key={sg.id} value={String(sg.id)}>
                      {sg.nome}
                    </option>
                  ))}
                </select>
              </div>
            </>
          )}
        </div>
      </div>

      {errorMsg && (
        <div className="p-4 rounded-xl bg-rose-50 border border-rose-200 text-rose-800 text-xs flex items-center gap-2">
          <AlertTriangle className="w-4 h-4 shrink-0 text-rose-600" />
          <span>{errorMsg}</span>
        </div>
      )}

      {/* 2. MODO INDIVIDUAL */}
      {modoConsulta === 'individual' && activeProd && kardexData && (
        <div className="bg-white rounded-2xl border border-slate-200 shadow-sm p-6 space-y-5 print:shadow-none print:border-none print:p-0">
          <div className="border-b border-slate-200 pb-4 flex flex-wrap items-center justify-between gap-4">
            <div className="flex items-center gap-3">
              <div className="w-12 h-12 rounded-xl bg-white p-1 border border-slate-200 flex items-center justify-center shrink-0">
                <img src="/logo.png" alt="Logo" className="w-full h-full object-contain" />
              </div>
              <div>
                <h2 className="text-base font-bold text-slate-900 uppercase tracking-tight">
                  KARDEX INDIVIDUAL DE MOVIMENTAÇÃO DE ESTOQUE
                </h2>
                <div className="flex flex-wrap items-center gap-2 text-xs text-slate-500 mt-0.5">
                  <span>Área: <strong>{currentUser?.area_sigla || 'ALM'}</strong></span>
                  <span>·</span>
                  <span>Unidade: <strong>{activeUnidade ? `${activeUnidade.codigo} - ${activeUnidade.nome}` : 'Central'}</strong></span>
                  <span>·</span>
                  <span>Período: {kardexData.periodo.data_inicio.split('-').reverse().join('/')} a {kardexData.periodo.data_fim.split('-').reverse().join('/')}</span>
                </div>
              </div>
            </div>

            <div className="text-right text-xs text-slate-500">
              <div>Emissão: <strong>{new Date().toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' })}</strong></div>
              <div>Usuário: <strong>{currentUser?.nome || 'Operador'}</strong></div>
            </div>
          </div>

          {/* CARD DE RESUMO DO PRODUTO */}
          <div className="bg-slate-50 border border-slate-200/90 rounded-2xl p-5 shadow-xs space-y-4">
            <div className="flex flex-col md:flex-row items-start md:items-center justify-between gap-4 pb-4 border-b border-slate-200">
              <div className="space-y-1.5 min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="px-2.5 py-0.5 rounded text-[11px] font-mono font-bold bg-indigo-100 text-indigo-900 border border-indigo-200">
                    CÓDIGO: {activeProd.codigo}
                  </span>
                  <span className="px-2.5 py-0.5 rounded text-[11px] font-bold bg-slate-200 text-slate-800">
                    UNIDADE: {activeProd.unidade_medida}
                  </span>
                  {activeProd.tipo && (
                    <span className="px-2.5 py-0.5 rounded text-[11px] font-semibold bg-teal-100 text-teal-800">
                      {activeProd.tipo === 'consumivel' ? 'Consumível' : 'Não Consumível'}
                    </span>
                  )}
                </div>
                <h3 className="text-base font-bold text-slate-900 break-words whitespace-normal leading-relaxed">
                  {activeProd.nome}
                </h3>
              </div>

              <div className="flex items-center gap-3 shrink-0">
                <div className="px-4 py-3 rounded-xl bg-teal-50 border border-teal-200 text-right">
                  <span className="text-[10px] font-bold text-teal-800 uppercase tracking-wider block">
                    Saldo Atual em Estoque
                  </span>
                  <span className="text-xl font-extrabold text-teal-950 font-mono">
                    {activeProd.quantidade_atual} <span className="text-xs font-normal text-teal-700">{activeProd.unidade_medida}</span>
                  </span>
                </div>
              </div>
            </div>

            {/* Métricas Reais do Período */}
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
              <div className="p-3.5 rounded-xl bg-blue-50/80 border border-blue-200">
                <span className="text-[11px] font-bold text-blue-900 uppercase block">
                  Saldo Anterior Real
                </span>
                <span className="text-lg font-black text-blue-950 mt-1 block font-mono">
                  {kardexData.saldo_inicial ?? 0} <span className="text-xs font-normal text-blue-800">{activeProd.unidade_medida}</span>
                </span>
                <span className="text-[10px] text-blue-600 block mt-0.5">
                  Antes de {kardexData.periodo.data_inicio.split('-').reverse().join('/')}
                </span>
              </div>

              <div className="p-3.5 rounded-xl bg-emerald-50/80 border border-emerald-200">
                <span className="text-[11px] font-bold text-emerald-900 uppercase block flex items-center gap-1">
                  <ArrowDownLeft className="w-3.5 h-3.5 text-emerald-600" />
                  <span>Entradas Reais no Período</span>
                </span>
                <span className="text-lg font-black text-emerald-950 mt-1 block font-mono">
                  +{kardexData.total_entradas} <span className="text-xs font-normal text-emerald-800">{activeProd.unidade_medida}</span>
                </span>
                <span className="text-[10px] text-emerald-600 block mt-0.5">
                  Todas as entradas cronológicas
                </span>
              </div>

              <div className="p-3.5 rounded-xl bg-rose-50/80 border border-rose-200">
                <span className="text-[11px] font-bold text-rose-900 uppercase block flex items-center gap-1">
                  <ArrowUpRight className="w-3.5 h-3.5 text-rose-600" />
                  <span>Saídas Reais no Período</span>
                </span>
                <span className="text-lg font-black text-rose-950 mt-1 block font-mono">
                  -{kardexData.total_saidas} <span className="text-xs font-normal text-rose-800">{activeProd.unidade_medida}</span>
                </span>
                <span className="text-[10px] text-rose-600 block mt-0.5">
                  Todas as saídas cronológicas
                </span>
              </div>

              <div className="p-3.5 rounded-xl bg-indigo-50/80 border border-indigo-200">
                <span className="text-[11px] font-bold text-indigo-900 uppercase block">
                  Saldo Final Real do Período
                </span>
                <span className="text-lg font-black text-indigo-950 mt-1 block font-mono">
                  {kardexData.saldo_final} <span className="text-xs font-normal text-indigo-800">{activeProd.unidade_medida}</span>
                </span>
                <span className="text-[10px] text-indigo-600 block mt-0.5">
                  Posição real em {kardexData.periodo.data_fim.split('-').reverse().join('/')}
                </span>
              </div>
            </div>

            {/* Banner comparativo quando há filtros visuais ativos */}
            {kardexData.filtros_ativos && kardexData.totais_filtrados && (
              <div className="p-3.5 rounded-xl bg-amber-50 border border-amber-200 flex flex-wrap items-center justify-between gap-3 text-xs">
                <div className="text-amber-950">
                  <span className="font-bold uppercase">Recorte Filtrado Ativo:</span>{' '}
                  Exibindo <strong>{kardexData.totais_filtrados.quantidade_movimentos}</strong> de{' '}
                  <strong>{kardexData.totais_gerais?.quantidade_movimentos ?? kardexData.movimentacoes.length}</strong> movimento(s).
                  <span className="block text-[11px] text-amber-800 mt-0.5">
                    A coluna &quot;Saldo Pós Hist.&quot; preserva o saldo cronológico real após cada lançamento sem distorção pelos filtros.
                  </span>
                </div>
                <div className="flex items-center gap-3 font-mono font-bold">
                  <span className="px-2.5 py-1 rounded bg-emerald-100 text-emerald-900 border border-emerald-200">
                    Entradas Filtradas: +{kardexData.totais_filtrados.total_entradas}
                  </span>
                  <span className="px-2.5 py-1 rounded bg-rose-100 text-rose-900 border border-rose-200">
                    Saídas Filtradas: -{kardexData.totais_filtrados.total_saidas}
                  </span>
                  <span className="px-2.5 py-1 rounded bg-white text-slate-800 border border-amber-300">
                    Líquido Recorte: {kardexData.totais_filtrados.saldo_liquido_filtrado > 0 ? `+${kardexData.totais_filtrados.saldo_liquido_filtrado}` : kardexData.totais_filtrados.saldo_liquido_filtrado}
                  </span>
                </div>
              </div>
            )}
          </div>

          {/* TABELA CRONOLÓGICA DE MOVIMENTAÇÕES */}
          <div className="overflow-x-auto rounded-xl border border-slate-200">
            <table className="w-full text-left text-xs border-collapse">
              <thead>
                <tr className="bg-slate-100/90 border-b border-slate-200 text-slate-700 font-bold uppercase tracking-wider text-[11px]">
                  {colunasAtivasOrdenadas.map((colId) => {
                    const def = KARDEX_COLUNAS_CATALOGO.find((c) => c.id === colId);
                    const isNum = colId === 'entrada' || colId === 'saida' || colId === 'saldo_apos';
                    return (
                      <th key={colId} className={`py-2.5 px-3 ${isNum ? 'text-right' : ''}`}>
                        {def?.label || colId}
                      </th>
                    );
                  })}
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200 text-slate-800">
                {kardexData.movimentacoes.length === 0 ? (
                  <tr>
                    <td colSpan={colunasAtivasOrdenadas.length || 1} className="py-8 text-center text-slate-400 italic">
                      Nenhuma movimentação encontrada para este produto com os filtros selecionados.
                    </td>
                  </tr>
                ) : (
                  kardexData.movimentacoes.map((m: any, idx: number) => {
                    const isEstorno = m.tipo?.startsWith('estorno_');
                    return (
                      <tr
                        key={m.id || idx}
                        className={`hover:bg-slate-50/80 transition-colors ${
                          isEstorno ? 'bg-amber-50/70 border-l-4 border-l-amber-500' : ''
                        }`}
                      >
                        {colunasAtivasOrdenadas.map((colId) => (
                          <td key={colId} className={`py-2.5 px-3 ${colId === 'saldo_apos' ? 'bg-slate-50/50' : ''}`}>
                            {renderCellContent(colId, m, activeProd)}
                          </td>
                        ))}
                      </tr>
                    );
                  })
                )}
              </tbody>
              <tfoot>
                <tr className="bg-slate-100 font-extrabold text-slate-900 border-t-2 border-slate-300">
                  {colunasAtivasOrdenadas.map((colId, idx) => {
                    if (idx === 0) {
                      return (
                        <td key={colId} className="py-3 px-3 uppercase text-left">
                          {kardexData.filtros_ativos ? 'Totais Reais / Filtrados:' : 'Totais do Período:'}
                        </td>
                      );
                    }
                    if (colId === 'entrada') {
                      return (
                        <td key={colId} className="py-3 px-3 text-right text-emerald-700 font-mono text-sm">
                          +{kardexData.filtros_ativos && kardexData.totais_filtrados ? kardexData.totais_filtrados.total_entradas : kardexData.total_entradas}
                        </td>
                      );
                    }
                    if (colId === 'saida') {
                      return (
                        <td key={colId} className="py-3 px-3 text-right text-rose-700 font-mono text-sm">
                          -{kardexData.filtros_ativos && kardexData.totais_filtrados ? kardexData.totais_filtrados.total_saidas : kardexData.total_saidas}
                        </td>
                      );
                    }
                    if (colId === 'saldo_apos') {
                      return (
                        <td key={colId} className="py-3 px-3 text-right bg-slate-200/90 font-mono text-sm">
                          {kardexData.saldo_final} {activeProd.unidade_medida}
                        </td>
                      );
                    }
                    return <td key={colId} className="py-3 px-3" />;
                  })}
                </tr>
              </tfoot>
            </table>
          </div>

          <div className="pt-4 border-t border-slate-200 flex flex-col sm:flex-row items-center justify-between text-[11px] text-slate-400 gap-2">
            <div>AlmoxControl Multiárea — Extrato Oficial de Kardex Auditado</div>
            <div className="font-semibold text-slate-600">Desenvolvido por Bruno Rocha - DPO</div>
          </div>
        </div>
      )}

      {/* 3. MODO GERAL */}
      {modoConsulta === 'geral' && kardexGeralData && (
        <div className="bg-white rounded-2xl border border-slate-200 shadow-sm p-6 space-y-6 print:shadow-none print:border-none print:p-0">
          <div className="border-b border-slate-200 pb-4 flex flex-wrap items-center justify-between gap-4">
            <div className="flex items-center gap-3">
              <div className="w-12 h-12 rounded-xl bg-white p-1 border border-slate-200 flex items-center justify-center shrink-0">
                <img src="/logo.png" alt="Logo" className="w-full h-full object-contain" />
              </div>
              <div>
                <h2 className="text-base font-bold text-slate-900 uppercase tracking-tight">
                  KARDEX GERAL — PRODUTOS MOVIMENTADOS NO PERÍODO
                </h2>
                <div className="flex flex-wrap items-center gap-2 text-xs text-slate-500 mt-0.5">
                  <span>Área: <strong>{currentUser?.area_sigla || 'ALM'}</strong></span>
                  <span>·</span>
                  <span>Período: {kardexGeralData.periodo.data_inicio.split('-').reverse().join('/')} a {kardexGeralData.periodo.data_fim.split('-').reverse().join('/')}</span>
                  <span>·</span>
                  <span>Produtos: <strong>{kardexGeralData.total_produtos}</strong></span>
                </div>
              </div>
            </div>

            <div className="text-right text-xs text-slate-500">
              <div>Emissão: <strong>{new Date().toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' })}</strong></div>
              <div>Usuário: <strong>{currentUser?.nome || 'Operador'}</strong></div>
            </div>
          </div>

          {kardexGeralData.resumo_geral && (
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3 text-xs">
              <div className="p-3.5 rounded-xl bg-slate-50 border border-slate-200 flex items-center justify-between">
                <div>
                  <div className="text-[10px] font-bold uppercase text-slate-500">Totais Reais dos Produtos Listados</div>
                  <div className="text-xs text-slate-600 mt-0.5">{kardexGeralData.resumo_geral.quantidade_movimentos} movimentação(ões) reais</div>
                </div>
                <div className="font-mono font-bold space-x-3">
                  <span className="text-emerald-700">+{kardexGeralData.resumo_geral.total_entradas}</span>
                  <span className="text-rose-700">-{kardexGeralData.resumo_geral.total_saidas}</span>
                </div>
              </div>

              {kardexGeralData.filtros_ativos && kardexGeralData.resumo_filtrado && (
                <div className="p-3.5 rounded-xl bg-amber-50 border border-amber-200 flex items-center justify-between">
                  <div>
                    <div className="text-[10px] font-bold uppercase text-amber-800">Totais do Recorte Filtrado</div>
                    <div className="text-xs text-amber-700 mt-0.5">{kardexGeralData.resumo_filtrado.quantidade_movimentos} movimento(s) no recorte</div>
                  </div>
                  <div className="font-mono font-bold space-x-3">
                    <span className="text-emerald-800">+{kardexGeralData.resumo_filtrado.total_entradas}</span>
                    <span className="text-rose-800">-{kardexGeralData.resumo_filtrado.total_saidas}</span>
                  </div>
                </div>
              )}
            </div>
          )}

          {kardexGeralData.produtos.length === 0 ? (
            <div className="py-12 text-center text-slate-400 italic bg-slate-50 rounded-xl border border-dashed border-slate-200">
              Nenhum produto encontrado no período com os filtros aplicados.
            </div>
          ) : (
            <div className="space-y-6">
              {kardexGeralData.produtos.map((item: any, pIdx: number) => {
                const p = item.produto;
                return (
                  <div key={p.id || pIdx} className="bg-slate-50/60 border border-slate-200 rounded-2xl p-5 space-y-4 shadow-2xs">
                    <div className="flex flex-col md:flex-row items-start md:items-center justify-between gap-3 pb-3 border-b border-slate-200">
                      <div className="space-y-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="px-2 py-0.5 rounded text-[11px] font-mono font-bold bg-indigo-100 text-indigo-900">
                            CÓDIGO: {p.codigo}
                          </span>
                          <span className="px-2 py-0.5 rounded text-[11px] font-bold bg-slate-200 text-slate-800">
                            UND: {p.unidade_medida}
                          </span>
                          {p.grupo_nome && (
                            <span className="px-2 py-0.5 rounded text-[10px] font-semibold bg-teal-50 text-teal-800 border border-teal-200">
                              {p.grupo_nome}
                            </span>
                          )}
                        </div>
                        <h3 className="text-sm font-bold text-slate-900">{p.nome}</h3>
                      </div>

                      <div className="grid grid-cols-4 gap-2 text-center text-xs">
                        <div className="bg-white px-3 py-1.5 rounded-lg border border-slate-200">
                          <span className="block text-[9px] font-bold text-slate-400 uppercase">Inicial Real</span>
                          <span className="font-mono font-bold text-slate-700">{item.saldo_inicial}</span>
                        </div>
                        <div className="bg-emerald-50 px-3 py-1.5 rounded-lg border border-emerald-200">
                          <span className="block text-[9px] font-bold text-emerald-700 uppercase">Entradas Real</span>
                          <span className="font-mono font-bold text-emerald-800">+{item.total_entradas}</span>
                        </div>
                        <div className="bg-rose-50 px-3 py-1.5 rounded-lg border border-rose-200">
                          <span className="block text-[9px] font-bold text-rose-700 uppercase">Saídas Real</span>
                          <span className="font-mono font-bold text-rose-800">-{item.total_saidas}</span>
                        </div>
                        <div className="bg-indigo-50 px-3 py-1.5 rounded-lg border border-indigo-200">
                          <span className="block text-[9px] font-bold text-indigo-700 uppercase">Final Real</span>
                          <span className="font-mono font-bold text-indigo-900">{item.saldo_final}</span>
                        </div>
                      </div>
                    </div>

                    <div className="overflow-x-auto bg-white rounded-xl border border-slate-200">
                      <table className="w-full text-left text-xs border-collapse">
                        <thead>
                          <tr className="bg-slate-100 border-b border-slate-200 text-slate-700 font-bold uppercase tracking-wider text-[10px]">
                            {colunasAtivasOrdenadas.map((colId) => {
                              const def = KARDEX_COLUNAS_CATALOGO.find((c) => c.id === colId);
                              const isNum = colId === 'entrada' || colId === 'saida' || colId === 'saldo_apos';
                              return (
                                <th key={colId} className={`py-2 px-3 ${isNum ? 'text-right' : ''}`}>
                                  {def?.label || colId}
                                </th>
                              );
                            })}
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-100 text-slate-800">
                          {item.movimentacoes.map((m: any, mIdx: number) => (
                            <tr key={m.id || mIdx} className="hover:bg-slate-50 transition-colors">
                              {colunasAtivasOrdenadas.map((colId) => (
                                <td key={colId} className={`py-2 px-3 ${colId === 'saldo_apos' ? 'bg-slate-50/50' : ''}`}>
                                  {renderCellContent(colId, m, p)}
                                </td>
                              ))}
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          <div className="pt-4 border-t border-slate-200 flex flex-col sm:flex-row items-center justify-between text-[11px] text-slate-400 gap-2">
            <div>AlmoxControl Multiárea — Relatório Geral Consolidado de Kardex</div>
            <div className="font-semibold text-slate-600">Desenvolvido por Bruno Rocha - DPO</div>
          </div>
        </div>
      )}
    </div>
  );
};

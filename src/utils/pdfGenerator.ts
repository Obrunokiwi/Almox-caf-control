import { jsPDF } from 'jspdf';
import autoTable from 'jspdf-autotable';
import type {
  Movimentacao,
  Requisicao,
  ItemRequisicao,
  HistoricoRequisicao,
  Emprestimo,
  EmprestimoInstitucional,
  Usuario,
  EmpresaUnidade,
  NotaFiscal,
  NotaFiscalItem,
  DashboardBIData,
} from '../types/index.ts';
import { formatDateTimeBrasilia, formatDateBrasilia } from './dateUtils.ts';

export type PdfOutputMode = 'download' | 'print' | 'preview';

export interface PdfGeneratedDocument {
  blobUrl: string;
  filename: string;
  title: string;
  doc: jsPDF;
}

// Carrega o logotipo institucional em Base64 para inclusão no cabeçalho do PDF
export async function loadLogoBase64(): Promise<string | null> {
  try {
    const response = await fetch('/logo.png');
    if (!response.ok) return null;
    const blob = await response.blob();
    return await new Promise((resolve) => {
      const reader = new FileReader();
      reader.onloadend = () => resolve(typeof reader.result === 'string' ? reader.result : null);
      reader.onerror = () => resolve(null);
      reader.readAsDataURL(blob);
    });
  } catch {
    return null;
  }
}

// Aciona impressão direta de um documento jsPDF via iframe oculto, download ou pré-visualização
export function finalizeJsPDF(
  doc: jsPDF,
  filename: string,
  title: string,
  mode: PdfOutputMode
): PdfGeneratedDocument {
  if (mode === 'print') {
    doc.autoPrint();
  }

  const blob = doc.output('blob');
  const blobUrl = URL.createObjectURL(blob);

  if (mode === 'download') {
    doc.save(filename);
  } else if (mode === 'print') {
    triggerDirectIframePrint(blobUrl);
  }

  return {
    blobUrl,
    filename,
    title,
    doc,
  };
}

export function triggerDirectIframePrint(blobUrl: string) {
  try {
    const existing = document.getElementById('jspdf-direct-print-frame') as HTMLIFrameElement | null;
    if (existing) {
      existing.remove();
    }

    const iframe = document.createElement('iframe');
    iframe.id = 'jspdf-direct-print-frame';
    // Colocado fora da área visível com dimensões reais para o mecanismo de PDF renderizar
    iframe.style.position = 'fixed';
    iframe.style.top = '-10000px';
    iframe.style.left = '-10000px';
    iframe.style.width = '1000px';
    iframe.style.height = '1000px';
    iframe.style.border = '0';
    iframe.style.opacity = '0.001';
    iframe.style.pointerEvents = 'none';
    iframe.src = blobUrl;

    const executePrint = () => {
      try {
        iframe.contentWindow?.focus();
        iframe.contentWindow?.print();
      } catch (err) {
        console.warn('Tentativa de disparo de impressão no iframe:', err);
      }
    };

    iframe.onload = () => {
      setTimeout(executePrint, 300);
    };

    document.body.appendChild(iframe);

    // Fallback de tempo caso o evento onload não dispare no plugin de PDF
    setTimeout(executePrint, 600);

    // Limpeza após 2 minutos para liberar memória
    setTimeout(() => {
      const el = document.getElementById('jspdf-direct-print-frame');
      if (el) el.remove();
    }, 120000);
  } catch (err) {
    console.error('Erro ao acionar impressão direta via iframe:', err);
  }
}

// Desenha cabeçalho institucional padrão Salutem / Santa Casa no documento jsPDF
async function drawInstitutionalHeader(
  doc: jsPDF,
  options: {
    titulo: string;
    subtitulo: string;
    protocolo?: string;
    activeUnidade?: EmpresaUnidade | null;
    currentUser?: Usuario | null;
  }
): Promise<number> {
  const pageWidth = doc.internal.pageSize.getWidth();
  const logoBase64 = await loadLogoBase64();

  // Faixa superior azul institucional
  doc.setFillColor(0, 35, 125);
  doc.rect(12, 10, pageWidth - 24, 24, 'F');

  let textStartX = 16;
  if (logoBase64) {
    try {
      doc.setFillColor(255, 255, 255);
      doc.roundedRect(15, 12.5, 19, 19, 2, 2, 'F');
      doc.addImage(logoBase64, 'PNG', 16, 13.5, 17, 17);
      textStartX = 38;
    } catch {
      textStartX = 16;
    }
  }

  doc.setTextColor(255, 255, 255);
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(10.5);
  doc.text('SANTA CASA S.B.C - MULTIHOSPITAL', textStartX, 17.5);

  doc.setFont('helvetica', 'normal');
  doc.setFontSize(8);
  const nomeUnidade = options.activeUnidade
    ? `${options.activeUnidade.codigo} - ${options.activeUnidade.nome}`
    : '001 - Hospital Central - Almoxarifado Central';
  doc.text(`Unidade Operacional: ${nomeUnidade}`, textStartX, 23);

  doc.setFont('helvetica', 'bold');
  doc.setFontSize(10);
  doc.text(options.titulo.toUpperCase(), textStartX, 29.5);

  // Metadados à direita no cabeçalho
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(7.5);
  const dataEmissao = new Date().toLocaleString('pt-BR');
  doc.text(`Emissão: ${dataEmissao}`, pageWidth - 15, 17.5, { align: 'right' });
  doc.text(`Operador: ${options.currentUser?.nome || 'Administrador'}`, pageWidth - 15, 23, {
    align: 'right',
  });
  if (options.protocolo) {
    doc.setFont('helvetica', 'bold');
    doc.text(options.protocolo, pageWidth - 15, 29.5, { align: 'right' });
  }

  // Subtítulo abaixo da faixa
  doc.setTextColor(71, 85, 105);
  doc.setFont('helvetica', 'italic');
  doc.setFontSize(8.5);
  doc.text(options.subtitulo, 12, 40);

  return 44;
}

// Desenha numeração de páginas e rodapé institucional em todas as páginas
function drawInstitutionalFooters(doc: jsPDF, codigoAutenticacao?: string) {
  const pageWidth = doc.internal.pageSize.getWidth();
  const pageHeight = doc.internal.pageSize.getHeight();
  const totalPages = doc.getNumberOfPages();

  for (let i = 1; i <= totalPages; i++) {
    doc.setPage(i);
    doc.setDrawColor(203, 213, 225);
    doc.setLineWidth(0.2);
    doc.line(12, pageHeight - 12, pageWidth - 12, pageHeight - 12);

    doc.setFont('helvetica', 'normal');
    doc.setFontSize(7);
    doc.setTextColor(100, 116, 139);
    const leftFooter = codigoAutenticacao
      ? `AlmoxControl Salutem • Autenticação: ${codigoAutenticacao} • Desenvolvido por Bruno Rocha - DPO`
      : 'AlmoxControl Salutem • Controle de Almoxarifado & Rastreabilidade Hospitalar • Desenvolvido por Bruno Rocha - DPO';
    doc.text(leftFooter, 12, pageHeight - 7.5);
    doc.text(`Página ${i} de ${totalPages}`, pageWidth - 12, pageHeight - 7.5, {
      align: 'right',
    });
  }
}

// ============================================================================
// 1. COMPROVANTE INDIVIDUAL DE MOVIMENTAÇÃO DE ESTOQUE (PDF / IMPRESSÃO DIRETA)
// ============================================================================
export async function generateComprovanteMovimentacaoPDF(params: {
  mov: Movimentacao;
  currentUser?: Usuario | null;
  activeUnidade?: EmpresaUnidade | null;
  mode: PdfOutputMode;
}): Promise<PdfGeneratedDocument> {
  const { mov, currentUser, activeUnidade, mode } = params;
  const doc = new jsPDF({
    orientation: 'portrait',
    unit: 'mm',
    format: 'a4',
  });

  const pageWidth = doc.internal.pageSize.getWidth();
  const tipoLabels: Record<string, string> = {
    entrada: 'ENTRADA DE ESTOQUE (RECEBIMENTO)',
    saida: 'SAÍDA / DISPENSAÇÃO AO SETOR',
    estorno_entrada: 'ESTORNO COMPENSATÓRIO DE ENTRADA',
    estorno_saida: 'ESTORNO COMPENSATÓRIO DE SAÍDA',
  };

  const tipoLabel = tipoLabels[mov.tipo] || mov.tipo.toUpperCase();
  const protocolo = `LANC-#${String(mov.id).padStart(6, '0')}`;
  const hashAuditoria = `ALM-${mov.id}-${new Date(mov.data_movimentacao || Date.now()).getTime().toString(16).toUpperCase()}`;

  let currentY = await drawInstitutionalHeader(doc, {
    titulo: 'Comprovante Oficial de Movimentação de Estoque',
    subtitulo: 'Documento auditável de registro transacional imutável do livro-caixa hospitalar',
    protocolo,
    activeUnidade,
    currentUser,
  });

  // Faixa de Destaque do Tipo de Movimento
  const isPositive = mov.tipo === 'entrada' || mov.tipo === 'estorno_saida';
  if (mov.tipo.startsWith('estorno_')) {
    doc.setFillColor(243, 232, 255);
    doc.setDrawColor(192, 132, 252);
    doc.setTextColor(107, 33, 168);
  } else if (isPositive) {
    doc.setFillColor(236, 253, 245);
    doc.setDrawColor(110, 231, 183);
    doc.setTextColor(6, 95, 70);
  } else {
    doc.setFillColor(239, 246, 255);
    doc.setDrawColor(147, 197, 253);
    doc.setTextColor(30, 64, 175);
  }

  doc.roundedRect(12, currentY, pageWidth - 24, 14, 2, 2, 'FD');
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(10);
  doc.text(`NATUREZA DA OPERAÇÃO: ${tipoLabel}`, 16, currentY + 6);

  doc.setFont('helvetica', 'normal');
  doc.setFontSize(8.5);
  doc.text(
    `Lançamento Nº #${mov.id}   |   Data/Hora Registro: ${mov.data_movimentacao}   |   Documento Ref.: ${mov.documento_referencia || 'S/D'}`,
    16,
    currentY + 11.5
  );

  currentY += 20;

  // Bloco 1: Dados do Material / Produto Movimentado
  doc.setTextColor(15, 23, 42);
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(9.5);
  doc.text('1. IDENTIFICAÇÃO DO INSUMO / MATERIAL MOVIMENTADO', 12, currentY);
  currentY += 3;

  const valorUnitario = Number(mov.valor_unitario || 0);
  const valorTotal = valorUnitario * Number(mov.quantidade || 0);
  const sinal = isPositive ? '+' : '-';

  autoTable(doc, {
    startY: currentY,
    head: [
      [
        'Código',
        'Descrição do Material / Produto',
        'UN',
        'Qtd Movimentada',
        'Lote',
        'Validade',
        'Vlr. Unitário',
        'Vlr. Total',
      ],
    ],
    body: [
      [
        mov.produto_codigo || `ID-${mov.produto_id}`,
        mov.produto_nome || 'Material do Almoxarifado',
        mov.unidade_medida || 'UN',
        `${sinal}${mov.quantidade} ${mov.unidade_medida || ''}`.trim(),
        mov.numero_lote || 'N/A',
        mov.data_validade
          ? new Date(mov.data_validade).toLocaleDateString('pt-BR')
          : 'N/A',
        valorUnitario > 0
          ? valorUnitario.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })
          : '—',
        valorTotal > 0
          ? valorTotal.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })
          : '—',
      ],
    ],
    margin: { left: 12, right: 12 },
    theme: 'grid',
    styles: {
      fontSize: 8.5,
      cellPadding: 3,
      textColor: [30, 41, 59],
    },
    headStyles: {
      fillColor: [13, 148, 136],
      textColor: [255, 255, 255],
      fontStyle: 'bold',
    },
    columnStyles: {
      0: { fontStyle: 'bold', cellWidth: 24 },
      2: { halign: 'center', cellWidth: 14 },
      3: { halign: 'right', fontStyle: 'bold', cellWidth: 28 },
      4: { halign: 'center', cellWidth: 22 },
      5: { halign: 'center', cellWidth: 22 },
      6: { halign: 'right', cellWidth: 24 },
      7: { halign: 'right', fontStyle: 'bold', cellWidth: 24 },
    },
  });

  currentY = ((doc as any).lastAutoTable?.finalY || currentY + 25) + 8;

  // Bloco 2: Origem / Destino, Operador e Rastreabilidade
  doc.setTextColor(15, 23, 42);
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(9.5);
  doc.text('2. ORIGEM / DESTINO, RESPONSÁVEL E OBSERVAÇÕES DE AUDITORIA', 12, currentY);
  currentY += 3;

  const setorDestino = mov.centro_custo_nome
    ? `${mov.centro_custo_codigo ? mov.centro_custo_codigo + ' - ' : ''}${mov.centro_custo_nome}`
    : 'Almoxarifado Central (Estoque Geral)';

  autoTable(doc, {
    startY: currentY,
    body: [
      ['Centro de Custo / Setor Vinculado:', setorDestino],
      ['Documento de Referência (NF / Requisição / Termo):', mov.documento_referencia || 'Não informado'],
      ['Operador Responsável pelo Registro:', `${mov.usuario_nome || currentUser?.nome || 'Operador'} (${(mov.usuario_perfil || currentUser?.perfil || 'almoxarife').toUpperCase()})`],
      ['Data e Hora Exata do Lançamento:', String(mov.data_movimentacao)],
      ['Observações / Histórico / Justificativa:', mov.observacao || 'Lançamento regular conferido fisicamente no almoxarifado.'],
      ['Código Único de Verificação Contábil:', hashAuditoria],
    ],
    margin: { left: 12, right: 12 },
    theme: 'grid',
    styles: {
      fontSize: 8.5,
      cellPadding: 3,
      textColor: [30, 41, 59],
    },
    columnStyles: {
      0: {
        fontStyle: 'bold',
        fillColor: [248, 250, 252],
        cellWidth: 68,
        textColor: [51, 65, 85],
      },
      1: {
        cellWidth: 'auto',
      },
    },
  });

  currentY = ((doc as any).lastAutoTable?.finalY || currentY + 45) + 10;

  // Termo de Declaração
  doc.setFillColor(248, 250, 252);
  doc.setDrawColor(203, 213, 225);
  doc.roundedRect(12, currentY, pageWidth - 24, 16, 1.5, 1.5, 'FD');
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(8);
  doc.setTextColor(71, 85, 105);
  doc.text(
    'DECLARAÇÃO DE CONFERÊNCIA: Declaramos para fins de controle interno e auditoria hospitalar que o(s) insumo(s) descritos neste comprovante foram conferidos fisicamente quanto à especificação, quantidade, integridade de embalagem, lote e validade.',
    15,
    currentY + 6,
    { maxWidth: pageWidth - 30 }
  );

  currentY += 34;

  // Linhas de Assinatura
  doc.setDrawColor(100, 116, 139);
  doc.setLineWidth(0.3);
  doc.line(22, currentY, 92, currentY);
  doc.line(pageWidth - 92, currentY, pageWidth - 22, currentY);

  doc.setFont('helvetica', 'bold');
  doc.setFontSize(8);
  doc.setTextColor(30, 41, 59);
  doc.text(mov.usuario_nome || currentUser?.nome || 'Operador do Almoxarifado', 57, currentY + 4.5, {
    align: 'center',
  });
  doc.text('Responsável do Setor / Recebedor', pageWidth - 57, currentY + 4.5, {
    align: 'center',
  });

  doc.setFont('helvetica', 'normal');
  doc.setFontSize(7);
  doc.setTextColor(100, 116, 139);
  doc.text('Conferente / Almoxarifado Central', 57, currentY + 8.5, { align: 'center' });
  doc.text(setorDestino, pageWidth - 57, currentY + 8.5, { align: 'center' });

  drawInstitutionalFooters(doc, hashAuditoria);

  const filename = `comprovante_movimentacao_${mov.id}_${Date.now()}.pdf`;
  return finalizeJsPDF(doc, filename, `Comprovante de Movimentação #${mov.id}`, mode);
}

// ============================================================================
// 2. RELATÓRIO / EXTRATO DE MOVIMENTAÇÕES DA TELA (LIVRO-CAIXA OU ENTRADAS NF)
// ============================================================================
export async function generateRelatorioMovimentacoesTelaPDF(params: {
  movimentacoes: Movimentacao[];
  titulo?: string;
  subtitulo?: string;
  filtroDescricao?: string;
  currentUser?: Usuario | null;
  activeUnidade?: EmpresaUnidade | null;
  mode: PdfOutputMode;
}): Promise<PdfGeneratedDocument> {
  const {
    movimentacoes,
    titulo = 'Extrato do Livro-Caixa de Movimentações de Estoque',
    subtitulo = 'Relatório auditável gerado diretamente a partir dos dados filtrados em tela',
    filtroDescricao = 'Todos os lançamentos visíveis na tela',
    currentUser,
    activeUnidade,
    mode,
  } = params;

  const doc = new jsPDF({
    orientation: 'landscape',
    unit: 'mm',
    format: 'a4',
  });

  const pageWidth = doc.internal.pageSize.getWidth();
  let currentY = await drawInstitutionalHeader(doc, {
    titulo,
    subtitulo: `${subtitulo}  •  Filtro ativo: ${filtroDescricao}`,
    protocolo: `REGISTROS: ${movimentacoes.length}`,
    activeUnidade,
    currentUser,
  });

  // Indicadores Rápidos (KPIs da listagem em tela)
  const totalEntradas = movimentacoes.filter((m) => m.tipo === 'entrada').length;
  const qtdEntradas = movimentacoes
    .filter((m) => m.tipo === 'entrada')
    .reduce((acc, m) => acc + Number(m.quantidade || 0), 0);
  const totalSaidas = movimentacoes.filter((m) => m.tipo === 'saida').length;
  const qtdSaidas = movimentacoes
    .filter((m) => m.tipo === 'saida')
    .reduce((acc, m) => acc + Number(m.quantidade || 0), 0);
  const totalEstornos = movimentacoes.filter((m) => m.tipo.startsWith('estorno_')).length;

  const kpiCards = [
    { label: 'TOTAL DE LANÇAMENTOS', value: `${movimentacoes.length} registro(s)` },
    { label: 'ENTRADAS NO PERÍODO', value: `${totalEntradas} op. (+${qtdEntradas} un)` },
    { label: 'SAÍDAS / DISPENSAÇÕES', value: `${totalSaidas} op. (-${qtdSaidas} un)` },
    { label: 'ESTORNOS AUDITADOS', value: `${totalEstornos} lançamento(s)` },
  ];

  const gap = 4;
  const cardWidth = (pageWidth - 24 - gap * 3) / 4;
  kpiCards.forEach((card, idx) => {
    const x = 12 + idx * (cardWidth + gap);
    doc.setFillColor(248, 250, 252);
    doc.setDrawColor(203, 213, 225);
    doc.roundedRect(x, currentY, cardWidth, 13, 1.5, 1.5, 'FD');

    doc.setFont('helvetica', 'bold');
    doc.setFontSize(6.5);
    doc.setTextColor(100, 116, 139);
    doc.text(card.label, x + 3, currentY + 4.5);

    doc.setFont('helvetica', 'bold');
    doc.setFontSize(9.5);
    doc.setTextColor(15, 23, 42);
    doc.text(card.value, x + 3, currentY + 10.5);
  });

  currentY += 17;

  const bodyRows = movimentacoes.map((m) => {
    const isPositive = m.tipo === 'entrada' || m.tipo === 'estorno_saida';
    const sinal = isPositive ? '+' : '-';
    return [
      `#${m.id}`,
      String(m.data_movimentacao || ''),
      m.tipo.replace('_', ' ').toUpperCase(),
      `${m.produto_codigo || ''} - ${m.produto_nome || ''}`,
      `${sinal}${m.quantidade} ${m.unidade_medida || ''}`.trim(),
      m.centro_custo_nome
        ? `${m.centro_custo_codigo ? m.centro_custo_codigo + ' - ' : ''}${m.centro_custo_nome}`
        : 'Almoxarifado Central',
      m.documento_referencia || '—',
      m.usuario_nome || '—',
      m.observacao || '—',
    ];
  });

  autoTable(doc, {
    startY: currentY,
    head: [
      [
        '# ID',
        'Data / Hora',
        'Tipo',
        'Código / Produto',
        'Qtd',
        'Centro de Custo / Destino',
        'Doc. Ref.',
        'Operador',
        'Observações',
      ],
    ],
    body:
      bodyRows.length > 0
        ? bodyRows
        : [['—', '—', '—', 'Nenhuma movimentação encontrada para os filtros atuais', '0', '—', '—', '—', '—']],
    margin: { left: 12, right: 12, bottom: 18 },
    styles: {
      fontSize: 7.5,
      cellPadding: 2.2,
      textColor: [30, 41, 59],
    },
    headStyles: {
      fillColor: [13, 148, 136],
      textColor: [255, 255, 255],
      fontStyle: 'bold',
    },
    alternateRowStyles: {
      fillColor: [248, 250, 252],
    },
    columnStyles: {
      0: { cellWidth: 14, fontStyle: 'bold' },
      1: { cellWidth: 28 },
      2: { cellWidth: 26, fontStyle: 'bold' },
      3: { cellWidth: 55 },
      4: { cellWidth: 22, halign: 'right', fontStyle: 'bold' },
      5: { cellWidth: 42 },
      6: { cellWidth: 24 },
      7: { cellWidth: 28 },
    },
  });

  drawInstitutionalFooters(doc);

  const filename = `relatorio_movimentacoes_${Date.now()}.pdf`;
  return finalizeJsPDF(doc, filename, titulo, mode);
}

// ============================================================================
// 3. GUIA DE REQUISIÇÃO, COMPROVANTE DE DISPENSAÇÃO E LOG DE AUDITORIA (PDF)
// ============================================================================
// Formatação de data e hora para o horário do computador do usuário (dd/mm/aaaa HH:mm:ss)
export function formatDataHoraBrasilia(dateInput?: string | Date | null): string {
  if (!dateInput) return '—';
  try {
    if (dateInput instanceof Date) {
      if (isNaN(dateInput.getTime())) return '—';
      const pad = (n: number) => String(n).padStart(2, '0');
      return `${pad(dateInput.getDate())}/${pad(dateInput.getMonth() + 1)}/${dateInput.getFullYear()} ${pad(dateInput.getHours())}:${pad(dateInput.getMinutes())}:${pad(dateInput.getSeconds())}`;
    }

    let dateStr = String(dateInput).trim();
    if (!dateStr) return '—';

    // Se veio do SQLite como "2026-10-27 18:09:51" sem indicador de fuso ('Z' ou '+'),
    // o SQLite grava CURRENT_TIMESTAMP em UTC. Adiciona 'Z' para conversão correta ao horário do computador
    if (!dateStr.includes('Z') && !dateStr.includes('+')) {
      if (!dateStr.includes('T')) {
        dateStr = dateStr.replace(' ', 'T') + 'Z';
      } else {
        dateStr = dateStr + 'Z';
      }
    }

    const d = new Date(dateStr);
    if (isNaN(d.getTime())) {
      const fallback = new Date(dateInput);
      if (isNaN(fallback.getTime())) return String(dateInput);
      const pad = (n: number) => String(n).padStart(2, '0');
      return `${pad(fallback.getDate())}/${pad(fallback.getMonth() + 1)}/${fallback.getFullYear()} ${pad(fallback.getHours())}:${pad(fallback.getMinutes())}:${pad(fallback.getSeconds())}`;
    }

    // Pega a data e hora no fuso/relógio do computador do usuário
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${pad(d.getDate())}/${pad(d.getMonth() + 1)}/${d.getFullYear()} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  } catch {
    return String(dateInput);
  }
}

export function formatDataValidade(dateStr?: string | null): string {
  if (!dateStr) return '—';
  const clean = String(dateStr).slice(0, 10);
  const parts = clean.split('-');
  if (parts.length === 3 && parts[0] && parts[1] && parts[2]) {
    return `${parts[2]}/${parts[1]}/${parts[0]}`;
  }
  return clean;
}

// Rodapé único e limpo para requisições
function drawCleanInstitutionalFooters(doc: jsPDF) {
  const pageWidth = doc.internal.pageSize.getWidth();
  const pageHeight = doc.internal.pageSize.getHeight();
  const totalPages = doc.getNumberOfPages();

  for (let i = 1; i <= totalPages; i++) {
    doc.setPage(i);
    doc.setDrawColor(226, 232, 240);
    doc.setLineWidth(0.2);
    doc.line(12, pageHeight - 10, pageWidth - 12, pageHeight - 10);

    doc.setFont('helvetica', 'normal');
    doc.setFontSize(7.5);
    doc.setTextColor(100, 116, 139);
    doc.text('Desenvolvido por Bruno Rocha - DPO', 12, pageHeight - 6);
    doc.text(`Página ${i} de ${totalPages}`, pageWidth - 12, pageHeight - 6, {
      align: 'right',
    });
  }
}

// ============================================================================
// 3. GUIA DE REQUISIÇÃO (PADRÃO LIMPO + OPÇÃO COM HISTÓRICO)
// ============================================================================
export async function generateComprovanteRequisicaoPDF(params: {
  requisicao: Requisicao;
  itens?: ItemRequisicao[];
  historico?: HistoricoRequisicao[];
  currentUser?: Usuario | null;
  activeUnidade?: EmpresaUnidade | null;
  mode: PdfOutputMode;
  comHistorico?: boolean;
}): Promise<PdfGeneratedDocument> {
  const { requisicao, itens = [], historico = [], activeUnidade, mode, comHistorico = false } = params;

  const doc = new jsPDF({
    orientation: 'portrait',
    unit: 'mm',
    format: 'a4',
  });

  const pageWidth = doc.internal.pageSize.getWidth();
  const nomeUnidade = activeUnidade
    ? `${activeUnidade.codigo} - ${activeUnidade.nome}`
    : 'Hospital Central - Almoxarifado Central';

  const logoBase64 = await loadLogoBase64();

  // Cabeçalho Enxuto e Limpo (Fundo branco, economia de tinta, sem faixa escura pesada)
  let headerStartY = 12;
  let textStartX = 14;

  if (logoBase64) {
    try {
      doc.addImage(logoBase64, 'PNG', 14, headerStartY, 14, 14);
      textStartX = 32;
    } catch {
      textStartX = 14;
    }
  }

  doc.setTextColor(15, 23, 42);
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(10.5);
  doc.text('SANTA CASA S.B.C - MULTIHOSPITAL', textStartX, headerStartY + 4);

  doc.setFont('helvetica', 'normal');
  doc.setFontSize(8);
  doc.setTextColor(71, 85, 105);
  doc.text(`Unidade: ${nomeUnidade}`, textStartX, headerStartY + 8.5);

  doc.setFont('helvetica', 'bold');
  doc.setFontSize(10);
  doc.setTextColor(13, 148, 136); // teal-600
  const tituloDoc = comHistorico
    ? `Requisição ${requisicao.numero_requisicao}, via com histórico`
    : `Requisição ${requisicao.numero_requisicao}`;
  doc.text(tituloDoc, textStartX, headerStartY + 13.5);

  // Linha divisória sutil
  let currentY = headerStartY + 17;
  doc.setDrawColor(203, 213, 225);
  doc.setLineWidth(0.3);
  doc.line(14, currentY, pageWidth - 14, currentY);
  currentY += 4;

  // Quadro de Identificação da Requisição
  const statusMap: Record<string, string> = {
    aguardando_atendimento: 'AGUARDANDO ATENDIMENTO',
    pendente: 'AGUARDANDO ATENDIMENTO',
    em_separacao: 'EM SEPARAÇÃO (LOTES BAIXADOS)',
    atendida: 'ATENDIDA (MATERIAL ENTREGUE)',
    aprovada_atendida: 'ATENDIDA (MATERIAL ENTREGUE)',
    nao_atendida: 'NÃO ATENDIDA (NEGADA)',
    rejeitada: 'NÃO ATENDIDA (NEGADA)',
    cancelada: 'CANCELADA',
  };

  const centroCustoStr = `${requisicao.centro_custo_codigo ? requisicao.centro_custo_codigo + ' - ' : ''}${requisicao.centro_custo_nome || ''}`;
  const dataSolicitacaoStr = formatDataHoraBrasilia(requisicao.data_solicitacao);
  const dataAtendimentoStr = requisicao.data_atendimento
    ? formatDataHoraBrasilia(requisicao.data_atendimento)
    : 'Aguardando Atendimento';

  let metaBody: any[][];

  if (!comHistorico) {
    // 4.1 Impressão padrão (limpa):
    // Mostra: Número, Centro de Custo, Solicitante, Almoxarife Responsável, Data/Hora da Solicitação (hora que o usuário fez) e Data/Hora do Atendimento no horário do computador.
    metaBody = [
      [
        'Nº da Requisição:',
        requisicao.numero_requisicao,
        'Centro de Custo:',
        centroCustoStr,
      ],
      [
        'Solicitante:',
        requisicao.solicitante_nome || '—',
        'Almoxarife Responsável:',
        requisicao.almoxarife_nome || 'Aguardando Análise',
      ],
      [
        'Data/Hora da Solicitação:',
        dataSolicitacaoStr,
        'Data/Hora do Atendimento:',
        dataAtendimentoStr,
      ],
    ];
    if (requisicao.observacao) {
      metaBody.push([
        'Observação:',
        { content: requisicao.observacao, colSpan: 3 },
      ]);
    }
  } else {
    // 4.2 Impressão com histórico:
    metaBody = [
      [
        'Nº da Requisição:',
        requisicao.numero_requisicao,
        'Status Atual:',
        statusMap[requisicao.status] || requisicao.status.toUpperCase(),
      ],
      [
        'Centro de Custo:',
        centroCustoStr,
        'Prioridade:',
        requisicao.prioridade === 'urgente' ? 'URGENTE (ALTA PRIORIDADE)' : 'Normal (Rotina)',
      ],
      [
        'Solicitante:',
        requisicao.solicitante_nome || '—',
        'Data/Hora da Solicitação:',
        dataSolicitacaoStr,
      ],
      [
        'Almoxarife Responsável:',
        requisicao.almoxarife_nome || 'Aguardando Análise',
        'Data/Hora do Atendimento:',
        dataAtendimentoStr,
      ],
    ];
    if (requisicao.observacao || requisicao.motivo_rejeicao) {
      metaBody.push([
        'Observação / Parecer:',
        { content: [requisicao.observacao, requisicao.motivo_rejeicao].filter(Boolean).join(' | '), colSpan: 3 },
      ]);
    }
  }

  autoTable(doc, {
    startY: currentY,
    body: metaBody,
    margin: { left: 14, right: 14 },
    theme: 'grid',
    styles: {
      fontSize: 8,
      cellPadding: 2.2,
      textColor: [30, 41, 59],
      lineColor: [226, 232, 240],
      lineWidth: 0.15,
    },
    columnStyles: {
      0: { fontStyle: 'bold', fillColor: [248, 250, 252], cellWidth: 42 },
      1: { cellWidth: 54 },
      2: { fontStyle: 'bold', fillColor: [248, 250, 252], cellWidth: 42 },
      3: { cellWidth: 44 },
    },
  });

  currentY = ((doc as any).lastAutoTable?.finalY || currentY + 22) + 5;

  // Montagem das Linhas dos Itens (Item 3: Código / Produto | UND | Qtd Solicitada | Qtd Atendida | Lote(s) | Validade)
  const itemRows: any[] = [];

  for (const it of itens) {
    let lotes: any[] = [];
    if (Array.isArray(it.lotes_atendidos)) {
      lotes = it.lotes_atendidos;
    } else if (typeof it.lotes_atendidos === 'string') {
      try {
        lotes = JSON.parse(it.lotes_atendidos);
      } catch {
        lotes = [];
      }
    }

    const prodDesc = `${it.produto_codigo || ''} - ${it.produto_nome || ''}`.trim();
    const und = it.unidade_medida || 'UN';
    const qtdSolic = String(it.quantidade_solicitada);
    const qtdAtend = String(it.quantidade_atendida ?? 0);
    const parecer = it.motivo_decisao || (it.status_item === 'negado' ? 'Item Negado' : 'Item Aprovado');
    const auditadoPor = it.analisado_por_nome || requisicao.almoxarife_nome || '—';

    let lotesText = '—';
    let validadeText = '—';

    if (lotes.length > 0) {
      if (lotes.length === 1) {
        const l = lotes[0];
        lotesText = l.numero_lote || 'N/A';
        validadeText = formatDataValidade(l.data_validade);
      } else {
        // Múltiplos lotes atendidos para o mesmo produto:
        // Mantém em um único registro / campo, agrupando os lotes e validades sem desmembrar a linha
        lotesText = lotes
          .map((l: any) => `${l.numero_lote || 'N/A'}${l.quantidade !== undefined ? ` (${l.quantidade} ${und})` : ''}`)
          .join('\n');
        validadeText = lotes
          .map((l: any) => formatDataValidade(l.data_validade))
          .join('\n');
      }
    } else if (it.numero_lote) {
      lotesText = it.numero_lote;
      validadeText = formatDataValidade(it.data_validade);
    }

    const row: any[] = [
      prodDesc,
      qtdSolic,
      qtdAtend,
      lotesText,
      validadeText,
    ];

    if (comHistorico) {
      row.push(parecer);
      row.push(auditadoPor);
    }

    itemRows.push(row);
  }

  const tableHead = !comHistorico
    ? [['Código / Produto', 'Qtd Solicitada', 'Qtd Atendida', 'Lote(s)', 'Validade']]
    : [
        [
          'Código / Produto',
          'Qtd Solicitada',
          'Qtd Atendida',
          'Lote(s)',
          'Validade',
          'Parecer / Decisão',
          'Auditado Por',
        ],
      ];

  const columnStylesMap: Record<number, any> = !comHistorico
    ? {
        0: { cellWidth: 84 },
        1: { halign: 'right', cellWidth: 20 },
        2: { halign: 'right', fontStyle: 'bold', cellWidth: 20 },
        3: { halign: 'center', fontStyle: 'bold', cellWidth: 32 },
        4: { halign: 'center', cellWidth: 26 },
      }
    : {
        0: { cellWidth: 62 },
        1: { halign: 'right', cellWidth: 16 },
        2: { halign: 'right', fontStyle: 'bold', cellWidth: 16 },
        3: { halign: 'center', fontStyle: 'bold', cellWidth: 30 },
        4: { halign: 'center', cellWidth: 20 },
        5: { cellWidth: 24 },
        6: { cellWidth: 14 },
      };

  autoTable(doc, {
    startY: currentY,
    head: tableHead,
    body: itemRows.length > 0 ? itemRows : [['Nenhum item adicionado', '0', '0', '—', '—']],
    margin: { left: 14, right: 14 },
    theme: 'grid',
    styles: {
      fontSize: 7.5,
      cellPadding: 2,
      textColor: [30, 41, 59],
      lineColor: [226, 232, 240],
      lineWidth: 0.15,
    },
    headStyles: {
      fillColor: [241, 245, 249],
      textColor: [15, 23, 42],
      fontStyle: 'bold',
      lineColor: [203, 213, 225],
      lineWidth: 0.2,
    },
    alternateRowStyles: {
      fillColor: [248, 250, 252],
    },
    columnStyles: columnStylesMap,
  });

  currentY = ((doc as any).lastAutoTable?.finalY || currentY + 30) + 6;

  // 4.2: Se comHistorico, adiciona a seção de histórico e auditoria de alterações
  if (comHistorico && historico.length > 0) {
    if (currentY > 215) {
      doc.addPage();
      currentY = 18;
    }

    doc.setFont('helvetica', 'bold');
    doc.setFontSize(8.5);
    doc.setTextColor(15, 23, 42);
    doc.text('HISTÓRICO E AUDITORIA DE ALTERAÇÕES', 14, currentY);
    currentY += 2;

    const acaoPdfLabels: Record<string, string> = {
      criacao_requisicao: 'ABERTURA',
      inclusao_item: 'ITEM SOLICITADO',
      aprovacao_item: 'ITEM APROVADO',
      negacao_item: 'ITEM NEGADO',
      edicao_item: 'EDIÇÃO DE ITEM',
      separacao_estoque: 'SEPARAÇÃO',
      entrega_material: 'ENTREGA',
      alteracao_status: 'ALTERAÇÃO STATUS',
      reabertura: 'REABERTURA',
      salvar_rascunho: 'RASCUNHO',
    };
    const histRows = historico.map((ev) => [
      formatDataHoraBrasilia(ev.data_registro),
      `${ev.usuario_nome} (@${ev.usuario_login})`,
      acaoPdfLabels[ev.acao] || ev.acao.replace(/_/g, ' ').toUpperCase(),
      ev.detalhes + (ev.justificativa ? ` | Justificativa: ${ev.justificativa}` : ''),
    ]);

    autoTable(doc, {
      startY: currentY,
      head: [['Data / Hora (Brasília)', 'Usuário / Operador', 'Ação', 'Detalhes da Alteração']],
      body: histRows,
      margin: { left: 14, right: 14, bottom: 25 },
      styles: { fontSize: 7, cellPadding: 1.8, lineColor: [226, 232, 240], lineWidth: 0.15 },
      headStyles: {
        fillColor: [241, 245, 249],
        textColor: [15, 23, 42],
        fontStyle: 'bold',
        lineColor: [203, 213, 225],
        lineWidth: 0.2,
      },
      alternateRowStyles: { fillColor: [248, 250, 252] },
      columnStyles: {
        0: { cellWidth: 32 },
        1: { cellWidth: 36, fontStyle: 'bold' },
        2: { cellWidth: 28 },
      },
    });

    currentY = ((doc as any).lastAutoTable?.finalY || currentY + 25) + 6;
  }

  // Bloco de Assinaturas e Avaliação (ÓTIMO / BOM / RUIM)
  if (currentY > 235) {
    doc.addPage();
    currentY = 24;
  }

  currentY += 8;

  // Linhas de assinatura
  doc.setDrawColor(100, 116, 139);
  doc.setLineWidth(0.3);

  // Assinatura 1: Solicitante / Recebedor
  doc.line(16, currentY + 14, 96, currentY + 14);
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(8);
  doc.setTextColor(30, 41, 59);
  doc.text(requisicao.solicitante_nome || 'Solicitante / Recebedor', 56, currentY + 18, { align: 'center' });
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(7);
  doc.setTextColor(100, 116, 139);
  doc.text('Assinatura do Recebedor do Setor', 56, currentY + 22, { align: 'center' });

  // 3 Perguntas / Avaliação de Atendimento na área de assinatura do recebedor
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(7.5);
  doc.setTextColor(71, 85, 105);
  doc.text('Avaliação do Atendimento:   [   ] ÓTIMO      [   ] BOM      [   ] RUIM', 56, currentY + 27, {
    align: 'center',
  });

  // Assinatura 2: Almoxarife
  doc.line(pageWidth - 96, currentY + 14, pageWidth - 16, currentY + 14);
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(8);
  doc.setTextColor(30, 41, 59);
  doc.text(requisicao.almoxarife_nome || 'Almoxarife Responsável', pageWidth - 56, currentY + 18, {
    align: 'center',
  });
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(7);
  doc.setTextColor(100, 116, 139);
  doc.text('Conferência e Baixa — Almoxarifado', pageWidth - 56, currentY + 22, { align: 'center' });

  // Rodapé único em todas as páginas: "Desenvolvido por Bruno Rocha - DPO"
  drawCleanInstitutionalFooters(doc);

  const filename = `${comHistorico ? 'requisicao_com_historico' : 'requisicao'}_${requisicao.numero_requisicao.toLowerCase()}_${Date.now()}.pdf`;
  return finalizeJsPDF(doc, filename, tituloDoc, mode);
}

// ============================================================================
// 4. TERMO DE CAUTELA E COMPROVANTE DE EMPRÉSTIMO / DEVOLUÇÃO (PDF)
// ============================================================================
export async function generateComprovanteEmprestimoPDF(params: {
  emprestimo: Emprestimo;
  currentUser?: Usuario | null;
  activeUnidade?: EmpresaUnidade | null;
  mode: PdfOutputMode;
}): Promise<PdfGeneratedDocument> {
  const { emprestimo, currentUser, activeUnidade, mode } = params;
  const doc = new jsPDF({
    orientation: 'portrait',
    unit: 'mm',
    format: 'a4',
  });

  const pageWidth = doc.internal.pageSize.getWidth();
  const codigoTermo = emprestimo.codigo_emprestimo || `EMP-${String(emprestimo.id).padStart(4, '0')}`;

  let currentY = await drawInstitutionalHeader(doc, {
    titulo: `Termo de Cautela e Empréstimo Patrimonial — ${codigoTermo}`,
    subtitulo: 'Comprovante de responsabilidade, retirada e devolução de equipamento não consumível',
    protocolo: codigoTermo,
    activeUnidade,
    currentUser,
  });

  autoTable(doc, {
    startY: currentY,
    head: [['Dados do Termo de Cautela e Equipamento Patrimonial', 'Informação Registrada']],
    body: [
      ['Número do Termo de Cautela:', codigoTermo],
      ['Equipamento / Patrimônio:', `${emprestimo.produto_codigo || ''} - ${emprestimo.produto_nome || ''}`],
      ['Quantidade Cautelada:', `${emprestimo.quantidade} ${emprestimo.unidade_medida || 'UN'}`],
      ['Centro de Custo Destino:', `${emprestimo.centro_custo_codigo || ''} ${emprestimo.centro_custo_nome || ''}`.trim()],
      ['Profissional Responsável (Solicitante):', emprestimo.solicitante_nome || '—'],
      ['Almoxarife Responsável pela Liberação:', emprestimo.almoxarife_liberacao_nome || currentUser?.nome || 'Almoxarifado Central'],
      ['Data de Saída / Empréstimo:', formatDataHoraBrasilia(emprestimo.data_emprestimo)],
      ['Prazo Limite para Devolução:', new Date(emprestimo.data_prevista_devolucao).toLocaleDateString('pt-BR')],
      ['Situação Atual do Termo:', emprestimo.status.toUpperCase()],
      ['Estado de Conservação na Saída:', emprestimo.condicao_saida || 'Em perfeito estado de uso e funcionamento'],
      ['Data de Devolução Efetiva:', emprestimo.data_devolucao ? formatDataHoraBrasilia(emprestimo.data_devolucao) : 'Pendente (Equipamento em posse do setor)'],
      ['Estado de Conservação na Devolução:', emprestimo.condicao_devolucao || '—'],
      ['Observações Técnicas:', emprestimo.observacao || '—'],
    ],
    margin: { left: 12, right: 12 },
    theme: 'grid',
    styles: { fontSize: 8.5, cellPadding: 3, textColor: [30, 41, 59] },
    headStyles: { fillColor: [13, 148, 136], textColor: [255, 255, 255], fontStyle: 'bold' },
    columnStyles: {
      0: { fontStyle: 'bold', fillColor: [248, 250, 252], cellWidth: 68 },
    },
  });

  currentY = ((doc as any).lastAutoTable?.finalY || currentY + 80) + 10;

  doc.setFillColor(248, 250, 252);
  doc.setDrawColor(203, 213, 225);
  doc.roundedRect(12, currentY, pageWidth - 24, 18, 1.5, 1.5, 'FD');
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(8);
  doc.setTextColor(71, 85, 105);
  doc.text(
    'TERMO DE RESPONSABILIDADE: O profissional solicitante declara receber o equipamento acima identificado em perfeitas condições de uso, comprometendo-se a zelar pela sua integridade e efetuar a devolução ao Almoxarifado Central até a data prevista.',
    15,
    currentY + 6,
    { maxWidth: pageWidth - 30 }
  );

  currentY += 36;

  doc.setDrawColor(100, 116, 139);
  doc.setLineWidth(0.3);
  doc.line(20, currentY, 90, currentY);
  doc.line(pageWidth - 90, currentY, pageWidth - 20, currentY);

  doc.setFont('helvetica', 'bold');
  doc.setFontSize(8);
  doc.setTextColor(30, 41, 59);
  doc.text(emprestimo.solicitante_nome || 'Responsável pela Retirada', 55, currentY + 4.5, {
    align: 'center',
  });
  doc.text(
    emprestimo.almoxarife_liberacao_nome || currentUser?.nome || 'Almoxarifado Central',
    pageWidth - 55,
    currentY + 4.5,
    { align: 'center' }
  );

  drawInstitutionalFooters(doc, codigoTermo);

  const filename = `termo_cautela_${codigoTermo.toLowerCase()}_${Date.now()}.pdf`;
  return finalizeJsPDF(doc, filename, `Termo de Cautela ${codigoTermo}`, mode);
}

// ============================================================================
// 8. COMPROVANTE DE ENTRADA POR NOTA FISCAL (PDF / IMPRESSÃO DIRETA)
// ============================================================================
export async function generateComprovanteNotaFiscalPDF(params: {
  nota: NotaFiscal;
  itens: NotaFiscalItem[];
  currentUser?: Usuario | null;
  activeUnidade?: EmpresaUnidade | null;
  mode?: PdfOutputMode;
}): Promise<PdfGeneratedDocument> {
  const { nota, itens, currentUser, activeUnidade, mode = 'print' } = params;
  const doc = new jsPDF({
    orientation: 'portrait',
    unit: 'mm',
    format: 'a4',
  });

  const pageWidth = doc.internal.pageSize.getWidth();
  const pageHeight = doc.internal.pageSize.getHeight();
  const protocol = `NF-${nota.numero_documento}`;

  // Formatação de data/hora no padrão Brasília (dd/mm/aaaa HH:mm:ss, sem fuso)
  const formatBrasiliaDateTime = (dateStr?: string | null): string => {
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
  };

  const formatValidade = (dateStr?: string | null): string => {
    if (!dateStr) return '—';
    try {
      const clean = dateStr.slice(0, 10);
      const [y, m, d] = clean.split('-');
      if (y && m && d) return `${d}/${m}/${y}`;
      return clean;
    } catch {
      return String(dateStr);
    }
  };

  // Cabeçalho institucional limpo
  let currentY = 14;
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(11);
  doc.setTextColor(15, 23, 42);
  doc.text('SANTA CASA S.B.C - MULTIHOSPITAL', 14, currentY);

  currentY += 5;
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(8.5);
  doc.setTextColor(71, 85, 105);
  const nomeUnidade = activeUnidade ? `${activeUnidade.codigo} - ${activeUnidade.nome}` : 'Almoxarifado Central';
  doc.text(`Unidade: ${nomeUnidade}`, 14, currentY);

  currentY += 6;
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(11);
  doc.setTextColor(0, 35, 125);
  doc.text(`NOTA FISCAL DE ENTRADA: ${nota.numero_documento}`, 14, currentY);

  // Linha divisória fina
  currentY += 4;
  doc.setDrawColor(203, 213, 225);
  doc.setLineWidth(0.3);
  doc.line(14, currentY, pageWidth - 14, currentY);

  // Bloco de metadados da Nota Fiscal
  currentY += 6;
  doc.setFontSize(8.5);

  // Linha 1: Fornecedor e Centro de Custo
  doc.setFont('helvetica', 'bold');
  doc.setTextColor(51, 65, 85);
  doc.text('Fornecedor:', 14, currentY);
  doc.setFont('helvetica', 'normal');
  doc.setTextColor(15, 23, 42);
  const fornLabel = nota.fornecedor_nome || '—';
  doc.text(fornLabel, 34, currentY);

  doc.setFont('helvetica', 'bold');
  doc.setTextColor(51, 65, 85);
  doc.text('Centro de Custo:', pageWidth / 2 + 5, currentY);
  doc.setFont('helvetica', 'normal');
  doc.setTextColor(15, 23, 42);
  doc.text(nota.centro_custo_nome || 'Almoxarifado Geral', pageWidth / 2 + 32, currentY);

  // Linha 2: Responsável e Data/Hora de Lançamento
  currentY += 5;
  doc.setFont('helvetica', 'bold');
  doc.setTextColor(51, 65, 85);
  doc.text('Responsável:', 14, currentY);
  doc.setFont('helvetica', 'normal');
  doc.setTextColor(15, 23, 42);
  doc.text(nota.responsavel_nome || currentUser?.nome || 'Almoxarife', 34, currentY);

  doc.setFont('helvetica', 'bold');
  doc.setTextColor(51, 65, 85);
  doc.text('Lançamento:', pageWidth / 2 + 5, currentY);
  doc.setFont('helvetica', 'normal');
  doc.setTextColor(15, 23, 42);
  doc.text(formatBrasiliaDateTime(nota.data_emissao), pageWidth / 2 + 27, currentY);

  // Linha 3: Situação e Fechamento
  currentY += 5;
  doc.setFont('helvetica', 'bold');
  doc.setTextColor(51, 65, 85);
  doc.text('Situação:', 14, currentY);
  doc.setFont('helvetica', 'bold');
  if (nota.situacao === 'FECHADA') {
    doc.setTextColor(22, 101, 52); // verde
    doc.text('FECHADA', 34, currentY);
  } else {
    doc.setTextColor(180, 83, 9); // âmbar
    doc.text('ABERTA', 34, currentY);
  }

  if (nota.situacao === 'FECHADA' && nota.fechada_em) {
    doc.setFont('helvetica', 'normal');
    doc.setTextColor(71, 85, 105);
    doc.setFontSize(8);
    const fechamentoTexto = `Nota fechada em ${formatBrasiliaDateTime(nota.fechada_em)} por ${nota.fechada_por_nome || 'Almoxarife'}`;
    doc.text(fechamentoTexto, 52, currentY);
  }

  // Observações se houver
  if (nota.observacao) {
    currentY += 5;
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(8);
    doc.setTextColor(51, 65, 85);
    doc.text('Obs:', 14, currentY);
    doc.setFont('helvetica', 'normal');
    doc.setTextColor(71, 85, 105);
    doc.text(nota.observacao, 24, currentY, { maxWidth: pageWidth - 38 });
    currentY += 2;
  }

  currentY += 6;

  // Tabela de itens da Nota Fiscal
  const tableData = (itens || []).map((it) => {
    const unitCost = Number(it.valor_unitario || 0);
    const totalItem = unitCost * Number(it.quantidade);
    return [
      it.produto_codigo || '—',
      it.produto_nome || '—',
      it.numero_lote || '—',
      formatValidade(it.data_validade),
      it.unidade_medida || 'UN',
      String(it.quantidade),
      it.marca || it.nomenclatura_fornecedor || '—',
      unitCost > 0 ? unitCost.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : '—',
      totalItem > 0 ? totalItem.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : '—',
    ];
  });

  const totalGeral = (itens || []).reduce(
    (acc, it) => acc + Number(it.quantidade) * Number(it.valor_unitario || 0),
    0
  );

  autoTable(doc, {
    startY: currentY,
    head: [[
      'Código',
      'Produto',
      'Lote',
      'Validade',
      'UN',
      'Qtd',
      'Marca / NF',
      'Custo Unit. (R$)',
      'Total (R$)',
    ]],
    body: tableData,
    foot: totalGeral > 0 ? [[
      '',
      'TOTAL DA NOTA FISCAL',
      '',
      '',
      '',
      String((itens || []).reduce((a, b) => a + Number(b.quantidade), 0)),
      '',
      '',
      `R$ ${totalGeral.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`,
    ]] : undefined,
    theme: 'plain',
    margin: { left: 14, right: 14, bottom: 25 },
    styles: {
      fontSize: 7.5,
      textColor: [30, 41, 59],
      cellPadding: 2,
      lineColor: [226, 232, 240],
      lineWidth: 0.2,
      font: 'helvetica',
    },
    headStyles: {
      fontStyle: 'bold',
      textColor: [15, 23, 42],
      fillColor: [248, 250, 252],
      lineWidth: 0.3,
      lineColor: [203, 213, 225],
    },
    footStyles: {
      fontStyle: 'bold',
      textColor: [15, 23, 42],
      fillColor: [241, 245, 249],
      lineWidth: 0.3,
      lineColor: [203, 213, 225],
    },
    columnStyles: {
      0: { cellWidth: 20, fontStyle: 'bold' },
      1: { cellWidth: 'auto' },
      2: { cellWidth: 22, halign: 'center' },
      3: { cellWidth: 20, halign: 'center' },
      4: { cellWidth: 10, halign: 'center' },
      5: { cellWidth: 14, halign: 'right', fontStyle: 'bold' },
      6: { cellWidth: 28 },
      7: { cellWidth: 22, halign: 'right' },
      8: { cellWidth: 22, halign: 'right', fontStyle: 'bold' },
    },
    didDrawPage: (_data) => {
      // Repete cabeçalho limpo em páginas subsequentes se quebrar
    },
  });

  currentY = (doc as any).lastAutoTable?.finalY || currentY + 40;

  // Área de Assinaturas (Conferente e Almoxarife)
  if (currentY + 35 > pageHeight - 20) {
    doc.addPage();
    currentY = 25;
  } else {
    currentY += 15;
  }

  doc.setDrawColor(148, 163, 184);
  doc.setLineWidth(0.3);
  doc.line(20, currentY, 85, currentY);
  doc.line(pageWidth - 85, currentY, pageWidth - 20, currentY);

  currentY += 4.5;
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(8);
  doc.setTextColor(30, 41, 59);
  doc.text(nota.responsavel_nome || 'Conferente / Recebedor', 52.5, currentY, { align: 'center' });
  doc.text(currentUser?.nome || 'Almoxarife Responsável', pageWidth - 52.5, currentY, { align: 'center' });

  // Rodapé único em todas as páginas
  const totalPages = doc.getNumberOfPages();
  for (let i = 1; i <= totalPages; i++) {
    doc.setPage(i);
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(7.5);
    doc.setTextColor(148, 163, 184);
    doc.text('Desenvolvido por Bruno Rocha - DPO', 14, pageHeight - 10);
    doc.text(`Página ${i} de ${totalPages}`, pageWidth - 14, pageHeight - 10, { align: 'right' });
  }

  const filename = `comprovante_nf_${nota.numero_documento.toLowerCase()}_${Date.now()}.pdf`;
  return finalizeJsPDF(doc, filename, `Nota Fiscal ${nota.numero_documento}`, mode);
}

export async function generateComprovanteDevolucaoSetorPDF(
  devolucao: {
    documento_referencia: string;
    data_movimentacao?: string;
    setor_nome: string;
    requisicao_origem?: string | null;
    responsavel_setor?: string | null;
    responsavel_almoxarifado?: string | null;
    observacao?: string | null;
    itens: Array<{
      produto_codigo: string;
      produto_nome: string;
      unidade_medida: string;
      numero_lote?: string | null;
      data_validade?: string | null;
      quantidade: number;
    }>;
  },
  currentUser: Usuario | null,
  activeUnidade: EmpresaUnidade | null,
  mode: PdfOutputMode = 'print'
): Promise<PdfGeneratedDocument> {
  const doc = new jsPDF({
    orientation: 'portrait',
    unit: 'mm',
    format: 'a4',
  });

  const pageWidth = doc.internal.pageSize.getWidth();
  const pageHeight = doc.internal.pageSize.getHeight();
  let currentY = 14;

  const logoBase64 = await loadLogoBase64();
  if (logoBase64) {
    try {
      doc.addImage(logoBase64, 'PNG', 14, currentY - 2, 22, 22);
    } catch {}
  }

  const headerLeftX = logoBase64 ? 40 : 14;
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(13);
  doc.setTextColor(15, 23, 42);
  doc.text('SANTA CASA S.B.C - MULTIHOSPITAL', headerLeftX, currentY + 3);

  doc.setFont('helvetica', 'normal');
  doc.setFontSize(8.5);
  doc.setTextColor(71, 85, 105);
  doc.text(
    `${activeUnidade?.nome || 'Unidade Principal'} | Sistema Integrado de Almoxarifado`,
    headerLeftX,
    currentY + 8
  );

  doc.setFont('helvetica', 'bold');
  doc.setFontSize(11);
  doc.setTextColor(0, 35, 125);
  doc.text('COMPROVANTE DE DEVOLUÇÃO DE SETOR', headerLeftX, currentY + 14);

  doc.setDrawColor(203, 213, 225);
  doc.setFillColor(248, 250, 252);
  doc.roundedRect(pageWidth - 65, currentY - 2, 51, 18, 1.5, 1.5, 'FD');

  doc.setFont('helvetica', 'bold');
  doc.setFontSize(7);
  doc.setTextColor(100, 116, 139);
  doc.text('Nº COMPROVANTE', pageWidth - 60, currentY + 3);

  doc.setFont('helvetica', 'bold');
  doc.setFontSize(9.5);
  doc.setTextColor(15, 23, 42);
  doc.text(devolucao.documento_referencia, pageWidth - 60, currentY + 9);

  doc.setFont('helvetica', 'normal');
  doc.setFontSize(7);
  doc.setTextColor(71, 85, 105);
  doc.text(formatDateTimeBrasilia(devolucao.data_movimentacao || new Date().toISOString()), pageWidth - 60, currentY + 13.5);

  currentY += 24;

  doc.setDrawColor(226, 232, 240);
  doc.setLineWidth(0.4);
  doc.line(14, currentY, pageWidth - 14, currentY);

  currentY += 6;

  doc.setFontSize(8.5);
  doc.setFont('helvetica', 'bold');
  doc.setTextColor(51, 65, 85);
  doc.text('Setor Devolvente:', 14, currentY);
  doc.setFont('helvetica', 'normal');
  doc.setTextColor(15, 23, 42);
  doc.text(devolucao.setor_nome, 45, currentY);

  if (devolucao.requisicao_origem) {
    doc.setFont('helvetica', 'bold');
    doc.setTextColor(51, 65, 85);
    doc.text('Req. de Origem:', pageWidth / 2 + 5, currentY);
    doc.setFont('helvetica', 'normal');
    doc.setTextColor(15, 23, 42);
    doc.text(devolucao.requisicao_origem, pageWidth / 2 + 33, currentY);
  }

  currentY += 5;
  doc.setFont('helvetica', 'bold');
  doc.setTextColor(51, 65, 85);
  doc.text('Almoxarife Recebedor:', 14, currentY);
  doc.setFont('helvetica', 'normal');
  doc.setTextColor(15, 23, 42);
  doc.text(devolucao.responsavel_almoxarifado || currentUser?.nome || 'Almoxarife', 52, currentY);

  if (devolucao.observacao) {
    currentY += 5;
    doc.setFont('helvetica', 'bold');
    doc.setTextColor(51, 65, 85);
    doc.text('Observação:', 14, currentY);
    doc.setFont('helvetica', 'normal');
    doc.setTextColor(71, 85, 105);
    doc.text(devolucao.observacao, 35, currentY, { maxWidth: pageWidth - 49 });
  }

  currentY += 7;

  const tableData = devolucao.itens.map((it) => [
    it.produto_codigo || '—',
    it.produto_nome || '—',
    it.numero_lote || '—',
    formatDateBrasilia(it.data_validade),
    it.unidade_medida || 'UN',
    String(it.quantidade),
  ]);

  const totalQtd = devolucao.itens.reduce((acc, it) => acc + Number(it.quantidade || 0), 0);

  autoTable(doc, {
    startY: currentY,
    head: [[
      'Código',
      'Descrição do Produto / Insumo',
      'Lote Retornado',
      'Validade',
      'UN',
      'Qtd Devolvida',
    ]],
    body: tableData,
    foot: [[
      '',
      'TOTAL DE ITENS DEVOLVIDOS AO ESTOQUE',
      '',
      '',
      '',
      String(totalQtd),
    ]],
    theme: 'plain',
    margin: { left: 14, right: 14, bottom: 25 },
    styles: {
      fontSize: 8,
      textColor: [30, 41, 59],
      cellPadding: 2.5,
      lineColor: [226, 232, 240],
      lineWidth: 0.2,
      font: 'helvetica',
    },
    headStyles: {
      fontStyle: 'bold',
      textColor: [15, 23, 42],
      fillColor: [248, 250, 252],
      lineWidth: 0.3,
      lineColor: [203, 213, 225],
    },
    footStyles: {
      fontStyle: 'bold',
      textColor: [15, 23, 42],
      fillColor: [241, 245, 249],
      lineWidth: 0.3,
      lineColor: [203, 213, 225],
    },
    columnStyles: {
      0: { cellWidth: 24, fontStyle: 'bold' },
      1: { cellWidth: 'auto' },
      2: { cellWidth: 28, halign: 'center' },
      3: { cellWidth: 25, halign: 'center' },
      4: { cellWidth: 14, halign: 'center' },
      5: { cellWidth: 24, halign: 'right', fontStyle: 'bold' },
    },
  });

  currentY = (doc as any).lastAutoTable?.finalY || currentY + 30;

  if (currentY + 35 > pageHeight - 20) {
    doc.addPage();
    currentY = 30;
  } else {
    currentY += 20;
  }

  doc.setDrawColor(148, 163, 184);
  doc.setLineWidth(0.3);
  doc.line(20, currentY, 85, currentY);
  doc.line(pageWidth - 85, currentY, pageWidth - 20, currentY);

  currentY += 4.5;
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(8);
  doc.setTextColor(30, 41, 59);
  doc.text(devolucao.responsavel_setor || 'Entregador (Setor / Centro de Custo)', 52.5, currentY, { align: 'center' });
  doc.text(devolucao.responsavel_almoxarifado || currentUser?.nome || 'Recebedor (Almoxarifado)', pageWidth - 52.5, currentY, { align: 'center' });

  const totalPages = doc.getNumberOfPages();
  for (let i = 1; i <= totalPages; i++) {
    doc.setPage(i);
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(7.5);
    doc.setTextColor(148, 163, 184);
    doc.text('Desenvolvido por Bruno Rocha - DPO', 14, pageHeight - 10);
    doc.text(`Página ${i} de ${totalPages}`, pageWidth - 14, pageHeight - 10, { align: 'right' });
  }

  const filename = `comprovante_devolucao_setor_${devolucao.documento_referencia.toLowerCase()}_${Date.now()}.pdf`;
  return finalizeJsPDF(doc, filename, `Comprovante de Devolução ${devolucao.documento_referencia}`, mode);
}

export async function generateComprovanteConsumoPDF(
  consumo: {
    numero_consumo: string;
    data_consumo: string;
    centro_custo_nome?: string;
    centro_custo_codigo?: string;
    responsavel_recebimento: string;
    usuario_nome?: string;
    observacao?: string | null;
    itens?: Array<{
      produto_id?: number;
      produto_codigo?: string;
      produto_nome?: string;
      unidade_medida?: string;
      numero_lote?: string;
      data_validade?: string | null;
      quantidade: number;
    }>;
  },
  areaInfo?: { sigla: string; nome: string },
  mode: PdfOutputMode = 'print'
): Promise<PdfGeneratedDocument> {
  const doc = new jsPDF({
    orientation: 'portrait',
    unit: 'mm',
    format: 'a4',
  });

  const pageWidth = doc.internal.pageSize.getWidth();
  const sigla = areaInfo?.sigla || 'ALM';
  const areaNome = areaInfo?.nome || 'Almoxarifado';

  const logoBase64 = await loadLogoBase64();

  // Cabeçalho Institucional Limpo (mesmo padrão da Requisição)
  const headerStartY = 12;
  let textStartX = 14;

  if (logoBase64) {
    try {
      doc.addImage(logoBase64, 'PNG', 14, headerStartY, 14, 14);
      textStartX = 32;
    } catch {
      textStartX = 14;
    }
  }

  doc.setTextColor(15, 23, 42);
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(10.5);
  doc.text('SANTA CASA S.B.C - MULTIHOSPITAL', textStartX, headerStartY + 4);

  doc.setFont('helvetica', 'normal');
  doc.setFontSize(8);
  doc.setTextColor(71, 85, 105);
  doc.text(`Área Operacional: ${sigla} - ${areaNome}`, textStartX, headerStartY + 8.5);

  doc.setFont('helvetica', 'bold');
  doc.setFontSize(10);
  doc.setTextColor(0, 35, 125);
  const tituloDoc = `Comprovante de Consumo Direto ${consumo.numero_consumo}`;
  doc.text(tituloDoc, textStartX, headerStartY + 13.5);

  // Linha divisória sutil
  let currentY = headerStartY + 17;
  doc.setDrawColor(203, 213, 225);
  doc.setLineWidth(0.3);
  doc.line(14, currentY, pageWidth - 14, currentY);
  currentY += 4;

  const centroCustoStr = `${consumo.centro_custo_codigo ? consumo.centro_custo_codigo + ' - ' : ''}${consumo.centro_custo_nome || '—'}`;
  const dataConsumoStr = formatDataHoraBrasilia(consumo.data_consumo);

  const metaBody: any[][] = [
    [
      'Nº do Consumo:',
      consumo.numero_consumo,
      'Setor Atendido:',
      centroCustoStr,
    ],
    [
      'Recebido por:',
      consumo.responsavel_recebimento || '—',
      'Dispensado por:',
      consumo.usuario_nome || 'Almoxarife Responsável',
    ],
    [
      'Data/Hora da Baixa:',
      dataConsumoStr,
      'Área Operacional:',
      `${sigla} (${areaNome})`,
    ],
  ];

  if (consumo.observacao && consumo.observacao.trim()) {
    metaBody.push([
      'Observação:',
      { content: consumo.observacao.trim(), colSpan: 3 },
    ]);
  }

  autoTable(doc, {
    startY: currentY,
    body: metaBody,
    margin: { left: 14, right: 14 },
    theme: 'grid',
    styles: {
      fontSize: 8,
      cellPadding: 2.2,
      textColor: [30, 41, 59],
      lineColor: [226, 232, 240],
      lineWidth: 0.15,
    },
    columnStyles: {
      0: { fontStyle: 'bold', fillColor: [248, 250, 252], cellWidth: 42 },
      1: { cellWidth: 54 },
      2: { fontStyle: 'bold', fillColor: [248, 250, 252], cellWidth: 42 },
      3: { cellWidth: 44 },
    },
  });

  currentY = ((doc as any).lastAutoTable?.finalY || currentY + 22) + 5;

  const itemRows = (consumo.itens || []).map((it) => {
    const prodDesc = `${it.produto_codigo || it.produto_id || ''} - ${it.produto_nome || ''}`.replace(/^ - /, '').trim();
    const und = it.unidade_medida || 'UN';
    const loteText = it.numero_lote && it.numero_lote.trim() !== '' ? it.numero_lote : 'SEM LOTE';
    const validadeText = it.data_validade ? formatDataValidade(it.data_validade) : 'S/V';
    const qtdText = `${it.quantidade} ${und}`;
    return [prodDesc, qtdText, loteText, validadeText];
  });

  autoTable(doc, {
    startY: currentY,
    head: [['Código / Produto', 'Qtd Entregue', 'Lote', 'Validade']],
    body: itemRows.length > 0 ? itemRows : [['Nenhum item registrado', '0', '—', '—']],
    margin: { left: 14, right: 14 },
    theme: 'grid',
    styles: {
      fontSize: 7.5,
      cellPadding: 2,
      textColor: [30, 41, 59],
      lineColor: [226, 232, 240],
      lineWidth: 0.15,
    },
    headStyles: {
      fillColor: [241, 245, 249],
      textColor: [15, 23, 42],
      fontStyle: 'bold',
      lineColor: [203, 213, 225],
      lineWidth: 0.2,
    },
    alternateRowStyles: {
      fillColor: [248, 250, 252],
    },
    columnStyles: {
      0: { cellWidth: 96 },
      1: { halign: 'right', fontStyle: 'bold', cellWidth: 28 },
      2: { halign: 'center', fontStyle: 'bold', cellWidth: 32 },
      3: { halign: 'center', cellWidth: 26 },
    },
  });

  currentY = ((doc as any).lastAutoTable?.finalY || currentY + 30) + 6;

  if (currentY > 235) {
    doc.addPage();
    currentY = 24;
  }

  currentY += 8;

  // Linhas de assinatura (mesmo padrão da Requisição)
  doc.setDrawColor(100, 116, 139);
  doc.setLineWidth(0.3);

  // Assinatura 1: Recebedor do Setor
  doc.line(16, currentY + 14, 96, currentY + 14);
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(8);
  doc.setTextColor(30, 41, 59);
  doc.text(consumo.responsavel_recebimento || 'Recebedor do Setor', 56, currentY + 18, { align: 'center' });
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(7);
  doc.setTextColor(100, 116, 139);
  doc.text('Assinatura do Recebedor (Setor Atendido)', 56, currentY + 22, { align: 'center' });

  // Assinatura 2: Almoxarife / Dispensador
  doc.line(pageWidth - 96, currentY + 14, pageWidth - 16, currentY + 14);
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(8);
  doc.setTextColor(30, 41, 59);
  doc.text(consumo.usuario_nome || 'Almoxarife Responsável', pageWidth - 56, currentY + 18, {
    align: 'center',
  });
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(7);
  doc.setTextColor(100, 116, 139);
  doc.text(`Conferência e Baixa — ${areaNome}`, pageWidth - 56, currentY + 22, { align: 'center' });

  drawCleanInstitutionalFooters(doc);

  const filename = `comprovante_consumo_${consumo.numero_consumo.toLowerCase()}_${Date.now()}.pdf`;
  return finalizeJsPDF(doc, filename, tituloDoc, mode);
}

// ============================================================================
// COMPROVANTE / FICHA INSTITUCIONAL DE EMPRÉSTIMO OU DEVOLUÇÃO ENTRE ENTIDADES
// ============================================================================
export async function generateComprovanteEmprestimoInstitucionalPDF(params: {
  loan: EmprestimoInstitucional;
  modoFicha?: 'emprestimo' | 'devolucao';
  currentUser?: Usuario | null;
  activeUnidade?: EmpresaUnidade | null;
  mode: PdfOutputMode;
}): Promise<PdfGeneratedDocument> {
  const { loan, modoFicha = 'emprestimo', currentUser, activeUnidade, mode } = params;
  const doc = new jsPDF({
    orientation: 'portrait',
    unit: 'mm',
    format: 'a4',
  });

  const pageWidth = doc.internal.pageSize.getWidth();
  const docNumber = modoFicha === 'devolucao' ? `DEV-${loan.numero_documento}` : loan.numero_documento;
  const titulo = modoFicha === 'devolucao'
    ? (loan.tipo === 'recebido' ? 'FICHA DE DEVOLUÇÃO DE EMPRÉSTIMO A TERCEIROS' : 'FICHA DE RECEBIMENTO DE DEVOLUÇÃO DE EMPRÉSTIMO')
    : (loan.tipo === 'recebido' ? 'FICHA DE ENTRADA POR EMPRÉSTIMO RECEBIDO' : 'FICHA DE EMPRÉSTIMO CONCEDIDO A TERCEIROS');

  let currentY = await drawInstitutionalHeader(doc, {
    titulo,
    subtitulo: 'Controle interinstitucional de empréstimos, insumos hospitalares e rastreabilidade de lotes',
    protocolo: docNumber,
    activeUnidade,
    currentUser,
  });

  const nomeNossaUnidade = activeUnidade ? `${activeUnidade.codigo} - ${activeUnidade.nome}` : 'Unidade Principal / Hospital Central';
  const entidadeOrigem = modoFicha === 'emprestimo'
    ? (loan.tipo === 'recebido' ? `${loan.entidade_nome} (${loan.entidade_codigo})` : nomeNossaUnidade)
    : (loan.tipo === 'recebido' ? nomeNossaUnidade : `${loan.entidade_nome} (${loan.entidade_codigo})`);
  const entidadeDestino = modoFicha === 'emprestimo'
    ? (loan.tipo === 'recebido' ? nomeNossaUnidade : `${loan.entidade_nome} (${loan.entidade_codigo})`)
    : (loan.tipo === 'recebido' ? `${loan.entidade_nome} (${loan.entidade_codigo})` : nomeNossaUnidade);

  autoTable(doc, {
    startY: currentY,
    head: [['Dados do Documento Interinstitucional', 'Detalhamento da Operação']],
    body: [
      ['Número do Documento:', docNumber],
      ['Natureza / Cenário:', loan.tipo === 'recebido' ? 'Recebido (Pegamos Emprestado)' : 'Concedido (Emprestamos a Terceiros)'],
      ['Entidade de Origem (Cedente):', entidadeOrigem],
      ['Entidade de Destino (Favorecida):', entidadeDestino],
      ['Data / Hora da Operação:', formatDateTimeBrasilia(modoFicha === 'devolucao' && loan.data_quitacao ? loan.data_quitacao : loan.data_operacao)],
      ['Status Atual do Termo:', loan.status.toUpperCase()],
      ['Responsável Parceiro:', loan.responsavel_entidade_nome || '—'],
    ],
    margin: { left: 12, right: 12 },
    theme: 'grid',
    styles: { fontSize: 8, cellPadding: 2.5, textColor: [30, 41, 59] },
    headStyles: { fillColor: [0, 35, 125], textColor: [255, 255, 255], fontStyle: 'bold' },
    columnStyles: { 0: { fontStyle: 'bold', fillColor: [248, 250, 252], cellWidth: 70 } },
  });

  currentY = ((doc as any).lastAutoTable?.finalY || currentY + 50) + 6;

  const bodyItens = (loan.itens || []).map((item) => {
    const qtd = modoFicha === 'devolucao' && Number(item.quantidade_devolvida) > 0 ? item.quantidade_devolvida : item.quantidade;
    const custo = Number(item.valor_unitario ?? item.custo_unitario ?? 0);
    const subtotal = custo * Number(qtd);
    return [
      item.produto_codigo || '',
      item.produto_nome || '',
      `${item.numero_lote || 'S/L'}${item.data_validade ? ` (Val: ${item.data_validade.split('-').reverse().join('/')})` : ''}`,
      `${qtd} ${item.unidade_medida || 'UN'}`,
      `R$ ${custo.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`,
      `R$ ${subtotal.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`,
    ];
  });

  autoTable(doc, {
    startY: currentY,
    head: [['Código', 'Descrição do Produto / Insumo', 'Lote & Validade', 'Quantidade', 'Custo Unit.', 'Subtotal']],
    body: bodyItens.length > 0 ? bodyItens : [['—', 'Nenhum item registrado', '—', '0', 'R$ 0,00', 'R$ 0,00']],
    margin: { left: 12, right: 12 },
    theme: 'grid',
    styles: { fontSize: 8, cellPadding: 2.5, textColor: [30, 41, 59] },
    headStyles: { fillColor: [13, 148, 136], textColor: [255, 255, 255], fontStyle: 'bold' },
    columnStyles: {
      3: { halign: 'right' },
      4: { halign: 'right' },
      5: { halign: 'right' },
    },
  });

  currentY = ((doc as any).lastAutoTable?.finalY || currentY + 40) + 6;

  if (loan.observacao) {
    doc.setFillColor(248, 250, 252);
    doc.setDrawColor(203, 213, 225);
    doc.roundedRect(12, currentY, pageWidth - 24, 16, 1, 1, 'FD');
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(7.5);
    doc.setTextColor(100, 116, 139);
    doc.text('OBSERVAÇÕES / AUTORIZAÇÃO DIRETORIA:', 15, currentY + 4.5);
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(8);
    doc.setTextColor(30, 41, 59);
    doc.text(loan.observacao, 15, currentY + 11, { maxWidth: pageWidth - 30 });
    currentY += 22;
  }

  currentY = Math.max(currentY + 10, doc.internal.pageSize.getHeight() - 45);

  doc.setDrawColor(100, 116, 139);
  doc.setLineWidth(0.3);
  doc.line(20, currentY, 90, currentY);
  doc.line(pageWidth - 90, currentY, pageWidth - 20, currentY);

  doc.setFont('helvetica', 'bold');
  doc.setFontSize(8);
  doc.setTextColor(30, 41, 59);
  doc.text('Responsável pelo Almoxarifado', 55, currentY + 4.5, { align: 'center' });
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(7.5);
  doc.text(loan.responsavel_almoxarifado_nome || currentUser?.nome || 'Almoxarifado Central', 55, currentY + 9, { align: 'center' });

  doc.setFont('helvetica', 'bold');
  doc.setFontSize(8);
  doc.text('Responsável Entidade Parceira', pageWidth - 55, currentY + 4.5, { align: 'center' });
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(7.5);
  doc.text(loan.responsavel_entidade_nome || loan.entidade_nome || 'Representante Legal', pageWidth - 55, currentY + 9, { align: 'center' });

  drawInstitutionalFooters(doc, docNumber);

  const filename = `ficha_emprestimo_${docNumber.toLowerCase()}_${Date.now()}.pdf`;
  return finalizeJsPDF(doc, filename, titulo, mode);
}

// ============================================================================
// RELATÓRIO DE ESTIMATIVA E SUGESTÃO DE REPOSIÇÃO (LISTA DE COMPRAS)
// ============================================================================
export async function generateRelatorioListaReposicaoPDF(params: {
  itens: Array<{
    produto_id: number;
    produto_codigo: string;
    produto_nome: string;
    unidade_medida: string;
    grupo_nome?: string;
    saldo_atual: number;
    saidas_manuais?: number;
    saidas_requisicoes?: number;
    saidas_periodo: number;
    quantidade_sugerida: number;
    quantidade_repor: number;
  }>;
  periodo: { data_inicio: string; data_fim: string };
  areaSigla: string;
  documentoNumero?: string;
  status?: 'RASCUNHO' | 'FECHADA' | string;
  observacao?: string;
  currentUser?: Usuario | null;
  activeUnidade?: EmpresaUnidade | null;
  mode: PdfOutputMode;
}): Promise<PdfGeneratedDocument> {
  const {
    itens,
    periodo,
    areaSigla,
    documentoNumero,
    status,
    observacao,
    currentUser,
    activeUnidade,
    mode,
  } = params;
  const doc = new jsPDF({
    orientation: 'portrait',
    unit: 'mm',
    format: 'a4',
  });

  const pageWidth = doc.internal.pageSize.getWidth();
  const pageHeight = doc.internal.pageSize.getHeight();
  const titulo = 'Relatório de Estimativa e Sugestão de Reposição (Lista de Compras)';
  const protocolo = documentoNumero ? documentoNumero : `PREVIA-${areaSigla}-${Date.now().toString().slice(-6)}`;
  const roundVal = (n: number) => Math.round((Number(n || 0) + Number.EPSILON) * 10000) / 10000;

  let currentY = await drawInstitutionalHeader(doc, {
    titulo,
    subtitulo: `Período Analisado: ${periodo.data_inicio.split('-').reverse().join('/')} a ${periodo.data_fim.split('-').reverse().join('/')} • Área: ${areaSigla}`,
    protocolo,
    activeUnidade,
    currentUser,
  });

  const totalSaldo = roundVal(itens.reduce((acc, i) => acc + Number(i.saldo_atual || 0), 0));
  const totalSaidas = roundVal(itens.reduce((acc, i) => acc + Number(i.saidas_periodo || 0), 0));
  const totalSugerida = roundVal(itens.reduce((acc, i) => acc + Number(i.quantidade_sugerida || 0), 0));
  const totalRepor = roundVal(itens.reduce((acc, i) => acc + Number(i.quantidade_repor || 0), 0));

  doc.setFillColor(248, 250, 252);
  doc.setDrawColor(203, 213, 225);
  doc.roundedRect(12, currentY, pageWidth - 24, 12, 1.5, 1.5, 'FD');
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(7.5);
  doc.setTextColor(71, 85, 105);
  doc.text(`DOCUMENTO: ${documentoNumero || 'Prévia (Não Salvo)'}`, 15, currentY + 4.8);
  doc.text(`SITUAÇÃO: ${status === 'FECHADA' ? 'FECHADA (DEFINITIVA)' : 'RASCUNHO'}`, 92, currentY + 4.8);
  doc.setTextColor(0, 35, 125);
  doc.text(`ITENS: ${itens.length}   |   TOTAL A REPOR: ${totalRepor}`, pageWidth - 15, currentY + 4.8, { align: 'right' });
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(7);
  doc.setTextColor(100, 116, 139);
  doc.text(
    'Consolidação automática de saídas manuais (consumo direto, avarias, descartes) e atendimentos de requisições no período.',
    15,
    currentY + 9.5
  );

  currentY += 16;

  const bodyRows = itens.map((i) => {
    const hasBreakdown = typeof i.saidas_manuais === 'number' || typeof i.saidas_requisicoes === 'number';
    const saidasLabel = hasBreakdown
      ? `${roundVal(i.saidas_periodo)}\n(Man: ${roundVal(i.saidas_manuais || 0)} | Req: ${roundVal(i.saidas_requisicoes || 0)})`
      : String(roundVal(i.saidas_periodo));
    const descLabel = i.grupo_nome ? `${i.produto_nome || ''}\nGrupo: ${i.grupo_nome}` : (i.produto_nome || '');
    return [
      i.produto_codigo || '',
      descLabel,
      i.unidade_medida || 'UN',
      String(roundVal(i.saldo_atual)),
      saidasLabel,
      String(roundVal(i.quantidade_sugerida)),
      String(roundVal(i.quantidade_repor)),
    ];
  });

  autoTable(doc, {
    startY: currentY,
    head: [['Código', 'Descrição do Produto', 'UND', 'Saldo Atual', 'Saídas (Manual + Req)', 'Qtd Sugerida', 'Qtd a Repor']],
    body: bodyRows.length > 0 ? bodyRows : [['—', 'Nenhum item na lista de reposição', '—', '0', '0', '0', '0']],
    foot: itens.length > 0 ? [['', 'TOTAL GERAL CONSOLIDADO', `${itens.length} it.`, String(totalSaldo), String(totalSaidas), String(totalSugerida), String(totalRepor)]] : undefined,
    margin: { left: 12, right: 12 },
    theme: 'grid',
    styles: { fontSize: 7.5, cellPadding: 2, textColor: [30, 41, 59], valign: 'middle' },
    headStyles: { fillColor: [0, 35, 125], textColor: [255, 255, 255], fontStyle: 'bold', fontSize: 7.5 },
    footStyles: { fillColor: [241, 245, 249], textColor: [0, 35, 125], fontStyle: 'bold', fontSize: 8 },
    columnStyles: {
      0: { cellWidth: 20, fontStyle: 'bold' },
      1: { cellWidth: 'auto' },
      2: { cellWidth: 13, halign: 'center' },
      3: { cellWidth: 20, halign: 'right' },
      4: { cellWidth: 32, halign: 'right' },
      5: { cellWidth: 22, halign: 'right' },
      6: { cellWidth: 22, halign: 'right', fontStyle: 'bold', textColor: [0, 35, 125] },
    },
  });

  currentY = ((doc as any).lastAutoTable?.finalY || currentY + 40) + 6;

  if (observacao && observacao.trim()) {
    const obsLines = doc.splitTextToSize(observacao.trim(), pageWidth - 30);
    const obsBoxHeight = Math.max(13, 8 + obsLines.length * 3.8);
    if (currentY + obsBoxHeight > pageHeight - 30) {
      doc.addPage();
      currentY = 20;
    }
    doc.setFillColor(248, 250, 252);
    doc.setDrawColor(203, 213, 225);
    doc.roundedRect(12, currentY, pageWidth - 24, obsBoxHeight, 1, 1, 'FD');
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(7);
    doc.setTextColor(100, 116, 139);
    doc.text('OBSERVAÇÕES GERENCIAIS DO RELATÓRIO:', 15, currentY + 4.5);
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(7.5);
    doc.setTextColor(30, 41, 59);
    doc.text(obsLines, 15, currentY + 9);
    currentY += obsBoxHeight + 5;
  }

  if (currentY + 18 > pageHeight - 22) {
    doc.addPage();
    currentY = 20;
  }

  doc.setFillColor(255, 251, 235);
  doc.setDrawColor(252, 211, 77);
  doc.roundedRect(12, currentY, pageWidth - 24, 16, 1, 1, 'FD');
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(7);
  doc.setTextColor(146, 64, 14);
  doc.text('AVISO DE DIRETRIZ DO SISTEMA:', 15, currentY + 4.5);
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(7.5);
  doc.setTextColor(120, 53, 15);
  doc.text(
    'A Lista de Compras é um relatório de estimativa gerencial que consolida saídas manuais e requisições. O sistema NÃO executa pedidos de compra nem possui integração com fornecedores externos. A aquisição é realizada fora do sistema.',
    15,
    currentY + 9.5,
    { maxWidth: pageWidth - 30 }
  );

  drawInstitutionalFooters(doc, protocolo);

  const filename = `lista_reposicao_${areaSigla.toLowerCase()}_${Date.now()}.pdf`;
  return finalizeJsPDF(doc, filename, titulo, mode);
}

// ============================================================================
// DASHBOARD BI - RELATÓRIO EXECUTIVO DE INTELIGÊNCIA DE ESTOQUE (PDF)
// ============================================================================
export type BIPdfTabKey = 'executiva' | 'operacao' | 'criticidade' | 'fornecedores' | 'qualidade';

export async function generateDashboardBIPDF(params: {
  data: DashboardBIData;
  areaSigla: string;
  filtroDescricao?: string;
  currentUser?: Usuario | null;
  activeUnidade?: EmpresaUnidade | null;
  mode: PdfOutputMode;
  selectedTabs?: BIPdfTabKey[];
  kioskSafe?: boolean;
}): Promise<PdfGeneratedDocument> {
  const {
    data,
    areaSigla,
    filtroDescricao,
    currentUser,
    activeUnidade,
    mode,
    selectedTabs = ['executiva', 'operacao', 'criticidade', 'fornecedores', 'qualidade'],
    kioskSafe = false,
  } = params;

  const tabsSet = new Set<BIPdfTabKey>(selectedTabs.length > 0 ? selectedTabs : ['executiva']);

  const doc = new jsPDF({
    orientation: 'landscape',
    unit: 'mm',
    format: 'a4',
  });

  const pageWidth = doc.internal.pageSize.getWidth();
  const pageHeight = doc.internal.pageSize.getHeight();
  const fmtBRL = (val: number | null | undefined) =>
    val === null || val === undefined
      ? 'Sem dados'
      : Number(val).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
  const fmtNum = (val: number | null | undefined) =>
    val === null || val === undefined
      ? 'Sem dados'
      : Number(val).toLocaleString('pt-BR', { maximumFractionDigits: 2 });
  const fmtPct = (val: number | null | undefined) =>
    val === null || val === undefined ? 'Sem dados' : `${fmtNum(val)}%`;
  const fmtHours = (val: number | null | undefined) =>
    val === null || val === undefined ? 'Sem dados' : `${fmtNum(val)}h`;
  const fmtDateBR = (iso?: string | null) => {
    if (!iso) return '—';
    const clean = String(iso).slice(0, 10);
    const parts = clean.split('-');
    return parts.length === 3 ? `${parts[2]}/${parts[1]}/${parts[0]}` : clean;
  };
  const fmtVar = (m?: { variacao_pct: number | null; tem_base: boolean }) => {
    if (!m || !m.tem_base || m.variacao_pct === null) return 'Sem base comparativa';
    return `${m.variacao_pct >= 0 ? '+' : ''}${fmtNum(m.variacao_pct)}%`;
  };

  const ensureSpace = (needed: number, currentY: number): number => {
    if (currentY + needed > pageHeight - 20) {
      doc.addPage();
      return 18;
    }
    return currentY;
  };

  const drawSectionTitle = (title: string, currentY: number): number => {
    const y = ensureSpace(18, currentY);
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(9.5);
    doc.setTextColor(0, 35, 125);
    doc.text(title, 12, y);
    return y + 3;
  };

  const granLabel = (data.periodo.granularidade_aplicada || 'mensal').toUpperCase();
  const titulo = 'Dashboard BI — Central de Inteligência Gerencial';
  const protocolo = `BI-${areaSigla}-${Date.now().toString().slice(-6)}`;
  const sub = `Área: ${areaSigla} • Período: ${fmtDateBR(data.periodo.data_inicio)} a ${fmtDateBR(data.periodo.data_fim)} • Granularidade: ${granLabel}${
    filtroDescricao ? ` • ${filtroDescricao}` : ''
  }`;

  let currentY = await drawInstitutionalHeader(doc, {
    titulo,
    subtitulo: sub,
    protocolo,
    activeUnidade,
    currentUser,
  });

  const kpis = data.kpis;
  const comp = data.comparacao_periodo_anterior;

  // =========================================================================
  // ABA 1: VISÃO EXECUTIVA
  // =========================================================================
  if (tabsSet.has('executiva')) {
    const cards = [
      {
        label: 'POSIÇÃO ATUAL EM ESTOQUE (HOJE)',
        value: fmtBRL(kpis.valor_estoque_atual),
        detail: `${kpis.total_produtos_ativos} SKUs · Abast: ${fmtPct(data.criticidade.indice_criticidade_abastecimento_pct)} · Valid: ${data.criticidade.indice_criticidade_validade_pct !== null ? fmtPct(data.criticidade.indice_criticidade_validade_pct) : 'Não aplicável'}`,
      },
      {
        label: 'ENTRADAS E SAÍDAS NO PERÍODO',
        value: `${fmtBRL(kpis.valor_entradas_periodo)} / ${fmtBRL(kpis.valor_saidas_periodo)}`,
        detail: `Entr: ${fmtNum(kpis.qtd_entradas_periodo)} un (${fmtVar(comp.valor_entradas)}) · Saídas: ${fmtNum(kpis.qtd_saidas_periodo)} un`,
      },
      {
        label: 'ATENDIMENTO DE REQUISIÇÕES',
        value: fmtPct(kpis.taxa_conclusao_pct),
        detail: `${kpis.requisicoes_atendidas}/${kpis.requisicoes_total - kpis.requisicoes_canceladas} válidas · Entrega real: ${fmtHours(data.operacao.tempo_medio_entrega_comprovada_horas ?? kpis.tempo_medio_atendimento_horas)}`,
      },
      {
        label: 'RISCO VALIDADE FEFO (ATÉ 60D)',
        value: fmtBRL(kpis.valor_em_risco_60d),
        detail: `${kpis.lotes_vencidos} vencido(s) · ${kpis.lotes_critico_30d} ≤30d · ${kpis.lotes_alerta_60d} 31-60d`,
      },
    ];

    const gap = 4;
    const cardWidth = (pageWidth - 24 - gap * 3) / 4;
    cards.forEach((c, idx) => {
      const x = 12 + idx * (cardWidth + gap);
      doc.setFillColor(248, 250, 252);
      doc.setDrawColor(203, 213, 225);
      doc.roundedRect(x, currentY, cardWidth, 17, 1.5, 1.5, 'FD');

      doc.setFont('helvetica', 'bold');
      doc.setFontSize(6.2);
      doc.setTextColor(100, 116, 139);
      doc.text(c.label, x + 3, currentY + 4.5);

      doc.setFont('helvetica', 'bold');
      doc.setFontSize(9.2);
      doc.setTextColor(0, 35, 125);
      doc.text(c.value, x + 3, currentY + 10);

      doc.setFont('helvetica', 'normal');
      doc.setFontSize(6.2);
      doc.setTextColor(71, 85, 105);
      doc.text(c.detail, x + 3, currentY + 14.5, { maxWidth: cardWidth - 6 });
    });

    currentY += 22;
    currentY = drawSectionTitle(
      `1. VISÃO EXECUTIVA — COMPARATIVO COM PERÍODO ANTERIOR (${fmtDateBR(data.periodo.periodo_anterior_inicio)} a ${fmtDateBR(data.periodo.periodo_anterior_fim)})`,
      currentY
    );

    autoTable(doc, {
      startY: currentY,
      head: [['Indicador', 'Período Atual', 'Período Anterior', 'Variação']],
      body: [
        ['Entradas (Valor)', fmtBRL(comp.valor_entradas.atual), fmtBRL(comp.valor_entradas.anterior), fmtVar(comp.valor_entradas)],
        ['Entradas (Unidades)', fmtNum(comp.qtd_entradas.atual), fmtNum(comp.qtd_entradas.anterior), fmtVar(comp.qtd_entradas)],
        ['Saídas (Valor — Kardex Real)', fmtBRL(comp.valor_saidas.atual), fmtBRL(comp.valor_saidas.anterior), fmtVar(comp.valor_saidas)],
        ['Saídas (Unidades — Kardex Real)', fmtNum(comp.qtd_saidas.atual), fmtNum(comp.qtd_saidas.anterior), fmtVar(comp.qtd_saidas)],
        ['Requisições Abertas no Período', fmtNum(comp.requisicoes_total.atual), fmtNum(comp.requisicoes_total.anterior), fmtVar(comp.requisicoes_total)],
        ['Taxa de Conclusão', fmtPct(comp.taxa_atendimento_pct.atual), fmtPct(comp.taxa_atendimento_pct.anterior), fmtVar(comp.taxa_atendimento_pct)],
        ['Recebimentos NF (Valor)', fmtBRL(comp.valor_recebimentos.atual), fmtBRL(comp.valor_recebimentos.anterior), fmtVar(comp.valor_recebimentos)],
        ['Média Qualidade Atendimento', comp.qualidade_media.atual !== null ? `${fmtNum(comp.qualidade_media.atual)} / 5.0` : 'Sem dados', comp.qualidade_media.anterior !== null ? `${fmtNum(comp.qualidade_media.anterior)} / 5.0` : 'Sem dados', fmtVar(comp.qualidade_media)],
      ],
      margin: { left: 12, right: 12, bottom: 18 },
      theme: 'grid',
      styles: { fontSize: 7.5, cellPadding: 1.8, textColor: [30, 41, 59] },
      headStyles: { fillColor: [0, 35, 125], textColor: [255, 255, 255], fontStyle: 'bold' },
      columnStyles: { 1: { halign: 'right' }, 2: { halign: 'right' }, 3: { halign: 'right', fontStyle: 'bold' } },
    });

    currentY = ((doc as any).lastAutoTable?.finalY || currentY + 35) + 7;
    currentY = drawSectionTitle(`1.1 EVOLUÇÃO ${granLabel} DE ENTRADAS E SAÍDAS (KARDEX REAL)`, currentY);

    autoTable(doc, {
      startY: currentY,
      head: [['Período', 'Entradas (Qtd)', 'Entradas (R$)', 'Saídas Req. (Qtd)', 'Consumo/Man. (Qtd)', 'Saídas Total (Qtd)', 'Saídas Total (R$)', 'Saldo Líquido (R$)']],
      body:
        data.evolucao_mensal.length > 0
          ? data.evolucao_mensal.map((m) => [
              m.mes_label,
              fmtNum(m.entradas_qtd),
              fmtBRL(m.entradas_valor),
              fmtNum(m.saidas_req_qtd),
              fmtNum(m.saidas_manuais_qtd),
              fmtNum(m.saidas_qtd),
              fmtBRL(m.saidas_valor),
              fmtBRL(m.saldo_liquido_valor),
            ])
          : [['—', '0', 'R$ 0,00', '0', '0', '0', 'R$ 0,00', 'R$ 0,00']],
      margin: { left: 12, right: 12, bottom: 18 },
      theme: 'grid',
      styles: { fontSize: 7.3, cellPadding: 1.8, textColor: [30, 41, 59] },
      headStyles: { fillColor: [0, 35, 125], textColor: [255, 255, 255], fontStyle: 'bold' },
      columnStyles: {
        1: { halign: 'right' },
        2: { halign: 'right' },
        3: { halign: 'right' },
        4: { halign: 'right' },
        5: { halign: 'right', fontStyle: 'bold' },
        6: { halign: 'right', fontStyle: 'bold' },
        7: { halign: 'right', fontStyle: 'bold' },
      },
    });

    currentY = ((doc as any).lastAutoTable?.finalY || currentY + 35) + 7;
    currentY = drawSectionTitle('1.2 CONSUMO POR CENTRO DE CUSTO', currentY);
    autoTable(doc, {
      startY: currentY,
      head: [['Código', 'Centro de Custo / Setor', 'Departamento', 'Movs.', 'Qtd Líquida', 'Valor (R$)', 'Part. (%)']],
      body:
        data.consumo_centros_custo.length > 0
          ? data.consumo_centros_custo.map((cc) => [
              cc.codigo || '—',
              cc.nome,
              cc.departamento || '—',
              String(cc.movimentacoes),
              fmtNum(cc.quantidade),
              fmtBRL(cc.valor),
              `${fmtNum(cc.percentual)}%`,
            ])
          : [['—', 'Sem consumo registrado no período', '—', '0', '0', 'R$ 0,00', '0%']],
      margin: { left: 12, right: 12, bottom: 18 },
      theme: 'grid',
      styles: { fontSize: 7.3, cellPadding: 1.8, textColor: [30, 41, 59] },
      headStyles: { fillColor: [13, 148, 136], textColor: [255, 255, 255], fontStyle: 'bold' },
      columnStyles: { 3: { halign: 'right' }, 4: { halign: 'right' }, 5: { halign: 'right', fontStyle: 'bold' }, 6: { halign: 'right' } },
    });

    currentY = ((doc as any).lastAutoTable?.finalY || currentY + 35) + 7;
    currentY = drawSectionTitle(`1.3 CURVA ABC DE CONSUMO (CRITÉRIO: ${data.curva_abc.criterio.toUpperCase()})`, currentY);
    autoTable(doc, {
      startY: currentY,
      head: [['Classe', 'Código', 'Produto', 'Grupo', 'Qtd Saída', 'Valor Saída', '% Indiv.', '% Acum.', 'Saldo Atual']],
      body:
        data.curva_abc.itens.length > 0
          ? data.curva_abc.itens.map((item) => [
              item.classe,
              item.codigo,
              item.nome,
              item.grupo_nome,
              `${fmtNum(item.quantidade)} ${item.unidade_medida}`,
              fmtBRL(item.valor),
              `${fmtNum(item.percentual)}%`,
              `${fmtNum(item.acumulado_pct)}%`,
              fmtNum(item.saldo_atual),
            ])
          : [['—', '—', 'Sem movimentações de saída no período', '—', '0', 'R$ 0,00', '0%', '0%', '0']],
      margin: { left: 12, right: 12, bottom: 18 },
      theme: 'grid',
      styles: { fontSize: 7.2, cellPadding: 1.7, textColor: [30, 41, 59] },
      headStyles: { fillColor: [0, 35, 125], textColor: [255, 255, 255], fontStyle: 'bold' },
      columnStyles: { 0: { halign: 'center', fontStyle: 'bold' }, 4: { halign: 'right' }, 5: { halign: 'right', fontStyle: 'bold' }, 6: { halign: 'right' }, 7: { halign: 'right' }, 8: { halign: 'right' } },
    });
    currentY = ((doc as any).lastAutoTable?.finalY || currentY + 35) + 8;

    if (data.divergencias_movimentacao && data.divergencias_movimentacao.total_itens_divergentes > 0) {
      currentY = drawSectionTitle(
        `1.4 AUDITORIA SEPARADA — DIVERGÊNCIAS REQUISIÇÕES × KARDEX REAL (${data.divergencias_movimentacao.total_itens_divergentes} item(ns) / Impacto est. ${fmtBRL(data.divergencias_movimentacao.valor_impacto_estimado)})`,
        currentY
      );
      autoTable(doc, {
        startY: currentY,
        head: [['Requisição', 'Data Ref.', 'Setor', 'Produto', 'Qtd Req.', 'Qtd Kardex', 'Diferença', 'Impacto Est.']],
        body: data.divergencias_movimentacao.itens_preview.map((d) => [
          d.numero_requisicao,
          fmtDateBR(d.data_referencia),
          d.centro_custo_nome,
          `${d.produto_codigo} — ${d.produto_nome}`,
          fmtNum(d.quantidade_requisicao),
          fmtNum(d.quantidade_kardex_liquida),
          fmtNum(d.diferenca_estimada),
          fmtBRL(d.valor_estimado),
        ]),
        margin: { left: 12, right: 12, bottom: 18 },
        theme: 'grid',
        styles: { fontSize: 7, cellPadding: 1.6, textColor: [30, 41, 59] },
        headStyles: { fillColor: [180, 83, 9], textColor: [255, 255, 255], fontStyle: 'bold' },
        columnStyles: { 1: { halign: 'center' }, 4: { halign: 'right' }, 5: { halign: 'right' }, 6: { halign: 'right' }, 7: { halign: 'right', fontStyle: 'bold' } },
      });
      currentY = ((doc as any).lastAutoTable?.finalY || currentY + 25) + 7;
    }
  }

  // =========================================================================
  // ABA 2: ANÁLISE DE OPERAÇÃO
  // =========================================================================
  if (tabsSet.has('operacao')) {
    const op = data.operacao;
    currentY = drawSectionTitle('2. ANÁLISE DE OPERAÇÃO E DESEMPENHO DE REQUISIÇÕES', currentY);

    autoTable(doc, {
      startY: currentY,
      head: [['Indicador Operacional', 'Resultado', 'Detalhamento']],
      body: [
        ['Total de Requisições no Período', fmtNum(op.total_requisicoes), `${op.requisicoes_abertas} abertas (${op.requisicoes_em_analise} em análise/rascunho) · ${op.requisicoes_concluidas} concluídas · ${op.requisicoes_nao_atendidas} não atendidas · ${op.requisicoes_canceladas} canceladas`],
        ['Comprovação Física vs Legado', `${op.requisicoes_entregues_comprovadas} comprovadas / ${op.requisicoes_concluidas_legado_sem_entrega} legado`, op.nota_metodologica_legado],
        ['Em Separação (Em Aberto)', fmtNum(op.requisicoes_em_separacao), `${fmtNum(op.qtd_unidades_em_separacao)} un reservadas aguardando confirmação de entrega`],
        ['Atendimento Integral vs Parcial', `${op.atendimentos_integrais} integrais / ${op.atendimentos_parciais} parciais`, `Taxa integral: ${fmtPct(op.taxa_atendimento_integral_pct)}`],
        ['Taxa de Conclusão (exclui canceladas)', fmtPct(op.taxa_conclusao_pct), 'Concluídas ÷ Requisições não canceladas'],
        ['Lead Time — Separação (Aprovação)', fmtHours(op.tempo_medio_separacao_horas), 'Tempo médio da solicitação até separação/aprovação parcial'],
        ['Lead Time — Entrega Comprovada', fmtHours(op.tempo_medio_entrega_comprovada_horas), `Somente entregas com evento entrega_material (Legado/Geral: ${fmtHours(op.tempo_medio_atendimento_horas)})`],
        ['Atendimento em Unidades (Efetivo)', `${fmtNum(op.qtd_unidades_atendidas)} / ${fmtNum(op.qtd_unidades_solicitadas)}`, `Taxa: ${fmtPct(op.taxa_atendimento_unidades_pct)} (${fmtNum(op.qtd_unidades_entregues)} entregues + ${fmtNum(op.qtd_unidades_em_separacao)} em separação)`],
      ],
      margin: { left: 12, right: 12, bottom: 18 },
      theme: 'grid',
      styles: { fontSize: 7.4, cellPadding: 1.8, textColor: [30, 41, 59] },
      headStyles: { fillColor: [0, 35, 125], textColor: [255, 255, 255], fontStyle: 'bold' },
      columnStyles: { 1: { halign: 'right', fontStyle: 'bold', cellWidth: 48 } },
    });

    currentY = ((doc as any).lastAutoTable?.finalY || currentY + 30) + 6;
    currentY = drawSectionTitle('2.1 DISTRIBUIÇÃO POR STATUS E EVOLUÇÃO MENSAL DE REQUISIÇÕES', currentY);

    autoTable(doc, {
      startY: currentY,
      head: [['Status', 'Categoria', 'Quantidade', 'Participação (%)']],
      body:
        op.distribuicao_status.length > 0
          ? op.distribuicao_status.map((s) => [s.label, s.categoria.toUpperCase(), fmtNum(s.quantidade), `${fmtNum(s.percentual)}%`])
          : [['Sem requisições no período', '—', '0', '0%']],
      margin: { left: 12, right: 12, bottom: 18 },
      theme: 'grid',
      styles: { fontSize: 7.3, cellPadding: 1.8, textColor: [30, 41, 59] },
      headStyles: { fillColor: [30, 64, 175], textColor: [255, 255, 255], fontStyle: 'bold' },
      columnStyles: { 2: { halign: 'right' }, 3: { halign: 'right' } },
    });

    currentY = ((doc as any).lastAutoTable?.finalY || currentY + 25) + 6;
    currentY = drawSectionTitle('2.2 FÓRMULAS E CRITÉRIOS METODOLÓGICOS', currentY);
    autoTable(doc, {
      startY: currentY,
      head: [['Indicador', 'Numerador', 'Denominador', 'Referência Temporal']],
      body: op.formulas.map((f) => [f.indicador, f.numerador, f.denominador, f.referencia_temporal]),
      margin: { left: 12, right: 12, bottom: 18 },
      theme: 'grid',
      styles: { fontSize: 7, cellPadding: 1.7, textColor: [30, 41, 59] },
      headStyles: { fillColor: [51, 65, 85], textColor: [255, 255, 255], fontStyle: 'bold' },
    });
    currentY = ((doc as any).lastAutoTable?.finalY || currentY + 30) + 8;
  }

  // =========================================================================
  // ABA 3: VALIDADE E CRITICIDADE
  // =========================================================================
  if (tabsSet.has('criticidade')) {
    const cr = data.criticidade;
    currentY = drawSectionTitle('3. VALIDADE FEFO E CRITICIDADE DE ESTOQUE', currentY);

    autoTable(doc, {
      startY: currentY,
      head: [['Faixa de Validade', 'Qtd Lotes', 'Produtos Distintos', 'Unidades em Lote', 'Valor Financeiro']],
      body: cr.distribuicao_faixas_validade.map((f) => [
        f.label,
        fmtNum(f.qtd_lotes),
        fmtNum(f.qtd_produtos_distintos),
        fmtNum(f.quantidade_unidades),
        fmtBRL(f.valor_financeiro),
      ]),
      margin: { left: 12, right: 12, bottom: 18 },
      theme: 'grid',
      styles: { fontSize: 7.4, cellPadding: 1.8, textColor: [30, 41, 59] },
      headStyles: { fillColor: [217, 119, 6], textColor: [255, 255, 255], fontStyle: 'bold' },
      columnStyles: { 1: { halign: 'right' }, 2: { halign: 'right' }, 3: { halign: 'right' }, 4: { halign: 'right', fontStyle: 'bold' } },
    });

    currentY = ((doc as any).lastAutoTable?.finalY || currentY + 28) + 6;
    const validCritStr =
      cr.indice_criticidade_validade_pct !== null && cr.indice_criticidade_validade_pct !== undefined
        ? `${fmtPct(cr.indice_criticidade_validade_pct)} (${cr.lotes_criticos_validade_num}/${cr.total_lotes_validade_monitorados} lotes)`
        : 'Não aplicável (0 lotes monitorados)';
    currentY = drawSectionTitle(
      `3.1 SITUAÇÃO CRÍTICA — ABASTECIMENTO: ${fmtPct(cr.indice_criticidade_abastecimento_pct ?? cr.indice_criticidade_pct)} · VALIDADE: ${validCritStr}`,
      currentY
    );

    autoTable(doc, {
      startY: currentY,
      head: [['Código', 'Produto em Estoque Crítico / Zerado', 'Grupo', 'Saldo Atual', 'Mínimo', 'Déficit', 'Localização']],
      body:
        data.produtos_criticos.length > 0
          ? data.produtos_criticos.map((p) => [
              p.codigo,
              p.nome,
              p.grupo_nome || '—',
              `${fmtNum(p.quantidade_atual)} ${p.unidade_medida}`,
              `${fmtNum(p.estoque_minimo)} ${p.unidade_medida}`,
              `${fmtNum(p.deficit)} ${p.unidade_medida}`,
              p.localizacao || '—',
            ])
          : [['—', 'Nenhum produto zerado ou abaixo do estoque mínimo', '—', '—', '—', '—', '—']],
      margin: { left: 12, right: 12, bottom: 18 },
      theme: 'grid',
      styles: { fontSize: 7.2, cellPadding: 1.7, textColor: [30, 41, 59] },
      headStyles: { fillColor: [194, 54, 58], textColor: [255, 255, 255], fontStyle: 'bold' },
      columnStyles: { 3: { halign: 'right' }, 4: { halign: 'right' }, 5: { halign: 'right', fontStyle: 'bold', textColor: [185, 28, 28] } },
    });

    currentY = ((doc as any).lastAutoTable?.finalY || currentY + 28) + 6;
    if (data.lotes_risco_validade.length > 0) {
      currentY = drawSectionTitle('3.2 LOTES EM RISCO OU VENCIDOS COM SALDO POSITIVO (FEFO)', currentY);
      autoTable(doc, {
        startY: currentY,
        head: [['Código', 'Produto', 'Lote', 'Validade', 'Dias Rest.', 'Status', 'Saldo Lote', 'Valor Risco']],
        body: data.lotes_risco_validade.map((l) => [
          l.produto_codigo,
          l.produto_nome,
          l.numero_lote,
          fmtDateBR(l.data_validade),
          String(l.dias_para_vencer),
          l.status_validade.replace('_', ' ').toUpperCase(),
          `${fmtNum(l.quantidade_atual)} ${l.unidade_medida}`,
          fmtBRL(l.valor_em_risco),
        ]),
        margin: { left: 12, right: 12, bottom: 18 },
        theme: 'grid',
        styles: { fontSize: 7.2, cellPadding: 1.7, textColor: [30, 41, 59] },
        headStyles: { fillColor: [217, 119, 6], textColor: [255, 255, 255], fontStyle: 'bold' },
        columnStyles: { 3: { halign: 'center' }, 4: { halign: 'right' }, 6: { halign: 'right' }, 7: { halign: 'right', fontStyle: 'bold' } },
      });
      currentY = ((doc as any).lastAutoTable?.finalY || currentY + 28) + 8;
    }
  }

  // =========================================================================
  // ABA 4: RECEBIMENTOS E FORNECEDORES
  // =========================================================================
  if (tabsSet.has('fornecedores')) {
    const rec = data.recebimentos_fornecedores;
    currentY = drawSectionTitle('4. RECEBIMENTOS POR NOTA FISCAL E DESEMPENHO DE FORNECEDORES', currentY);

    autoTable(doc, {
      startY: currentY,
      head: [['Métrica de Recebimento', 'Valor / Quantidade', 'Observação Técnica']],
      body: [
        ['Notas Fiscais no Período', fmtNum(rec.total_notas_registradas ?? rec.total_recebimentos), `${rec.notas_fechadas ?? rec.recebimentos_fechados} fechadas · ${rec.notas_abertas ?? rec.recebimentos_abertos} abertas (${rec.referencia_temporal_utilizada})`],
        ['Valor de Notas Fechadas vs Abertas', `${fmtBRL(rec.valor_recebimentos_fechados)} / ${fmtBRL(rec.valor_notas_abertas)}`, 'Total consolidado: ' + fmtBRL(rec.valor_financeiro_recebido)],
        ['Fornecedores Distintos', fmtNum(rec.total_fornecedores_distintos), `${rec.fornecedores_com_notas_fechadas} com nota fechada no período`],
        ['Itens (Linhas) e Unidades Recebidas', `${fmtNum(rec.qtd_itens_linhas_recebidos)} linhas / ${fmtNum(rec.qtd_unidades_recebidas)} un`, 'Movimentações ativas de entrada por Nota Fiscal'],
        ['Qualidade / Conformidade / Prazo de Entrega', 'Indicador indisponível — informação não registrada', 'Schema notas_fiscais não possui campos de inspeção de embalagem/temperatura/prazo'],
      ],
      margin: { left: 12, right: 12, bottom: 18 },
      theme: 'grid',
      styles: { fontSize: 7.3, cellPadding: 1.8, textColor: [30, 41, 59] },
      headStyles: { fillColor: [0, 35, 125], textColor: [255, 255, 255], fontStyle: 'bold' },
      columnStyles: { 1: { halign: 'right', fontStyle: 'bold' } },
    });

    currentY = ((doc as any).lastAutoTable?.finalY || currentY + 28) + 6;
    currentY = drawSectionTitle('4.1 RANKING DE FORNECEDORES POR VALOR FINANCEIRO RECEBIDO', currentY);
    autoTable(doc, {
      startY: currentY,
      head: [['Fornecedor / Entidade', 'NFs (Fech./Ab.)', 'Itens (Linhas)', 'Qtd Unidades', 'Valor Total (R$)', 'Part. (%)']],
      body:
        rec.ranking_por_valor.length > 0
          ? rec.ranking_por_valor.map((f) => [
              f.nome,
              `${fmtNum(f.notas_count)} (${f.notas_fechadas ?? 0}F/${f.notas_abertas ?? 0}A)`,
              fmtNum(f.itens_linhas),
              fmtNum(f.entradas_qtd),
              fmtBRL(f.valor_total),
              `${fmtNum(f.participacao_valor_pct)}%`,
            ])
          : [['Sem recebimentos registrados no período', '0', '0', '0', 'R$ 0,00', '0%']],
      margin: { left: 12, right: 12, bottom: 18 },
      theme: 'grid',
      styles: { fontSize: 7.3, cellPadding: 1.8, textColor: [30, 41, 59] },
      headStyles: { fillColor: [13, 148, 136], textColor: [255, 255, 255], fontStyle: 'bold' },
      columnStyles: { 1: { halign: 'right' }, 2: { halign: 'right' }, 3: { halign: 'right' }, 4: { halign: 'right', fontStyle: 'bold' }, 5: { halign: 'right' } },
    });
    currentY = ((doc as any).lastAutoTable?.finalY || currentY + 28) + 8;
  }

  // =========================================================================
  // ABA 5: QUALIDADE DO ATENDIMENTO
  // =========================================================================
  if (tabsSet.has('qualidade')) {
    const qa = data.qualidade_atendimento;
    currentY = drawSectionTitle('5. QUALIDADE DO ATENDIMENTO (PESQUISA FACULTATIVA DOS SETORES)', currentY);

    const filtroQaTxt = qa.resultados_filtrados?.filtro_ativo
      ? `Filtro ativo (${qa.resultados_filtrados.filtro_ativo}): ${qa.resultados_filtrados.total} (${fmtPct(qa.resultados_filtrados.percentual_sobre_respondidas)} s/ resp.)`
      : `Sem filtro específico · Sugestões: ${qa.total_com_sugestao}`;

    autoTable(doc, {
      startY: currentY,
      head: [['Pergunta / Critério Real do Questionário', 'Média', 'Ótimo (5)', 'Bom (3-4)', 'Ruim (1-2)', 'Coluna de Origem']],
      body: [
        [qa.p1_horario_previsto.pergunta, qa.media_horario_previsto !== null ? `${fmtNum(qa.media_horario_previsto)} / 5.0` : 'Sem dados', fmtNum(qa.p1_horario_previsto.otimo), fmtNum(qa.p1_horario_previsto.bom), fmtNum(qa.p1_horario_previsto.ruim), qa.p1_horario_previsto.coluna_origem],
        [qa.p2_conforme_solicitado.pergunta, qa.media_conforme_solicitado !== null ? `${fmtNum(qa.media_conforme_solicitado)} / 5.0` : 'Sem dados', fmtNum(qa.p2_conforme_solicitado.otimo), fmtNum(qa.p2_conforme_solicitado.bom), fmtNum(qa.p2_conforme_solicitado.ruim), qa.p2_conforme_solicitado.coluna_origem],
        [qa.p3_funcionario_educado.pergunta, qa.media_funcionario_educado !== null ? `${fmtNum(qa.media_funcionario_educado)} / 5.0` : 'Sem dados', fmtNum(qa.p3_funcionario_educado.otimo), fmtNum(qa.p3_funcionario_educado.bom), fmtNum(qa.p3_funcionario_educado.ruim), qa.p3_funcionario_educado.coluna_origem],
        ['CONSOLIDADO GERAL (INVARIADO)', qa.media_geral !== null ? `${fmtNum(qa.media_geral)} / 5.0` : 'Sem dados', `Excelentes: ${qa.total_excelentes} (${fmtPct(qa.percentual_excelencia)})`, `Elegíveis: ${qa.total_elegiveis}`, `Respondidas: ${qa.total_avaliacoes_respondidas_geral ?? qa.total_avaliacoes} (${fmtPct(qa.taxa_participacao_geral_pct ?? qa.taxa_participacao_pct)})`, filtroQaTxt],
      ],
      margin: { left: 12, right: 12, bottom: 18 },
      theme: 'grid',
      styles: { fontSize: 7.2, cellPadding: 1.8, textColor: [30, 41, 59] },
      headStyles: { fillColor: [0, 35, 125], textColor: [255, 255, 255], fontStyle: 'bold' },
      columnStyles: { 1: { halign: 'right', fontStyle: 'bold' }, 2: { halign: 'right' }, 3: { halign: 'right' }, 4: { halign: 'right' } },
    });

    currentY = ((doc as any).lastAutoTable?.finalY || currentY + 25) + 4;
    currentY = ensureSpace(12, currentY);
    doc.setFont('helvetica', 'italic');
    doc.setFontSize(7);
    doc.setTextColor(71, 85, 105);
    doc.text(`Nota metodológica: ${qa.mapeamento_nota_metodologica} | Escala: ${qa.escala_utilizada}`, 12, currentY, { maxWidth: pageWidth - 24 });
    currentY += 8;

    if (!kioskSafe && qa.avaliacoes.length > 0) {
      currentY = drawSectionTitle('5.1 REGISTROS DE AVALIAÇÕES RESPONDIDAS NO PERÍODO', currentY);
      autoTable(doc, {
        startY: currentY,
        head: [['Requisição', 'Setor', 'Solicitante', 'Entrega', 'Horário', 'Conforme', 'Educação', 'Média', 'Sugestão / Observação']],
        body: qa.avaliacoes.map((av) => [
          av.numero_requisicao,
          av.centro_custo_nome,
          av.solicitante_nome || '—',
          fmtDateBR(av.data_atendimento),
          av.conceito_horario_previsto,
          av.conceito_conforme_solicitado,
          av.conceito_funcionario_educado,
          av.avaliacao_media !== null && av.avaliacao_media !== undefined ? fmtNum(av.avaliacao_media) : 'N/I',
          av.avaliacao_sugestao || '—',
        ]),
        margin: { left: 12, right: 12, bottom: 18 },
        theme: 'grid',
        styles: { fontSize: 6.9, cellPadding: 1.5, textColor: [30, 41, 59] },
        headStyles: { fillColor: [13, 148, 136], textColor: [255, 255, 255], fontStyle: 'bold' },
        columnStyles: { 3: { halign: 'center' }, 7: { halign: 'right', fontStyle: 'bold' } },
      });
    }
  }

  drawInstitutionalFooters(doc, protocolo);

  const filename = `dashboard_bi_${areaSigla.toLowerCase()}_${Date.now()}.pdf`;
  return finalizeJsPDF(doc, filename, titulo, mode);
}

// ============================================================================
// 9. KARDEX INDIVIDUAL OU GERAL (PDF / IMPRESSÃO DIRETA)
// ============================================================================
export const KARDEX_PDF_COLUNAS_DEFAULT = [
  'data_hora',
  'categoria',
  'operacao',
  'documento',
  'lote_validade',
  'cc_fornecedor',
  'operador',
  'entrada',
  'saida',
  'saldo_apos',
];

export async function generateKardexPDF(params: {
  kardexData?: any;
  kardexGeralData?: any;
  modo: 'individual' | 'geral';
  currentUser?: Usuario | null;
  activeUnidade?: EmpresaUnidade | null;
  filtrosDescricao?: string[];
  colunasSelecionadas?: string[];
  mode?: PdfOutputMode;
}): Promise<PdfGeneratedDocument> {
  const {
    kardexData,
    kardexGeralData,
    modo,
    currentUser,
    activeUnidade,
    filtrosDescricao = [],
    colunasSelecionadas,
    mode = 'print',
  } = params;

  const doc = new jsPDF({
    orientation: 'landscape',
    unit: 'mm',
    format: 'a4',
  });

  const pageWidth = doc.internal.pageSize.getWidth();
  const titulo = modo === 'individual' ? 'Extrato de Kardex Individual por Produto' : 'Extrato de Kardex Geral por Período';
  const areaSigla = currentUser?.area_sigla || 'ALM';
  const protocolo = `KARDEX-${Date.now()}`;

  const periodoObj = modo === 'individual' ? kardexData?.periodo : kardexGeralData?.periodo;
  const periodoStr = periodoObj
    ? `${String(periodoObj.data_inicio || '').split('-').reverse().join('/')} a ${String(periodoObj.data_fim || '').split('-').reverse().join('/')}`
    : 'Período não informado';

  let currentY = await drawInstitutionalHeader(doc, {
    titulo,
    subtitulo: `Relatório oficial auditado de movimentações e saldos — Área: ${areaSigla} • Período: ${periodoStr}`,
    protocolo,
    activeUnidade,
    currentUser,
  });

  if (filtrosDescricao.length > 0) {
    doc.setFillColor(241, 245, 249);
    doc.rect(12, currentY - 1, pageWidth - 24, 6.5, 'F');
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(7.5);
    doc.setTextColor(51, 65, 85);
    const filtrosLine = `Filtros aplicados: ${filtrosDescricao.join(' | ')}`;
    const splitF = doc.splitTextToSize(filtrosLine, pageWidth - 28);
    doc.text(splitF[0], 14, currentY + 3.2);
    currentY += 8;
  }

  const colsAtivas = Array.isArray(colunasSelecionadas) && colunasSelecionadas.length > 0
    ? colunasSelecionadas
    : KARDEX_PDF_COLUNAS_DEFAULT;

  const formatNumK = (n: any) => {
    const v = Number(n || 0);
    return Number.isInteger(v) ? String(v) : v.toLocaleString('pt-BR', { minimumFractionDigits: 0, maximumFractionDigits: 4 });
  };

  if (modo === 'individual' && kardexData) {
    const prod = kardexData.produto || {};
    const totGeral = kardexData.totais_gerais || {
      saldo_inicial: kardexData.saldo_inicial ?? 0,
      total_entradas: kardexData.total_entradas ?? 0,
      total_saidas: kardexData.total_saidas ?? 0,
      saldo_final: kardexData.saldo_final ?? 0,
    };
    const totFilt = kardexData.totais_filtrados;
    const filtrosAtivos = Boolean(kardexData.filtros_ativos);

    autoTable(doc, {
      startY: currentY,
      body: [
        [
          'Produto:',
          `${prod.codigo || ''} - ${prod.nome || ''} (${prod.unidade_medida || ''})`,
          'Saldo Atual Cadastro:',
          `${formatNumK(prod.quantidade_atual)} ${prod.unidade_medida || ''}`,
        ],
        [
          'Saldo Anterior Real:',
          `${formatNumK(totGeral.saldo_inicial)} ${prod.unidade_medida || ''}`,
          'Entradas / Saídas Reais:',
          `+${formatNumK(totGeral.total_entradas)} / -${formatNumK(totGeral.total_saidas)} | Saldo Final Real: ${formatNumK(totGeral.saldo_final)}`,
        ],
        ...(filtrosAtivos && totFilt
          ? [[
              'Recorte Filtrado:',
              `${totFilt.quantidade_movimentos || 0} movimento(s) exibido(s)`,
              'Entradas / Saídas Filtradas:',
              `+${formatNumK(totFilt.total_entradas)} / -${formatNumK(totFilt.total_saidas)} (Saldo pós histórico preservado)`,
            ]]
          : []),
      ],
      theme: 'grid',
      margin: { left: 12, right: 12 },
      styles: { fontSize: 7.5, cellPadding: 2, textColor: [30, 41, 59] },
      columnStyles: {
        0: { fontStyle: 'bold', fillColor: [248, 250, 252], cellWidth: 34 },
        2: { fontStyle: 'bold', fillColor: [248, 250, 252], cellWidth: 42 },
      },
    });

    currentY = ((doc as any).lastAutoTable?.finalY || currentY + 18) + 4;

    const COL_META: Record<string, { header: string; value: (m: any) => string }> = {
      data_hora: { header: 'Data / Hora', value: (m) => m.data_hora_formatada || formatDateTimeBrasilia(m.data_movimentacao) },
      categoria: { header: 'Categoria', value: (m) => m.categoria_movimento_label || m.tipo || '—' },
      operacao: { header: 'Operação / Motivo', value: (m) => `${m.motivo_diverso || m.tipo || '—'}${m.observacao ? ` (${m.observacao})` : ''}` },
      documento: { header: 'Documento', value: (m) => m.documento_referencia || '—' },
      lote_validade: {
        header: 'Lote / Validade',
        value: (m) => `${m.numero_lote || 'S/ LOTE'}${m.data_validade ? ` · Val: ${formatDateBrasilia(m.data_validade)}` : ''}`,
      },
      cc_fornecedor: { header: 'Centro Custo / Fornec.', value: (m) => m.centro_custo_nome || m.fornecedor_nome || '—' },
      operador: { header: 'Operador', value: (m) => m.usuario_nome || 'Sistema' },
      entrada: { header: 'Entrada (+)', value: (m) => (Number(m.entrada || 0) > 0 ? `+${formatNumK(m.entrada)}` : '—') },
      saida: { header: 'Saída (-)', value: (m) => (Number(m.saida || 0) > 0 ? `-${formatNumK(m.saida)}` : '—') },
      saldo_apos: { header: 'Saldo Pós Hist.', value: (m) => formatNumK(m.saldo_apos) },
    };

    const colsValid = colsAtivas.filter((c) => Boolean(COL_META[c]));
    const headers = colsValid.map((c) => COL_META[c].header);
    const rows = (kardexData.movimentacoes || []).map((m: any) => colsValid.map((c) => COL_META[c].value(m)));

    autoTable(doc, {
      startY: currentY,
      head: [headers],
      body: rows.length > 0 ? rows : [headers.map((_, idx) => (idx === 1 ? 'Nenhuma movimentação encontrada para os filtros selecionados' : '—'))],
      theme: 'grid',
      margin: { left: 12, right: 12, bottom: 18 },
      styles: { fontSize: 7.2, cellPadding: 1.8, textColor: [30, 41, 59], overflow: 'linebreak' },
      headStyles: { fillColor: [0, 35, 125], textColor: [255, 255, 255], fontStyle: 'bold' },
      alternateRowStyles: { fillColor: [248, 250, 252] },
    });
  } else if (modo === 'geral' && kardexGeralData) {
    const resGeral = kardexGeralData.resumo_geral;
    const resFilt = kardexGeralData.resumo_filtrado;
    if (resGeral) {
      autoTable(doc, {
        startY: currentY,
        body: [
          [
            'Produtos Listados:',
            String(kardexGeralData.total_produtos ?? (kardexGeralData.produtos || []).length),
            'Totais Reais dos Produtos:',
            `Entradas: +${formatNumK(resGeral.total_entradas)} | Saídas: -${formatNumK(resGeral.total_saidas)} (${resGeral.quantidade_movimentos || 0} movs)`,
          ],
          ...(kardexGeralData.filtros_ativos && resFilt
            ? [[
                'Recorte Filtrado:',
                `${resFilt.quantidade_movimentos || 0} mov(s) exibida(s)`,
                'Totais Filtrados:',
                `Entradas: +${formatNumK(resFilt.total_entradas)} | Saídas: -${formatNumK(resFilt.total_saidas)} (Saldo Pós real preservado)`,
              ]]
            : []),
        ],
        theme: 'grid',
        margin: { left: 12, right: 12 },
        styles: { fontSize: 7.5, cellPadding: 2, textColor: [30, 41, 59] },
        columnStyles: {
          0: { fontStyle: 'bold', fillColor: [248, 250, 252], cellWidth: 34 },
          2: { fontStyle: 'bold', fillColor: [248, 250, 252], cellWidth: 44 },
        },
      });
      currentY = ((doc as any).lastAutoTable?.finalY || currentY + 14) + 4;
    }

    const COL_META_GERAL: Record<string, { header: string; value: (p: any, item: any, m: any) => string }> = {
      data_hora: { header: 'Data / Hora', value: (_p, _i, m) => (m ? (m.data_hora_formatada || formatDateTimeBrasilia(m.data_movimentacao)) : '—') },
      categoria: { header: 'Categoria', value: (_p, _i, m) => (m ? (m.categoria_movimento_label || m.tipo) : '—') },
      operacao: { header: 'Operação / Motivo', value: (_p, _i, m) => (m ? (m.motivo_diverso || m.tipo || '—') : 'Sem movimentações') },
      documento: { header: 'Documento', value: (_p, _i, m) => (m ? (m.documento_referencia || '—') : '—') },
      lote_validade: { header: 'Lote / Validade', value: (_p, _i, m) => (m ? `${m.numero_lote || 'S/ LOTE'}${m.data_validade ? ` · ${formatDateBrasilia(m.data_validade)}` : ''}` : '—') },
      cc_fornecedor: { header: 'CC / Fornec.', value: (_p, _i, m) => (m ? (m.centro_custo_nome || m.fornecedor_nome || '—') : '—') },
      operador: { header: 'Operador', value: (_p, _i, m) => (m ? (m.usuario_nome || 'Sistema') : '—') },
      entrada: { header: 'Entrada (+)', value: (_p, _i, m) => (m && Number(m.entrada || 0) > 0 ? `+${formatNumK(m.entrada)}` : '—') },
      saida: { header: 'Saída (-)', value: (_p, _i, m) => (m && Number(m.saida || 0) > 0 ? `-${formatNumK(m.saida)}` : '—') },
      saldo_apos: { header: 'Saldo Pós Hist.', value: (_p, item, m) => (m ? formatNumK(m.saldo_apos) : formatNumK(item.saldo_final)) },
    };

    const colsValid = colsAtivas.filter((c) => Boolean(COL_META_GERAL[c]));
    const headers = ['Cód.', 'Produto', 'UND', 'Ini. / Final Real', ...colsValid.map((c) => COL_META_GERAL[c].header)];

    const rows: any[] = [];
    (kardexGeralData.produtos || []).forEach((item: any) => {
      const p = item.produto || {};
      const saldosResumo = `${formatNumK(item.saldo_inicial)} / ${formatNumK(item.saldo_final)}`;
      if (!item.movimentacoes || item.movimentacoes.length === 0) {
        rows.push([p.codigo, p.nome, p.unidade_medida, saldosResumo, ...colsValid.map((c) => COL_META_GERAL[c].value(p, item, null))]);
      } else {
        item.movimentacoes.forEach((m: any) => {
          rows.push([p.codigo, p.nome, p.unidade_medida, saldosResumo, ...colsValid.map((c) => COL_META_GERAL[c].value(p, item, m))]);
        });
      }
    });

    autoTable(doc, {
      startY: currentY,
      head: [headers],
      body: rows.length > 0 ? rows : [headers.map((_, idx) => (idx === 1 ? 'Nenhum produto movimentado para os filtros selecionados' : '—'))],
      theme: 'grid',
      margin: { left: 12, right: 12, bottom: 18 },
      styles: { fontSize: 6.8, cellPadding: 1.6, textColor: [30, 41, 59], overflow: 'linebreak' },
      headStyles: { fillColor: [0, 35, 125], textColor: [255, 255, 255], fontStyle: 'bold' },
      alternateRowStyles: { fillColor: [248, 250, 252] },
    });
  }

  drawInstitutionalFooters(doc, protocolo);
  const filename = `kardex_${modo}_${Date.now()}.pdf`;
  return finalizeJsPDF(doc, filename, titulo, mode);
}

// ============================================================================
// 10. RELATÓRIO DE INVENTÁRIO DO ESTOQUE (PDF — RESPEITA FILTROS E COLUNAS)
// ============================================================================
export const INVENTARIO_PDF_COLUNAS_DEFAULT = [
  'codigo',
  'produto',
  'grupo',
  'subgrupo',
  'lote',
  'validade',
  'unidade',
  'qtd_sistema',
  'qtd_fisica',
  'diferenca',
  'situacao_contagem',
];

export async function generateInventarioRelatorioPDF(params: {
  inventario: any;
  itens: any[];
  currentUser?: Usuario | null;
  activeUnidade?: EmpresaUnidade | null;
  colunasSelecionadas?: string[];
  filtrosDescricao?: string[];
  progressoResumo?: {
    total?: number;
    contados?: number;
    naoContados?: number;
    zeros?: number;
    conformes?: number;
    entradas?: number;
    saidas?: number;
  };
  mode?: PdfOutputMode;
}): Promise<PdfGeneratedDocument> {
  const {
    inventario,
    itens = [],
    currentUser,
    activeUnidade,
    colunasSelecionadas,
    filtrosDescricao = [],
    progressoResumo,
    mode = 'print',
  } = params;

  const colsAtivas = Array.isArray(colunasSelecionadas) && colunasSelecionadas.length > 0
    ? colunasSelecionadas
    : INVENTARIO_PDF_COLUNAS_DEFAULT;

  const orientation: 'portrait' | 'landscape' = colsAtivas.length > 7 ? 'landscape' : 'portrait';
  const doc = new jsPDF({
    orientation,
    unit: 'mm',
    format: 'a4',
  });

  const pageWidth = doc.internal.pageSize.getWidth();
  const titulo = `Relatório de Inventário do Estoque — ${inventario.codigo}`;
  const protocolo = inventario.codigo;

  let currentY = await drawInstitutionalHeader(doc, {
    titulo,
    subtitulo: `Centro de Custo: ${inventario.centro_custo_codigo || ''} - ${inventario.centro_custo_nome || ''}`,
    protocolo,
    activeUnidade,
    currentUser,
  });

  const resumoStr = progressoResumo
    ? `Total: ${progressoResumo.total ?? itens.length} | Contados: ${progressoResumo.contados ?? '—'} (Zeros: ${progressoResumo.zeros ?? 0}) | Não contados: ${progressoResumo.naoContados ?? '—'} | Conformes: ${progressoResumo.conformes ?? 0} | Div(+): ${progressoResumo.entradas ?? 0} | Div(-): ${progressoResumo.saidas ?? 0}`
    : `Itens exibidos neste relatório: ${itens.length}`;

  autoTable(doc, {
    startY: currentY,
    body: [
      ['Código do Inventário:', inventario.codigo, 'Data / Hora:', `${inventario.data || ''} ${inventario.hora || ''}`],
      ['Centro de Custo:', `${inventario.centro_custo_codigo || ''} - ${inventario.centro_custo_nome || ''}`, 'Situação:', inventario.finalizado === 1 ? 'FINALIZADO' : 'RASCUNHO EM ABERTO'],
      ['Responsável / Criador:', inventario.usuario_nome || currentUser?.nome || 'Não comprovada', 'Itens Exportados:', String(itens.length)],
      ['Resumo de Conferência:', { content: resumoStr, colSpan: 3 }],
      ...(filtrosDescricao.length > 0 ? [['Filtros Aplicados:', { content: filtrosDescricao.join(' | '), colSpan: 3 }]] : []),
      ['Observações:', { content: inventario.observacao || '—', colSpan: 3 }],
    ],
    theme: 'grid',
    margin: { left: 12, right: 12 },
    styles: { fontSize: 7.5, cellPadding: 2, textColor: [30, 41, 59] },
    columnStyles: {
      0: { fontStyle: 'bold', fillColor: [248, 250, 252], cellWidth: 38 },
      2: { fontStyle: 'bold', fillColor: [248, 250, 252], cellWidth: 34 },
    },
  });

  currentY = ((doc as any).lastAutoTable?.finalY || currentY + 35) + 5;

  const fmtQtd = (v: any) => {
    const n = Number(v || 0);
    return Number.isInteger(n) ? String(n) : n.toLocaleString('pt-BR', { minimumFractionDigits: 0, maximumFractionDigits: 4 });
  };

  const resolveSituacaoContagem = (it: any): string => {
    const dif = Number(it.quantidade_fisica || 0) - Number(it.quantidade_sistema || 0);
    const qFis = Number(it.quantidade_fisica || 0);
    if (it.contado === false) return 'Não contado';
    if (it.contado === null || it.contado === undefined) {
      if (Math.abs(dif) < 1e-6) return 'Não comprovada (sem dif.)';
      return dif > 0 ? 'Divergência (+)' : 'Divergência (-)';
    }
    if (qFis === 0) return dif < 0 ? 'Contado Zero (-)' : 'Contado Zero (=)';
    if (Math.abs(dif) < 1e-6) return 'Contado Conforme';
    return dif > 0 ? 'Divergência (+)' : 'Divergência (-)';
  };

  const COL_MAP: Record<string, { header: string; value: (it: any, dif: number) => string }> = {
    codigo: { header: 'Código', value: (it) => it.produto_codigo || '—' },
    produto: { header: 'Produto', value: (it) => it.produto_nome || '—' },
    grupo: { header: 'Grupo', value: (it) => it.grupo_nome || '—' },
    subgrupo: { header: 'Subgrupo', value: (it) => it.subgrupo_nome || '—' },
    lote: { header: 'Lote', value: (it) => it.numero_lote || 'S/ LOTE' },
    validade: { header: 'Validade', value: (it) => (it.data_validade ? String(it.data_validade).slice(0, 10).split('-').reverse().join('/') : '—') },
    unidade: { header: 'UND', value: (it) => it.unidade_medida || '—' },
    qtd_sistema: { header: 'Saldo Ref.', value: (it) => fmtQtd(it.quantidade_sistema) },
    qtd_fisica: { header: 'Contagem Física', value: (it) => (it.contado === false ? '— (Não cont.)' : fmtQtd(it.quantidade_fisica)) },
    diferenca: { header: 'Diferença', value: (it, dif) => (it.contado === false ? '0 (Preserv.)' : (dif > 0 ? `+${fmtQtd(dif)}` : fmtQtd(dif))) },
    situacao_contagem: { header: 'Status Conferência', value: (it) => resolveSituacaoContagem(it) },
  };

  const validCols = colsAtivas.filter((c) => Boolean(COL_MAP[c]));
  const headRow = validCols.map((c) => COL_MAP[c].header);
  const rows = itens.map((it: any) => {
    const dif = Number(it.quantidade_fisica || 0) - Number(it.quantidade_sistema || 0);
    return validCols.map((c) => COL_MAP[c].value(it, dif));
  });

  autoTable(doc, {
    startY: currentY,
    head: [headRow],
    body: rows.length > 0 ? rows : [headRow.map((_, idx) => (idx === 1 ? 'Nenhum item encontrado para os filtros aplicados' : '—'))],
    theme: 'grid',
    margin: { left: 12, right: 12, bottom: 18 },
    styles: {
      fontSize: validCols.length > 8 ? 6.8 : 7.3,
      cellPadding: 1.6,
      textColor: [30, 41, 59],
      overflow: 'linebreak',
    },
    headStyles: { fillColor: [13, 148, 136], textColor: [255, 255, 255], fontStyle: 'bold' },
    alternateRowStyles: { fillColor: [248, 250, 252] },
  });

  drawInstitutionalFooters(doc, protocolo);
  const filename = `inventario_${String(inventario.codigo || 'relatorio').toLowerCase()}_${Date.now()}.pdf`;
  return finalizeJsPDF(doc, filename, titulo, mode);
}






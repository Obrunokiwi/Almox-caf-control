export type PerfilUsuario = 'admin' | 'ti_dpo' | 'almoxarife' | 'requisitante';
export type TipoProduto = 'consumivel' | 'nao_consumivel';
export type TipoArea = 'almoxarifado' | 'farmacia';
export type UnidadeMedida = 
  | 'UN' 
  | 'UI' 
  | 'RO' 
  | 'PC' 
  | 'BOBINA' 
  | 'MT' 
  | 'CA' 
  | 'RESMA' 
  | 'GL' 
  | 'FR' 
  | 'LT' 
  | 'PCT' 
  | 'KIT' 
  | 'BIS' 
  | 'CT' 
  | 'CX' 
  | 'KG' 
  | 'L' 
  | 'AMP' 
  | 'ROLO' 
  | string;

export interface GrupoAreaResumo {
  area_sigla: string;
  area_nome: string;
  ativos: number;
  inativos: number;
  total: number;
  historicos_excluidos: number;
  listas_reposicao?: number;
}

export interface GrupoProduto {
  id: number;
  codigo?: string | null;
  nome: string;
  tipo_padrao: TipoProduto;
  area_id_sugerida?: number | null;
  ativo: number;
  total_produtos?: number;
  total_produtos_ativos?: number;
  total_produtos_inativos?: number;
  total_produtos_global?: number;
  total_historicos_global?: number;
  total_listas_reposicao_global?: number;
  total_subgrupos?: number;
  areas_afetadas?: string[];
  por_area?: GrupoAreaResumo[];
}

export interface SubgrupoProduto {
  id: number;
  grupo_id?: number | null;
  grupo_nome?: string | null;
  grupo_codigo?: string | null;
  codigo?: string | null;
  nome: string;
  ativo: number;
  total_produtos?: number;
  total_produtos_ativos?: number;
  total_produtos_inativos?: number;
  total_produtos_global?: number;
  total_historicos_global?: number;
  areas_afetadas?: string[];
  por_area?: GrupoAreaResumo[];
}

export interface ProdutoTransferenciaItem {
  id: number;
  area_sigla: string;
  area_nome: string;
  codigo: string;
  nome: string;
  descricao?: string | null;
  grupo_id: number | null;
  grupo_nome?: string | null;
  grupo_codigo?: string | null;
  subgrupo_id: number | null;
  subgrupo_nome?: string | null;
  unidade_medida: string;
  tipo: TipoProduto;
  ativo: number;
  version_signature: string;
}
export type StatusRequisicao = 
  | 'aguardando_atendimento'
  | 'em_separacao'
  | 'atendida'
  | 'nao_atendida'
  | 'pendente' 
  | 'aprovada_atendida' 
  | 'rejeitada' 
  | 'cancelada';
export type PrioridadeRequisicao = 'normal' | 'urgente';
export type StatusEmprestimo = 'emprestado' | 'devolvido' | 'atrasado';
export type TipoMovimentacao = 'entrada' | 'saida' | 'estorno_entrada' | 'estorno_saida';
export type TipoEntidadeFornecedor = 'fornecedor_comercial' | 'entidade_parceira';
export type TipoEmprestimoInstitucional = 'recebido' | 'concedido';
export type StatusEmprestimoInstitucional = 'rascunho' | 'pendente_devolucao' | 'quitado' | 'cancelado';

export type MotivoSaidaDiversa =
  | 'Quebra'
  | 'Saída por Vencimento/Descarte'
  | 'Vencimento/Descarte'
  | 'Avaria/Quebra'
  | 'Perda/Extravio'
  | 'Ajuste de Inventário (-)'
  | 'Doação/Empréstimo Concedido'
  | 'Empréstimo Concedido a Terceiros'
  | 'Devolução de Empréstimo a Terceiros'
  | 'Consumo';

export type MotivoEntradaDiversa =
  | 'Devolução de Setor'
  | 'Ajuste de Inventário (+)'
  | 'Doação Recebida'
  | 'Devolução de Empréstimo entre Entidades'
  | 'Entrada por Empréstimo Recebido'
  | 'Recebimento de Devolução de Empréstimo';

export interface Area {
  id: number;
  sigla: string; // 'ALM', 'CAF'
  nome: string; // 'Almoxarifado', 'CAF'
  arquivo_db: string; // 'almoxarifado.db', 'caf.db'
  descricao?: string | null;
  ativa: number;
  criada_em: string;
  total_produtos?: number;
  total_movimentacoes?: number;
}

export interface EmpresaUnidade {
  id: number;
  codigo: string;
  nome: string;
  cnpj?: string | null;
  endereco?: string | null;
  cidade?: string | null;
  uf?: string | null;
  ativo: number;
  criado_em: string;
}

export interface CentroCusto {
  id: number;
  codigo: string;
  nome: string;
  departamento: string;
  responsavel: string;
  empresa_id?: number | null;
  empresa_nome?: string;
  ativo: number;
  criado_em: string;
}

export interface Usuario {
  id: number;
  codigo?: string | null;
  nome: string;
  login: string;
  cpf?: string | null;
  email?: string | null;
  perfil: PerfilUsuario;
  centro_custo_id: number | null;
  centro_custo_nome?: string;
  centro_custo_codigo?: string;
  empresa_id?: number | null;
  empresa_nome?: string;
  ativo: number;
  status_autorizacao?: 'aprovado' | 'pendente' | 'rejeitado';
  criado_em: string;
  ultimo_acesso?: string | null;
  permissoes?: string[];
  cargo_nome?: string | null;
  usando_senha_padrao?: boolean;
  modulos?: string[];
  areas_liberadas?: Area[];
  area_ids?: number[];
  area_id?: number;
  area_sigla?: string;
  area_nome?: string;
  area_ativa?: Area;
}

export type ModuloChave =
  | 'fornecedores'
  | 'produtos'
  | 'saldo-estoque'
  | 'kardex'
  | 'lista-compras'
  | 'entradas'
  | 'movimentacoes'
  | 'inventario'
  | 'consumo'
  | 'emprestimos'
  | 'requisicoes'
  | 'aprovacao-requisicoes'
  | 'centros-custo'
  | 'unidades-medida'
  | 'areas'
  | 'usuarios'
  | 'relatorios'
  | 'relatorios-outras-areas'
  | 'dashboard'
  | 'perfil'
  | 'importacao-cadastros'
  | 'backup'
  | 'documentacao'
  | string;

export interface ModuloInfo {
  chave: ModuloChave;
  nome: string;
  descricao: string;
  categoria?: 'operacional' | 'gestao' | 'sistema';
}

export const MODULOS_SISTEMA: ModuloInfo[] = [
  { chave: 'dashboard', nome: 'Dashboard BI', descricao: 'Painel analítico de indicadores, evolução mensal, Curva ABC e validade FEFO', categoria: 'gestao' },
  { chave: 'fornecedores', nome: 'Fornecedores / Entidades', descricao: 'Cadastro de fornecedores comerciais e hospitais parceiros da área', categoria: 'operacional' },
  { chave: 'produtos', nome: 'Produtos / Catálogo', descricao: 'Catálogo de materiais, insumos, medicamentos, código único e lotes', categoria: 'operacional' },
  { chave: 'saldo-estoque', nome: 'Consulta de Saldo em Estoque', descricao: 'Conferência de saldos físicos, valores e lotes FEFO da área ativa', categoria: 'operacional' },
  { chave: 'kardex', nome: 'Kardex do Produto', descricao: 'Extrato analítico e movimentações físicas/financeiras em ordem cronológica', categoria: 'operacional' },
  { chave: 'lista-compras', nome: 'Lista de Compras / Reposição', descricao: 'Relatório gerencial de reposição baseado no consumo e saldo atual', categoria: 'operacional' },
  { chave: 'entradas', nome: 'Entrada por Nota Fiscal', descricao: 'Lançamento de notas fiscais, recebimento e rastreabilidade de lotes', categoria: 'operacional' },
  { chave: 'movimentacoes', nome: 'Movimentações Diversas', descricao: 'Devoluções de setor, ajustes, perdas e saídas por vencimento', categoria: 'operacional' },
  { chave: 'inventario', nome: 'Inventário do Estoque', descricao: 'Contagem física, auditoria e conciliação direta de saldos da área', categoria: 'operacional' },
  { chave: 'consumo', nome: 'Consumo Direto (Baixa por Consumo)', descricao: 'Saída direta de material sem requisição prévia na área ativa', categoria: 'operacional' },
  { chave: 'emprestimos', nome: 'Empréstimos entre Entidades', descricao: 'Empréstimos recebidos/concedidos e devoluções entre hospitais', categoria: 'operacional' },
  { chave: 'requisicoes', nome: 'Requisição', descricao: 'Abertura e acompanhamento de pedidos de insumos pelos centros de custo', categoria: 'operacional' },
  { chave: 'aprovacao-requisicoes', nome: 'Aprovação de Requisições', descricao: 'Análise técnica, triagem, ajuste de quantidades e baixa FEFO', categoria: 'gestao' },
  { chave: 'centros-custo', nome: 'Centros de Custo', descricao: 'Departamentos, setores hospitalares e unidades assistenciais', categoria: 'gestao' },
  { chave: 'unidades-medida', nome: 'Navegação e Permissões (Unidades)', descricao: 'Gestão compartilhada de unidades de medida e padronização do catálogo', categoria: 'sistema' },
  { chave: 'areas', nome: 'Áreas Operacionais', descricao: 'Gestão de áreas independentes do sistema (Almoxarifado, CAF e novas áreas)', categoria: 'sistema' },
  { chave: 'usuarios', nome: 'Usuário', descricao: 'Gestão de operadores, áreas liberadas e permissões por módulo', categoria: 'sistema' },
  { chave: 'relatorios', nome: 'Relatórios & Construtor Dinâmico', descricao: 'Construtor dinâmico de relatórios, Curva ABC, PDF e planilhas', categoria: 'gestao' },
  { chave: 'relatorios-outras-areas', nome: 'Relatórios de Outras Áreas', descricao: 'Consulta e exportação somente leitura de relatórios de outras áreas autorizadas', categoria: 'gestao' },
  { chave: 'perfil', nome: 'Perfil', descricao: 'Dados do operador autenticado, preferências e sessões', categoria: 'sistema' },
  { chave: 'importacao-cadastros', nome: 'Importação de Cadastros', descricao: 'Importação em lote de produtos e fornecedores (.xlsx, .csv)', categoria: 'sistema' },
  { chave: 'backup', nome: 'Backup / Exportar Dados', descricao: 'Download seguro do SQLite, dumps SQL e cópias de segurança', categoria: 'sistema' },
  { chave: 'documentacao', nome: 'Arquitetura & DDL', descricao: 'Documentação técnica da arquitetura e scripts SQL do sistema', categoria: 'sistema' },
];

export const MODULOS_PADRAO_PERFIL: Record<PerfilUsuario, ModuloChave[]> = {
  admin: MODULOS_SISTEMA.map((m) => m.chave),
  ti_dpo: MODULOS_SISTEMA.map((m) => m.chave),
  almoxarife: [
    'dashboard', 'fornecedores', 'produtos', 'saldo-estoque', 'kardex', 'lista-compras', 'entradas', 'movimentacoes',
    'inventario', 'consumo', 'emprestimos', 'requisicoes', 'aprovacao-requisicoes',
    'centros-custo', 'unidades-medida', 'areas', 'relatorios', 'relatorios-outras-areas', 'perfil', 'documentacao'
  ],
  requisitante: [
    'requisicoes', 'relatorios', 'perfil'
  ],
};

export interface LogAcesso {
  id: number;
  usuario_id?: number | null;
  login: string;
  nome?: string | null;
  perfil?: string | null;
  ip?: string | null;
  acao: string;
  detalhes?: string | null;
  data_hora: string;
}

export interface ProdutoFornecedor {
  id: number;
  produto_id: number;
  fornecedor_id: number;
  fornecedor_codigo?: string;
  fornecedor_razao_social?: string;
  fornecedor_nome_fantasia?: string | null;
  fornecedor_cnpj?: string | null;
  marca?: string | null;
  nomenclatura_fornecedor?: string | null;
  codigo_referencia_fornecedor?: string | null;
  ultimo_valor_unitario?: number | null;
  ultima_compra?: string | null;
  criado_em?: string;
}

export interface Fornecedor {
  id: number;
  codigo: string;
  razao_social: string;
  nome_fantasia?: string | null;
  cnpj?: string | null;
  tipo_entidade?: TipoEntidadeFornecedor;
  inscricao_estadual?: string | null;
  telefone?: string | null;
  email?: string | null;
  contato_responsavel?: string | null;
  endereco?: string | null;
  cidade?: string | null;
  uf?: string | null;
  observacoes?: string | null;
  ativo: number;
  criado_em: string;
  total_produtos_vinculados?: number;
  total_entradas?: number;
}

export interface LoteEstoque {
  id: number;
  produto_id: number;
  area_id?: number;
  area_nome?: string;
  produto_codigo?: string;
  produto_nome?: string;
  unidade_medida?: string;
  numero_lote: string;
  data_validade?: string | null;
  quantidade_inicial?: number;
  quantidade_atual: number;
  fornecedor_id?: number | null;
  fornecedor_nome?: string | null;
  documento_referencia?: string | null;
  marca?: string | null;
  nomenclatura_fornecedor?: string | null;
  criado_em?: string;
  dias_para_vencer?: number | null;
  status_validade?: 'vencido' | 'critico_30d' | 'alerta_60d' | 'atencao_90d' | 'regular' | 'sem_validade';
  ja_dispensado?: number;
}

export interface Produto {
  id: number;
  codigo: string;
  nome: string;
  descricao?: string | null;
  area_id: number; // 1 = Almoxarifado, 2 = Farmácia
  area_codigo?: string;
  area_nome?: string;
  grupo_id?: number | null;
  grupo_codigo?: string | null;
  grupo_nome?: string | null;
  subgrupo_id?: number | null;
  subgrupo_codigo?: string | null;
  subgrupo_nome?: string | null;
  unidade_medida: UnidadeMedida;
  tipo: TipoProduto;
  controla_validade?: number;
  estoque_minimo: number;
  estoque_maximo: number;
  quantidade_atual: number;
  quantidade_bloqueada_vencida?: number;
  quantidade_disponivel_valida?: number;
  valor_unitario?: number | null;
  custo_unitario?: number | null;
  localizacao?: string | null;
  ativo: number;
  criado_em: string;
  fornecedores_vinculados?: ProdutoFornecedor[];
  lotes?: LoteEstoque[];
}

export type StatusItemRequisicao = 'pendente' | 'aprovado' | 'negado';

export type AcaoHistoricoRequisicao =
  | 'criacao_requisicao'
  | 'inclusao_item'
  | 'aprovacao_item'
  | 'negacao_item'
  | 'aprovacao_total'
  | 'aprovacao_parcial'
  | 'separacao_estoque'
  | 'entrega_material'
  | 'alteracao_status'
  | 'rejeicao_total'
  | 'cancelamento'
  | 'alteracao_prioridade'
  | 'devolucao_setor'
  | 'reabertura'
  | 'salvar_rascunho'
  | 'edicao_item';

export interface LoteDispensado {
  lote_id: number;
  numero_lote: string;
  data_validade?: string | null;
  quantidade: number;
}

export interface ItemRequisicao {
  id: number;
  requisicao_id: number;
  produto_id: number;
  lote_id?: number | null;
  numero_lote?: string | null;
  data_validade?: string | null;
  quantidade_solicitada: number;
  quantidade_atendida: number;
  status_item?: StatusItemRequisicao;
  analisado_por_id?: number | null;
  analisado_por_nome?: string | null;
  analisado_por_login?: string | null;
  analisado_por_perfil?: PerfilUsuario | null;
  data_analise?: string | null;
  motivo_decisao?: string | null;
  produto_codigo?: string;
  produto_nome?: string;
  unidade_medida?: string;
  tipo?: string;
  saldo_atual_estoque?: number;
  valor_unitario?: number;
  lotes_atendidos?: LoteDispensado[];
  lotes_disponiveis?: LoteEstoque[];
  ja_teve_baixa?: boolean;
  saldo_baixado_estoque?: number;
  lotes_baixados?: LoteDispensado[];
}

export interface HistoricoRequisicao {
  id: number;
  requisicao_id: number;
  item_requisicao_id?: number | null;
  produto_id?: number | null;
  produto_codigo?: string | null;
  produto_nome?: string | null;
  unidade_medida?: string | null;
  usuario_id: number;
  usuario_nome: string;
  usuario_login: string;
  usuario_perfil: PerfilUsuario;
  acao: AcaoHistoricoRequisicao;
  status_anterior?: string | null;
  status_novo?: string | null;
  quantidade_solicitada?: number | null;
  quantidade_atendida?: number | null;
  detalhes: string;
  justificativa?: string | null;
  data_registro: string;
}

export interface Requisicao {
  id: number;
  numero_requisicao: string;
  area_id: number; // 1 = Almoxarifado, 2 = Farmácia
  area_codigo?: string;
  area_nome?: string;
  centro_custo_id: number;
  solicitante_id: number;
  almoxarife_id: number | null;
  data_solicitacao: string;
  data_atendimento: string | null;
  status: StatusRequisicao;
  prioridade?: PrioridadeRequisicao;
  motivo_rejeicao: string | null;
  observacao: string | null;
  centro_custo_codigo?: string;
  centro_custo_nome?: string;
  centro_custo_depto?: string;
  solicitante_nome?: string;
  solicitante_login?: string;
  almoxarife_nome?: string | null;
  total_itens?: number;
  itens_aprovados?: number;
  itens_negados?: number;
  total_eventos_historico?: number;
  estoque_ja_baixado?: boolean;
  itens?: ItemRequisicao[];
  historico?: HistoricoRequisicao[];
}

export interface ItemConsumo {
  id?: number;
  consumo_id?: number;
  produto_id: number;
  produto_codigo?: string;
  produto_nome?: string;
  unidade_medida?: string;
  lote_id: number;
  numero_lote: string;
  data_validade?: string | null;
  quantidade: number;
  custo_unitario?: number;
  valor_total?: number;
}

export interface Consumo {
  id: number;
  numero_consumo: string; // Ex: CONS-ALM-2026-0001 ou CONS-FAR-2026-0001
  area_id: number;
  area_codigo?: string;
  area_nome?: string;
  centro_custo_id: number;
  centro_custo_nome?: string;
  centro_custo_codigo?: string;
  responsavel_recebimento: string;
  usuario_id: number;
  usuario_nome?: string;
  observacao?: string | null;
  data_consumo: string;
  criado_em: string;
  total_itens?: number;
  valor_total?: number;
  estornado?: boolean | number;
  itens?: ItemConsumo[];
}

export interface Emprestimo {
  id: number;
  codigo_emprestimo?: string;
  produto_id: number;
  quantidade: number;
  centro_custo_id: number;
  solicitante_id: number;
  almoxarife_liberacao_id: number;
  almoxarife_recebimento_id?: number | null;
  data_emprestimo: string;
  data_prevista_devolucao: string;
  data_devolucao?: string | null;
  status: StatusEmprestimo;
  condicao_saida?: string | null;
  condicao_devolucao?: string | null;
  observacao: string | null;
  produto_codigo?: string;
  produto_nome?: string;
  unidade_medida?: string;
  centro_custo_codigo?: string;
  centro_custo_nome?: string;
  solicitante_nome?: string;
  almoxarife_liberacao_nome?: string;
  almoxarife_recebimento_nome?: string | null;
}

export interface ItemEmprestimoInstitucional {
  id: number;
  emprestimo_id: number;
  produto_id: number;
  produto_codigo?: string;
  produto_nome?: string;
  unidade_medida?: string;
  lote_id?: number | null;
  numero_lote?: string | null;
  data_validade?: string | null;
  quantidade: number;
  quantidade_devolvida: number;
  valor_unitario?: number;
  custo_unitario?: number;
  valor_total?: number;
}

export interface EmprestimoInstitucional {
  id: number;
  numero_documento: string;
  area_id?: number;
  tipo: TipoEmprestimoInstitucional; // 'recebido' | 'concedido'
  entidade_id: number;
  entidade_codigo?: string;
  entidade_nome?: string;
  entidade_nome_fantasia?: string | null;
  entidade_cnpj?: string | null;
  entidade_tipo?: TipoEntidadeFornecedor;
  data_operacao: string;
  data_prevista_devolucao?: string | null;
  data_quitacao?: string | null;
  status: StatusEmprestimoInstitucional; // 'pendente_devolucao' | 'quitado'
  responsavel_almoxarifado_id: number;
  responsavel_almoxarifado_nome?: string;
  responsavel_entidade_nome?: string | null;
  observacao?: string | null;
  valor_total?: number;
  itens?: ItemEmprestimoInstitucional[];
}

export interface Movimentacao {
  id: number;
  tipo: TipoMovimentacao;
  motivo_diverso?: string | null;
  area_id?: number;
  produto_id: number;
  lote_id?: number | null;
  quantidade: number;
  centro_custo_id: number | null;
  fornecedor_id?: number | null;
  emprestimo_institucional_id?: number | null;
  requisicao_id?: number | null;
  consumo_id?: number | null;
  usuario_id: number;
  responsavel_nome?: string | null;
  documento_referencia: string | null;
  numero_lote?: string | null;
  data_validade?: string | null;
  valor_unitario?: number | null;
  marca?: string | null;
  nomenclatura_fornecedor?: string | null;
  observacao: string | null;
  data_movimentacao: string;
  produto_codigo?: string;
  produto_nome?: string;
  unidade_medida?: string;
  produto_tipo?: string;
  centro_custo_codigo?: string;
  centro_custo_nome?: string;
  fornecedor_codigo?: string | null;
  fornecedor_nome?: string | null;
  fornecedor_cnpj?: string | null;
  fornecedor_tipo?: string | null;
  usuario_nome?: string;
  usuario_perfil?: string;
}

export interface DashboardStats {
  kpis: {
    itens_estoque_baixo: number;
    requisicoes_pendentes: number;
    emprestimos_ativos: number;
    emprestimos_atrasados: number;
    emprestimos_institucionais_pendentes?: number;
    lotes_vencidos?: number;
    lotes_critico_30d?: number;
    lotes_alerta_60d?: number;
    lotes_atencao_90d?: number;
    total_produtos: number;
    total_requisicoes_mes?: number;
    total_valor_estoque?: number;
  };
  consumo_centros_custo: Array<{
    id: number;
    codigo: string;
    nome: string;
    total_movimentacoes: number;
    total_unidades: number;
  }>;
  produtos_criticos: Produto[];
  lotes_alerta_validade?: LoteEstoque[];
  ultimas_movimentacoes: Movimentacao[];
}

export interface RelatorioFiltros {
  tipo_relatorio: string;
  data_inicio?: string;
  data_fim?: string;
  centro_custo_id?: number;
  produto_id?: number;
  status?: string;
  tipo_produto?: string;
}

export interface ItemInventario {
  id?: number;
  inventario_id?: number;
  produto_id: number;
  lote_id?: number | null;
  numero_lote?: string | null;
  data_validade?: string | null;
  quantidade_sistema: number;
  quantidade_fisica: number;
  diferenca: number;
  // Campos visuais enriquecidos
  produto_codigo?: string;
  produto_nome?: string;
  unidade_medida?: string;
  produto_tipo?: string;
  grupo_id?: number | null;
  grupo_nome?: string | null;
  subgrupo_id?: number | null;
  subgrupo_nome?: string | null;
  contado?: boolean | null;
  contado_em?: string | null;
  contado_por_nome?: string | null;
}

export interface InventarioEstoque {
  id: number;
  codigo: string;
  data: string;
  hora: string;
  empresa_id?: number | null;
  empresa_codigo?: string;
  empresa_nome?: string;
  centro_custo_id: number;
  centro_custo_codigo?: string;
  centro_custo_nome?: string;
  zera_por_lote: number;
  zera_nao_listados: number;
  observacao?: string | null;
  finalizado: number; // 0 = NÃO, 1 = SIM
  usuario_id: number;
  usuario_nome?: string;
  criado_em: string;
  itens?: ItemInventario[];
  total_itens?: number;
}

export type SituacaoNotaFiscal = 'ABERTA' | 'FECHADA';

export interface NotaFiscalItem {
  id?: number;
  movimentacao_id?: number;
  produto_id: number;
  produto_codigo: string;
  produto_nome: string;
  unidade_medida: string;
  numero_lote?: string | null;
  data_validade?: string | null;
  quantidade: number;
  marca?: string | null;
  nomenclatura_fornecedor?: string | null;
  valor_unitario?: number | null;
  lote_id?: number | null;
  saldo_atual_lote?: number;
  saldo_atual_produto?: number;
  consumido_lote?: number;
  consumo_historico_lote?: number;
  consumo_anterior_lote?: number;
  consumo_posterior_lote?: number;
  consumo_concorrente_lote?: number;
  quantidade_minima_permitida?: number;
  pode_remover_item?: boolean;
  rastreabilidade_completa_nf?: boolean;
  motivo_limitacao_rastreabilidade?: string | null;
}

export interface HistoricoNotaFiscal {
  id: number;
  nota_fiscal_id: number;
  usuario_id: number;
  usuario_nome?: string;
  acao: string;
  detalhes: string;
  data_registro: string;
}

export interface AchadoInconsistenciaNota {
  tipo:
    | 'movimentacao_sem_vinculo_nf'
    | 'nota_sem_itens_ativos'
    | 'grupo_estornado_e_removido_sem_ativo'
    | 'estorno_entrada_excedente';
  produto_id?: number | null;
  lote_id?: number | null;
  movimentacoes_ids: number[];
  quantidade_afetada: number;
  detalhes: string;
}

export interface DiagnosticoInconsistenciaNota {
  nota_fiscal_id: number;
  numero_documento: string | null;
  inconsistente: boolean;
  somente_leitura: true;
  achados: AchadoInconsistenciaNota[];
}

export interface NotaFiscal {
  id: number;
  numero_documento: string;
  fornecedor_id?: number | null;
  fornecedor_nome?: string | null;
  fornecedor_codigo?: string | null;
  fornecedor_cnpj?: string | null;
  centro_custo_id?: number | null;
  centro_custo_nome?: string | null;
  centro_custo_codigo?: string | null;
  usuario_id: number;
  responsavel_nome: string;
  observacao?: string | null;
  data_emissao: string;
  situacao: SituacaoNotaFiscal;
  fechada_em?: string | null;
  fechada_por?: number | null;
  fechada_por_nome?: string | null;
  total_itens?: number;
  valor_total?: number;
  itens?: NotaFiscalItem[];
  historico?: HistoricoNotaFiscal[];
  diagnostico_inconsistencias?: DiagnosticoInconsistenciaNota;
}

export interface BIComparacaoMetrica {
  atual: number | null;
  anterior: number | null;
  variacao_pct: number | null;
  tem_base: boolean;
}

export interface BIIndicadorFormula {
  indicador: string;
  numerador: string;
  denominador: string;
  status_considerados: string;
  referencia_temporal: string;
  observacao?: string;
}

export interface BICampoIndisponivel {
  disponivel: false;
  mensagem: string;
  motivo_tecnico: string;
}

export interface DashboardBIData {
  area_sigla: string;
  periodo: {
    data_inicio: string;
    data_fim: string;
    periodo_anterior_inicio: string;
    periodo_anterior_fim: string;
    dias_periodo: number;
    granularidade_solicitada?: 'auto' | 'diario' | 'semanal' | 'mensal' | 'anual';
    granularidade_aplicada?: 'diario' | 'semanal' | 'mensal' | 'anual';
  };
  filtros_aplicados: {
    grupo_id: number | null;
    subgrupo_id: number | null;
    centro_custo_id: number | null;
    fornecedor_id: number | null;
    status_requisicao: string | null;
    prioridade: string | null;
    faixa_vencimento: string | null;
    classificacao_avaliacao: string | null;
    granularidade?: string | null;
  };
  kpis: {
    // Posição instantânea atual (não representa saldo histórico da data final do filtro)
    valor_estoque_atual: number;
    total_produtos_ativos: number;
    total_unidades_estoque: number;
    itens_estoque_baixo: number;
    itens_abaixo_minimo: number;
    itens_zerados: number;
    produtos_situacao_critica: number;
    indice_criticidade_pct: number | null;
    indice_criticidade_abastecimento_pct: number | null;
    indice_criticidade_validade_pct: number | null;
    lotes_criticos_validade_count: number;
    total_lotes_validade_monitorados: number;
    // Movimentações reais do Kardex no período selecionado
    valor_entradas_periodo: number;
    qtd_entradas_periodo: number;
    valor_saidas_periodo: number;
    qtd_saidas_periodo: number;
    qtd_saidas_requisicoes: number;
    qtd_saidas_manuais: number;
    devolucoes_estornos_qtd: number;
    // Divergências entre requisições e Kardex (nunca misturadas aos saldos reais do Kardex)
    divergencias_itens_count: number;
    divergencias_valor_estimado: number;
    // Requisições no período selecionado (em_separacao NÃO é contabilizada como entregue!)
    requisicoes_total: number;
    requisicoes_atendidas: number;
    requisicoes_entregues_comprovadas: number;
    requisicoes_concluidas_legado: number;
    requisicoes_abertas: number;
    requisicoes_aguardando: number;
    requisicoes_em_analise: number;
    requisicoes_em_separacao: number;
    requisicoes_pendentes: number;
    requisicoes_nao_atendidas: number;
    requisicoes_canceladas: number;
    atendimentos_integrais: number;
    atendimentos_parciais: number;
    taxa_atendimento_pct: number | null;
    taxa_atendimento_integral_pct: number | null;
    taxa_conclusao_pct: number | null;
    tempo_medio_atendimento_horas: number | null;
    // Recebimentos
    notas_fechadas: number;
    notas_abertas: number;
    valor_recebimentos_fechados: number;
    valor_notas_abertas: number;
    // Validade FEFO (posição atual de lotes com saldo > 0)
    lotes_vencidos: number;
    lotes_critico_30d: number;
    lotes_alerta_60d: number;
    lotes_atencao_90d: number;
    lotes_regulares_acima_90d: number;
    lotes_sem_validade: number;
    valor_lotes_vencidos: number;
    valor_em_risco_30d: number;
    valor_em_risco_60d: number;
    valor_em_risco_90d: number;
  };
  comparacao_periodo_anterior: {
    tem_movimentacao_anterior: boolean;
    valor_entradas: BIComparacaoMetrica;
    qtd_entradas: BIComparacaoMetrica;
    valor_saidas: BIComparacaoMetrica;
    qtd_saidas: BIComparacaoMetrica;
    requisicoes_total: BIComparacaoMetrica;
    taxa_atendimento_pct: BIComparacaoMetrica;
    tempo_medio_atendimento_horas: BIComparacaoMetrica;
    valor_recebimentos: BIComparacaoMetrica;
    qualidade_media: BIComparacaoMetrica;
  };
  divergencias_movimentacao: {
    observacao_metodologica: string;
    total_itens_divergentes: number;
    total_requisicoes_divergentes: number;
    qtd_sem_movimentacao_kardex: number;
    qtd_diferenca_parcial: number;
    quantidade_impacto_estimado: number;
    valor_impacto_estimado: number;
    itens_preview: Array<{
      requisicao_id: number;
      numero_requisicao: string;
      status: string;
      data_referencia: string;
      centro_custo_nome: string;
      produto_id: number;
      produto_codigo: string;
      produto_nome: string;
      quantidade_requisicao: number;
      quantidade_kardex_liquida: number;
      diferenca_estimada: number;
      valor_estimado: number;
      tipo_divergencia: 'sem_movimentacao_kardex' | 'divergencia_quantidade';
    }>;
  };
  operacao: {
    total_requisicoes: number;
    requisicoes_concluidas: number;
    requisicoes_entregues_comprovadas: number;
    requisicoes_concluidas_legado_sem_entrega: number;
    requisicoes_abertas: number;
    requisicoes_aguardando: number;
    requisicoes_em_analise: number;
    requisicoes_em_separacao: number;
    requisicoes_aguardando_entrega: number;
    atendimentos_integrais: number;
    atendimentos_parciais: number;
    requisicoes_nao_atendidas: number;
    requisicoes_canceladas: number;
    taxa_atendimento_integral_pct: number | null;
    taxa_conclusao_pct: number | null;
    tempo_medio_atendimento_horas: number | null;
    tempo_medio_separacao_horas: number | null;
    tempo_medio_entrega_comprovada_horas: number | null;
    qtd_linhas_itens_solicitados: number;
    qtd_linhas_itens_atendidos: number;
    qtd_unidades_solicitadas: number;
    qtd_unidades_atendidas: number;
    qtd_unidades_entregues: number;
    qtd_unidades_em_separacao: number;
    taxa_atendimento_unidades_pct: number | null;
    nota_metodologica_legado: string;
    distribuicao_status: Array<{
      status: string;
      label: string;
      categoria: 'aberta' | 'concluida' | 'nao_concluida' | 'cancelada';
      quantidade: number;
      percentual: number;
    }>;
    distribuicao_prioridade: Array<{
      prioridade: string;
      label: string;
      quantidade: number;
      percentual: number;
    }>;
    evolucao_mensal_requisicoes: Array<{
      ano_mes: string;
      mes_label: string;
      total: number;
      concluidas: number;
      integrais: number;
      parciais: number;
      em_separacao: number;
      aguardando: number;
      nao_atendidas: number;
      canceladas: number;
      tempo_medio_horas: number | null;
    }>;
    ranking_setores_demanda: Array<{
      centro_custo_id: number;
      codigo: string;
      nome: string;
      departamento: string;
      total_requisicoes: number;
      concluidas: number;
      abertas: number;
      unidades_solicitadas: number;
      unidades_atendidas: number;
      valor_consumido: number;
    }>;
    formulas: BIIndicadorFormula[];
  };
  criticidade: {
    produtos_ativos: number;
    produtos_zerados: number;
    produtos_abaixo_minimo: number;
    produtos_situacao_critica: number;
    lotes_vencidos_com_saldo: number;
    lotes_vencer_30d: number;
    lotes_vencer_31_60d: number;
    lotes_vencer_61_90d: number;
    lotes_regulares_acima_90d: number;
    lotes_sem_validade_com_saldo: number;
    valor_lotes_vencidos: number;
    valor_em_risco_vencimento: number;
    valor_em_risco_90d: number;
    indice_criticidade_pct: number | null;
    formula_indice_criticidade: string;
    indice_criticidade_abastecimento_pct: number | null;
    formula_indice_abastecimento: string;
    indice_criticidade_validade_pct: number | null;
    lotes_vencidos_monitorados: number;
    lotes_vencer_30d_monitorados: number;
    lotes_criticos_validade_num: number;
    total_lotes_validade_monitorados: number;
    lotes_excluidos_sem_validade_ou_placeholder: number;
    formula_indice_validade: string;
    distribuicao_faixas_validade: Array<{
      faixa: string;
      label: string;
      qtd_lotes: number;
      qtd_produtos_distintos: number;
      quantidade_unidades: number;
      valor_financeiro: number;
    }>;
    projecao_mensal_vencimentos: Array<{
      ano_mes: string;
      mes_label: string;
      qtd_lotes: number;
      quantidade_unidades: number;
      valor_em_risco: number;
    }>;
    detalhamento_por_grupo: Array<{
      grupo_id: number | null;
      grupo_nome: string;
      produtos_ativos: number;
      produtos_zerados: number;
      produtos_abaixo_minimo: number;
      lotes_risco_60d: number;
      valor_estoque: number;
      valor_em_risco_60d: number;
    }>;
  };
  recebimentos_fornecedores: {
    referencia_temporal_utilizada: string;
    total_recebimentos: number;
    total_notas_registradas: number;
    recebimentos_fechados: number;
    recebimentos_abertos: number;
    notas_fechadas: number;
    notas_abertas: number;
    valor_recebimentos_fechados: number;
    valor_notas_abertas: number;
    total_fornecedores_distintos: number;
    fornecedores_com_notas_fechadas: number;
    valor_financeiro_recebido: number;
    qtd_itens_linhas_recebidos: number;
    qtd_unidades_recebidas: number;
    indicadores_indisponiveis: {
      recebimentos_aprovados: BICampoIndisponivel;
      recebimentos_nao_conformidades: BICampoIndisponivel;
      taxa_aprovacao: BICampoIndisponivel;
      taxa_nao_conformidade: BICampoIndisponivel;
      entregas_no_prazo: BICampoIndisponivel;
      criterios_qualidade: {
        condicoes_embalagem: BICampoIndisponivel;
        condicoes_produto: BICampoIndisponivel;
        conformidade_temperatura: BICampoIndisponivel;
        conformidade_documental: BICampoIndisponivel;
      };
    };
    evolucao_mensal_recebimentos: Array<{
      ano_mes: string;
      mes_label: string;
      total_notas: number;
      notas_fechadas: number;
      notas_abertas: number;
      qtd_itens_linhas: number;
      qtd_unidades: number;
      valor_total: number;
    }>;
    top5_por_recebimentos: Array<{
      fornecedor_id: number | null;
      nome: string;
      notas_count: number;
      notas_fechadas?: number;
      notas_abertas?: number;
      itens_linhas: number;
      entradas_qtd: number;
      valor_total: number;
    }>;
    ranking_por_valor: Array<{
      fornecedor_id: number | null;
      nome: string;
      notas_count: number;
      notas_fechadas?: number;
      notas_abertas?: number;
      itens_linhas: number;
      entradas_qtd: number;
      valor_total: number;
      participacao_valor_pct: number;
    }>;
    ranking_por_itens: Array<{
      fornecedor_id: number | null;
      nome: string;
      notas_count: number;
      notas_fechadas?: number;
      notas_abertas?: number;
      itens_linhas: number;
      entradas_qtd: number;
      valor_total: number;
    }>;
  };
  evolucao_mensal: Array<{
    ano_mes: string;
    mes_label: string;
    entradas_qtd: number;
    entradas_valor: number;
    saidas_qtd: number;
    saidas_valor: number;
    saidas_req_qtd: number;
    saidas_manuais_qtd: number;
    saldo_liquido_valor: number;
  }>;
  consumo_centros_custo: Array<{
    id: number;
    codigo: string;
    nome: string;
    departamento: string;
    quantidade: number;
    valor: number;
    percentual: number;
    movimentacoes: number;
  }>;
  estoque_por_grupo: Array<{
    grupo_id: number | null;
    grupo_nome: string;
    qtd_skus: number;
    quantidade_total: number;
    valor_estoque: number;
    percentual_valor: number;
  }>;
  mix_saidas: Array<{
    origem: string;
    quantidade: number;
    valor: number;
    percentual: number;
  }>;
  curva_abc: {
    criterio: 'valor' | 'quantidade';
    resumo: {
      classe_a_skus: number;
      classe_b_skus: number;
      classe_c_skus: number;
      classe_a_valor: number;
      classe_b_valor: number;
      classe_c_valor: number;
    };
    itens: Array<{
      produto_id: number;
      codigo: string;
      nome: string;
      unidade_medida: string;
      grupo_nome: string;
      quantidade: number;
      valor: number;
      percentual: number;
      acumulado_pct: number;
      classe: 'A' | 'B' | 'C';
      saldo_atual: number;
    }>;
  };
  top_fornecedores: Array<{
    fornecedor_id: number;
    nome: string;
    entradas_qtd: number;
    valor_total: number;
    notas_count: number;
  }>;
  produtos_criticos: Array<{
    id: number;
    codigo: string;
    nome: string;
    unidade_medida: string;
    quantidade_atual: number;
    estoque_minimo: number;
    deficit: number;
    valor_unitario: number;
    localizacao?: string | null;
    grupo_nome?: string;
  }>;
  lotes_risco_validade: Array<{
    id: number;
    produto_id: number;
    produto_codigo: string;
    produto_nome: string;
    unidade_medida: string;
    numero_lote: string;
    data_validade: string;
    dias_para_vencer: number;
    status_validade: 'vencido' | 'critico_30d' | 'alerta_60d' | 'atencao_90d' | 'regular' | 'sem_validade';
    quantidade_atual: number;
    valor_em_risco: number;
  }>;
  qualidade_atendimento: {
    total_elegiveis: number;
    total_avaliacoes: number;
    total_avaliacoes_respondidas_geral: number;
    total_pendentes: number;
    taxa_participacao_pct: number | null;
    taxa_participacao_geral_pct: number | null;
    distribuicao_classificacoes: {
      otimo: { qtd: number; pct: number };
      bom: { qtd: number; pct: number };
      ruim: { qtd: number; pct: number };
      com_sugestao: { qtd: number; pct: number };
      sem_sugestao: { qtd: number; pct: number };
    };
    resultados_filtrados: {
      filtro_ativo: string | null;
      total: number;
      percentual_sobre_respondidas: number | null;
      media_geral: number | null;
    };
    media_geral: number | null;
    // Mapeamento real das 3 perguntas conforme AvaliacaoAtendimentoModal.tsx:
    // Pergunta 1 (Horário previsto) -> avaliacao_entrega
    // Pergunta 2 (Conforme solicitado) -> avaliacao_qualidade
    // Pergunta 3 (Funcionário educado) -> avaliacao_agilidade
    media_horario_previsto: number | null;
    media_conforme_solicitado: number | null;
    media_funcionario_educado: number | null;
    // Campos técnicos mantidos por compatibilidade
    media_agilidade: number | null;
    media_qualidade: number | null;
    media_entrega: number | null;
    total_excelentes: number;
    total_com_sugestao: number;
    percentual_excelencia: number | null;
    mapeamento_nota_metodologica: string;
    escala_utilizada: string;
    p1_horario_previsto: { pergunta: string; coluna_origem: string; otimo: number; bom: number; ruim: number };
    p2_conforme_solicitado: { pergunta: string; coluna_origem: string; otimo: number; bom: number; ruim: number };
    p3_funcionario_educado: { pergunta: string; coluna_origem: string; otimo: number; bom: number; ruim: number };
    // Campos legados mantidos por compatibilidade (agora alinhados ao mapeamento real p1/p2/p3)
    p1: { otimo: number; bom: number; ruim: number };
    p2: { otimo: number; bom: number; ruim: number };
    p3: { otimo: number; bom: number; ruim: number };
    evolucao_mensal_qualidade: Array<{
      ano_mes: string;
      mes_label: string;
      elegiveis: number;
      avaliacoes: number;
      taxa_participacao_pct: number | null;
      media_geral: number | null;
    }>;
    distribuicao_por_setor: Array<{
      centro_custo_id: number;
      centro_custo_nome: string;
      elegiveis: number;
      avaliacoes: number;
      taxa_participacao_pct: number | null;
      media_geral: number | null;
      excelentes: number;
      com_sugestao: number;
    }>;
    avaliacoes_paginacao: {
      total: number;
      page: number;
      page_size: number;
      total_pages: number;
    };
    avaliacoes: Array<{
      id: number;
      numero_requisicao: string;
      centro_custo_nome: string;
      solicitante_nome?: string;
      data_atendimento: string;
      avaliacao_agilidade: number | null;
      avaliacao_qualidade: number | null;
      avaliacao_entrega: number | null;
      avaliacao_media: number | null;
      conceito_horario_previsto: 'Ótimo' | 'Bom' | 'Ruim' | 'N/I';
      conceito_conforme_solicitado: 'Ótimo' | 'Bom' | 'Ruim' | 'N/I';
      conceito_funcionario_educado: 'Ótimo' | 'Bom' | 'Ruim' | 'N/I';
      avaliacao_sugestao?: string | null;
      avaliacao_data: string;
    }>;
  };
}

export interface BIDrilldownResponse {
  tipo: string;
  titulo: string;
  origem_dados: string;
  total: number;
  page: number;
  page_size: number;
  total_pages: number;
  columns: Array<{ key: string; label: string; align?: 'left' | 'right' | 'center'; format?: 'text' | 'currency' | 'number' | 'date' | 'status' }>;
  rows: Array<Record<string, any>>;
}

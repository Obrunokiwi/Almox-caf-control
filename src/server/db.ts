/**
 * ============================================================================
 * ALMOXCONTROL - ARQUITETURA DE BANCO DE DADOS (MULTI-BANCO SQLITE)
 * ============================================================================
 * 
 * BANCO CENTRAL (sistema.db):
 *  - Autenticação e credenciais de acesso (senha_hash).
 *  - Tabela `usuarios` com todas as colunas: id, codigo, nome, login, senha_hash,
 *    cpf, email, perfil, cargo_nome, permissoes, centro_custo_id, empresa_id, ativo, criado_em, ultimo_acesso.
 *  - Tabela `usuario_modulos`: permissões modulares de acesso por usuário.
 *  - Tabela `areas`: definição de áreas operacionais ativas (ALM, CAF e dinâmicas).
 *  - Tabela `area_relatorios_cruzados`: permissões de leitura cruzada entre áreas.
 *  - Tabela `usuario_areas`: junção muitos-para-muitos definindo acesso a cada área.
 *  - Tabela `empresas_unidades` e `centros_custo`: cadastro unificado de setores e empresas.
 *  - Tabela `logs_acesso`: registro centralizado de auditoria de acessos e logins.
 * 
 * BANCOS DE ÁREA (almoxarifado.db, caf.db, etc.):
 *  - Catálogo de produtos, lotes, estoque físico e contábil.
 *  - Movimentações, notas fiscais, itens de notas, requisições, consumos,
 *    inventários, empréstimos, fornecedores e grupos.
 *  - Espelhos locais (somente leitura / integridade referencial):
 *    - `usuarios`: espelho completo (incluindo cargo_nome e permissoes), sem senha_hash.
 *    - `centros_custo`: espelho de setores.
 *    - `empresas_unidades`: espelho de unidades.
 *  - Colunas críticas garantidas:
 *    - `movimentacoes`: nota_fiscal_id, requisicao_id, consumo_id, emprestimo_institucional_id.
 *    - `itens_requisicao`: lote_id, numero_lote, data_validade, lotes_atendidos.
 */

import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AsyncLocalStorage } from 'node:async_hooks';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PROJECT_ROOT = path.resolve(__dirname, '../..');

// Diretório de banco de dados configurável via variável de ambiente DB_DIR
export const DB_DIR = process.env.DB_DIR ? path.resolve(process.env.DB_DIR) : PROJECT_ROOT;

// Cria o diretório de dados com permissão 0o775 se não existir
try {
  if (!fs.existsSync(DB_DIR)) {
    fs.mkdirSync(DB_DIR, { recursive: true, mode: 0o775 });
  } else {
    fs.chmodSync(DB_DIR, 0o775);
  }
} catch {
  // Ignora se o sistema de arquivos não permitir chmod
}

/**
 * Resolve o caminho físico do arquivo SQLite
 */
export function resolveDbPath(filename: string): string {
  // Se SQLITE_DB_PATH foi definido e o arquivo for o almoxarifado.db, aceita como override
  if (filename === 'almoxarifado.db' && process.env.SQLITE_DB_PATH) {
    return path.resolve(process.env.SQLITE_DB_PATH);
  }
  return path.resolve(DB_DIR, filename);
}

export const CENTRAL_DB_PATH = resolveDbPath('sistema.db');
export const DB_PATH = resolveDbPath('almoxarifado.db');

export const currentAreaStorage = new AsyncLocalStorage<{
  areaSigla: string;
  areaId: number;
  db: DatabaseSync;
}>();

// Cache de conexões SQLite ativas por arquivo
let centralDbInstance: DatabaseSync | null = null;
const areaDbConnections = new Map<string, DatabaseSync>();

/**
 * Garante permissões adequadas (0o664) no arquivo .db e nos arquivos WAL/SHM associados,
 * e 0o775 no diretório pai.
 */
export function ensureFilePermissions(filePath: string) {
  try {
    const dir = path.dirname(filePath);
    if (fs.existsSync(dir)) {
      try { fs.chmodSync(dir, 0o775); } catch {}
    }
    const candidates = [filePath, `${filePath}-wal`, `${filePath}-shm`];
    for (const p of candidates) {
      if (fs.existsSync(p)) {
        try { fs.chmodSync(p, 0o664); } catch {}
      }
    }
  } catch {}
}

/**
 * Diagnóstico detalhado de erro de escrita SQLite (especialmente SQLITE_READONLY)
 */
export function diagnoseDbWriteError(actionName: string, dbPath: string, err: any) {
  const isReadonly = err?.message?.includes('readonly') || err?.message?.includes('SQLITE_READONLY');
  let diagInfo = `\n[DB DIAGNÓSTICO] Erro em "${actionName}" no banco "${dbPath}": ${err?.message}\n`;
  try {
    const processUid = process.getuid ? process.getuid() : 'N/A';
    const processGid = process.getgid ? process.getgid() : 'N/A';
    const processUser = process.env.USER || process.env.USERNAME || 'desconhecido';
    diagInfo += `  Processo Node: UID=${processUid}, GID=${processGid}, Usuário=${processUser}\n`;

    const dir = path.dirname(dbPath);
    if (fs.existsSync(dir)) {
      const dStat = fs.statSync(dir);
      diagInfo += `  Diretório: ${dir} (Permissões: ${dStat.mode.toString(8)}, UID: ${dStat.uid}, GID: ${dStat.gid})\n`;
    } else {
      diagInfo += `  Diretório: ${dir} NÃO EXISTE!\n`;
    }

    if (fs.existsSync(dbPath)) {
      const fStat = fs.statSync(dbPath);
      diagInfo += `  Arquivo DB: ${dbPath} (Permissões: ${fStat.mode.toString(8)}, UID: ${fStat.uid}, GID: ${fStat.gid})\n`;
    } else {
      diagInfo += `  Arquivo DB: ${dbPath} NÃO EXISTE\n`;
    }

    const wal = `${dbPath}-wal`;
    if (fs.existsSync(wal)) {
      const wStat = fs.statSync(wal);
      diagInfo += `  Arquivo WAL: ${wal} (Permissões: ${wStat.mode.toString(8)}, UID: ${wStat.uid}, GID: ${wStat.gid})\n`;
    }
    const shm = `${dbPath}-shm`;
    if (fs.existsSync(shm)) {
      const sStat = fs.statSync(shm);
      diagInfo += `  Arquivo SHM: ${shm} (Permissões: ${sStat.mode.toString(8)}, UID: ${sStat.uid}, GID: ${sStat.gid})\n`;
    }

    if (isReadonly) {
      diagInfo += `  CAUSA COMUM: SQLite precisa de permissão de escrita (664) no arquivo .db E na pasta (775) para criar arquivos temporários -wal e -shm.\n`;
      diagInfo += `  SOLUÇÃO UBUNTU/PM2: execute 'sudo chown -R almoxapp:almoxapp ${dir} && sudo chmod -R 775 ${dir}' e adicione 'umask: "002"' no ecosystem.config.cjs.\n`;
    }
  } catch (e: any) {
    diagInfo += `  Falha ao inspecionar estatísticas de arquivo: ${e?.message}\n`;
  }
  console.error(diagInfo);
}

/**
 * Obtém ou cria a conexão com o banco central (sistema.db)
 */
export function getCentralDb(): DatabaseSync {
  if (!centralDbInstance) {
    ensureFilePermissions(CENTRAL_DB_PATH);
    centralDbInstance = new DatabaseSync(CENTRAL_DB_PATH);
    (centralDbInstance as any).__dbPath = CENTRAL_DB_PATH;

    centralDbInstance.exec('PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL;');
    ensureFilePermissions(CENTRAL_DB_PATH);

    // Aplica schema base e migrações idempotentes
    migrateCentralDb(centralDbInstance, CENTRAL_DB_PATH);
  }
  return centralDbInstance;
}

/**
 * Migração Idempotente do Banco Central (sistema.db)
 */
function migrateCentralDb(db: DatabaseSync, dbFilePath: string) {
  let appliedMigrations = 0;

  // Detecta ANTES de criar tabelas ou inserir seeds se trata-se de instalação comprovadamente nova
  const tableCountBefore = Number(
    (db.prepare("SELECT COUNT(*) as c FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").get() as any)?.c || 0
  );
  const userVersionBefore = Number((db.prepare('PRAGMA user_version;').get() as any)?.user_version || 0);
  const almPathCheck = resolveDbPath('almoxarifado.db');
  const cafPathCheck = resolveDbPath('caf.db');
  const hasExistingAreaDbFile =
    (fs.existsSync(almPathCheck) && fs.statSync(almPathCheck).size > 0) ||
    (fs.existsSync(cafPathCheck) && fs.statSync(cafPathCheck).size > 0);
  const isBrandNewCentral = tableCountBefore === 0 && userVersionBefore === 0 && !hasExistingAreaDbFile;

  // 1. Garante tabelas base via schema_central.sql se presente
  const schemaPath = path.resolve(PROJECT_ROOT, 'schema_central.sql');
  if (fs.existsSync(schemaPath)) {
    try {
      const sql = fs.readFileSync(schemaPath, 'utf-8');
      db.exec(sql);
    } catch (e: any) {
      console.warn('[DB Central] Aviso ao aplicar schema_central.sql:', e.message);
    }
  }

  // 2. Garante tabela de áreas
  db.exec(`
    CREATE TABLE IF NOT EXISTS areas (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        sigla TEXT UNIQUE NOT NULL,
        nome TEXT NOT NULL,
        arquivo_db TEXT UNIQUE NOT NULL,
        descricao TEXT,
        ativa INTEGER NOT NULL DEFAULT 1,
        criada_em DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_areas_sigla ON areas (sigla);
    CREATE INDEX IF NOT EXISTS idx_areas_ativa ON areas (ativa);
  `);

  // Garante áreas padrão: ALM e CAF
  const alm = db.prepare('SELECT id FROM areas WHERE sigla = ?').get('ALM') as any;
  if (!alm) {
    db.prepare(`
      INSERT INTO areas (id, sigla, nome, arquivo_db, descricao, ativa)
      VALUES (1, 'ALM', 'Almoxarifado', 'almoxarifado.db', 'Estoque de Insumos e Materiais Médicos-Hospitalares', 1)
    `).run();
    appliedMigrations++;
  }

  const caf = db.prepare('SELECT id FROM areas WHERE sigla = ?').get('CAF') as any;
  if (!caf) {
    db.prepare(`
      INSERT INTO areas (id, sigla, nome, arquivo_db, descricao, ativa)
      VALUES (2, 'CAF', 'CAF', 'caf.db', 'Central de Abastecimento Farmacêutico (Medicamentos)', 1)
    `).run();
    appliedMigrations++;
  }

  // 3. Garante tabela de relatórios cruzados
  db.exec(`
    CREATE TABLE IF NOT EXISTS area_relatorios_cruzados (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        area_origem_id INTEGER NOT NULL REFERENCES areas(id) ON DELETE CASCADE,
        area_alvo_id INTEGER NOT NULL REFERENCES areas(id) ON DELETE CASCADE,
        criado_em DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(area_origem_id, area_alvo_id)
    );
    CREATE INDEX IF NOT EXISTS idx_rel_cruz_origem ON area_relatorios_cruzados (area_origem_id);
    CREATE INDEX IF NOT EXISTS idx_rel_cruz_alvo ON area_relatorios_cruzados (area_alvo_id);
  `);

  try {
    const hasRule21 = db.prepare('SELECT id FROM area_relatorios_cruzados WHERE area_origem_id = 2 AND area_alvo_id = 1').get();
    if (!hasRule21) {
      db.prepare('INSERT OR IGNORE INTO area_relatorios_cruzados (area_origem_id, area_alvo_id) VALUES (2, 1)').run();
    }
    const hasRule12 = db.prepare('SELECT id FROM area_relatorios_cruzados WHERE area_origem_id = 1 AND area_alvo_id = 2').get();
    if (!hasRule12) {
      db.prepare('INSERT OR IGNORE INTO area_relatorios_cruzados (area_origem_id, area_alvo_id) VALUES (1, 2)').run();
    }
  } catch {}

  // 4. Garante empresas_unidades, centros_custo, usuarios, usuario_areas, usuario_modulos, logs_acesso
  db.exec(`
    CREATE TABLE IF NOT EXISTS empresas_unidades (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        codigo TEXT UNIQUE NOT NULL,
        nome TEXT NOT NULL,
        cnpj TEXT UNIQUE,
        endereco TEXT,
        cidade TEXT,
        uf TEXT,
        ativo INTEGER NOT NULL DEFAULT 1,
        criado_em DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_empresas_unidades_codigo ON empresas_unidades (codigo);
    CREATE INDEX IF NOT EXISTS idx_empresas_unidades_ativo ON empresas_unidades (ativo);

    CREATE TABLE IF NOT EXISTS centros_custo (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        codigo TEXT UNIQUE NOT NULL,
        nome TEXT NOT NULL,
        departamento TEXT NOT NULL,
        responsavel TEXT NOT NULL,
        ativo INTEGER NOT NULL DEFAULT 1,
        criado_em DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_centros_custo_codigo ON centros_custo (codigo);
    CREATE INDEX IF NOT EXISTS idx_centros_custo_ativo ON centros_custo (ativo);

    CREATE TABLE IF NOT EXISTS usuarios (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        codigo TEXT,
        nome TEXT NOT NULL,
        login TEXT UNIQUE NOT NULL,
        senha_hash TEXT NOT NULL,
        cpf TEXT,
        email TEXT,
        perfil TEXT NOT NULL CHECK (perfil IN ('admin', 'ti_dpo', 'almoxarife', 'requisitante')),
        cargo_nome TEXT,
        permissoes TEXT,
        centro_custo_id INTEGER REFERENCES centros_custo(id) ON DELETE SET NULL,
        ativo INTEGER NOT NULL DEFAULT 1,
        criado_em DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        ultimo_acesso DATETIME
    );
    CREATE INDEX IF NOT EXISTS idx_usuarios_login ON usuarios (login);
    CREATE INDEX IF NOT EXISTS idx_usuarios_perfil ON usuarios (perfil);
    CREATE INDEX IF NOT EXISTS idx_usuarios_centro_custo ON usuarios (centro_custo_id);

    CREATE TABLE IF NOT EXISTS usuario_areas (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        usuario_id INTEGER NOT NULL REFERENCES usuarios(id) ON DELETE CASCADE,
        area_id INTEGER NOT NULL REFERENCES areas(id) ON DELETE CASCADE,
        UNIQUE(usuario_id, area_id)
    );
    CREATE INDEX IF NOT EXISTS idx_user_areas_user ON usuario_areas (usuario_id);
    CREATE INDEX IF NOT EXISTS idx_user_areas_area ON usuario_areas (area_id);

    CREATE TABLE IF NOT EXISTS usuario_modulos (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        usuario_id INTEGER NOT NULL REFERENCES usuarios(id) ON DELETE CASCADE,
        modulo_chave TEXT NOT NULL,
        UNIQUE(usuario_id, modulo_chave)
    );
    CREATE INDEX IF NOT EXISTS idx_usuario_modulos_user ON usuario_modulos (usuario_id);
    CREATE INDEX IF NOT EXISTS idx_usuario_modulos_chave ON usuario_modulos (modulo_chave);

    CREATE TABLE IF NOT EXISTS logs_acesso (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        usuario_id INTEGER,
        login TEXT NOT NULL,
        nome TEXT,
        perfil TEXT,
        area_sigla TEXT,
        ip TEXT,
        acao TEXT NOT NULL DEFAULT 'login_sucesso',
        detalhes TEXT,
        data_hora DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_logs_acesso_data ON logs_acesso (data_hora);
    CREATE INDEX IF NOT EXISTS idx_logs_acesso_login ON logs_acesso (login);

    CREATE TABLE IF NOT EXISTS rascunhos_formularios (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        usuario_id INTEGER NOT NULL REFERENCES usuarios(id) ON DELETE CASCADE,
        area_sigla TEXT NOT NULL,
        modulo TEXT NOT NULL,
        dados_json TEXT NOT NULL,
        atualizado_em DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(usuario_id, area_sigla, modulo)
    );
    CREATE INDEX IF NOT EXISTS idx_rascunhos_user_area ON rascunhos_formularios (usuario_id, area_sigla, modulo);
  `);

  // 5. Comparação e adição idempotente de colunas via PRAGMA table_info
  const userCols = new Set((db.prepare("PRAGMA table_info('usuarios')").all() as Array<{ name: string }>).map((c) => c.name));
  if (!userCols.has('permissoes')) {
    db.exec('ALTER TABLE usuarios ADD COLUMN permissoes TEXT;');
    appliedMigrations++;
  }
  if (!userCols.has('cargo_nome')) {
    db.exec('ALTER TABLE usuarios ADD COLUMN cargo_nome TEXT;');
    appliedMigrations++;
  }
  if (!userCols.has('empresa_id')) {
    db.exec('ALTER TABLE usuarios ADD COLUMN empresa_id INTEGER REFERENCES empresas_unidades(id) ON DELETE SET NULL;');
    appliedMigrations++;
  }
  if (!userCols.has('area_id')) {
    db.exec('ALTER TABLE usuarios ADD COLUMN area_id INTEGER REFERENCES areas(id) ON DELETE SET NULL;');
    appliedMigrations++;
  }
  if (!userCols.has('ultimo_acesso')) {
    db.exec('ALTER TABLE usuarios ADD COLUMN ultimo_acesso DATETIME;');
    appliedMigrations++;
  }
  if (!userCols.has('status_autorizacao')) {
    db.exec("ALTER TABLE usuarios ADD COLUMN status_autorizacao TEXT NOT NULL DEFAULT 'aprovado';");
    appliedMigrations++;
  }
  try {
    db.exec("UPDATE usuarios SET status_autorizacao = 'aprovado' WHERE status_autorizacao IS NULL OR status_autorizacao = '';");
  } catch {}

  const ccCols = new Set((db.prepare("PRAGMA table_info('centros_custo')").all() as Array<{ name: string }>).map((c) => c.name));
  if (!ccCols.has('empresa_id')) {
    db.exec('ALTER TABLE centros_custo ADD COLUMN empresa_id INTEGER REFERENCES empresas_unidades(id) ON DELETE SET NULL;');
    appliedMigrations++;
  }

  // Garante que centros_custo existam no banco central
  try {
    const ccCount = (db.prepare('SELECT COUNT(*) as c FROM centros_custo').get() as any)?.c || 0;
    if (ccCount === 0) {
      const almPath = path.join(DB_DIR, 'almoxarifado.db');
      let foundInAlm = false;
      if (fs.existsSync(almPath)) {
        try {
          const areaDb = new DatabaseSync(almPath);
          const rows = areaDb.prepare("SELECT * FROM centros_custo").all() as any[];
          for (const row of rows) {
            db.prepare(`
              INSERT OR IGNORE INTO centros_custo (id, codigo, nome, departamento, responsavel, ativo)
              VALUES (?, ?, ?, ?, ?, ?)
            `).run(row.id, row.codigo, row.nome, row.departamento, row.responsavel, row.ativo ?? 1);
            foundInAlm = true;
          }
        } catch {}
      }
      if (!foundInAlm) {
        const defaultCcs = [
          { id: 1, codigo: 'CC-001', nome: 'CENTRO CIRÚRGICO', departamento: 'BLOCO CIRÚRGICO', responsavel: 'Coordenação Cirúrgica' },
          { id: 2, codigo: 'CC-002', nome: 'UTI ADULTO GERAL', departamento: 'TERAPIA INTENSIVA', responsavel: 'Coordenação UTI' },
          { id: 3, codigo: 'CC-003', nome: 'PRONTO SOCORRO / EMERGÊNCIA', departamento: 'URGÊNCIA E EMERGÊNCIA', responsavel: 'Enfermagem Chefe PS' },
          { id: 4, codigo: 'CC-004', nome: 'ENFERMARIA GERAL', departamento: 'INTERNAÇÃO', responsavel: 'Supervisão de Enfermagem' },
          { id: 5, codigo: 'CC-005', nome: 'ALMOXARIFADO CENTRAL', departamento: 'SUPRIMENTOS E LOGÍSTICA', responsavel: 'Gestão de Estoque' },
        ];
        const insDefault = db.prepare(`
          INSERT OR IGNORE INTO centros_custo (id, codigo, nome, departamento, responsavel, ativo)
          VALUES (?, ?, ?, ?, ?, 1)
        `);
        for (const c of defaultCcs) {
          insDefault.run(c.id, c.codigo, c.nome, c.departamento, c.responsavel);
        }
      }
    }
  } catch {}

  // Garante unidade padrão se vazia
  try {
    const empCount = (db.prepare('SELECT COUNT(*) as c FROM empresas_unidades').get() as any)?.c || 0;
    if (empCount === 0) {
      db.prepare(`
        INSERT INTO empresas_unidades (id, codigo, nome, ativo)
        VALUES (1, 'UNI-01', 'Unidade Principal / Hospital Central', 1)
      `).run();
    }
  } catch {}

  // Garante que o usuário admin exista, esteja ativo e tenha vínculo com as áreas 1 e 2
  try {
    const adminUser = db.prepare("SELECT id, senha_hash, ativo FROM usuarios WHERE login = 'admin' OR id = 1").get() as any;
    if (!adminUser) {
      db.prepare(`
        INSERT INTO usuarios (id, codigo, nome, login, senha_hash, perfil, cargo_nome, permissoes, ativo)
        VALUES (1, 'USR-001', 'Administrador do Sistema', 'admin', '240be518fabd2724ddb6f04eeb1da5967448d7e831c08c8fa822809f74c720a9', 'admin', 'admin', '[]', 1)
      `).run();
      db.prepare('INSERT OR IGNORE INTO usuario_areas (usuario_id, area_id) VALUES (1, 1), (1, 2)').run();
      appliedMigrations++;
    } else {
      if (adminUser.ativo !== 1) {
        db.prepare("UPDATE usuarios SET ativo = 1 WHERE id = ?").run(adminUser.id);
      }
      if (!adminUser.senha_hash) {
        db.prepare("UPDATE usuarios SET senha_hash = '240be518fabd2724ddb6f04eeb1da5967448d7e831c08c8fa822809f74c720a9' WHERE id = ?").run(adminUser.id);
      }
      db.prepare('INSERT OR IGNORE INTO usuario_areas (usuario_id, area_id) VALUES (?, 1), (?, 2)').run(adminUser.id, adminUser.id);
    }

    // Migração e consolidação de usuários de almoxarifado.db para o banco central sistema.db
    try {
      const almPath = resolveDbPath('almoxarifado.db');
      if (fs.existsSync(almPath)) {
        const almConn = new DatabaseSync(almPath);
        const rows = almConn.prepare("SELECT * FROM usuarios").all() as any[];
        for (const row of rows) {
          const exists = db.prepare("SELECT id FROM usuarios WHERE id = ? OR login = ?").get(row.id, row.login) as any;
          if (!exists) {
            db.prepare(`
              INSERT INTO usuarios (id, codigo, nome, login, senha_hash, cpf, email, perfil, cargo_nome, permissoes, centro_custo_id, empresa_id, ativo, criado_em, ultimo_acesso)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            `).run(
              row.id,
              row.codigo || `USR-${String(row.id).padStart(3, '0')}`,
              row.nome,
              row.login,
              row.senha_hash || 'ef92b778bafe771e89245b89ecbc08a44a4e166c06659911881f383d4473e94f',
              row.cpf || null,
              row.email || null,
              row.perfil || 'requisitante',
              row.cargo_nome || row.perfil,
              row.permissoes || '[]',
              row.centro_custo_id || null,
              row.empresa_id || null,
              row.ativo ?? 1,
              row.criado_em || new Date().toISOString(),
              row.ultimo_acesso || null
            );
          }
        }
      }

      // Garante que TODOS os usuários do sistema tenham acesso tanto à CAF quanto ao Almoxarifado
      db.exec(`
        INSERT OR IGNORE INTO usuario_areas (usuario_id, area_id)
        SELECT u.id, a.id FROM usuarios u CROSS JOIN areas a WHERE a.ativa = 1;
      `);

      // Backfill único do módulo Dashboard BI para perfis autorizados já existentes
      const hasDashboardGrant = db.prepare("SELECT 1 as ok FROM usuario_modulos WHERE modulo_chave = 'dashboard' LIMIT 1").get();
      if (!hasDashboardGrant) {
        db.exec(`
          INSERT OR IGNORE INTO usuario_modulos (usuario_id, modulo_chave)
          SELECT u.id, 'dashboard'
          FROM usuarios u
          WHERE COALESCE(u.cargo_nome, u.perfil) IN ('admin', 'ti_dpo', 'almoxarife')
            AND EXISTS (SELECT 1 FROM usuario_modulos um WHERE um.usuario_id = u.id);
        `);
      }
    } catch (err: any) {
      console.warn('[DB Central] Aviso ao sincronizar usuários para sistema.db:', err.message);
    }
  } catch (err: any) {
    console.warn('[DB Central] Aviso ao verificar usuário admin:', err.message);
  }

  // 6. Garante tabela central de fornecedores e entidades (compartilhada entre todas as áreas)
  db.exec(`
    CREATE TABLE IF NOT EXISTS fornecedores (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        codigo TEXT UNIQUE NOT NULL,
        razao_social TEXT NOT NULL,
        nome_fantasia TEXT,
        cnpj TEXT UNIQUE,
        tipo_entidade TEXT NOT NULL DEFAULT 'fornecedor_comercial' CHECK (tipo_entidade IN ('fornecedor_comercial', 'entidade_parceira')),
        inscricao_estadual TEXT,
        telefone TEXT,
        email TEXT,
        contato_responsavel TEXT,
        endereco TEXT,
        cidade TEXT,
        uf TEXT,
        observacoes TEXT,
        ativo INTEGER NOT NULL DEFAULT 1,
        criado_em DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_fornecedores_codigo ON fornecedores (codigo);
    CREATE INDEX IF NOT EXISTS idx_fornecedores_cnpj ON fornecedores (cnpj);
    CREATE INDEX IF NOT EXISTS idx_fornecedores_tipo ON fornecedores (tipo_entidade);
    CREATE INDEX IF NOT EXISTS idx_fornecedores_ativo ON fornecedores (ativo);
  `);

  // Migração inicial dos fornecedores existentes em almoxarifado.db para o banco central
  try {
    const centralFornCount = (db.prepare('SELECT COUNT(*) as c FROM fornecedores').get() as any)?.c || 0;
    if (centralFornCount === 0) {
      const almPath = resolveDbPath('almoxarifado.db');
      if (fs.existsSync(almPath)) {
        const almConn = new DatabaseSync(almPath);
        try {
          const rows = almConn.prepare(`
            SELECT id, codigo, razao_social, nome_fantasia, cnpj, tipo_entidade, inscricao_estadual,
                   telefone, email, contato_responsavel, endereco, cidade, uf, observacoes, ativo, criado_em
            FROM fornecedores
          `).all() as any[];
          if (rows && rows.length > 0) {
            const insForn = db.prepare(`
              INSERT OR REPLACE INTO fornecedores (
                id, codigo, razao_social, nome_fantasia, cnpj, tipo_entidade, inscricao_estadual,
                telefone, email, contato_responsavel, endereco, cidade, uf, observacoes, ativo, criado_em
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            `);
            for (const r of rows) {
              insForn.run(
                r.id, r.codigo, r.razao_social, r.nome_fantasia || null, r.cnpj || null,
                r.tipo_entidade || 'fornecedor_comercial', r.inscricao_estadual || null,
                r.telefone || null, r.email || null, r.contato_responsavel || null,
                r.endereco || null, r.cidade || null, r.uf || null, r.observacoes || null,
                r.ativo ?? 1, r.criado_em || new Date().toISOString()
              );
            }
            console.log(`[DB Central] ${rows.length} fornecedores migrados para o banco central compartilhado.`);
            appliedMigrations++;
          }
        } finally {
          try { almConn.close(); } catch {}
        }
      }
    }
  } catch (err: any) {
    console.warn('[DB Central] Aviso ao migrar fornecedores existentes:', err.message);
  }

  // 7. Garante tabela central de unidades_medida
  db.exec(`
    CREATE TABLE IF NOT EXISTS unidades_medida (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        sigla TEXT UNIQUE NOT NULL,
        descricao TEXT NOT NULL,
        ativo INTEGER NOT NULL DEFAULT 1,
        criado_em DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_unidades_medida_sigla ON unidades_medida (sigla);
    CREATE INDEX IF NOT EXISTS idx_unidades_medida_ativo ON unidades_medida (ativo);
  `);

  try {
    const defaultUnits = [
      { sigla: 'UN', descricao: 'Unidade' },
      { sigla: 'UI', descricao: 'Unidade Internacional' },
      { sigla: 'RO', descricao: 'Rolo' },
      { sigla: 'PC', descricao: 'Peça' },
      { sigla: 'BOBINA', descricao: 'Bobina' },
      { sigla: 'MT', descricao: 'Metro' },
      { sigla: 'CA', descricao: 'Caixa' },
      { sigla: 'RESMA', descricao: 'Resma' },
      { sigla: 'GL', descricao: 'Galão' },
      { sigla: 'FR', descricao: 'Frasco' },
      { sigla: 'LT', descricao: 'Litro' },
      { sigla: 'PCT', descricao: 'Pacote' },
      { sigla: 'KIT', descricao: 'Kit' },
      { sigla: 'BIS', descricao: 'Bisnaga' },
      { sigla: 'CT', descricao: 'Cartela' },
      { sigla: 'CX', descricao: 'Caixa' },
      { sigla: 'KG', descricao: 'Quilograma' },
      { sigla: 'L', descricao: 'Litro' },
      { sigla: 'AMP', descricao: 'Ampola' },
      { sigla: 'ROLO', descricao: 'Rolo' },
      { sigla: 'UNIDADE', descricao: 'Unidade' },
      { sigla: 'COMPRIMIDO', descricao: 'Comprimido' },
      { sigla: 'FRASCO', descricao: 'Frasco' },
      { sigla: 'AMPOLA', descricao: 'Ampola' },
      { sigla: 'CAIXA', descricao: 'Caixa' },
      { sigla: 'METRO', descricao: 'Metro' },
      { sigla: 'LITRO', descricao: 'Litro' },
      { sigla: 'QUILO', descricao: 'Quilograma' },
      { sigla: 'G', descricao: 'Grama' },
      { sigla: 'ML', descricao: 'Mililitro' },
      { sigla: 'DOSE', descricao: 'Dose' },
      { sigla: 'BLISTER', descricao: 'Blister' },
      { sigla: 'TUBO', descricao: 'Tubo' },
      { sigla: 'SERINGA', descricao: 'Seringa' },
      { sigla: 'POTE', descricao: 'Pote' },
      { sigla: 'LATA', descricao: 'Lata' },
      { sigla: 'SACHÊ', descricao: 'Sachê' },
      { sigla: 'FARDO', descricao: 'Fardo' },
      { sigla: 'GALÃO', descricao: 'Galão' },
      { sigla: 'PAR', descricao: 'Par' },
      { sigla: 'JOGO', descricao: 'Jogo' }
    ];
    const insU = db.prepare('INSERT OR IGNORE INTO unidades_medida (sigla, descricao, ativo) VALUES (?, ?, 1)');
    for (const u of defaultUnits) {
      insU.run(u.sigla.toUpperCase(), u.descricao);
    }

    const areaFiles = ['almoxarifado.db', 'caf.db'];
    for (const af of areaFiles) {
      const aPath = resolveDbPath(af);
      if (fs.existsSync(aPath)) {
        try {
          const aConn = new DatabaseSync(aPath);
          const pUnits = aConn.prepare("SELECT DISTINCT unidade_medida FROM produtos WHERE unidade_medida IS NOT NULL AND unidade_medida != ''").all() as Array<{ unidade_medida: string }>;
          for (const pu of pUnits) {
            const siglaClean = String(pu.unidade_medida).trim().toUpperCase();
            if (siglaClean) {
              insU.run(siglaClean, `Unidade importada (${siglaClean})`);
            }
          }
          try { aConn.close(); } catch {}
        } catch {}
      }
    }
  } catch (e: any) {
    console.warn('[DB Central] Aviso ao seedar unidades de medida:', e.message);
  }

  // 7. Garante tabela central de grupos e subgrupos de produtos (unificada e compartilhada entre todas as áreas)
  db.exec(`
    CREATE TABLE IF NOT EXISTS grupos_produtos (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        codigo TEXT UNIQUE NOT NULL,
        nome TEXT NOT NULL,
        tipo_padrao TEXT NOT NULL DEFAULT 'consumivel' CHECK (tipo_padrao IN ('consumivel', 'nao_consumivel')),
        ativo INTEGER NOT NULL DEFAULT 1,
        criado_em DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_grupos_produtos_codigo ON grupos_produtos (codigo);
    CREATE INDEX IF NOT EXISTS idx_grupos_produtos_ativo ON grupos_produtos (ativo);

    CREATE TABLE IF NOT EXISTS subgrupos_produtos (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        grupo_id INTEGER REFERENCES grupos_produtos(id) ON DELETE CASCADE,
        codigo TEXT,
        nome TEXT NOT NULL,
        ativo INTEGER NOT NULL DEFAULT 1,
        criado_em DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_subgrupos_produtos_grupo ON subgrupos_produtos (grupo_id);
    CREATE INDEX IF NOT EXISTS idx_subgrupos_produtos_ativo ON subgrupos_produtos (ativo);
  `);

  // Inicializa grupos e subgrupos padrão SOMENTE em instalações comprovadamente novas
  try {
    consolidateUnifiedGruposCentral(db, { isNewInstallation: isBrandNewCentral });
    if (isBrandNewCentral) {
      appliedMigrations++;
    }
  } catch (err: any) {
    console.warn('[DB Central] Aviso ao inicializar grupos e subgrupos padrão:', err.message);
  }

  // Atualiza user_version
  const currVer = (db.prepare('PRAGMA user_version;').get() as any)?.user_version || 0;
  if (currVer < 3) {
    db.exec('PRAGMA user_version = 3;');
  }

  ensureFilePermissions(dbFilePath);

  // Diagnóstico
  const finalVer = (db.prepare('PRAGMA user_version;').get() as any)?.user_version || 0;
  const jMode = (db.prepare('PRAGMA journal_mode;').get() as any)?.journal_mode;
  console.log(`[DB Central] Conectado: ${dbFilePath} | user_version: ${finalVer} | journal_mode: ${jMode} | Migrações aplicadas: ${appliedMigrations}`);
}

/**
 * Verifica se um banco central corresponde a uma instalação comprovadamente nova.
 * Banco existente com zero grupos NÃO é considerado novo.
 */
function isProvablyNewCentralInstallation(centralDb: DatabaseSync, explicitFlag?: boolean): boolean {
  if (explicitFlag === false) {
    return false;
  }

  // 1. Se já existem grupos ou subgrupos cadastrados, não é instalação nova
  const gruposCount = Number((centralDb.prepare('SELECT COUNT(*) as c FROM grupos_produtos').get() as any)?.c || 0);
  if (gruposCount > 0) return false;

  const subgruposCount = Number((centralDb.prepare('SELECT COUNT(*) as c FROM subgrupos_produtos').get() as any)?.c || 0);
  if (subgruposCount > 0) return false;

  // 2. Se sqlite_sequence registra uso prévio de grupos ou subgrupos (ex: grupos foram excluídos), não é nova
  try {
    const seqUsed = centralDb
      .prepare("SELECT COUNT(*) as c FROM sqlite_sequence WHERE name IN ('grupos_produtos', 'subgrupos_produtos') AND seq > 0")
      .get() as any;
    if (Number(seqUsed?.c || 0) > 0) {
      return false;
    }
  } catch {}

  // 3. Se chamado diretamente fora do bootstrap inicial de migrateCentralDb,
  // verifica todos os sinais de banco já existente (user_version, usuários, áreas, centros de custo, logs, etc.)
  if (explicitFlag !== true) {
    const userVer = Number((centralDb.prepare('PRAGMA user_version;').get() as any)?.user_version || 0);
    if (userVer > 0) return false;

    const existingTablesToCheck = [
      'usuarios',
      'logs_acesso',
      'fornecedores',
      'centros_custo',
      'empresas_unidades',
      'areas',
      'unidades_medida',
    ];
    for (const tbl of existingTablesToCheck) {
      try {
        const hasTbl = centralDb.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(tbl);
        if (hasTbl) {
          const cnt = Number((centralDb.prepare(`SELECT COUNT(*) as c FROM ${tbl}`).get() as any)?.c || 0);
          if (cnt > 0) return false;
        }
      } catch {}
    }
  }

  // 4. Verifica se já existe algum banco de área operacional no disco com dados ou tabelas
  const areaFiles = ['almoxarifado.db', 'caf.db'];
  try {
    const areas = centralDb.prepare('SELECT arquivo_db FROM areas').all() as any[];
    for (const a of areas) {
      if (a.arquivo_db && !areaFiles.includes(a.arquivo_db)) {
        areaFiles.push(a.arquivo_db);
      }
    }
  } catch {}

  for (const fileName of areaFiles) {
    const areaFilePath = resolveDbPath(fileName);
    if (!fs.existsSync(areaFilePath)) continue;
    try {
      const stat = fs.statSync(areaFilePath);
      if (stat.size === 0) continue;
      const areaConn = new DatabaseSync(areaFilePath);
      try {
        const tblCount = Number(
          (areaConn.prepare("SELECT COUNT(*) as c FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").get() as any)?.c || 0
        );
        if (tblCount > 0) {
          return false;
        }
      } finally {
        try { areaConn.close(); } catch {}
      }
    } catch {
      // Se não foi possível garantir que o arquivo existente está vazio, trata como existente por segurança
      return false;
    }
  }

  return true;
}

/**
 * Inicializa grupos e subgrupos padrão no banco central (sistema.db)
 * EXCLUSIVAMENTE em instalações comprovadamente novas.
 * Nunca recria grupos padrão, exclui registros ou reclassifica produtos em bancos existentes.
 */
export function consolidateUnifiedGruposCentral(
  centralDb: DatabaseSync,
  options?: { isNewInstallation?: boolean }
) {
  if (!isProvablyNewCentralInstallation(centralDb, options?.isNewInstallation)) {
    return;
  }

  const standardGrupos = [
    // Almoxarifado
    {
      codigo: 'GRP-ALM',
      nome: 'ALMOXARIFADO CENTRAL',
      tipo: 'consumivel',
      subgrupos: [
        { codigo: 'SG-MATGER', nome: 'MATERIAIS GERAIS' },
      ],
    },
    {
      codigo: 'GRP-ESC',
      nome: 'MATERIAIS DE ESCRITÓRIO E EXPEDIENTE',
      tipo: 'consumivel',
      subgrupos: [
        { codigo: 'SG-PAPEL', nome: 'PAPELARIA E IMPRESSOS' },
        { codigo: 'SG-ESCRIT', nome: 'SUPRIMENTOS DE ESCRITÓRIO' },
      ],
    },
    {
      codigo: 'GRP-HIG',
      nome: 'HIGIENE, LIMPEZA E COPA',
      tipo: 'consumivel',
      subgrupos: [
        { codigo: 'SG-DESINF', nome: 'DESINFETANTES E SANEANTES' },
        { codigo: 'SG-DESCART', nome: 'DESCARTÁVEIS DE COPA' },
      ],
    },
    {
      codigo: 'GRP-MAN',
      nome: 'MANUTENÇÃO E REPAROS',
      tipo: 'consumivel',
      subgrupos: [
        { codigo: 'SG-ELETR', nome: 'ELÉTRICA E ILUMINAÇÃO' },
        { codigo: 'SG-HIDR', nome: 'HIDRÁULICA' },
      ],
    },
    {
      codigo: 'GRP-EQP',
      nome: 'EQUIPAMENTOS E IMOBILIZADOS',
      tipo: 'nao_consumivel',
      subgrupos: [
        { codigo: 'SG-APAR', nome: 'APARELHOS E INSTRUMENTOS' },
      ],
    },
    // CAF
    {
      codigo: 'GRP-MED',
      nome: 'MEDICAMENTOS',
      tipo: 'consumivel',
      subgrupos: [
        { codigo: 'SG-ANTIB', nome: 'ANTIBIÓTICOS E ANTIMICROBIANOS' },
        { codigo: 'SG-ANALG', nome: 'ANALGÉSICOS E ANTI-INFLAMATÓRIOS' },
        { codigo: 'SG-CARD', nome: 'CARDIOVASCULARES' },
      ],
    },
    {
      codigo: 'GRP-MAT',
      nome: 'MATERIAIS MÉDICO-HOSPITALARES',
      tipo: 'consumivel',
      subgrupos: [
        { codigo: 'SG-SER', nome: 'SERINGAS E AGULHAS' },
        { codigo: 'SG-CUR', nome: 'CURATIVOS E GAZE' },
        { codigo: 'SG-CAT', nome: 'CATETERES E EQUIPOS' },
      ],
    },
    {
      codigo: 'GRP-SOL',
      nome: 'SOLUÇÕES E PARENTERAIS',
      tipo: 'consumivel',
      subgrupos: [
        { codigo: 'SG-SOR', nome: 'SOROS E SOLUÇÕES FISIOLÓGICAS' },
      ],
    },
    {
      codigo: 'GRP-PSI',
      nome: 'PSICOTRÓPICOS E CONTROLADOS',
      tipo: 'consumivel',
      subgrupos: [
        { codigo: 'SG-PORT344', nome: 'CONTROLADOS PORTARIA 344' },
      ],
    },
  ];

  // Insere os grupos e subgrupos padrão apenas no banco central da instalação nova (sem tocar produtos ou áreas)
  const insGrupo = centralDb.prepare(`
    INSERT INTO grupos_produtos (codigo, nome, tipo_padrao, ativo)
    VALUES (?, ?, ?, 1)
  `);
  const insSubgrupo = centralDb.prepare(`
    INSERT INTO subgrupos_produtos (grupo_id, codigo, nome, ativo)
    VALUES (?, ?, ?, 1)
  `);

  centralDb.exec('BEGIN IMMEDIATE TRANSACTION;');
  try {
    for (const sgDef of standardGrupos) {
      const resG = insGrupo.run(sgDef.codigo, sgDef.nome.toUpperCase(), sgDef.tipo);
      const grupoId = Number(resG.lastInsertRowid);
      for (const sub of sgDef.subgrupos) {
        insSubgrupo.run(grupoId, sub.codigo, sub.nome.toUpperCase());
      }
    }
    centralDb.exec('COMMIT;');
  } catch (err) {
    try { centralDb.exec('ROLLBACK;'); } catch {}
    throw err;
  }
}

/**
 * Obtém todas as áreas ativas do sistema
 */
export function getAllActiveAreas(): Array<{
  id: number;
  sigla: string;
  nome: string;
  arquivo_db: string;
  descricao?: string;
  ativa: number;
}> {
  const central = getCentralDb();
  return central.prepare('SELECT id, sigla, nome, arquivo_db, descricao, ativa FROM areas WHERE ativa = 1 ORDER BY id ASC').all() as any[];
}

/**
 * Busca uma área por sigla ou ID no banco central
 */
export function getAreaBySiglaOrId(siglaOrId: string | number): {
  id: number;
  sigla: string;
  nome: string;
  arquivo_db: string;
  descricao?: string;
  ativa: number;
} | null {
  const central = getCentralDb();
  let row: any;
  if (typeof siglaOrId === 'number' || !Number.isNaN(Number(siglaOrId))) {
    row = central.prepare('SELECT * FROM areas WHERE id = ?').get(Number(siglaOrId));
  }
  if (!row && typeof siglaOrId === 'string') {
    row = central.prepare('SELECT * FROM areas WHERE UPPER(sigla) = UPPER(?)').get(siglaOrId.trim());
  }
  return row || null;
}

/**
 * Verifica se o arquivo de banco de uma área já existe no disco ou possui conexão ativa
 * sem disparar criação automática de arquivo vazio.
 */
export function isAreaDbFileAvailable(arquivoDb: string): boolean {
  if (!arquivoDb) return false;
  if (areaDbConnections.has(arquivoDb)) return true;
  const dbFilePath = resolveDbPath(arquivoDb);
  return fs.existsSync(dbFilePath);
}

/**
 * Obtém conexão com o banco de dados da área desejada.
 * Utiliza conexão única por arquivo para evitar conflitos de bloqueio SQLite.
 */
export function getAreaDb(siglaOrId: string | number, _readOnly = false): DatabaseSync {
  const area = getAreaBySiglaOrId(siglaOrId) || {
    id: 1,
    sigla: 'ALM',
    nome: 'Almoxarifado',
    arquivo_db: 'almoxarifado.db',
    ativa: 1
  };

  const cacheKey = area.arquivo_db;
  let conn = areaDbConnections.get(cacheKey);
  if (conn) {
    return conn;
  }

  const dbFilePath = resolveDbPath(area.arquivo_db);
  ensureFilePermissions(dbFilePath);

  conn = new DatabaseSync(dbFilePath);
  (conn as any).__dbPath = dbFilePath;
  (conn as any).__areaSigla = area.sigla;

  conn.exec('PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL;');
  ensureFilePermissions(dbFilePath);

  // Garante que a área possui todas as tabelas operacionais e colunas atualizadas
  migrateAreaDb(conn, area.sigla, dbFilePath);

  // Sincroniza espelhos imediatamente
  syncMirrorsToArea(conn);

  areaDbConnections.set(cacheKey, conn);
  return conn;
}

/**
 * Migração Idempotente do Banco de Área (almoxarifado.db, caf.db, etc.)
 */
function migrateAreaDb(areaDb: DatabaseSync, areaSigla: string, dbFilePath: string) {
  let appliedMigrations = 0;

  try {
    // 1. Executa schema_area.sql para criar tabelas ausentes
    const schemaAreaSqlPath = path.resolve(PROJECT_ROOT, 'schema_area.sql');
    if (fs.existsSync(schemaAreaSqlPath)) {
      const sql = fs.readFileSync(schemaAreaSqlPath, 'utf-8');
      try {
        areaDb.exec(sql);
      } catch (e: any) {
        console.warn(`[DB Área ${areaSigla}] Aviso ao executar schema_area.sql:`, e.message);
      }
    }

    // 2. Garante tabela versao_schema
    areaDb.exec(`
      CREATE TABLE IF NOT EXISTS versao_schema (
          versao INTEGER PRIMARY KEY,
          atualizado_em DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
    `);

    // 3. Garante tabela usuario_modulos no banco local caso consultas façam join
    areaDb.exec(`
      CREATE TABLE IF NOT EXISTS usuario_modulos (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          usuario_id INTEGER NOT NULL REFERENCES usuarios(id) ON DELETE CASCADE,
          modulo_chave TEXT NOT NULL,
          UNIQUE(usuario_id, modulo_chave)
      );
      CREATE INDEX IF NOT EXISTS idx_usuario_modulos_user ON usuario_modulos (usuario_id);
    `);

    // 4. Verificação e adição idempotente de colunas na tabela 'usuarios'
    const userCols = new Set((areaDb.prepare("PRAGMA table_info('usuarios')").all() as Array<{ name: string }>).map((c) => c.name));
    if (!userCols.has('permissoes')) {
      areaDb.exec('ALTER TABLE usuarios ADD COLUMN permissoes TEXT;');
      appliedMigrations++;
    }
    if (!userCols.has('cargo_nome')) {
      areaDb.exec('ALTER TABLE usuarios ADD COLUMN cargo_nome TEXT;');
      appliedMigrations++;
    }
    if (!userCols.has('empresa_id')) {
      areaDb.exec('ALTER TABLE usuarios ADD COLUMN empresa_id INTEGER REFERENCES empresas_unidades(id) ON DELETE SET NULL;');
      appliedMigrations++;
    }
    if (!userCols.has('centro_custo_id')) {
      areaDb.exec('ALTER TABLE usuarios ADD COLUMN centro_custo_id INTEGER REFERENCES centros_custo(id) ON DELETE SET NULL;');
      appliedMigrations++;
    }
    if (!userCols.has('ultimo_acesso')) {
      areaDb.exec('ALTER TABLE usuarios ADD COLUMN ultimo_acesso DATETIME;');
      appliedMigrations++;
    }

    // 5. Verificação e adição idempotente de colunas na tabela 'movimentacoes'
    const movCols = new Set((areaDb.prepare("PRAGMA table_info('movimentacoes')").all() as Array<{ name: string }>).map((c) => c.name));
    if (!movCols.has('nota_fiscal_id')) {
      areaDb.exec('ALTER TABLE movimentacoes ADD COLUMN nota_fiscal_id INTEGER REFERENCES notas_fiscais(id) ON DELETE SET NULL;');
      appliedMigrations++;
    }
    if (!movCols.has('requisicao_id')) {
      areaDb.exec('ALTER TABLE movimentacoes ADD COLUMN requisicao_id INTEGER REFERENCES requisicoes(id) ON DELETE SET NULL;');
      appliedMigrations++;
    }
    if (!movCols.has('consumo_id')) {
      areaDb.exec('ALTER TABLE movimentacoes ADD COLUMN consumo_id INTEGER REFERENCES consumos(id) ON DELETE SET NULL;');
      appliedMigrations++;
    }
    if (!movCols.has('emprestimo_institucional_id')) {
      areaDb.exec('ALTER TABLE movimentacoes ADD COLUMN emprestimo_institucional_id INTEGER REFERENCES emprestimos_institucionais(id) ON DELETE SET NULL;');
      appliedMigrations++;
    }
    if (!movCols.has('marca')) {
      areaDb.exec('ALTER TABLE movimentacoes ADD COLUMN marca TEXT;');
      appliedMigrations++;
    }
    if (!movCols.has('nomenclatura_fornecedor')) {
      areaDb.exec('ALTER TABLE movimentacoes ADD COLUMN nomenclatura_fornecedor TEXT;');
      appliedMigrations++;
    }
    if (!movCols.has('valor_unitario')) {
      areaDb.exec('ALTER TABLE movimentacoes ADD COLUMN valor_unitario REAL;');
      appliedMigrations++;
    }
    if (!movCols.has('documento_referencia')) {
      areaDb.exec('ALTER TABLE movimentacoes ADD COLUMN documento_referencia TEXT;');
      appliedMigrations++;
    }
    if (!movCols.has('numero_lote')) {
      areaDb.exec('ALTER TABLE movimentacoes ADD COLUMN numero_lote TEXT;');
      appliedMigrations++;
    }
    if (!movCols.has('data_validade')) {
      areaDb.exec('ALTER TABLE movimentacoes ADD COLUMN data_validade DATE;');
      appliedMigrations++;
    }

    // 6. Verificação e adição idempotente de colunas na tabela 'itens_requisicao'
    const itemReqCols = new Set((areaDb.prepare("PRAGMA table_info('itens_requisicao')").all() as Array<{ name: string }>).map((c) => c.name));
    if (!itemReqCols.has('lote_id')) {
      areaDb.exec('ALTER TABLE itens_requisicao ADD COLUMN lote_id INTEGER REFERENCES lotes_estoque(id) ON DELETE SET NULL;');
      appliedMigrations++;
    }
    if (!itemReqCols.has('numero_lote')) {
      areaDb.exec('ALTER TABLE itens_requisicao ADD COLUMN numero_lote TEXT;');
      appliedMigrations++;
    }
    if (!itemReqCols.has('data_validade')) {
      areaDb.exec('ALTER TABLE itens_requisicao ADD COLUMN data_validade DATE;');
      appliedMigrations++;
    }
    if (!itemReqCols.has('lotes_atendidos')) {
      areaDb.exec('ALTER TABLE itens_requisicao ADD COLUMN lotes_atendidos TEXT;');
      appliedMigrations++;
    }
    if (!itemReqCols.has('motivo_decisao')) {
      areaDb.exec('ALTER TABLE itens_requisicao ADD COLUMN motivo_decisao TEXT;');
      appliedMigrations++;
    }

    // 6.1 Verificação e adição de colunas de avaliação de performance na tabela 'requisicoes'
    const reqCols = new Set((areaDb.prepare("PRAGMA table_info('requisicoes')").all() as Array<{ name: string }>).map((c) => c.name));
    if (!reqCols.has('avaliacao_agilidade')) {
      areaDb.exec('ALTER TABLE requisicoes ADD COLUMN avaliacao_agilidade INTEGER;');
      appliedMigrations++;
    }
    if (!reqCols.has('avaliacao_qualidade')) {
      areaDb.exec('ALTER TABLE requisicoes ADD COLUMN avaliacao_qualidade INTEGER;');
      appliedMigrations++;
    }
    if (!reqCols.has('avaliacao_entrega')) {
      areaDb.exec('ALTER TABLE requisicoes ADD COLUMN avaliacao_entrega INTEGER;');
      appliedMigrations++;
    }
    if (!reqCols.has('avaliacao_media')) {
      areaDb.exec('ALTER TABLE requisicoes ADD COLUMN avaliacao_media REAL;');
      appliedMigrations++;
    }
    if (!reqCols.has('avaliacao_sugestao')) {
      areaDb.exec('ALTER TABLE requisicoes ADD COLUMN avaliacao_sugestao TEXT;');
      appliedMigrations++;
    }
    if (!reqCols.has('avaliacao_data')) {
      areaDb.exec('ALTER TABLE requisicoes ADD COLUMN avaliacao_data DATETIME;');
      appliedMigrations++;
    }
    if (!reqCols.has('avaliacao_status')) {
      areaDb.exec('ALTER TABLE requisicoes ADD COLUMN avaliacao_status TEXT DEFAULT "pendente";');
      appliedMigrations++;
    }

    // 6.2 Remoção do CHECK constraint na tabela 'historico_requisicoes' para permitir reabertura e salvar_rascunho
    try {
      const histTableSql = (areaDb.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='historico_requisicoes'").get() as any)?.sql || '';
      if (histTableSql.includes('CHECK (acao IN') || histTableSql.includes('CHECK(acao IN')) {
        areaDb.exec(`
          CREATE TABLE IF NOT EXISTS historico_requisicoes_new (
              id INTEGER PRIMARY KEY AUTOINCREMENT,
              requisicao_id INTEGER NOT NULL REFERENCES requisicoes(id) ON DELETE CASCADE,
              item_requisicao_id INTEGER REFERENCES itens_requisicao(id) ON DELETE SET NULL,
              produto_id INTEGER REFERENCES produtos(id) ON DELETE SET NULL,
              usuario_id INTEGER NOT NULL REFERENCES usuarios(id),
              usuario_nome TEXT,
              acao TEXT NOT NULL,
              status_anterior TEXT,
              status_novo TEXT,
              quantidade_solicitada REAL,
              quantidade_atendida REAL,
              detalhes TEXT NOT NULL,
              justificativa TEXT,
              data_registro DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
          );
          INSERT INTO historico_requisicoes_new SELECT * FROM historico_requisicoes;
          DROP TABLE historico_requisicoes;
          ALTER TABLE historico_requisicoes_new RENAME TO historico_requisicoes;
          CREATE INDEX IF NOT EXISTS idx_hist_req_requisicao ON historico_requisicoes (requisicao_id);
          CREATE INDEX IF NOT EXISTS idx_hist_req_item ON historico_requisicoes (item_requisicao_id);
          CREATE INDEX IF NOT EXISTS idx_hist_req_usuario ON historico_requisicoes (usuario_id);
          CREATE INDEX IF NOT EXISTS idx_hist_req_data ON historico_requisicoes (data_registro);
        `);
        appliedMigrations++;
      }
    } catch (e: any) {
      console.warn(`[DB Área ${areaSigla}] Aviso ao migrar historico_requisicoes:`, e.message);
    }

    // 6.2.1 Unidades de Medida espelho local
    areaDb.exec(`
      CREATE TABLE IF NOT EXISTS unidades_medida (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          sigla TEXT UNIQUE NOT NULL,
          descricao TEXT NOT NULL,
          ativo INTEGER NOT NULL DEFAULT 1,
          criado_em DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE INDEX IF NOT EXISTS idx_unidades_medida_sigla ON unidades_medida (sigla);
      CREATE INDEX IF NOT EXISTS idx_unidades_medida_ativo ON unidades_medida (ativo);
    `);

    // 6.3 Atualização da tabela 'requisicoes' para suportar os 4 novos status:
    // 'aguardando_atendimento', 'em_separacao', 'atendida', 'nao_atendida'
    try {
      const reqTableSql = (areaDb.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='requisicoes'").get() as any)?.sql || '';
      if (reqTableSql.includes("CHECK (status IN ('pendente', 'aprovada_atendida'") || 
          reqTableSql.includes("CHECK(status IN ('pendente', 'aprovada_atendida'")) {
        areaDb.exec('PRAGMA foreign_keys = OFF;');
        areaDb.exec(`
          CREATE TABLE IF NOT EXISTS requisicoes_new (
              id INTEGER PRIMARY KEY AUTOINCREMENT,
              numero_requisicao TEXT UNIQUE NOT NULL,
              centro_custo_id INTEGER NOT NULL REFERENCES centros_custo(id),
              centro_custo_nome TEXT,
              centro_custo_codigo TEXT,
              solicitante_id INTEGER NOT NULL REFERENCES usuarios(id),
              solicitante_nome TEXT,
              almoxarife_id INTEGER REFERENCES usuarios(id),
              almoxarife_nome TEXT,
              data_solicitacao DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
              data_atendimento DATETIME,
              status TEXT NOT NULL DEFAULT 'aguardando_atendimento' CHECK (status IN ('aguardando_atendimento', 'em_separacao', 'atendida', 'nao_atendida', 'pendente', 'aprovada_atendida', 'rejeitada', 'cancelada')),
              prioridade TEXT NOT NULL DEFAULT 'normal' CHECK (prioridade IN ('normal', 'urgente')),
              motivo_rejeicao TEXT,
              observacao TEXT,
              avaliacao_agilidade INTEGER,
              avaliacao_qualidade INTEGER,
              avaliacao_entrega INTEGER,
              avaliacao_media REAL,
              avaliacao_sugestao TEXT,
              avaliacao_data DATETIME,
              avaliacao_status TEXT DEFAULT 'pendente'
          );
          INSERT INTO requisicoes_new (
            id, numero_requisicao, centro_custo_id, centro_custo_nome, centro_custo_codigo,
            solicitante_id, solicitante_nome, almoxarife_id, almoxarife_nome,
            data_solicitacao, data_atendimento, status, prioridade, motivo_rejeicao, observacao,
            avaliacao_agilidade, avaliacao_qualidade, avaliacao_entrega, avaliacao_media,
            avaliacao_sugestao, avaliacao_data, avaliacao_status
          )
          SELECT 
            id, numero_requisicao, centro_custo_id, centro_custo_nome, centro_custo_codigo,
            solicitante_id, solicitante_nome, almoxarife_id, almoxarife_nome,
            data_solicitacao, data_atendimento, 
            CASE 
              WHEN status = 'pendente' THEN 'aguardando_atendimento'
              WHEN status = 'aprovada_atendida' THEN 'atendida'
              WHEN status = 'rejeitada' THEN 'nao_atendida'
              ELSE status
            END,
            prioridade, motivo_rejeicao, observacao,
            avaliacao_agilidade, avaliacao_qualidade, avaliacao_entrega, avaliacao_media,
            avaliacao_sugestao, avaliacao_data, avaliacao_status
          FROM requisicoes;
          DROP TABLE requisicoes;
          ALTER TABLE requisicoes_new RENAME TO requisicoes;
          CREATE INDEX IF NOT EXISTS idx_requisicoes_numero ON requisicoes (numero_requisicao);
          CREATE INDEX IF NOT EXISTS idx_requisicoes_status ON requisicoes (status);
          CREATE INDEX IF NOT EXISTS idx_requisicoes_centro_custo ON requisicoes (centro_custo_id);
          CREATE INDEX IF NOT EXISTS idx_requisicoes_solicitante ON requisicoes (solicitante_id);
        `);
        areaDb.exec('PRAGMA foreign_keys = ON;');
        appliedMigrations++;
      }
    } catch (e: any) {
      try { areaDb.exec('PRAGMA foreign_keys = ON;'); } catch {}
      console.warn(`[DB Área ${areaSigla}] Aviso ao migrar status de requisicoes:`, e.message);
    }

    // 7. Verificação e adição de colunas em produtos
    areaDb.exec(`
      CREATE TABLE IF NOT EXISTS subgrupos_produtos (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          grupo_id INTEGER REFERENCES grupos_produtos(id) ON DELETE CASCADE,
          codigo TEXT,
          nome TEXT NOT NULL,
          ativo INTEGER NOT NULL DEFAULT 1,
          criado_em DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE INDEX IF NOT EXISTS idx_subgrupos_produtos_grupo ON subgrupos_produtos (grupo_id);
      CREATE INDEX IF NOT EXISTS idx_subgrupos_produtos_ativo ON subgrupos_produtos (ativo);
    `);

    // 7.0 Grupos e subgrupos são unificados no banco central (sistema.db) e espelhados automaticamente via syncMirrorsToArea(areaDb)

    const prodCols = new Set((areaDb.prepare("PRAGMA table_info('produtos')").all() as Array<{ name: string }>).map((c) => c.name));
    if (!prodCols.has('custo_unitario')) {
      areaDb.exec('ALTER TABLE produtos ADD COLUMN custo_unitario REAL NOT NULL DEFAULT 0;');
      appliedMigrations++;
    }
    if (!prodCols.has('localizacao')) {
      areaDb.exec('ALTER TABLE produtos ADD COLUMN localizacao TEXT;');
      appliedMigrations++;
    }
    if (!prodCols.has('subgrupo_id')) {
      areaDb.exec('ALTER TABLE produtos ADD COLUMN subgrupo_id INTEGER REFERENCES subgrupos_produtos(id) ON DELETE SET NULL;');
      appliedMigrations++;
    }
    if (!prodCols.has('subgrupo_nome')) {
      areaDb.exec('ALTER TABLE produtos ADD COLUMN subgrupo_nome TEXT;');
      appliedMigrations++;
    }
    if (!prodCols.has('excluido')) {
      areaDb.exec('ALTER TABLE produtos ADD COLUMN excluido INTEGER NOT NULL DEFAULT 0;');
      appliedMigrations++;
    }

    // 8. Verificação e adição de colunas em centros_custo
    const ccCols = new Set((areaDb.prepare("PRAGMA table_info('centros_custo')").all() as Array<{ name: string }>).map((c) => c.name));
    if (!ccCols.has('empresa_id')) {
      areaDb.exec('ALTER TABLE centros_custo ADD COLUMN empresa_id INTEGER REFERENCES empresas_unidades(id) ON DELETE SET NULL;');
      appliedMigrations++;
    }

    // 9. Garante tabelas de inventário do estoque
    areaDb.exec(`
      CREATE TABLE IF NOT EXISTS inventarios_estoque (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          codigo TEXT UNIQUE NOT NULL,
          area_id INTEGER NOT NULL DEFAULT 1 REFERENCES empresas_unidades(id),
          data DATE NOT NULL,
          hora TIME NOT NULL,
          empresa_id INTEGER REFERENCES empresas_unidades(id) ON DELETE SET NULL,
          centro_custo_id INTEGER NOT NULL REFERENCES centros_custo(id),
          centro_custo_nome TEXT,
          centro_custo_codigo TEXT,
          zera_por_lote INTEGER DEFAULT 0,
          zera_nao_listados INTEGER DEFAULT 0,
          observacao TEXT,
          finalizado INTEGER DEFAULT 0,
          usuario_id INTEGER NOT NULL REFERENCES usuarios(id),
          usuario_nome TEXT,
          criado_em DATETIME DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS itens_inventario (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          inventario_id INTEGER NOT NULL REFERENCES inventarios_estoque(id) ON DELETE CASCADE,
          produto_id INTEGER NOT NULL REFERENCES produtos(id),
          lote_id INTEGER REFERENCES lotes_estoque(id) ON DELETE SET NULL,
          numero_lote TEXT,
          data_validade DATE,
          quantidade_sistema REAL NOT NULL DEFAULT 0,
          quantidade_fisica REAL NOT NULL DEFAULT 0,
          diferenca REAL NOT NULL DEFAULT 0
      );
    `);

    // Verificação e adição idempotente de colunas na tabela 'inventarios_estoque'
    const invCols = new Set((areaDb.prepare("PRAGMA table_info('inventarios_estoque')").all() as Array<{ name: string }>).map((c) => c.name));
    if (!invCols.has('empresa_id')) {
      areaDb.exec('ALTER TABLE inventarios_estoque ADD COLUMN empresa_id INTEGER REFERENCES empresas_unidades(id) ON DELETE SET NULL;');
      appliedMigrations++;
    }
    if (!invCols.has('area_id')) {
      areaDb.exec('ALTER TABLE inventarios_estoque ADD COLUMN area_id INTEGER DEFAULT 1;');
      appliedMigrations++;
    }
    if (!invCols.has('centro_custo_nome')) {
      areaDb.exec('ALTER TABLE inventarios_estoque ADD COLUMN centro_custo_nome TEXT;');
      appliedMigrations++;
    }
    if (!invCols.has('centro_custo_codigo')) {
      areaDb.exec('ALTER TABLE inventarios_estoque ADD COLUMN centro_custo_codigo TEXT;');
      appliedMigrations++;
    }
    if (!invCols.has('usuario_nome')) {
      areaDb.exec('ALTER TABLE inventarios_estoque ADD COLUMN usuario_nome TEXT;');
      appliedMigrations++;
    }
    if (!invCols.has('observacao')) {
      areaDb.exec('ALTER TABLE inventarios_estoque ADD COLUMN observacao TEXT;');
      appliedMigrations++;
    }
    if (!invCols.has('zera_por_lote')) {
      areaDb.exec('ALTER TABLE inventarios_estoque ADD COLUMN zera_por_lote INTEGER DEFAULT 0;');
      appliedMigrations++;
    }
    if (!invCols.has('zera_nao_listados')) {
      areaDb.exec('ALTER TABLE inventarios_estoque ADD COLUMN zera_nao_listados INTEGER DEFAULT 0;');
      appliedMigrations++;
    }
    if (!invCols.has('finalizado')) {
      areaDb.exec('ALTER TABLE inventarios_estoque ADD COLUMN finalizado INTEGER DEFAULT 0;');
      appliedMigrations++;
    }

    // 10. Verificação e adição idempotente de colunas na tabela 'itens_inventario'
    const itemInvCols = new Set((areaDb.prepare("PRAGMA table_info('itens_inventario')").all() as Array<{ name: string }>).map((c) => c.name));
    if (!itemInvCols.has('lote_id')) {
      areaDb.exec('ALTER TABLE itens_inventario ADD COLUMN lote_id INTEGER REFERENCES lotes_estoque(id) ON DELETE SET NULL;');
      appliedMigrations++;
    }
    if (!itemInvCols.has('numero_lote')) {
      areaDb.exec('ALTER TABLE itens_inventario ADD COLUMN numero_lote TEXT;');
      appliedMigrations++;
    }
    if (!itemInvCols.has('data_validade')) {
      areaDb.exec('ALTER TABLE itens_inventario ADD COLUMN data_validade DATE;');
      appliedMigrations++;
    }
    if (!itemInvCols.has('quantidade_sistema')) {
      areaDb.exec('ALTER TABLE itens_inventario ADD COLUMN quantidade_sistema REAL NOT NULL DEFAULT 0;');
      appliedMigrations++;
    }
    if (!itemInvCols.has('quantidade_fisica')) {
      areaDb.exec('ALTER TABLE itens_inventario ADD COLUMN quantidade_fisica REAL NOT NULL DEFAULT 0;');
      appliedMigrations++;
    }
    if (!itemInvCols.has('diferenca')) {
      areaDb.exec('ALTER TABLE itens_inventario ADD COLUMN diferenca REAL NOT NULL DEFAULT 0;');
      appliedMigrations++;
    }

    // 10.1 Verificação e adição idempotente de colunas na tabela 'emprestimos_institucionais'
    const empInstCols = new Set((areaDb.prepare("PRAGMA table_info('emprestimos_institucionais')").all() as Array<{ name: string }>).map((c) => c.name));
    if (!empInstCols.has('responsavel_entidade_parceira')) {
      areaDb.exec('ALTER TABLE emprestimos_institucionais ADD COLUMN responsavel_entidade_parceira TEXT;');
      appliedMigrations++;
    }
    if (!empInstCols.has('responsavel_entidade_nome')) {
      areaDb.exec('ALTER TABLE emprestimos_institucionais ADD COLUMN responsavel_entidade_nome TEXT;');
      appliedMigrations++;
    }

    // Migration do CHECK constraint do status para aceitar 'rascunho' e 'cancelado'
    try {
      const empTableSql = (areaDb.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='emprestimos_institucionais'").get() as any)?.sql || '';
      if (empTableSql.includes("CHECK (status IN ('pendente_devolucao', 'quitado'))") || empTableSql.includes("CHECK(status IN ('pendente_devolucao', 'quitado'))")) {
        areaDb.exec(`
          CREATE TABLE IF NOT EXISTS emprestimos_institucionais_new (
              id INTEGER PRIMARY KEY AUTOINCREMENT,
              numero_documento TEXT UNIQUE NOT NULL,
              tipo TEXT NOT NULL CHECK (tipo IN ('recebido', 'concedido')),
              entidade_id INTEGER NOT NULL REFERENCES fornecedores(id),
              entidade_nome TEXT,
              data_operacao DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
              data_prevista_devolucao DATE,
              data_quitacao DATETIME,
              status TEXT NOT NULL DEFAULT 'rascunho' CHECK (status IN ('rascunho', 'pendente_devolucao', 'quitado', 'cancelado')),
              responsavel_almoxarifado_id INTEGER NOT NULL REFERENCES usuarios(id),
              responsavel_almoxarifado_nome TEXT,
              responsavel_entidade_parceira TEXT,
              responsavel_entidade_nome TEXT,
              observacao TEXT
          );
          INSERT INTO emprestimos_institucionais_new SELECT * FROM emprestimos_institucionais;
          DROP TABLE emprestimos_institucionais;
          ALTER TABLE emprestimos_institucionais_new RENAME TO emprestimos_institucionais;
          CREATE INDEX IF NOT EXISTS idx_emp_inst_entidade ON emprestimos_institucionais (entidade_id);
          CREATE INDEX IF NOT EXISTS idx_emp_inst_status ON emprestimos_institucionais (status);
          CREATE INDEX IF NOT EXISTS idx_emp_inst_tipo ON emprestimos_institucionais (tipo);
        `);
        appliedMigrations++;
      }
    } catch (e: any) {
      console.warn(`[DB Área ${areaSigla}] Aviso ao migrar status de emprestimos_institucionais:`, e.message);
    }

    // 10.2 Verificação e adição idempotente de colunas na tabela 'itens_emprestimo_institucional'
    const itemEmpCols = new Set((areaDb.prepare("PRAGMA table_info('itens_emprestimo_institucional')").all() as Array<{ name: string }>).map((c) => c.name));
    if (!itemEmpCols.has('valor_unitario')) {
      areaDb.exec('ALTER TABLE itens_emprestimo_institucional ADD COLUMN valor_unitario REAL NOT NULL DEFAULT 0;');
      appliedMigrations++;
    }

    // 11. Índices de performance essenciais (Kardex, Notas Fiscais, Movimentações e Inventários)
    areaDb.exec(`
      CREATE INDEX IF NOT EXISTS idx_movimentacoes_prod_data ON movimentacoes (produto_id, data_movimentacao);
      CREATE INDEX IF NOT EXISTS idx_movimentacoes_nf ON movimentacoes (nota_fiscal_id);
      CREATE INDEX IF NOT EXISTS idx_movimentacoes_req ON movimentacoes (requisicao_id);
      CREATE INDEX IF NOT EXISTS idx_movimentacoes_cons ON movimentacoes (consumo_id);
      CREATE INDEX IF NOT EXISTS idx_itens_req_lote ON itens_requisicao (lote_id);
      CREATE INDEX IF NOT EXISTS idx_inventarios_codigo ON inventarios_estoque (codigo);
      CREATE INDEX IF NOT EXISTS idx_inventarios_empresa ON inventarios_estoque (empresa_id);
      CREATE INDEX IF NOT EXISTS idx_inventarios_area ON inventarios_estoque (area_id);
      CREATE INDEX IF NOT EXISTS idx_inventarios_data ON inventarios_estoque (data);
      CREATE INDEX IF NOT EXISTS idx_inventarios_centro_custo ON inventarios_estoque (centro_custo_id);
      CREATE INDEX IF NOT EXISTS idx_inventarios_finalizado ON inventarios_estoque (finalizado);
      CREATE INDEX IF NOT EXISTS idx_itens_inv_inventario ON itens_inventario (inventario_id);
      CREATE INDEX IF NOT EXISTS idx_itens_inv_produto ON itens_inventario (produto_id);
      CREATE INDEX IF NOT EXISTS idx_itens_inv_lote ON itens_inventario (lote_id);
    `);

    // 12. Atualiza user_version
    const currVer = (areaDb.prepare('PRAGMA user_version;').get() as any)?.user_version || 0;
    if (currVer < 3) {
      areaDb.exec('PRAGMA user_version = 3;');
    }
    try {
      areaDb.exec('INSERT OR IGNORE INTO versao_schema (versao) VALUES (3);');
      areaDb.exec('UPDATE versao_schema SET versao = MAX(versao, 3);');
    } catch {}

    ensureFilePermissions(dbFilePath);

    const finalVer = (areaDb.prepare('PRAGMA user_version;').get() as any)?.user_version || 0;
    const jMode = (areaDb.prepare('PRAGMA journal_mode;').get() as any)?.journal_mode;
    console.log(`[DB Área ${areaSigla}] Conectado: ${dbFilePath} | user_version: ${finalVer} | journal_mode: ${jMode} | Migrações aplicadas: ${appliedMigrations}`);
  } catch (err: any) {
    diagnoseDbWriteError(`migrateAreaDb(${areaSigla})`, dbFilePath, err);
  }
}

/**
 * Sincroniza os espelhos de usuários, centros de custo e empresas/unidades do banco central para um banco de área
 */
function normalizeMirrorKey(val: unknown): string {
  if (val === null || val === undefined) return '';
  return String(val).trim().replace(/\s+/g, ' ').toUpperCase();
}

export interface MirrorSyncConflict {
  entidade: 'grupo' | 'subgrupo';
  id: number;
  codigo?: string | null;
  nome?: string | null;
  motivo: string;
}

export interface MirrorSyncAreaResult {
  success: boolean;
  conflicts: MirrorSyncConflict[];
  error?: string;
}

export interface MirrorSyncAllResult {
  success: boolean;
  synced_areas: string[];
  skipped_unavailable: Array<{ area_sigla: string; arquivo_db: string; motivo: string }>;
  conflicts: Array<MirrorSyncConflict & { area_sigla: string }>;
  errors: Array<{ area_sigla: string; motivo: string }>;
}

/**
 * Resolve a cadeia de nomes anteriores oficiais registrados em `logs_acesso`
 * para validar identidade anterior durante sincronizações e recuperações pós-interrupção.
 */
export function getValidPriorNamesForCatalogEntity(
  centralDb: DatabaseSync,
  entidade: 'grupo' | 'subgrupo',
  id: number,
  currentCodigo: string | null | undefined,
  currentNome: string | null | undefined,
  currentGrupoId?: number | null
): Set<string> {
  const valid = new Set<string>();
  const currentNomeKey = normalizeMirrorKey(currentNome);
  const currentCodKey = normalizeMirrorKey(currentCodigo);
  if (currentNomeKey) valid.add(currentNomeKey);

  try {
    const actions =
      entidade === 'grupo'
        ? ['catalogo_edicao_grupo', 'catalogo_edicao_grupo_pendente_sync']
        : ['catalogo_edicao_subgrupo', 'catalogo_edicao_subgrupo_pendente_sync'];
    const rows = centralDb
      .prepare(`
        SELECT detalhes
        FROM logs_acesso
        WHERE acao IN (?, ?)
        ORDER BY id DESC
      `)
      .all(actions[0], actions[1]) as Array<{ detalhes: string }>;

    const edges: Array<{ prev: string; next: string }> = [];
    for (const r of rows) {
      if (!r?.detalhes) continue;
      try {
        const d = JSON.parse(r.detalhes);
        const rowId = Number(entidade === 'grupo' ? (d.grupo_id ?? d.id) : (d.subgrupo_id ?? d.id));
        if (rowId !== id) continue;

        const hasExplicitCodeInLog =
          'codigo' in d ||
          d.valores_novos?.codigo !== undefined ||
          d.valores_anteriores?.codigo !== undefined;
        if (hasExplicitCodeInLog) {
          const rowCodigo = normalizeMirrorKey(d.codigo ?? d.valores_novos?.codigo ?? d.valores_anteriores?.codigo);
          if (rowCodigo !== currentCodKey) continue;
        }

        if (entidade === 'subgrupo' && d.grupo_id !== undefined) {
          const logGid = d.grupo_id !== null ? Number(d.grupo_id) : null;
          const expectedGid = currentGrupoId !== undefined && currentGrupoId !== null ? Number(currentGrupoId) : null;
          if (logGid !== expectedGid) continue;
        }

        const prevName = normalizeMirrorKey(d.nome_anterior ?? d.valores_anteriores?.nome);
        const nextName = normalizeMirrorKey(d.nome_novo ?? d.valores_novos?.nome);
        if (prevName && nextName && prevName !== nextName) {
          edges.push({ prev: prevName, next: nextName });
        }
      } catch {
        // ignora log malformado
      }
    }

    // Caminha para trás a partir do nome oficial atual no banco central
    let added = true;
    while (added) {
      added = false;
      for (const edge of edges) {
        if (valid.has(edge.next) && !valid.has(edge.prev)) {
          valid.add(edge.prev);
          added = true;
        }
      }
    }
  } catch {
    // ignora se logs_acesso não existir em cenário isolado
  }

  return valid;
}

/**
 * Sincroniza EXCLUSIVAMENTE os cadastros de grupos e subgrupos do banco central
 * para um único banco de área, executando dentro de transação individual por área
 * (ou SAVEPOINT quando invocada dentro de outra rotina).
 * Nunca grava usuários, centros de custo, unidades, empresas ou fornecedores.
 */
export function syncGruposESubgruposToArea(
  areaDb: DatabaseSync,
  options?: {
    allowedGroupPreviousNames?: Map<number, Set<string>>;
    allowedSubgroupPreviousNames?: Map<number, Set<string>>;
    useSavepoint?: boolean;
    simulateFailureAfterWrite?: boolean;
  }
): MirrorSyncAreaResult {
  const conflicts: MirrorSyncConflict[] = [];
  const useSavepoint = options?.useSavepoint === true;
  const faultAfterWrite =
    process.env.NODE_ENV === 'test' &&
    process.env.ALMOX_ENABLE_TEST_FAULT_INJECTION === '1' &&
    options?.simulateFailureAfterWrite === true;

  try {
    const central = getCentralDb();

    const grupos = central.prepare('SELECT id, codigo, nome, tipo_padrao, ativo FROM grupos_produtos').all() as any[];
    const subgrupos = central.prepare('SELECT id, grupo_id, codigo, nome, ativo, criado_em FROM subgrupos_produtos').all() as any[];

    const localGrupos = areaDb.prepare('SELECT id, codigo, nome, tipo_padrao, ativo FROM grupos_produtos').all() as any[];
    const localSubgrupos = areaDb.prepare('SELECT id, grupo_id, codigo, nome, ativo, criado_em FROM subgrupos_produtos').all() as any[];

    const localGrupoById = new Map<number, any>(localGrupos.map((g) => [Number(g.id), g]));
    const localSgById = new Map<number, any>(localSubgrupos.map((s) => [Number(s.id), s]));

    const centralGrupoById = new Map<number, any>(grupos.map((g) => [Number(g.id), g]));
    const conflictedGroupIds = new Set<number>();
    const validGroupIdsAfterSync = new Set<number>(localGrupos.map((g) => Number(g.id)));
    const renamedGroupEffectiveNames = new Map<number, string>();

    const groupsToInsert: any[] = [];
    const groupsToUpdateSafe: any[] = [];
    const groupsToRenameSafe: any[] = [];

    for (const g of grupos) {
      const gid = Number(g.id);
      const gNomeKey = normalizeMirrorKey(g.nome);
      const gCodKey = normalizeMirrorKey(g.codigo);
      const localExisting = localGrupoById.get(gid);

      if (localExisting) {
        const localNomeKey = normalizeMirrorKey(localExisting.nome);
        const localCodKey = normalizeMirrorKey(localExisting.codigo);

        if (localCodKey !== gCodKey) {
          conflictedGroupIds.add(gid);
          conflicts.push({
            entidade: 'grupo',
            id: gid,
            codigo: g.codigo,
            nome: g.nome,
            motivo: `Identidade divergente no ID ${gid}: local (${localExisting.codigo || '-'} / ${localExisting.nome}) vs central (${g.codigo || '-'} / ${g.nome}). Registro local preservado sem sobrescrita.`,
          });
          continue;
        }

        if (localNomeKey !== gNomeKey) {
          const validPrior = getValidPriorNamesForCatalogEntity(central, 'grupo', gid, g.codigo, g.nome);
          const extraAllowed = options?.allowedGroupPreviousNames?.get(gid);
          if (extraAllowed) {
            for (const n of extraAllowed) validPrior.add(normalizeMirrorKey(n));
          }

          const dupOtherNome = localGrupos.find(
            (lg) => Number(lg.id) !== gid && normalizeMirrorKey(lg.nome) === gNomeKey
          );

          if (!validPrior.has(localNomeKey) || dupOtherNome) {
            conflictedGroupIds.add(gid);
            conflicts.push({
              entidade: 'grupo',
              id: gid,
              codigo: g.codigo,
              nome: g.nome,
              motivo: dupOtherNome
                ? `Conflito ao sincronizar renomeação do grupo ID ${gid}: o nome "${g.nome}" já está em uso pelo grupo local ID ${dupOtherNome.id}. Registro preservado sem sobrescrita.`
                : `Identidade divergente no ID ${gid}: local (${localExisting.codigo || '-'} / ${localExisting.nome}) vs central (${g.codigo || '-'} / ${g.nome}). Registro local preservado sem sobrescrita.`,
            });
            continue;
          }

          groupsToRenameSafe.push(g);
          renamedGroupEffectiveNames.set(gid, gNomeKey);
          continue;
        }

        const localAtivo = Number(localExisting.ativo ?? 1);
        const centralAtivo = Number(g.ativo ?? 1);
        if (localExisting.tipo_padrao !== g.tipo_padrao || localAtivo !== centralAtivo) {
          groupsToUpdateSafe.push(g);
        }
      } else {
        const dupCodigo = gCodKey
          ? localGrupos.find((lg) => Number(lg.id) !== gid && normalizeMirrorKey(lg.codigo) === gCodKey)
          : null;
        const dupNome = localGrupos.find((lg) => Number(lg.id) !== gid && normalizeMirrorKey(lg.nome) === gNomeKey);

        if (dupCodigo || dupNome) {
          conflictedGroupIds.add(gid);
          conflicts.push({
            entidade: 'grupo',
            id: gid,
            codigo: g.codigo,
            nome: g.nome,
            motivo: dupCodigo
              ? `Conflito de código "${g.codigo}" com o grupo local ID ${dupCodigo.id} (${dupCodigo.nome}). Sincronização bloqueada.`
              : `Conflito de nome "${g.nome}" com o grupo local ID ${dupNome.id} (${dupNome.codigo || '-'}). Sincronização bloqueada.`,
          });
          continue;
        }

        groupsToInsert.push(g);
        validGroupIdsAfterSync.add(gid);
      }
    }

    const subgroupsToInsert: any[] = [];
    const subgroupsToUpdateSafe: any[] = [];
    const subgroupsToRenameSafe: any[] = [];

    for (const sg of subgrupos) {
      const sgId = Number(sg.id);
      const sgParentId = sg.grupo_id !== null && sg.grupo_id !== undefined ? Number(sg.grupo_id) : null;
      const sgNomeKey = normalizeMirrorKey(sg.nome);
      const sgCodKey = normalizeMirrorKey(sg.codigo);

      if (sgParentId !== null) {
        if (conflictedGroupIds.has(sgParentId)) {
          conflicts.push({
            entidade: 'subgrupo',
            id: sgId,
            codigo: sg.codigo,
            nome: sg.nome,
            motivo: `Grupo pai ID ${sgParentId} possui conflito de identidade na área. Subgrupo não sincronizado.`,
          });
          continue;
        }
        if (!validGroupIdsAfterSync.has(sgParentId)) {
          conflicts.push({
            entidade: 'subgrupo',
            id: sgId,
            codigo: sg.codigo,
            nome: sg.nome,
            motivo: `Grupo pai ID ${sgParentId} inexistente no banco local. Vínculo bloqueado.`,
          });
          continue;
        }
        const localParent = localGrupoById.get(sgParentId);
        const centralParent = centralGrupoById.get(sgParentId);
        const effectiveParentName = renamedGroupEffectiveNames.get(sgParentId) ?? normalizeMirrorKey(localParent?.nome);
        if (
          localParent &&
          centralParent &&
          (effectiveParentName !== normalizeMirrorKey(centralParent.nome) ||
            normalizeMirrorKey(localParent.codigo) !== normalizeMirrorKey(centralParent.codigo))
        ) {
          conflicts.push({
            entidade: 'subgrupo',
            id: sgId,
            codigo: sg.codigo,
            nome: sg.nome,
            motivo: `Grupo pai ID ${sgParentId} diverge entre central e área. Vínculo bloqueado.`,
          });
          continue;
        }
      }

      try {
        const incompatibleProd = areaDb
          .prepare(`
            SELECT id, codigo, grupo_id
            FROM produtos
            WHERE subgrupo_id = ?
              AND COALESCE(grupo_id, -1) != COALESCE(?, -2)
            LIMIT 1
          `)
          .get(sgId, sgParentId) as any;
        if (incompatibleProd) {
          conflicts.push({
            entidade: 'subgrupo',
            id: sgId,
            codigo: sg.codigo,
            nome: sg.nome,
            motivo: `Produto local ${incompatibleProd.codigo} aponta para subgrupo ${sgId} no grupo ${incompatibleProd.grupo_id}, divergente do grupo pai ${sgParentId}. Registro preservado sem alteração.`,
          });
          continue;
        }
      } catch {}

      const localExistingSg = localSgById.get(sgId);
      if (localExistingSg) {
        const localSgParent =
          localExistingSg.grupo_id !== null && localExistingSg.grupo_id !== undefined
            ? Number(localExistingSg.grupo_id)
            : null;
        const localSgNomeKey = normalizeMirrorKey(localExistingSg.nome);
        const localSgCodKey = normalizeMirrorKey(localExistingSg.codigo);

        if (localSgParent !== sgParentId || localSgCodKey !== sgCodKey) {
          conflicts.push({
            entidade: 'subgrupo',
            id: sgId,
            codigo: sg.codigo,
            nome: sg.nome,
            motivo: `Identidade divergente no subgrupo ID ${sgId}: local (grupo=${localSgParent}, ${localExistingSg.codigo || '-'} / ${localExistingSg.nome}) vs central (grupo=${sgParentId}, ${sg.codigo || '-'} / ${sg.nome}). Registro local preservado sem sobrescrita.`,
          });
          continue;
        }

        if (localSgNomeKey !== sgNomeKey) {
          const validPriorSg = getValidPriorNamesForCatalogEntity(
            central,
            'subgrupo',
            sgId,
            sg.codigo,
            sg.nome,
            sgParentId
          );
          const extraAllowedSg = options?.allowedSubgroupPreviousNames?.get(sgId);
          if (extraAllowedSg) {
            for (const n of extraAllowedSg) validPriorSg.add(normalizeMirrorKey(n));
          }

          const dupSgOtherNome = localSubgrupos.find(
            (ls) =>
              Number(ls.id) !== sgId &&
              Number(ls.grupo_id ?? 0) === Number(sgParentId ?? 0) &&
              normalizeMirrorKey(ls.nome) === sgNomeKey
          );

          if (!validPriorSg.has(localSgNomeKey) || dupSgOtherNome) {
            conflicts.push({
              entidade: 'subgrupo',
              id: sgId,
              codigo: sg.codigo,
              nome: sg.nome,
              motivo: dupSgOtherNome
                ? `Conflito ao sincronizar renomeação do subgrupo ID ${sgId}: já existe o subgrupo "${dupSgOtherNome.nome}" (ID ${dupSgOtherNome.id}) neste grupo.`
                : `Identidade divergente no subgrupo ID ${sgId}: local (grupo=${localSgParent}, ${localExistingSg.codigo || '-'} / ${localExistingSg.nome}) vs central (grupo=${sgParentId}, ${sg.codigo || '-'} / ${sg.nome}). Registro local preservado sem sobrescrita.`,
            });
            continue;
          }

          subgroupsToRenameSafe.push(sg);
          continue;
        }

        if (Number(localExistingSg.ativo ?? 1) !== Number(sg.ativo ?? 1)) {
          subgroupsToUpdateSafe.push(sg);
        }
      } else {
        const dupSgCodigo = sgCodKey
          ? localSubgrupos.find((ls) => Number(ls.id) !== sgId && normalizeMirrorKey(ls.codigo) === sgCodKey)
          : null;
        const dupSgNome = localSubgrupos.find(
          (ls) =>
            Number(ls.id) !== sgId &&
            Number(ls.grupo_id ?? 0) === Number(sgParentId ?? 0) &&
            normalizeMirrorKey(ls.nome) === sgNomeKey
        );

        if (dupSgCodigo || dupSgNome) {
          conflicts.push({
            entidade: 'subgrupo',
            id: sgId,
            codigo: sg.codigo,
            nome: sg.nome,
            motivo: dupSgCodigo
              ? `Conflito de código "${sg.codigo}" com subgrupo local ID ${dupSgCodigo.id} (${dupSgCodigo.nome}). Sincronização bloqueada.`
              : `Conflito de nome "${sg.nome}" no grupo ID ${sgParentId} com subgrupo local ID ${dupSgNome.id}. Sincronização bloqueada.`,
          });
          continue;
        }

        subgroupsToInsert.push(sg);
      }
    }

    if (conflicts.length > 0) {
      for (const c of conflicts) {
        console.warn(`[DB Mirror] Conflito de sincronização (${c.entidade} #${c.id}): ${c.motivo}`);
      }
    }

    if (
      groupsToInsert.length > 0 ||
      groupsToUpdateSafe.length > 0 ||
      groupsToRenameSafe.length > 0 ||
      subgroupsToInsert.length > 0 ||
      subgroupsToUpdateSafe.length > 0 ||
      subgroupsToRenameSafe.length > 0
    ) {
      if (useSavepoint) {
        areaDb.exec('SAVEPOINT mirror_grupos_sync;');
      } else {
        areaDb.exec('BEGIN IMMEDIATE TRANSACTION;');
      }
      try {
        const insG = areaDb.prepare(
          'INSERT INTO grupos_produtos (id, codigo, nome, tipo_padrao, ativo) VALUES (?, ?, ?, ?, ?)'
        );
        const updGSafe = areaDb.prepare(
          'UPDATE grupos_produtos SET tipo_padrao = ?, ativo = ? WHERE id = ?'
        );
        const renameGSafe = areaDb.prepare(
          'UPDATE grupos_produtos SET nome = ?, tipo_padrao = ?, ativo = ? WHERE id = ?'
        );
        const insSg = areaDb.prepare(
          'INSERT INTO subgrupos_produtos (id, grupo_id, codigo, nome, ativo, criado_em) VALUES (?, ?, ?, ?, ?, ?)'
        );
        const updSgSafe = areaDb.prepare(
          'UPDATE subgrupos_produtos SET ativo = ? WHERE id = ?'
        );
        const renameSgSafe = areaDb.prepare(
          'UPDATE subgrupos_produtos SET nome = ?, ativo = ? WHERE id = ?'
        );
        const syncProdSgName = areaDb.prepare(
          'UPDATE produtos SET subgrupo_nome = ? WHERE subgrupo_id = ? AND COALESCE(grupo_id, -1) = COALESCE(?, -1)'
        );

        for (const g of groupsToInsert) {
          insG.run(g.id, g.codigo, g.nome, g.tipo_padrao, g.ativo ?? 1);
        }
        for (const g of groupsToUpdateSafe) {
          updGSafe.run(g.tipo_padrao, g.ativo ?? 1, g.id);
        }
        for (const g of groupsToRenameSafe) {
          renameGSafe.run(g.nome, g.tipo_padrao, g.ativo ?? 1, g.id);
        }
        for (const sg of subgroupsToInsert) {
          insSg.run(sg.id, sg.grupo_id, sg.codigo ?? null, sg.nome, sg.ativo ?? 1, sg.criado_em || new Date().toISOString());
        }
        for (const sg of subgroupsToUpdateSafe) {
          updSgSafe.run(sg.ativo ?? 1, sg.id);
        }
        for (const sg of subgroupsToRenameSafe) {
          renameSgSafe.run(sg.nome, sg.ativo ?? 1, sg.id);
          syncProdSgName.run(sg.nome, sg.id, sg.grupo_id ?? null);
        }

        if (faultAfterWrite) {
          throw new Error('FALHA_SIMULADA_POS_ESCRITA_SYNC_AREA');
        }

        if (useSavepoint) {
          areaDb.exec('RELEASE SAVEPOINT mirror_grupos_sync;');
        } else {
          areaDb.exec('COMMIT;');
        }
      } catch (saveErr) {
        try {
          if (useSavepoint) {
            areaDb.exec('ROLLBACK TO SAVEPOINT mirror_grupos_sync; RELEASE SAVEPOINT mirror_grupos_sync;');
          } else {
            areaDb.exec('ROLLBACK;');
          }
        } catch {}
        throw saveErr;
      }
    }

    return { success: true, conflicts };
  } catch (err: any) {
    const dbPath = (areaDb as any).__dbPath || 'area.db';
    diagnoseDbWriteError('syncGruposESubgruposToArea', dbPath, err);
    return {
      success: false,
      conflicts,
      error: err?.message || 'Falha ao sincronizar grupos e subgrupos da área.',
    };
  }
}

/**
 * Sincroniza EXCLUSIVAMENTE grupos e subgrupos do banco central para as áreas ativas disponíveis,
 * executando uma transação individual por banco de área e sem tocar usuários, centros de custo ou outros cadastros.
 */
export function syncGruposESubgruposToAllAreas(options?: {
  targetAreaSiglas?: string[];
  allowedGroupPreviousNames?: Map<number, Set<string>>;
  allowedSubgroupPreviousNames?: Map<number, Set<string>>;
  simulateFailureArea?: string;
}): MirrorSyncAllResult {
  const areas = getAllActiveAreas();
  const targetSet = options?.targetAreaSiglas
    ? new Set(options.targetAreaSiglas.map((s) => s.toUpperCase().trim()))
    : null;
  const faultArea =
    process.env.NODE_ENV === 'test' &&
    process.env.ALMOX_ENABLE_TEST_FAULT_INJECTION === '1' &&
    options?.simulateFailureArea
      ? options.simulateFailureArea.toUpperCase().trim()
      : null;

  const syncedAreas: string[] = [];
  const skippedUnavailable: Array<{ area_sigla: string; arquivo_db: string; motivo: string }> = [];
  const allConflicts: Array<MirrorSyncConflict & { area_sigla: string }> = [];
  const errors: Array<{ area_sigla: string; motivo: string }> = [];

  for (const a of areas) {
    const sigla = a.sigla.toUpperCase();
    if (targetSet && !targetSet.has(sigla)) {
      continue;
    }

    if (!isAreaDbFileAvailable(a.arquivo_db)) {
      skippedUnavailable.push({
        area_sigla: sigla,
        arquivo_db: a.arquivo_db,
        motivo: `Arquivo de banco da área ${sigla} (${a.arquivo_db}) indisponível no diretório configurado.`,
      });
      continue;
    }

    try {
      if (faultArea === sigla) {
        throw new Error(`FALHA_SIMULADA_SINCRONIZACAO_${sigla}`);
      }

      const areaDb = getAreaDb(a.sigla);
      const res = syncGruposESubgruposToArea(areaDb, {
        allowedGroupPreviousNames: options?.allowedGroupPreviousNames,
        allowedSubgroupPreviousNames: options?.allowedSubgroupPreviousNames,
        useSavepoint: false,
      });

      if (res?.conflicts?.length) {
        for (const c of res.conflicts) {
          allConflicts.push({ ...c, area_sigla: sigla });
        }
      }

      if (!res.success) {
        errors.push({
          area_sigla: sigla,
          motivo: res.error || `Falha ao gravar espelhos de grupos/subgrupos na área ${sigla}.`,
        });
      } else {
        syncedAreas.push(sigla);
      }
    } catch (e: any) {
      const msg = e?.message || `Falha inesperada ao sincronizar grupos e subgrupos para área ${sigla}.`;
      console.error(`[DB Mirror Grupos] Falha na área ${sigla}:`, msg);
      errors.push({ area_sigla: sigla, motivo: msg });
    }
  }

  return {
    success: errors.length === 0 && allConflicts.length === 0,
    synced_areas: syncedAreas,
    skipped_unavailable: skippedUnavailable,
    conflicts: allConflicts,
    errors,
  };
}

/**
 * Sincroniza os espelhos de usuários, centros de custo e empresas/unidades do banco central para um banco de área
 */
export function syncMirrorsToArea(
  areaDb: DatabaseSync,
  options?: {
    allowedGroupPreviousNames?: Map<number, Set<string>>;
    allowedSubgroupPreviousNames?: Map<number, Set<string>>;
  }
): MirrorSyncAreaResult {
  const conflicts: MirrorSyncConflict[] = [];
  try {
    const central = getCentralDb();

    // 1. Centros de custo
    const ccs = central.prepare('SELECT id, codigo, nome, departamento, responsavel, ativo, criado_em FROM centros_custo').all() as any[];
    const insCc = areaDb.prepare(`
      INSERT OR REPLACE INTO centros_custo (id, codigo, nome, departamento, responsavel, ativo, criado_em)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);
    for (const c of ccs) {
      insCc.run(c.id, c.codigo, c.nome, c.departamento, c.responsavel, c.ativo ?? 1, c.criado_em || new Date().toISOString());
    }

    // 2. Usuários (espelho completo para consultas e integridade, sem senha_hash)
    try {
      const areaUserCols = new Set((areaDb.prepare("PRAGMA table_info('usuarios')").all() as Array<{ name: string }>).map((c) => c.name));
      if (!areaUserCols.has('status_autorizacao')) {
        areaDb.exec("ALTER TABLE usuarios ADD COLUMN status_autorizacao TEXT NOT NULL DEFAULT 'aprovado';");
      }
    } catch {}

    const users = central.prepare(`
      SELECT id, codigo, nome, login, cpf, email, perfil, cargo_nome, permissoes, centro_custo_id, ativo, status_autorizacao, criado_em, ultimo_acesso
      FROM usuarios
    `).all() as any[];
    const insUser = areaDb.prepare(`
      INSERT OR REPLACE INTO usuarios (id, codigo, nome, login, senha_hash, cpf, email, perfil, cargo_nome, permissoes, centro_custo_id, ativo, status_autorizacao, criado_em, ultimo_acesso)
      VALUES (?, ?, ?, ?, '', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const u of users) {
      insUser.run(
        u.id, u.codigo, u.nome, u.login, u.cpf, u.email,
        u.perfil, u.cargo_nome, u.permissoes, u.centro_custo_id,
        u.ativo ?? 1, u.status_autorizacao || 'aprovado', u.criado_em || new Date().toISOString(), u.ultimo_acesso
      );
    }

    // 3. Grupos e Subgrupos de produtos (delegado para rotina dedicada segura)
    const grpRes = syncGruposESubgruposToArea(areaDb, {
      allowedGroupPreviousNames: options?.allowedGroupPreviousNames,
      allowedSubgroupPreviousNames: options?.allowedSubgroupPreviousNames,
      useSavepoint: true,
    });
    if (grpRes.conflicts.length > 0) {
      conflicts.push(...grpRes.conflicts);
    }
    if (!grpRes.success) {
      return {
        success: false,
        conflicts,
        error: grpRes.error || 'Falha ao sincronizar espelhos de grupos e subgrupos.',
      };
    }

    // 4.1 Unidades de Medida
    const unidades = central.prepare('SELECT id, sigla, descricao, ativo, criado_em FROM unidades_medida').all() as any[];
    const insUm = areaDb.prepare(`
      INSERT OR REPLACE INTO unidades_medida (id, sigla, descricao, ativo, criado_em)
      VALUES (?, ?, ?, ?, ?)
    `);
    for (const um of unidades) {
      insUm.run(um.id, um.sigla, um.descricao, um.ativo ?? 1, um.criado_em || new Date().toISOString());
    }
    if (unidades.length > 0) {
      const umPlaceholders = unidades.map(() => '?').join(',');
      areaDb.prepare(`DELETE FROM unidades_medida WHERE id NOT IN (${umPlaceholders})`).run(...unidades.map((u) => u.id));
    }

    const userIds = users.map((u) => u.id);
    if (userIds.length > 0) {
      const placeholders = userIds.map(() => '?').join(',');
      areaDb.prepare(`DELETE FROM usuarios WHERE id NOT IN (${placeholders})`).run(...userIds);
    }

    // 3. Módulos do usuário
    try {
      const mods = central.prepare('SELECT usuario_id, modulo_chave FROM usuario_modulos').all() as any[];
      const insMod = areaDb.prepare('INSERT OR IGNORE INTO usuario_modulos (usuario_id, modulo_chave) VALUES (?, ?)');
      for (const m of mods) {
        insMod.run(m.usuario_id, m.modulo_chave);
      }
    } catch {}

    // 4. Empresas / Unidades
    try {
      const emps = central.prepare('SELECT id, codigo, nome, cnpj, endereco, cidade, uf, ativo, criado_em FROM empresas_unidades').all() as any[];
      const insEmp = areaDb.prepare(`
        INSERT OR REPLACE INTO empresas_unidades (id, codigo, nome, cnpj, endereco, cidade, uf, ativo, criado_em)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (const e of emps) {
        insEmp.run(e.id, e.codigo, e.nome, e.cnpj || null, e.endereco || null, e.cidade || null, e.uf || null, e.ativo ?? 1, e.criado_em || new Date().toISOString());
      }
    } catch {}

    // 5. Fornecedores e Entidades Parceiras (Compartilhados globalmente em todas as áreas)
    try {
      const forns = central.prepare(`
        SELECT id, codigo, razao_social, nome_fantasia, cnpj, tipo_entidade, inscricao_estadual,
               telefone, email, contato_responsavel, endereco, cidade, uf, observacoes, ativo, criado_em
        FROM fornecedores
      `).all() as any[];

      const insForn = areaDb.prepare(`
        INSERT OR REPLACE INTO fornecedores (
          id, codigo, razao_social, nome_fantasia, cnpj, tipo_entidade, inscricao_estadual,
          telefone, email, contato_responsavel, endereco, cidade, uf, observacoes, ativo, criado_em
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);

      for (const f of forns) {
        insForn.run(
          f.id,
          f.codigo,
          f.razao_social,
          f.nome_fantasia || null,
          f.cnpj || null,
          f.tipo_entidade || 'fornecedor_comercial',
          f.inscricao_estadual || null,
          f.telefone || null,
          f.email || null,
          f.contato_responsavel || null,
          f.endereco || null,
          f.cidade || null,
          f.uf || null,
          f.observacoes || null,
          f.ativo ?? 1,
          f.criado_em || new Date().toISOString()
        );
      }

      try {
        const insFornEnt = areaDb.prepare(`
          INSERT OR REPLACE INTO fornecedores_entidades (
            id, codigo, razao_social, nome_fantasia, cnpj, tipo_entidade, inscricao_estadual,
            telefone, email, contato_responsavel, endereco, cidade, uf, observacoes, ativo
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `);
        for (const f of forns) {
          insFornEnt.run(
            f.id,
            f.codigo,
            f.razao_social,
            f.nome_fantasia || null,
            f.cnpj || null,
            f.tipo_entidade || 'fornecedor_comercial',
            f.inscricao_estadual || null,
            f.telefone || null,
            f.email || null,
            f.contato_responsavel || null,
            f.endereco || null,
            f.cidade || null,
            f.uf || null,
            f.observacoes || null,
            f.ativo ?? 1
          );
        }
      } catch {}
    } catch (e: any) {
      console.warn('[DB Mirror] Aviso ao sincronizar fornecedores:', e.message);
    }

    return { success: true, conflicts };
  } catch (err: any) {
    const dbPath = (areaDb as any).__dbPath || 'area.db';
    diagnoseDbWriteError('syncMirrorsToArea', dbPath, err);
    return { success: false, conflicts, error: err?.message || 'Falha ao sincronizar espelhos da área.' };
  }
}

/**
 * Sincroniza espelhos para todos os bancos de áreas ativas já disponíveis no disco.
 * Não cria arquivos de banco vazios para áreas indisponíveis e reporta integralmente sucessos, conflitos e falhas.
 */
export function syncMirrorsToAllAreas(options?: {
  targetAreaSiglas?: string[];
  allowedGroupPreviousNames?: Map<number, Set<string>>;
  allowedSubgroupPreviousNames?: Map<number, Set<string>>;
  simulateFailureArea?: string;
}): MirrorSyncAllResult {
  const areas = getAllActiveAreas();
  const targetSet = options?.targetAreaSiglas
    ? new Set(options.targetAreaSiglas.map((s) => s.toUpperCase().trim()))
    : null;
  const faultArea =
    process.env.NODE_ENV === 'test' &&
    process.env.ALMOX_ENABLE_TEST_FAULT_INJECTION === '1' &&
    options?.simulateFailureArea
      ? options.simulateFailureArea.toUpperCase().trim()
      : null;

  const syncedAreas: string[] = [];
  const skippedUnavailable: Array<{ area_sigla: string; arquivo_db: string; motivo: string }> = [];
  const allConflicts: Array<MirrorSyncConflict & { area_sigla: string }> = [];
  const errors: Array<{ area_sigla: string; motivo: string }> = [];

  for (const a of areas) {
    const sigla = a.sigla.toUpperCase();
    if (targetSet && !targetSet.has(sigla)) {
      continue;
    }

    if (!isAreaDbFileAvailable(a.arquivo_db)) {
      skippedUnavailable.push({
        area_sigla: sigla,
        arquivo_db: a.arquivo_db,
        motivo: `Arquivo de banco da área ${sigla} (${a.arquivo_db}) indisponível no diretório configurado.`,
      });
      continue;
    }

    try {
      if (faultArea === sigla) {
        throw new Error(`FALHA_SIMULADA_SINCRONIZACAO_${sigla}`);
      }

      const areaDb = getAreaDb(a.sigla);
      const res = syncMirrorsToArea(areaDb, {
        allowedGroupPreviousNames: options?.allowedGroupPreviousNames,
        allowedSubgroupPreviousNames: options?.allowedSubgroupPreviousNames,
      });

      if (res?.conflicts?.length) {
        for (const c of res.conflicts) {
          allConflicts.push({ ...c, area_sigla: sigla });
        }
      }

      if (!res.success) {
        errors.push({
          area_sigla: sigla,
          motivo: res.error || `Falha ao gravar espelhos na área ${sigla}.`,
        });
      } else {
        syncedAreas.push(sigla);
      }
    } catch (e: any) {
      const msg = e?.message || `Falha inesperada ao sincronizar área ${sigla}.`;
      console.error(`[DB Mirror] Falha ao sincronizar espelhos para área ${sigla}:`, msg);
      errors.push({ area_sigla: sigla, motivo: msg });
    }
  }

  return {
    success: errors.length === 0 && allConflicts.length === 0,
    synced_areas: syncedAreas,
    skipped_unavailable: skippedUnavailable,
    conflicts: allConflicts,
    errors,
  };
}

/**
 * Retorna o banco de dados da área atualmente ativa no contexto da requisição.
 * Se nenhum contexto estiver ativo, retorna o banco do Almoxarifado (ALM).
 */
export function getCurrentAreaDb(): DatabaseSync {
  const store = currentAreaStorage.getStore();
  if (store && store.db) {
    return store.db;
  }
  return getAreaDb('ALM');
}

/**
 * Proxy dinâmico para a conexão ativa da área.
 * Qualquer chamada a db.prepare(...), db.exec(...) irá automaticamente
 * operar no banco da área da requisição atual!
 */
export const db = new Proxy({} as DatabaseSync, {
  get(_target, prop) {
    const active = getCurrentAreaDb();
    const val = (active as any)[prop];
    if (typeof val === 'function') {
      return val.bind(active);
    }
    return val;
  }
});

export function runInAreaContext<T>(siglaOrId: string | number, fn: () => T): T {
  const area = getAreaBySiglaOrId(siglaOrId);
  if (!area) {
    throw new Error(`Área "${siglaOrId}" não encontrada.`);
  }
  const areaDb = getAreaDb(area.sigla);
  return currentAreaStorage.run({ areaSigla: area.sigla, areaId: area.id, db: areaDb }, fn);
}

/**
 * Cria ou recupera o lote padrão 'SEM LOTE' para produtos que não controlam validade
 */
export function getOrCreateSemLote(produtoId: number, fornecedorId?: number | null, customDb?: DatabaseSync) {
  const targetDb = customDb || db;
  let lote = targetDb.prepare(`
    SELECT * FROM lotes_estoque 
    WHERE produto_id = ? AND numero_lote = 'SEM LOTE'
  `).get(produtoId) as any;

  if (!lote) {
    const info = targetDb.prepare(`
      INSERT INTO lotes_estoque (
        produto_id, numero_lote, data_validade, quantidade_inicial, quantidade_atual,
        fornecedor_id, documento_referencia
      ) VALUES (?, 'SEM LOTE', NULL, 0, 0, ?, 'PADRAO-SEM-VALIDADE')
    `).run(produtoId, fornecedorId || null);
    lote = targetDb.prepare('SELECT * FROM lotes_estoque WHERE id = ?').get(info.lastInsertRowid);
  }
  return lote;
}

/**
 * Gera de forma garantida e atômica o próximo número sequencial para um documento,
 * encontrando o maior sequencial numérico já existente no banco e incrementando-o.
 * Se houver colisões residuais, incrementa em loop até encontrar um número livre.
 */
export function generateNextDocumentNumber(
  targetDb: any,
  tableName: string,
  columnName: string,
  prefix: string,
  padLength: number = 4
): string {
  const conn = targetDb || db;
  const rows = conn.prepare(`
    SELECT ${columnName} as doc_num FROM ${tableName} WHERE ${columnName} LIKE ?
  `).all(`${prefix}%`) as Array<{ doc_num: string }>;

  let maxSeq = 0;
  const existingSet = new Set<string>();

  for (const row of rows) {
    if (row.doc_num) {
      existingSet.add(row.doc_num);
      const parts = row.doc_num.split('-');
      const lastPart = parts[parts.length - 1];
      const parsed = parseInt(lastPart, 10);
      if (!isNaN(parsed) && parsed > maxSeq) {
        maxSeq = parsed;
      }
    }
  }

  let nextNum = maxSeq + 1;
  let candidate = `${prefix}${String(nextNum).padStart(padLength, '0')}`;

  while (
    existingSet.has(candidate) ||
    conn.prepare(`SELECT 1 FROM ${tableName} WHERE ${columnName} = ?`).get(candidate)
  ) {
    nextNum++;
    candidate = `${prefix}${String(nextNum).padStart(padLength, '0')}`;
  }

  return candidate;
}

export function registrarLogAcesso(
  usuario: { id?: number; login: string; nome?: string; perfil?: string },
  ip = '127.0.0.1',
  acao = 'login_sucesso',
  detalhes?: string,
  areaSigla?: string
) {
  try {
    const central = getCentralDb();
    central.prepare(`
      INSERT INTO logs_acesso (usuario_id, login, nome, perfil, area_sigla, ip, acao, detalhes)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      usuario.id || null,
      usuario.login,
      usuario.nome || null,
      usuario.perfil || null,
      areaSigla || null,
      ip,
      acao,
      detalhes || null
    );
  } catch (err: any) {
    console.error('[DB] Falha ao registrar log de acesso:', err.message);
  }
}

/**
 * Executa uma operação em transação atômica SQLite (BEGIN/COMMIT/ROLLBACK)
 * com captura e diagnóstico detalhado em caso de erro de escrita/permissão.
 */
export function runInTransaction<T>(fn: () => T, targetDb?: DatabaseSync): T {
  const conn = targetDb || db;
  const dbPath = (conn as any).__dbPath || 'banco_ativo';
  conn.exec('BEGIN TRANSACTION;');
  try {
    const res = fn();
    conn.exec('COMMIT;');
    return res;
  } catch (err: any) {
    try {
      conn.exec('ROLLBACK;');
    } catch {}
    diagnoseDbWriteError('runInTransaction', dbPath, err);
    throw err;
  }
}

export function updateOverdueLoans(targetDb?: DatabaseSync) {
  const conn = targetDb || db;
  try {
    const hojeStr = new Date().toISOString().slice(0, 10);
    conn.prepare(`
      UPDATE emprestimos_institucionais
      SET status = 'em_atraso'
      WHERE status = 'ativo'
        AND data_prevista_devolucao IS NOT NULL
        AND date(data_prevista_devolucao) < date(?)
    `).run(hojeStr);
  } catch {}
}

export function getSchemaSql(): string {
  const schemaPath = path.resolve(PROJECT_ROOT, 'schema_area.sql');
  return fs.existsSync(schemaPath) ? fs.readFileSync(schemaPath, 'utf-8') : '';
}

export function getSeedSql(): string {
  const seedPath = path.resolve(PROJECT_ROOT, 'seed.sql');
  return fs.existsSync(seedPath) ? fs.readFileSync(seedPath, 'utf-8') : '';
}

export function clearAccessLogs() {
  const central = getCentralDb();
  central.exec('DELETE FROM logs_acesso;');
}

export function resetDatabase() {
  clearAccessLogs();
}

export function resetOperationalDatabase() {
  const areas = getAllActiveAreas();

  for (const area of areas) {
    try {
      const areaDb = getAreaDb(area.sigla);
      areaDb.exec(`
        DELETE FROM movimentacoes;
        DELETE FROM itens_requisicao;
        DELETE FROM historico_requisicoes;
        DELETE FROM requisicoes;
        DELETE FROM itens_emprestimo_institucional;
        DELETE FROM emprestimos_institucionais;
        DELETE FROM emprestimos;
        DELETE FROM itens_inventario;
        DELETE FROM inventarios_estoque;
        DELETE FROM itens_lista_reposicao;
        DELETE FROM listas_reposicao;
        DELETE FROM historico_notas_fiscais;
        DELETE FROM notas_fiscais;
        DELETE FROM produto_fornecedores;
        DELETE FROM lotes_estoque;
        DELETE FROM produtos;
        DELETE FROM fornecedores;
      `);
    } catch (err: any) {
      console.error(`[DB] Erro ao zerar banco da área ${area.sigla}:`, err.message);
    }
  }

  try {
    const central = getCentralDb();
    central.exec(`DELETE FROM fornecedores;`);
  } catch (err: any) {
    console.error('[DB Central] Erro ao zerar fornecedores central:', err.message);
  }
}

/**
 * Inicialização completa da camada de banco de dados com diagnóstico detalhado
 */
export function initDatabase() {
  const processUid = process.getuid ? process.getuid() : 'N/A';
  const processGid = process.getgid ? process.getgid() : 'N/A';
  const processUser = process.env.USER || process.env.USERNAME || 'desconhecido';

  console.log(`\n============================================================================`);
  console.log(`[ALMOXCONTROL] INICIALIZANDO CAMADA DE BANCO DE DADOS (SQLite node:sqlite)`);
  console.log(`  Processo: Usuário=${processUser} | UID=${processUid} | GID=${processGid}`);
  console.log(`  Diretório de Dados (DB_DIR): ${DB_DIR}`);
  console.log(`============================================================================`);

  // 1. Inicializa Central
  getCentralDb();

  // 2. Inicializa Áreas Padrão
  getAreaDb('ALM');
  getAreaDb('CAF');

  // 3. Sincroniza espelhos para todas as áreas ativas
  syncMirrorsToAllAreas();

  console.log(`[ALMOXCONTROL] Camada de banco inicializada com sucesso!\n`);
}

// Inicialização automática ao carregar o módulo
try {
  initDatabase();
} catch (e: any) {
  console.error('[DB Init Error]:', e.message);
}

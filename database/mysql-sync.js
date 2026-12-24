const fs = require('node:fs');
const path = require('node:path');

const MYSQL_SCHEMA_PATH = path.join(__dirname, 'schema.mysql.sql');

const SYNC_TABLES = [
  'admins',
  'admin_sessions',
  'live_streams',
  'schedules',
  'news',
  'vod_programs',
  'radio_podcasts',
  'regions',
  'site_settings',
  'activity_logs',
  'playout_state',
  'playout_media',
  'playout_items',
  'broadcast_inputs',
  'broadcast_outputs',
  'site_analytics',
  'security_alerts',
  'blocked_ips'
];

let mysqlStatus = {
  enabled: false,
  connected: false,
  database: '',
  host: '',
  lastSyncAt: null,
  lastError: '',
  syncedTables: 0,
  syncedRows: 0
};

let syncTimer = null;
let syncRunning = false;

function getMysqlConfigFromEnv() {
  const conn = String(process.env.DB_CONNECTION || 'sqlite').trim().toLowerCase();
  return {
    enabled: conn === 'mysql' || conn === 'mariadb',
    connection: conn,
    host: String(process.env.DB_HOST || '127.0.0.1').trim(),
    port: Number(process.env.DB_PORT || 3306) || 3306,
    database: String(process.env.DB_DATABASE || '').trim(),
    user: String(process.env.DB_USERNAME || '').trim(),
    password: String(process.env.DB_PASSWORD ?? '')
  };
}

function getMysqlModule() {
  try {
    return require('mysql2/promise');
  } catch {
    return null;
  }
}

async function createMysqlConnection(overrideCfg = null) {
  const mysql = getMysqlModule();
  if (!mysql) {
    throw new Error('Driver mysql2 belum terpasang. Jalankan "Run NPM Install" atau "npm install" terlebih dahulu.');
  }
  const cfg = overrideCfg || getMysqlConfigFromEnv();
  if (!cfg.database || !cfg.user) {
    throw new Error('DB_DATABASE dan DB_USERNAME wajib diisi untuk koneksi MySQL cPanel.');
  }
  return mysql.createConnection({
    host: cfg.host || '127.0.0.1',
    port: Number(cfg.port || 3306) || 3306,
    database: cfg.database,
    user: cfg.user,
    password: cfg.password || '',
    multipleStatements: true,
    connectTimeout: 8000,
    charset: 'utf8mb4'
  });
}

async function ensureMysqlSchema(conn) {
  const sql = fs.readFileSync(MYSQL_SCHEMA_PATH, 'utf8');
  await conn.query(sql);
}

async function testMysqlConnection(overrideCfg = null) {
  const cfg = overrideCfg || getMysqlConfigFromEnv();
  let conn = null;
  try {
    conn = await createMysqlConnection(cfg);
    const [rows] = await conn.query('SELECT VERSION() AS ver, DATABASE() AS db');
    await ensureMysqlSchema(conn);
    const [tables] = await conn.query('SHOW TABLES');
    mysqlStatus = {
      ...mysqlStatus,
      enabled: cfg.enabled !== false,
      connected: true,
      database: cfg.database,
      host: `${cfg.host}:${cfg.port}`,
      lastError: ''
    };
    return {
      ok: true,
      version: rows?.[0]?.ver || 'MySQL',
      database: rows?.[0]?.db || cfg.database,
      tableCount: Array.isArray(tables) ? tables.length : 0
    };
  } catch (err) {
    mysqlStatus = {
      ...mysqlStatus,
      enabled: cfg.enabled !== false,
      connected: false,
      database: cfg.database,
      host: `${cfg.host}:${cfg.port}`,
      lastError: err.message
    };
    throw err;
  } finally {
    if (conn) {
      try { await conn.end(); } catch {}
    }
  }
}

async function syncSqliteToMysql(db, overrideCfg = null) {
  const cfg = overrideCfg || getMysqlConfigFromEnv();
  if (!overrideCfg && !cfg.enabled) {
    mysqlStatus.enabled = false;
    return { skipped: true, reason: 'DB_CONNECTION=sqlite' };
  }
  if (syncRunning) return { skipped: true, reason: 'already_running' };
  syncRunning = true;
  let conn = null;
  try {
    conn = await createMysqlConnection(cfg);
    await ensureMysqlSchema(conn);

    await conn.query('SET FOREIGN_KEY_CHECKS = 0');
    let totalRows = 0;

    for (const table of SYNC_TABLES) {
      let rows = [];
      try {
        rows = db.prepare(`SELECT * FROM ${table}`).all();
      } catch {
        continue;
      }

      await conn.query(`DELETE FROM \`${table}\``);
      if (rows.length > 0) {
        const cols = Object.keys(rows[0]);
        const colSql = cols.map((c) => `\`${c}\``).join(', ');
        const placeholders = `(${cols.map(() => '?').join(', ')})`;

        // Batch insert in chunks of 100 rows for high speed on shared hosting
        const chunkSize = 100;
        for (let i = 0; i < rows.length; i += chunkSize) {
          const chunk = rows.slice(i, i + chunkSize);
          const batchPh = chunk.map(() => placeholders).join(', ');
          const params = [];
          for (const r of chunk) {
            for (const c of cols) {
              params.push(r[c] === undefined ? null : r[c]);
            }
          }
          await conn.query(`INSERT INTO \`${table}\` (${colSql}) VALUES ${batchPh}`, params);
        }
        totalRows += rows.length;
      }
    }

    await conn.query('SET FOREIGN_KEY_CHECKS = 1');

    mysqlStatus = {
      enabled: true,
      connected: true,
      database: cfg.database,
      host: `${cfg.host}:${cfg.port}`,
      lastSyncAt: new Date().toISOString(),
      lastError: '',
      syncedTables: SYNC_TABLES.length,
      syncedRows: totalRows
    };
    return { ok: true, tables: SYNC_TABLES.length, rows: totalRows, database: cfg.database };
  } catch (err) {
    mysqlStatus = {
      ...mysqlStatus,
      enabled: true,
      connected: false,
      database: cfg.database,
      host: `${cfg.host}:${cfg.port}`,
      lastError: err.message
    };
    throw err;
  } finally {
    syncRunning = false;
    if (conn) {
      try { await conn.end(); } catch {}
    }
  }
}

function scheduleMysqlSync(db, delayMs = 2000) {
  const cfg = getMysqlConfigFromEnv();
  if (!cfg.enabled || !cfg.database || !cfg.user) return;
  clearTimeout(syncTimer);
  syncTimer = setTimeout(() => {
    syncSqliteToMysql(db).catch((err) => {
      console.warn('[MySQL Sync] Gagal sinkronisasi:', err.message);
    });
  }, delayMs);
}

function getMysqlStatus() {
  const cfg = getMysqlConfigFromEnv();
  return {
    ...mysqlStatus,
    connection: cfg.connection,
    enabled: cfg.enabled,
    configured: Boolean(cfg.database && cfg.user),
    database: cfg.database || mysqlStatus.database,
    host: `${cfg.host}:${cfg.port}`
  };
}

// Allow direct CLI execution: node --no-warnings database/mysql-sync.js
if (require.main === module) {
  const envPath = path.join(__dirname, '..', '.env');
  if (fs.existsSync(envPath)) {
    for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
      const t = line.trim();
      if (!t || t.startsWith('#')) continue;
      const eq = t.indexOf('=');
      if (eq > 0) {
        const k = t.slice(0, eq).trim();
        let v = t.slice(eq + 1).trim();
        if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
        if (!process.env[k]) process.env[k] = v;
      }
    }
  }
  const { initializeDatabase } = require('./db');
  const db = initializeDatabase();
  const cfg = getMysqlConfigFromEnv();
  if (!cfg.database || !cfg.user) {
    console.error('DB_DATABASE dan DB_USERNAME belum diisi di .env');
    process.exit(1);
  }
  syncSqliteToMysql(db, { ...cfg, enabled: true })
    .then((r) => {
      console.log(`Sinkronisasi MySQL cPanel BERHASIL! Database: ${r.database} (${r.tables} tabel, ${r.rows} baris)`);
      process.exit(0);
    })
    .catch((err) => {
      console.error('Gagal koneksi/sinkronisasi MySQL cPanel:', err.message);
      process.exit(1);
    });
}

module.exports = {
  MYSQL_SCHEMA_PATH,
  SYNC_TABLES,
  getMysqlConfigFromEnv,
  testMysqlConnection,
  syncSqliteToMysql,
  scheduleMysqlSync,
  getMysqlStatus
};

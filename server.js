const express = require('express');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const crypto = require('node:crypto');
const { spawn, execSync } = require('node:child_process');
const multer = require('multer');
const NodeMediaServer = require('node-media-server');

// ============================================================
// ZERO-DEPENDENCY .ENV LOADER & AUTO-SYNC FOR PRODUCTION HOSTING
// ============================================================
const ENV_FILE_PATH = path.join(__dirname, '.env');
const ENV_EXAMPLE_PATH = path.join(__dirname, '.env.example');
const MANAGED_ENV_KEYS = [
  'APP_NAME',
  'APP_ENV',
  'APP_KEY',
  'APP_DEBUG',
  'APP_TIMEZONE',
  'APP_URL',
  'PLAYOUT_API_TOKEN',
  'NODE_ENV',
  'PORT',
  'TZ',
  'PUBLIC_BASE_URL',
  'SITE_DOMAIN',
  'SITE_NAME',
  'SITE_TAGLINE',
  'CONTACT_EMAIL',
  'CONTACT_PHONE',
  'STUDIO_ADDRESS',
  'CAMERA_PIN',
  'RTMP_PORT',
  'DISABLE_AUTO_TUNNEL',
  'DISABLE_AUTO_RTMP',
  'DB_CONNECTION',
  'DB_HOST',
  'DB_PORT',
  'DB_DATABASE',
  'DB_USERNAME',
  'DB_PASSWORD'
];

function parseEnvContent(raw) {
  const out = {};
  for (const line of String(raw || '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    let val = trimmed.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    out[key] = val;
  }
  return out;
}

function loadEnvFile() {
  try {
    const isHosted =
      process.env.NODE_ENV === 'production' ||
      !!process.env.PASSENGER_APP_ENV ||
      !!process.env.IN_PASSENGER ||
      !!process.env.LSNODE_ROOT ||
      __dirname.startsWith('/home/');

    // Auto-create .env from .env.example on hosting if not created yet
    if (!fs.existsSync(ENV_FILE_PATH) && fs.existsSync(ENV_EXAMPLE_PATH) && isHosted) {
      fs.copyFileSync(ENV_EXAMPLE_PATH, ENV_FILE_PATH);
    }
    if (fs.existsSync(ENV_FILE_PATH)) {
      const parsed = parseEnvContent(fs.readFileSync(ENV_FILE_PATH, 'utf8'));
      for (const [k, v] of Object.entries(parsed)) {
        if (process.env[k] === undefined || process.env[k] === '') {
          process.env[k] = v;
        }
      }
    }
  } catch (err) {
    console.warn('Warning: gagal memuat .env:', err.message);
  }
}

function formatEnvValue(val) {
  const s = String(val ?? '').replace(/[\r\n]+/g, ' ').trim();
  if (/[\s#"'$`\\!]/.test(s)) {
    return `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
  }
  return s;
}

function writeEnvFile(values) {
  const existing = fs.existsSync(ENV_FILE_PATH)
    ? parseEnvContent(fs.readFileSync(ENV_FILE_PATH, 'utf8'))
    : {};
  const merged = { ...existing };
  for (const key of MANAGED_ENV_KEYS) {
    if (values[key] !== undefined) {
      const cleanVal = String(values[key] ?? '').replace(/[\r\n]+/g, ' ').trim();
      merged[key] = cleanVal;
      process.env[key] = cleanVal;
    }
  }
  // Keep paired APP_* and SITE_* env aliases aligned
  if (merged.PUBLIC_BASE_URL) {
    merged.APP_URL = merged.PUBLIC_BASE_URL;
    process.env.APP_URL = merged.PUBLIC_BASE_URL;
  }
  if (merged.SITE_NAME) {
    merged.APP_NAME = merged.SITE_NAME;
    process.env.APP_NAME = merged.SITE_NAME;
  }
  if (merged.TZ) {
    merged.APP_TIMEZONE = merged.TZ;
    process.env.APP_TIMEZONE = merged.TZ;
  }
  if (merged.NODE_ENV) {
    merged.APP_ENV = merged.NODE_ENV;
    process.env.APP_ENV = merged.NODE_ENV;
  }
  const lines = [
    '# ============================================================',
    '# TV Maluku Online — Environment Configuration (.env)',
    '# Diperbarui otomatis melalui Admin Dashboard',
    '# ============================================================',
    ...Object.entries(merged).map(([k, v]) => `${k}=${formatEnvValue(v)}`)
  ];
  fs.writeFileSync(ENV_FILE_PATH, `${lines.join('\n')}\n`, 'utf8');
  return merged;
}

loadEnvFile();

const isHostedEnvironment =
  process.env.NODE_ENV === 'production' ||
  !!process.env.PASSENGER_APP_ENV ||
  !!process.env.IN_PASSENGER ||
  !!process.env.LSNODE_ROOT ||
  !!process.env.PUBLIC_BASE_URL ||
  __dirname.startsWith('/home/');

const {
  DB_PATH,
  SCHEMA_PATH,
  getDb,
  initializeDatabase,
  hashPassword,
  verifyPassword,
  verifyPasswordAsync,
  slugify,
  logActivity
} = require('./database/db');
const {
  MYSQL_SCHEMA_PATH,
  testMysqlConnection,
  syncSqliteToMysql,
  scheduleMysqlSync,
  getMysqlStatus
} = require('./database/mysql-sync');

const app = express();
app.disable('x-powered-by');
const PORT = process.env.PORT || 3000;

// Initialize SQLite database & seed default content on startup
const db = initializeDatabase();

// Sync essential .env defaults into site_settings if still using placeholder domain
try {
  const envPublicBase = String(process.env.PUBLIC_BASE_URL || '').trim().replace(/\/+$/, '');
  const envDomain = String(process.env.SITE_DOMAIN || '').trim() || (envPublicBase ? envPublicBase.replace(/^https?:\/\//i, '') : '');
  if (envDomain) {
    const curDom = db.prepare("SELECT value FROM site_settings WHERE key = 'site_domain'").get();
    if (!curDom || !curDom.value || curDom.value === 'tvmalukuonline.com') {
      db.prepare("INSERT INTO site_settings (key, value) VALUES ('site_domain', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(envDomain);
    }
  }
  if (envPublicBase) {
    db.prepare("INSERT INTO site_settings (key, value) VALUES ('public_tunnel_url', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(envPublicBase);
  }
} catch {}

// ============================================================
// MULTI-LAYER SECURITY SHIELD (WAF, IDS, RATE LIMIT & AUTO-BAN)
// ============================================================
const loginFailTracker = new Map(); // ip -> { count, firstFailAt, lockedUntil }
const apiRateTracker = new Map();   // ip -> { count, windowStart }
const unauthProbeTracker = new Map(); // ip -> { count, windowStart }
const sessionCache = new Map();     // token -> { session, cachedAt }
let blockedIpCache = { map: new Map(), loadedAt: 0 };

function invalidateBlockedIpCache() {
  blockedIpCache.loadedAt = 0;
}

function refreshBlockedIpCacheIfNeeded() {
  const now = Date.now();
  if (now - blockedIpCache.loadedAt < 10000) return;
  const rows = db.prepare('SELECT * FROM blocked_ips').all();
  const nextMap = new Map();
  for (const row of rows) {
    if (row.expires_at && row.expires_at.trim()) {
      const expMs = new Date(row.expires_at).getTime();
      if (!Number.isNaN(expMs) && expMs < now) {
        try { db.prepare('DELETE FROM blocked_ips WHERE id = ?').run(row.id); } catch {}
        continue;
      }
    }
    nextMap.set(row.ip_address, row);
  }
  blockedIpCache = { map: nextMap, loadedAt: now };
}

function getClientIp(req) {
  const cfIp = req.headers['cf-connecting-ip'];
  if (cfIp) return String(cfIp).trim();
  const xff = req.headers['x-forwarded-for'];
  if (xff) return String(xff).split(',')[0].trim();
  return String(req.socket?.remoteAddress || 'unknown').replace(/^::ffff:/, '');
}

function isIpBlockedInDb(ip) {
  if (!ip) return null;
  refreshBlockedIpCacheIfNeeded();
  const row = blockedIpCache.map.get(ip);
  if (!row) return null;
  if (row.expires_at && row.expires_at.trim()) {
    const expMs = new Date(row.expires_at).getTime();
    if (!Number.isNaN(expMs) && expMs < Date.now()) {
      try { db.prepare('DELETE FROM blocked_ips WHERE id = ?').run(row.id); } catch {}
      blockedIpCache.map.delete(ip);
      return null;
    }
  }
  return row;
}

function blockIpAddress(ip, reason, durationMinutes = 30) {
  if (!ip || ip === 'unknown') return;
  const expiresAt = durationMinutes > 0
    ? new Date(Date.now() + durationMinutes * 60000).toISOString()
    : '';
  db.prepare(`
    INSERT INTO blocked_ips (ip_address, reason, expires_at)
    VALUES (?, ?, ?)
    ON CONFLICT(ip_address) DO UPDATE SET reason = excluded.reason, expires_at = excluded.expires_at, created_at = datetime('now', 'localtime')
  `).run(ip, String(reason || 'Terdeteksi percobaan peretasan').slice(0, 200), expiresAt);
  invalidateBlockedIpCache();
}

function recordSecurityAlert(req, severity, attackType, detail, autoBan = false) {
  const ip = getClientIp(req);
  const method = req.method || 'GET';
  const reqPath = String(req.originalUrl || req.url || '/').slice(0, 220);
  const ua = String(req.headers['user-agent'] || '').slice(0, 180);
  const sev = ['CRITICAL', 'HIGH', 'MEDIUM', 'INFO'].includes(severity) ? severity : 'HIGH';

  try {
    db.prepare(`
      INSERT INTO security_alerts (severity, attack_type, ip_address, method, path, detail, user_agent, is_read)
      VALUES (?, ?, ?, ?, ?, ?, ?, 0)
    `).run(sev, attackType, ip, method, reqPath, String(detail || '').slice(0, 300), ua);

    console.warn(`[SECURITY ${sev}] ${attackType} dari ${ip} (${method} ${reqPath}) -> ${detail}`);

    // Auto-ban external repeat attackers (>= 3 HIGH/CRITICAL alerts within 15 minutes)
    const isLocal = ip === '127.0.0.1' || ip === '::1' || ip === 'localhost';
    if (autoBan || (!isLocal && (sev === 'CRITICAL' || sev === 'HIGH'))) {
      const recentCount = db.prepare(`
        SELECT COUNT(*) AS c FROM security_alerts
        WHERE ip_address = ? AND severity IN ('CRITICAL', 'HIGH')
          AND created_at >= datetime('now', 'localtime', '-15 minutes')
      `).get(ip).c;
      if (autoBan || recentCount >= 3) {
        blockIpAddress(ip, `Auto-Ban: ${attackType} (${recentCount} percobaan)`, 60);
      }
    }
  } catch (err) {
    console.error('Security alert log error:', err.message);
  }
}

// Layer 2: Strict HTTP Security Headers
app.use((req, res, next) => {
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('X-XSS-Protection', '1; mode=block');
  res.setHeader('Permissions-Policy', 'geolocation=(), payment=()');
  next();
});

// Layer 1: Block banned IPs & sensitive database/system file probing immediately
const SENSITIVE_PATH_REGEX = /(\.\.[/\\]|tv_maluku\.db|\.db-wal|\.db-shm|schema\.sql|[/\\]database[/\\]|[/\\]\.env|[/\\]\.git|package\.json|server\.js|wp-admin|wp-login|phpmyadmin|\/etc\/passwd)/i;
const SQLI_REGEX = /(\bunion\b[\s/+]+(?:\ball\b[\s/+]+)?\bselect\b|\bdrop\b\s+\btable\b|\bdelete\b\s+\bfrom\b|\binsert\b\s+\binto\b|\bsqlite_master\b|'\s*or\s*'1'\s*=\s*'1|"\s*or\s*"1"\s*=\s*"1|\bor\b\s+1\s*=\s*1\b|\bsleep\s*\(\s*\d+|\bbenchmark\s*\()/i;
const XSS_REGEX = /(<\s*script\b|javascript\s*:|\bonerror\s*=|\bonload\s*=|document\.cookie|<\s*iframe[^>]+src\s*=\s*['"]?javascript:)/i;

app.use((req, res, next) => {
  const ip = getClientIp(req);
  const rawUrl = decodeURIComponentSafe(req.originalUrl || req.url || '/');

  // Allow logged-in Superadmin on /api/admin/security/* even on localhost
  const isSecurityAdminApi = rawUrl.startsWith('/api/admin/security');
  const blocked = !isSecurityAdminApi ? isIpBlockedInDb(ip) : null;
  if (blocked) {
    return res.status(403).json({
      error: `Akses diblokir oleh Firewall TV Maluku Online. Alasan: ${blocked.reason}`
    });
  }

  // Block direct access to SQLite database, SQL schema, source files, or traversal
  if (SENSITIVE_PATH_REGEX.test(rawUrl) && !rawUrl.startsWith('/api/admin/database/export/')) {
    recordSecurityAlert(req, 'CRITICAL', 'Akses File Database / Path Traversal', `Upaya membuka file sensitif: ${rawUrl}`, false);
    return res.status(403).json({ error: 'Akses ditolak. Aktivitas mencurigakan telah dicatat.' });
  }

  // Scan URL & query string for SQL Injection or XSS
  if (SQLI_REGEX.test(rawUrl)) {
    recordSecurityAlert(req, 'CRITICAL', 'Percobaan SQL Injection (URL)', `Pola SQLi terdeteksi pada URL: ${rawUrl}`, false);
    return res.status(403).json({ error: 'Permintaan diblokir oleh WAF (SQL Injection terdeteksi).' });
  }
  if (XSS_REGEX.test(rawUrl)) {
    recordSecurityAlert(req, 'HIGH', 'Percobaan XSS (URL)', `Pola skrip berbahaya terdeteksi pada URL: ${rawUrl}`, false);
    return res.status(403).json({ error: 'Permintaan diblokir oleh WAF (XSS terdeteksi).' });
  }

  // Basic API flood protection (skip high-frequency camera frame/snapshot/webrtc endpoints; higher allowance for logged-in admins)
  if (
    rawUrl.startsWith('/api/') &&
    !rawUrl.startsWith('/api/camera/frame') &&
    !rawUrl.startsWith('/api/camera/snapshot') &&
    !rawUrl.startsWith('/api/webrtc/')
  ) {
    const now = Date.now();
    const hasAdminCookie = (req.headers.cookie || '').includes('tv_maluku_session=');
    const rateLimit = hasAdminCookie ? 1200 : 260;
    let rec = apiRateTracker.get(ip);
    if (!rec || now - rec.windowStart > 60000) {
      rec = { count: 0, windowStart: now };
      apiRateTracker.set(ip, rec);
    }
    rec.count += 1;
    if (rec.count > rateLimit) {
      if (rec.count === rateLimit + 1) {
        recordSecurityAlert(req, 'HIGH', 'Flood / DDoS API', `Melebihi batas ${rateLimit} request/menit (${rec.count} req)`, false);
      }
      return res.status(429).json({ error: 'Terlalu banyak permintaan. Coba lagi dalam 1 menit.' });
    }
  }

  next();
});

function decodeURIComponentSafe(str) {
  try { return decodeURIComponent(str); } catch { return str; }
}

// Ensure uploads and live-hls directories exist
const UPLOADS_DIR = path.join(__dirname, 'public', 'uploads');
const VIDEO_UPLOADS_DIR = path.join(UPLOADS_DIR, 'videos');
const AUDIO_UPLOADS_DIR = path.join(UPLOADS_DIR, 'audio');
const LIVE_HLS_DIR = path.join(__dirname, 'public', 'live-hls');
fs.mkdirSync(UPLOADS_DIR, { recursive: true });
fs.mkdirSync(VIDEO_UPLOADS_DIR, { recursive: true });
fs.mkdirSync(AUDIO_UPLOADS_DIR, { recursive: true });
fs.mkdirSync(LIVE_HLS_DIR, { recursive: true });

// Configure Multer for safe image uploads (up to 25MB, supports phone JPG/JPEG/PNG/WEBP/GIF/JFIF/AVIF)
const ALLOWED_IMAGE_EXTS = ['.jpg', '.jpeg', '.png', '.webp', '.gif', '.jfif', '.bmp', '.avif'];
const storage = multer.diskStorage({
  destination: (_req, _file, cb) => {
    fs.mkdirSync(UPLOADS_DIR, { recursive: true });
    cb(null, UPLOADS_DIR);
  },
  filename: (_req, file, cb) => {
    const ext = path.extname(file.originalname || '').toLowerCase() || '.jpg';
    const safeExt = ALLOWED_IMAGE_EXTS.includes(ext) ? (ext === '.jfif' ? '.jpg' : ext) : '.jpg';
    const unique = `${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
    cb(null, `media-${unique}${safeExt}`);
  }
});

const upload = multer({
  storage,
  limits: { fileSize: 25 * 1024 * 1024 }, // 25 MB
  fileFilter: (_req, file, cb) => {
    const ext = path.extname(file.originalname || '').toLowerCase();
    if (
      (file.mimetype && (file.mimetype.startsWith('image/') || file.mimetype === 'application/octet-stream')) ||
      ALLOWED_IMAGE_EXTS.includes(ext)
    ) {
      cb(null, true);
    } else {
      cb(new Error('Hanya file gambar (JPG, JPEG, PNG, WEBP, GIF, JFIF, AVIF) yang diizinkan.'));
    }
  }
});

// Configure Multer for Playout Video uploads (up to 5GB, all common broadcast formats)
const ALLOWED_VIDEO_EXTS = [
  '.mp4', '.webm', '.mov', '.m4v', '.ogg', '.ogv',
  '.mkv', '.avi', '.mpeg', '.mpg', '.ts', '.m2ts', '.wmv', '.flv', '.3gp'
];

const videoStorage = multer.diskStorage({
  destination: (_req, _file, cb) => {
    fs.mkdirSync(VIDEO_UPLOADS_DIR, { recursive: true });
    cb(null, VIDEO_UPLOADS_DIR);
  },
  filename: (_req, file, cb) => {
    const ext = path.extname(file.originalname || '').toLowerCase() || '.mp4';
    const safeExt = ALLOWED_VIDEO_EXTS.includes(ext) ? ext : '.mp4';
    const base = slugify(path.basename(file.originalname || 'video', ext)) || 'clip';
    cb(null, `${base}-${Date.now()}${safeExt}`);
  }
});

const uploadVideo = multer({
  storage: videoStorage,
  limits: { fileSize: 5 * 1024 * 1024 * 1024 }, // 5 GB
  fileFilter: (_req, file, cb) => {
    const ext = path.extname(file.originalname || '').toLowerCase();
    if (
      (file.mimetype && (file.mimetype.startsWith('video/') || file.mimetype === 'application/octet-stream')) ||
      ALLOWED_VIDEO_EXTS.includes(ext)
    ) {
      cb(null, true);
    } else {
      cb(new Error('Format file tidak didukung. Gunakan file video (MP4, WEBM, MOV, MKV, AVI, TS, MPG).'));
    }
  }
});

// Configure Multer for Standby / Radio Audio uploads (MP3, WAV, OGG, M4A, AAC up to 100MB)
const ALLOWED_AUDIO_EXTS = ['.mp3', '.wav', '.ogg', '.m4a', '.aac', '.flac', '.opus', '.webm'];
const audioStorage = multer.diskStorage({
  destination: (_req, _file, cb) => {
    fs.mkdirSync(AUDIO_UPLOADS_DIR, { recursive: true });
    cb(null, AUDIO_UPLOADS_DIR);
  },
  filename: (_req, file, cb) => {
    const ext = path.extname(file.originalname || '').toLowerCase() || '.mp3';
    const safeExt = ALLOWED_AUDIO_EXTS.includes(ext) ? ext : '.mp3';
    const base = slugify(path.basename(file.originalname || 'musik', ext)) || 'standby-music';
    cb(null, `${base}-${Date.now()}${safeExt}`);
  }
});

const uploadAudio = multer({
  storage: audioStorage,
  limits: { fileSize: 100 * 1024 * 1024 }, // 100 MB
  fileFilter: (_req, file, cb) => {
    const ext = path.extname(file.originalname || '').toLowerCase();
    if (
      (file.mimetype && (file.mimetype.startsWith('audio/') || file.mimetype === 'application/octet-stream')) ||
      ALLOWED_AUDIO_EXTS.includes(ext)
    ) {
      cb(null, true);
    } else {
      cb(new Error('Format musik tidak didukung. Gunakan MP3, WAV, OGG, M4A, atau AAC.'));
    }
  }
});

app.use(express.json({ limit: '5mb' }));
app.use(express.urlencoded({ extended: true }));

// Layer 4B: Deep Payload Inspection (SQLi & XSS scanner on JSON/Form request bodies)
app.use((req, res, next) => {
  if (!req.body || typeof req.body !== 'object' || Buffer.isBuffer(req.body)) return next();
  const url = req.originalUrl || '';
  // Skip rich-text article/settings bodies from already-authenticated admin sessions to avoid false positives
  const hasSessionCookie = (req.headers.cookie || '').includes('tv_maluku_session=');
  const hasBearer = (req.headers.authorization || '').startsWith('Bearer ');
  if (url.startsWith('/api/admin/') && (hasSessionCookie || hasBearer)) return next();

  const serialized = JSON.stringify(req.body);
  if (SQLI_REGEX.test(serialized)) {
    recordSecurityAlert(req, 'CRITICAL', 'Percobaan SQL Injection (Payload)', `Payload SQLi diblokir pada ${url}`, false);
    return res.status(403).json({ error: 'Permintaan diblokir oleh WAF (SQL Injection terdeteksi).' });
  }
  if (XSS_REGEX.test(serialized)) {
    recordSecurityAlert(req, 'HIGH', 'Percobaan XSS (Payload)', `Payload skrip XSS diblokir pada ${url}`, false);
    return res.status(403).json({ error: 'Permintaan diblokir oleh WAF (XSS terdeteksi).' });
  }
  next();
});

// Optimized HTTP 206 Partial Content streaming for Playout videos (resilient on unstable networks)
const VIDEO_MIME_MAP = {
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.ogg': 'video/ogg',
  '.ogv': 'video/ogg',
  '.mkv': 'video/x-matroska',
  '.avi': 'video/x-msvideo',
  '.ts': 'video/mp2t',
  '.mpg': 'video/mpeg',
  '.mpeg': 'video/mpeg'
};

app.get('/uploads/videos/:filename', (req, res) => {
  const safeName = path.basename(req.params.filename || '');
  const filePath = path.join(VIDEO_UPLOADS_DIR, safeName);
  if (!fs.existsSync(filePath)) {
    return res.status(404).json({ error: 'File video tidak ditemukan.' });
  }

  const stat = fs.statSync(filePath);
  const fileSize = stat.size;
  const ext = path.extname(safeName).toLowerCase();
  const contentType = VIDEO_MIME_MAP[ext] || 'video/mp4';
  const range = req.headers.range;

  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Cache-Control', 'public, max-age=86400');
  res.setHeader('Content-Type', contentType);

  if (req.method === 'HEAD') {
    res.writeHead(200, {
      'Content-Length': fileSize,
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'public, max-age=86400',
      'Content-Type': contentType
    });
    return res.end();
  }

  if (range) {
    const parts = range.replace(/bytes=/, '').split('-');
    // Support both standard ranges (bytes=0-1000 / bytes=0-) and suffix ranges (bytes=-65536 for MP4 moov at EOF)
    const maxChunk = 2 * 1024 * 1024;
    let start;
    let end;
    if (!parts[0] && parts[1]) {
      const suffixLen = parseInt(parts[1], 10);
      if (Number.isNaN(suffixLen) || suffixLen <= 0) {
        res.setHeader('Content-Range', `bytes */${fileSize}`);
        return res.status(416).end();
      }
      start = Math.max(0, fileSize - suffixLen);
      end = fileSize - 1;
    } else {
      start = parseInt(parts[0], 10);
      const requestedEnd = parts[1] ? parseInt(parts[1], 10) : Math.min(start + maxChunk - 1, fileSize - 1);
      end = Math.min(requestedEnd, fileSize - 1);
    }

    if (Number.isNaN(start) || Number.isNaN(end) || start < 0 || start >= fileSize || start > end) {
      res.setHeader('Content-Range', `bytes */${fileSize}`);
      return res.status(416).end();
    }

    const chunkSize = end - start + 1;
    res.writeHead(206, {
      'Content-Range': `bytes ${start}-${end}/${fileSize}`,
      'Content-Length': chunkSize,
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'public, max-age=86400',
      'Content-Type': contentType
    });

    const stream = fs.createReadStream(filePath, { start, end, highWaterMark: 64 * 1024 });
    stream.on('error', () => { if (!res.headersSent) res.status(500).end(); else res.end(); });
    req.on('close', () => stream.destroy());
    stream.pipe(res);
  } else {
    res.writeHead(200, {
      'Content-Length': fileSize,
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'public, max-age=86400',
      'Content-Type': contentType
    });
    const stream = fs.createReadStream(filePath, { highWaterMark: 64 * 1024 });
    stream.on('error', () => { if (!res.headersSent) res.status(500).end(); else res.end(); });
    req.on('close', () => stream.destroy());
    stream.pipe(res);
  }
});

// Low-latency no-cache headers for live HLS playlists from vMix / OBS RTMP ingest
app.use('/live-hls', (req, res, next) => {
  if (req.path.endsWith('.m3u8')) {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
  } else if (req.path.endsWith('.ts')) {
    res.setHeader('Cache-Control', 'public, max-age=10');
    res.setHeader('Content-Type', 'video/mp2t');
  }
  next();
});

// Allow cPanel AutoSSL / Let's Encrypt HTTP DCV validation files (.well-known) to pass cleanly
app.use('/.well-known', express.static(path.join(__dirname, '.well-known'), { dotfiles: 'allow' }));
const cpanelDocRootWellKnown = path.join(os.homedir(), 'public_html', 'tv.maluku.detikambon.com', '.well-known');
if (fs.existsSync(path.dirname(cpanelDocRootWellKnown))) {
  app.use('/.well-known', express.static(cpanelDocRootWellKnown, { dotfiles: 'allow' }));
}

app.use(express.static(path.join(__dirname, 'public')));

// ------------------------------------------------------------
// Helper: Cookie & Session Authentication
// ------------------------------------------------------------
function parseCookies(cookieHeader) {
  const cookies = {};
  if (!cookieHeader) return cookies;
  cookieHeader.split(';').forEach((part) => {
    const idx = part.indexOf('=');
    if (idx > -1) {
      const k = part.slice(0, idx).trim();
      const v = decodeURIComponent(part.slice(idx + 1).trim());
      cookies[k] = v;
    }
  });
  return cookies;
}

function getAuthToken(req) {
  const authHeader = req.headers.authorization || '';
  if (authHeader.startsWith('Bearer ')) {
    return authHeader.slice(7).trim();
  }
  const cookies = parseCookies(req.headers.cookie || '');
  return cookies.tv_maluku_session || null;
}

function requireAdmin(req, res, next) {
  const token = getAuthToken(req);
  const ip = getClientIp(req);
  const trackUnauth = (reason) => {
    // Skip silent initial /api/auth/me check from login screen
    if ((req.originalUrl || '').startsWith('/api/auth/me')) return;
    const now = Date.now();
    let rec = unauthProbeTracker.get(ip);
    if (!rec || now - rec.windowStart > 300000) {
      rec = { count: 0, windowStart: now };
      unauthProbeTracker.set(ip, rec);
    }
    rec.count += 1;
    if (rec.count === 1 || rec.count % 3 === 0) {
      recordSecurityAlert(req, rec.count >= 4 ? 'CRITICAL' : 'HIGH', 'Akses Ilegal API Admin', `${reason} (percobaan ke-${rec.count})`, false);
    }
  };

  if (!token) {
    trackUnauth('Mencoba mengakses API Admin tanpa sesi login');
    return res.status(401).json({ error: 'Sesi tidak ditemukan. Silakan login sebagai admin.' });
  }
  const now = Date.now();
  const cached = sessionCache.get(token);
  let session = null;
  if (cached && now - cached.cachedAt < 60000) {
    session = cached.session;
  } else {
    session = db.prepare(`
      SELECT s.token, s.expires_at, a.id, a.username, a.email, a.full_name, a.role, a.is_active
      FROM admin_sessions s
      JOIN admins a ON a.id = s.admin_id
      WHERE s.token = ?
    `).get(token);
    if (session && session.is_active) {
      sessionCache.set(token, { session, cachedAt: now });
    }
  }

  if (!session || !session.is_active) {
    sessionCache.delete(token);
    trackUnauth('Token sesi admin palsu atau tidak valid');
    return res.status(401).json({ error: 'Sesi tidak valid atau akun dinonaktifkan.' });
  }
  if (new Date(session.expires_at).getTime() < now) {
    sessionCache.delete(token);
    db.prepare('DELETE FROM admin_sessions WHERE token = ?').run(token);
    return res.status(401).json({ error: 'Sesi telah kedaluwarsa. Silakan login kembali.' });
  }
  req.admin = session;
  req.sessionToken = token;
  if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method) && !req.originalUrl.startsWith('/api/admin/env')) {
    res.on('finish', () => {
      if (res.statusCode >= 200 && res.statusCode < 300) {
        scheduleMysqlSync(db, 2000);
      }
    });
  }
  next();
}

function requireSuperAdmin(req, res, next) {
  if (!req.admin || req.admin.role !== 'superadmin') {
    return res.status(403).json({ error: 'Akses ditolak. Fitur ini khusus Superadmin.' });
  }
  next();
}

function formatRelativeTime(dateStr) {
  if (!dateStr) return 'Baru saja';
  const ts = new Date(dateStr.replace(' ', 'T')).getTime();
  if (Number.isNaN(ts)) return dateStr;
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return 'Baru saja';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin} menit lalu`;
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return `${diffHour} jam lalu`;
  const diffDay = Math.floor(diffHour / 24);
  if (diffDay < 7) return `${diffDay} hari lalu`;
  return dateStr.slice(0, 10);
}

function formatWitClock(ms) {
  const wit = new Date(ms + 9 * 3600000);
  const hh = String(wit.getUTCHours()).padStart(2, '0');
  const mm = String(wit.getUTCMinutes()).padStart(2, '0');
  const ss = String(wit.getUTCSeconds()).padStart(2, '0');
  return `${hh}.${mm}.${ss}`;
}

// ============================================================
// SYNCHRONIZED PLAYOUT AUTOMATION ENGINE (CHANNEL 1)
// ============================================================
function computeAndAdvancePlayout() {
  const state = db.prepare('SELECT * FROM playout_state WHERE id = 1').get();
  const items = db.prepare('SELECT * FROM playout_items ORDER BY sort_order ASC, id ASC').all();
  const now = Date.now();

  if (!state || !items.length) {
    return {
      state: state || { channel_name: 'Channel 1', status: 'STOPPED', is_enabled: 0, loop_playlist: 1 },
      items: [],
      currentItem: null,
      nextItem: null,
      elapsedSec: 0,
      remainingSec: 0,
      progressPct: 0,
      serverTimeMs: now,
      serverWitClock: formatWitClock(now)
    };
  }

  let currentIdx = items.findIndex((it) => it.id === state.current_item_id);
  if (currentIdx === -1) {
    currentIdx = 0;
    state.current_item_id = items[0].id;
    state.started_at_ms = now;
    db.prepare('UPDATE playout_state SET current_item_id = ?, started_at_ms = ? WHERE id = 1')
      .run(state.current_item_id, state.started_at_ms);
  }

  let elapsedSec = 0;
  if (state.status === 'PLAYING') {
    if (!state.started_at_ms) {
      state.started_at_ms = now;
      db.prepare('UPDATE playout_state SET started_at_ms = ? WHERE id = 1').run(now);
    }
    elapsedSec = Math.max(0, (now - state.started_at_ms) / 1000);

    // Automatically advance through any finished clips (handles multi-clip catch-up cleanly)
    let safety = 0;
    let advanced = false;
    while (safety < items.length + 2) {
      safety += 1;
      const cur = items[currentIdx];
      const dur = Math.max(5, Number(cur.duration_sec) || 30);
      if (elapsedSec < dur) break;

      elapsedSec -= dur;
      if (currentIdx + 1 < items.length) {
        currentIdx += 1;
        advanced = true;
      } else if (state.loop_playlist) {
        currentIdx = 0;
        advanced = true;
      } else {
        // Reached end of playlist without loop -> stop at end
        state.status = 'STOPPED';
        elapsedSec = 0;
        advanced = true;
        break;
      }
    }

    if (advanced) {
      const nextCur = items[currentIdx];
      state.current_item_id = nextCur.id;
      state.started_at_ms = Math.round(now - elapsedSec * 1000);
      db.prepare(`
        UPDATE playout_state
        SET status = ?, current_item_id = ?, started_at_ms = ?, paused_offset_sec = 0,
            updated_at = datetime('now', 'localtime')
        WHERE id = 1
      `).run(state.status, state.current_item_id, state.started_at_ms);

      // Sync item statuses in DB (played / playing / queued)
      const updateStatus = db.prepare('UPDATE playout_items SET status = ? WHERE id = ?');
      items.forEach((it, idx) => {
        const st = state.status === 'STOPPED'
          ? 'played'
          : idx < currentIdx ? 'played' : idx === currentIdx ? 'playing' : 'queued';
        if (it.status !== st) {
          updateStatus.run(st, it.id);
          it.status = st;
        }
      });
    }
  } else if (state.status === 'PAUSED') {
    elapsedSec = Math.max(0, Number(state.paused_offset_sec) || 0);
  } else {
    elapsedSec = 0;
  }

  const currentItem = items[currentIdx];
  const curDur = Math.max(5, Number(currentItem.duration_sec) || 30);
  const clampedElapsed = Math.min(elapsedSec, curDur);
  const remainingSec = Math.max(0, curDur - clampedElapsed);
  const progressPct = Math.min(100, Math.round((clampedElapsed / curDur) * 1000) / 10);

  const nextIdx = currentIdx + 1 < items.length ? currentIdx + 1 : (state.loop_playlist ? 0 : -1);
  const nextItem = nextIdx >= 0 ? items[nextIdx] : null;

  // Compute sequential broadcast start timestamps (Masuk HH.MM.SS WIT) anchored to currentItem start
  const anchorStartMs = state.status === 'PLAYING'
    ? state.started_at_ms
    : now - Math.round(clampedElapsed * 1000);

  const enrichedItems = items.map((it) => ({ ...it }));
  enrichedItems[currentIdx].scheduled_start = formatWitClock(anchorStartMs);
  enrichedItems[currentIdx].runtime_status = state.status === 'STOPPED' ? 'queued' : 'playing';

  // Forward items
  let cursorMs = anchorStartMs + curDur * 1000;
  for (let i = currentIdx + 1; i < enrichedItems.length; i++) {
    enrichedItems[i].scheduled_start = formatWitClock(cursorMs);
    enrichedItems[i].runtime_status = i === currentIdx + 1 ? 'next' : 'queued';
    cursorMs += Math.max(5, Number(enrichedItems[i].duration_sec) || 30) * 1000;
  }
  // Backward items (already played)
  let backCursorMs = anchorStartMs;
  for (let i = currentIdx - 1; i >= 0; i--) {
    const d = Math.max(5, Number(enrichedItems[i].duration_sec) || 30);
    backCursorMs -= d * 1000;
    enrichedItems[i].scheduled_start = formatWitClock(backCursorMs);
    enrichedItems[i].runtime_status = 'played';
  }
  // If looping and currentIdx is last item, highlight index 0 as next
  if (nextIdx === 0 && enrichedItems.length > 1 && state.status !== 'STOPPED') {
    enrichedItems[0].is_loop_next = true;
  }

  return {
    state,
    items: enrichedItems,
    currentItem: enrichedItems[currentIdx],
    nextItem: nextIdx >= 0 ? enrichedItems[nextIdx] : null,
    elapsedSec: Math.round(clampedElapsed * 10) / 10,
    remainingSec: Math.round(remainingSec * 10) / 10,
    progressPct,
    serverTimeMs: now,
    serverWitClock: formatWitClock(now)
  };
}

// Keep Playout Automation ticking every second on server
setInterval(() => {
  try {
    computeAndAdvancePlayout();
  } catch (err) {
    console.error('Playout tick error:', err.message);
  }
}, 1000);

// ============================================================
// PUBLIC API ROUTES (Website TV Maluku Online)
// ============================================================

// ============================================================
// REAL-TIME ANALYTICS (ONLINE VIEWERS, VISITS & CLICKS FROM 0)
// ============================================================
const activeViewers = new Map(); // visitorId -> { page, lastSeenAt }

function pruneActiveViewers() {
  const cutoff = Date.now() - 25000;
  for (const [vid, info] of activeViewers.entries()) {
    if (info.lastSeenAt < cutoff) activeViewers.delete(vid);
  }
}

setInterval(pruneActiveViewers, 10000);

function getLiveAnalyticsSummary() {
  pruneActiveViewers();
  let onlineLiveTv = 0;
  let onlineHome = 0;
  for (const info of activeViewers.values()) {
    if (info.page === '/live') onlineLiveTv += 1;
    else onlineHome += 1;
  }
  const onlineNow = activeViewers.size;

  const totalVisits = db.prepare("SELECT COUNT(*) AS c FROM site_analytics WHERE event_type IN ('visit', 'live_watch')").get().c;
  const todayVisits = db.prepare("SELECT COUNT(*) AS c FROM site_analytics WHERE event_type IN ('visit', 'live_watch') AND date(created_at) = date('now', 'localtime')").get().c;
  const totalClicks = db.prepare("SELECT COUNT(*) AS c FROM site_analytics WHERE event_type IN ('click', 'news_read', 'vod_watch', 'radio_play')").get().c;
  const todayClicks = db.prepare("SELECT COUNT(*) AS c FROM site_analytics WHERE event_type IN ('click', 'news_read', 'vod_watch', 'radio_play') AND date(created_at) = date('now', 'localtime')").get().c;
  const uniqueVisitors = db.prepare("SELECT COUNT(DISTINCT visitor_id) AS c FROM site_analytics WHERE visitor_id != ''").get().c;
  const recentEvents = db.prepare('SELECT id, event_type, page, target_label, created_at FROM site_analytics ORDER BY id DESC LIMIT 15').all();

  return {
    onlineNow,
    onlineLiveTv,
    onlineHome,
    totalVisits,
    todayVisits,
    totalClicks,
    todayClicks,
    uniqueVisitors,
    recentEvents
  };
}

app.post('/api/analytics/ping', (req, res) => {
  try {
    const { visitor_id, page } = req.body || {};
    const vid = String(visitor_id || '').trim().slice(0, 64);
    const pg = String(page || '/').trim().slice(0, 40);
    if (vid) {
      activeViewers.set(vid, { page: pg, lastSeenAt: Date.now() });
    }
    const summary = getLiveAnalyticsSummary();
    res.json({
      onlineNow: summary.onlineNow,
      onlineLiveTv: summary.onlineLiveTv,
      onlineHome: summary.onlineHome,
      totalVisits: summary.totalVisits,
      totalClicks: summary.totalClicks
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/analytics/event', (req, res) => {
  try {
    const { visitor_id, event_type, page, target_label } = req.body || {};
    const validTypes = ['visit', 'click', 'live_watch', 'news_read', 'vod_watch', 'radio_play'];
    const type = validTypes.includes(event_type) ? event_type : 'click';
    const vid = String(visitor_id || '').trim().slice(0, 64);
    const pg = String(page || '/').trim().slice(0, 60);
    const lbl = String(target_label || '').trim().slice(0, 120);

    if (vid) {
      activeViewers.set(vid, { page: pg.startsWith('/live') ? '/live' : '/', lastSeenAt: Date.now() });
    }
    db.prepare('INSERT INTO site_analytics (event_type, page, target_label, visitor_id) VALUES (?, ?, ?, ?)')
      .run(type, pg, lbl, vid);

    const summary = getLiveAnalyticsSummary();
    res.json({
      ok: true,
      onlineNow: summary.onlineNow,
      totalVisits: summary.totalVisits,
      totalClicks: summary.totalClicks
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/analytics/live', (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json(getLiveAnalyticsSummary());
});

// Public real-time Playout sync endpoint for Homepage & Fullscreen TV (/live)
function getPlayoutStandbyConfig() {
  try {
    const rows = db.prepare(`
      SELECT key, value FROM site_settings
      WHERE key IN (
        'playout_standby_enabled',
        'playout_standby_image',
        'playout_standby_title',
        'playout_standby_subtitle',
        'playout_standby_audio',
        'playout_standby_volume',
        'playout_standby_loop'
      )
    `).all();
    const map = Object.fromEntries(rows.map((r) => [r.key, r.value]));
    return {
      enabled: map.playout_standby_enabled === '1',
      image_url: (map.playout_standby_image || '/images/studio-live.jpg').trim() || '/images/studio-live.jpg',
      title: (map.playout_standby_title || 'STANDBY — SIARAN SEGERA DIMULAI').trim(),
      subtitle: (map.playout_standby_subtitle || 'TV Maluku Online • Televisi Terpercaya Maluku').trim(),
      audio_url: (map.playout_standby_audio || '').trim(),
      audio_volume: Math.max(0, Math.min(100, parseInt(map.playout_standby_volume, 10) || 80)),
      audio_loop: map.playout_standby_loop !== '0'
    };
  } catch {
    return {
      enabled: false,
      image_url: '/images/studio-live.jpg',
      title: 'STANDBY — SIARAN SEGERA DIMULAI',
      subtitle: 'TV Maluku Online • Televisi Terpercaya Maluku',
      audio_url: '',
      audio_volume: 80,
      audio_loop: true
    };
  }
}

app.get('/api/playout/now', (_req, res) => {
  try {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    const snap = computeAndAdvancePlayout();
    res.json({
      enabled: !!snap.state.is_enabled,
      channel_name: snap.state.channel_name,
      status: snap.state.status,
      loop_playlist: !!snap.state.loop_playlist,
      standby: getPlayoutStandbyConfig(),
      currentItem: snap.currentItem,
      nextItem: snap.nextItem,
      elapsedSec: snap.elapsedSec,
      remainingSec: snap.remainingSec,
      progressPct: snap.progressPct,
      serverTimeMs: snap.serverTimeMs,
      serverWitClock: snap.serverWitClock,
      upcoming: snap.items.slice(0, 30)
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

function formatSecToDuration(sec) {
  const s = Math.max(0, Math.round(Number(sec) || 0));
  const m = Math.floor(s / 60);
  const r = s % 60;
  return `${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
}

function getAllWatchableVod() {
  const vodRows = db.prepare('SELECT * FROM vod_programs ORDER BY sort_order ASC, id DESC').all();
  const existingUrls = new Set(vodRows.map((v) => String(v.video_url || '').trim()).filter(Boolean));

  // Also expose uploaded Playout videos (MP4 / YouTube) so broadcast videos can be re-watched on demand!
  const playoutVideos = db.prepare(`
    SELECT * FROM playout_media
    WHERE media_type IN ('mp4', 'youtube') AND TRIM(COALESCE(media_url, '')) != ''
    ORDER BY id DESC LIMIT 20
  `).all();

  const archiveItems = [];
  for (const pm of playoutVideos) {
    const u = String(pm.media_url || '').trim();
    if (!u || existingUrls.has(u)) continue;
    existingUrls.add(u);
    archiveItems.push({
      id: `po-${pm.id}`,
      title: pm.title || pm.filename,
      category: pm.category || 'Arsip Siaran',
      duration: formatSecToDuration(pm.duration_sec),
      video_url: u,
      thumbnail_url: pm.thumbnail_url || '/images/studio-live.jpg',
      description: `Siaran ulang program "${pm.title || pm.filename}" dari arsip Playout TV Maluku Online.`,
      views: 0,
      is_featured: 1,
      source: 'playout'
    });
  }

  // Curated VOD Programs appear FIRST, followed by uploaded Playout MP4 archives
  return [
    ...vodRows.map((v) => ({ ...v, source: 'vod' })),
    ...archiveItems
  ];
}

// Aggregated homepage payload for fast initial load
app.get('/api/home', (req, res) => {
  try {
    const liveStream = db.prepare('SELECT * FROM live_streams ORDER BY id ASC LIMIT 1').get();
    const schedules = db.prepare('SELECT * FROM schedules ORDER BY sort_order ASC, time_slot ASC').all();
    const newsRows = db.prepare(`
      SELECT * FROM news
      WHERE COALESCE(status, 'Published') = 'Published'
        AND (expires_at IS NULL OR expires_at = '' OR expires_at >= datetime('now', 'localtime'))
      ORDER BY published_at DESC, id DESC LIMIT 20
    `).all();
    const vodPrograms = getAllWatchableVod();
    const radio = db.prepare('SELECT * FROM radio_podcasts ORDER BY id ASC LIMIT 1').get();
    const regions = db.prepare('SELECT * FROM regions ORDER BY sort_order ASC, name ASC').all();
    const settingsRows = db.prepare('SELECT key, value FROM site_settings').all();
    const settings = Object.fromEntries(settingsRows.map((r) => [r.key, r.value]));
    const reqHost = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
    const reqProto = String(req.headers['x-forwarded-proto'] || req.protocol || 'https').split(',')[0].trim();
    const envPublicBase = String(process.env.PUBLIC_BASE_URL || '').trim().replace(/\/+$/, '');
    const envDomain = String(process.env.SITE_DOMAIN || '').trim() || (envPublicBase ? envPublicBase.replace(/^https?:\/\//i, '') : reqHost);
    if (envDomain && (!settings.site_domain || settings.site_domain === 'tvmalukuonline.com')) {
      settings.site_domain = envDomain;
    }
    if (envPublicBase) {
      settings.public_base_url = envPublicBase;
    } else if (reqHost) {
      settings.public_base_url = `${reqProto}://${reqHost}`;
    }
    // Never leak internal camera_pin or stale trycloudflare URL on public /api/home
    delete settings.camera_pin;
    if (envPublicBase) {
      settings.public_tunnel_url = envPublicBase;
    }
    const snap = computeAndAdvancePlayout();
    const analytics = getLiveAnalyticsSummary();
    if (liveStream) {
      liveStream.viewer_count = analytics.onlineNow;
    }

    const news = newsRows.map((n) => ({ ...n, relative_time: formatRelativeTime(n.published_at) }));
    res.json({
      liveStream,
      schedules,
      news,
      vodPrograms,
      radio,
      regions,
      settings,
      envInfo: {
        domain: settings.site_domain || envDomain || '',
        publicBaseUrl: settings.public_base_url || '',
        timezone: process.env.TZ || 'Asia/Jayapura',
        nodeEnv: process.env.NODE_ENV || 'production'
      },
      analytics: {
        onlineNow: analytics.onlineNow,
        onlineLiveTv: analytics.onlineLiveTv,
        onlineHome: analytics.onlineHome,
        totalVisits: analytics.totalVisits,
        totalClicks: analytics.totalClicks
      },
      playout: {
        enabled: !!snap.state.is_enabled,
        channel_name: snap.state.channel_name,
        status: snap.state.status,
        loop_playlist: !!snap.state.loop_playlist,
        standby: getPlayoutStandbyConfig(),
        currentItem: snap.currentItem,
        nextItem: snap.nextItem,
        elapsedSec: snap.elapsedSec,
        remainingSec: snap.remainingSec,
        progressPct: snap.progressPct,
        upcoming: snap.items.slice(0, 30)
      }
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Public News filter & search
app.get('/api/news', (req, res) => {
  try {
    const { category, region, q, limit } = req.query;
    const clauses = [
      "COALESCE(status, 'Published') = 'Published'",
      "(expires_at IS NULL OR expires_at = '' OR expires_at >= datetime('now', 'localtime'))"
    ];
    const params = [];

    if (category && category !== 'Semua') {
      clauses.push('LOWER(category) LIKE ?');
      params.push(`%${category.toLowerCase()}%`);
    }
    if (region && region !== 'Semua') {
      clauses.push('LOWER(region) = ?');
      params.push(region.toLowerCase());
    }
    if (q && q.trim()) {
      clauses.push('(LOWER(title) LIKE ? OR LOWER(excerpt) LIKE ? OR LOWER(content) LIKE ? OR LOWER(category) LIKE ? OR LOWER(region) LIKE ?)');
      const term = `%${q.trim().toLowerCase()}%`;
      params.push(term, term, term, term, term);
    }

    const whereSql = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const maxRows = Math.min(Math.max(parseInt(limit, 10) || 50, 1), 100);
    const rows = db.prepare(`SELECT * FROM news ${whereSql} ORDER BY published_at DESC, id DESC LIMIT ?`).all(...params, maxRows);
    res.json(rows.map((n) => ({ ...n, relative_time: formatRelativeTime(n.published_at) })));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Public single News article by numeric ID or slug (increments views)
app.get('/api/news/:idOrSlug', (req, res) => {
  try {
    const raw = String(req.params.idOrSlug || '').trim();
    const isNum = /^\d+$/.test(raw);
    const article = isNum
      ? db.prepare('SELECT * FROM news WHERE id = ?').get(parseInt(raw, 10))
      : db.prepare('SELECT * FROM news WHERE slug = ?').get(raw);
    if (!article) return res.status(404).json({ error: 'Berita tidak ditemukan.' });
    db.prepare('UPDATE news SET views = views + 1 WHERE id = ?').run(article.id);
    article.views += 1;
    article.relative_time = formatRelativeTime(article.published_at);
    res.json(article);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Public VOD list
app.get('/api/vod', (_req, res) => {
  try {
    res.json(getAllWatchableVod());
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Public VOD view counter
app.post('/api/vod/:id/view', (req, res) => {
  try {
    const rawId = String(req.params.id || '');
    if (rawId.startsWith('po-')) {
      return res.json({ id: rawId, views: 1 });
    }
    const id = parseInt(rawId, 10);
    const item = db.prepare('SELECT * FROM vod_programs WHERE id = ?').get(id);
    if (!item) return res.status(404).json({ error: 'Program VOD tidak ditemukan.' });
    db.prepare('UPDATE vod_programs SET views = views + 1 WHERE id = ?').run(id);
    res.json({ id, views: item.views + 1 });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ============================================================
// ADMIN AUTHENTICATION ROUTES
// ============================================================

app.post('/api/auth/login', async (req, res) => {
  try {
    const ip = getClientIp(req);
    const now = Date.now();
    let tracker = loginFailTracker.get(ip);
    if (tracker && tracker.lockedUntil && tracker.lockedUntil > now) {
      const remMin = Math.ceil((tracker.lockedUntil - now) / 60000);
      return res.status(429).json({
        error: `Terlalu banyak percobaan login gagal. IP dikunci sementara selama ${remMin} menit demi keamanan database.`
      });
    }

    const { username, password } = req.body || {};
    if (!username || !password) {
      return res.status(400).json({ error: 'Username dan password wajib diisi.' });
    }
    const admin = db.prepare(
      'SELECT * FROM admins WHERE LOWER(username) = LOWER(?) OR LOWER(email) = LOWER(?)'
    ).get(username.trim(), username.trim());

    const passwordOk = admin ? await verifyPasswordAsync(password, admin.password_hash) : false;
    if (!admin || !passwordOk) {
      if (!tracker || now - tracker.firstFailAt > 15 * 60000) {
        tracker = { count: 0, firstFailAt: now, lockedUntil: 0 };
      }
      tracker.count += 1;
      loginFailTracker.set(ip, tracker);

      if (tracker.count >= 5) {
        tracker.lockedUntil = now + 15 * 60000;
        recordSecurityAlert(
          req,
          'CRITICAL',
          'Brute-Force Login Admin (IP Dikunci)',
          `5x gagal login berturut-turut untuk username "${username.trim()}" dari IP ${ip}. IP dikunci 15 menit!`,
          false
        );
        return res.status(429).json({
          error: 'Terlalu banyak percobaan login salah (5x). IP Anda dikunci selama 15 menit dan notifikasi keamanan dikirim ke Admin!'
        });
      } else if (tracker.count >= 3) {
        recordSecurityAlert(
          req,
          'MEDIUM',
          'Percobaan Login Gagal Berulang',
          `${tracker.count}x gagal login untuk username "${username.trim()}" dari IP ${ip}.`,
          false
        );
      }
      return res.status(401).json({ error: `Username atau password salah. (Sisa percobaan: ${5 - tracker.count})` });
    }
    if (!admin.is_active) {
      return res.status(403).json({ error: 'Akun admin ini sedang dinonaktifkan.' });
    }

    // Successful login -> clear brute-force counter for this IP
    loginFailTracker.delete(ip);

    const token = crypto.randomBytes(32).toString('hex');
    const expiresAt = new Date(Date.now() + 7 * 24 * 3600 * 1000).toISOString();
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare('INSERT INTO admin_sessions (token, admin_id, expires_at) VALUES (?, ?, ?)').run(token, admin.id, expiresAt);
      db.prepare("UPDATE admins SET last_login_at = datetime('now', 'localtime') WHERE id = ?").run(admin.id);
      db.prepare(
        'INSERT INTO activity_logs (admin_id, admin_name, action, target_table, detail) VALUES (?, ?, ?, ?, ?)'
      ).run(admin.id, admin.full_name, 'LOGIN', 'admins', 'Login berhasil dari dashboard admin');
      db.exec('COMMIT');
    } catch (txErr) {
      try { db.exec('ROLLBACK'); } catch {}
      throw txErr;
    }

    const sessionObj = {
      token,
      expires_at: expiresAt,
      id: admin.id,
      username: admin.username,
      email: admin.email,
      full_name: admin.full_name,
      role: admin.role,
      is_active: admin.is_active
    };
    sessionCache.set(token, { session: sessionObj, cachedAt: Date.now() });

    const isHttps = req.secure || String(req.headers['x-forwarded-proto'] || '').includes('https');
    res.setHeader(
      'Set-Cookie',
      `tv_maluku_session=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax;${isHttps ? ' Secure;' : ''} Max-Age=${7 * 24 * 3600}`
    );
    res.json({
      token,
      admin: {
        id: admin.id,
        username: admin.username,
        email: admin.email,
        full_name: admin.full_name,
        role: admin.role
      }
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/auth/logout', requireAdmin, (req, res) => {
  sessionCache.delete(req.sessionToken);
  db.prepare('DELETE FROM admin_sessions WHERE token = ?').run(req.sessionToken);
  logActivity(req.admin, 'LOGOUT', 'admins', 'Keluar dari dashboard admin');
  res.setHeader('Set-Cookie', 'tv_maluku_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0');
  res.json({ ok: true });
});

app.get('/api/auth/me', requireAdmin, (req, res) => {
  res.json({
    admin: {
      id: req.admin.id,
      username: req.admin.username,
      email: req.admin.email,
      full_name: req.admin.full_name,
      role: req.admin.role
    }
  });
});

// ============================================================
// ADMIN DASHBOARD & DATABASE MANAGEMENT API
// ============================================================

// Overview stats & recent logs
app.get('/api/admin/overview', requireAdmin, (req, res) => {
  try {
    const stats = {
      totalNews: db.prepare('SELECT COUNT(*) AS c FROM news').get().c,
      totalNewsViews: db.prepare('SELECT COALESCE(SUM(views), 0) AS c FROM news').get().c,
      totalSchedules: db.prepare('SELECT COUNT(*) AS c FROM schedules').get().c,
      totalVod: db.prepare('SELECT COUNT(*) AS c FROM vod_programs').get().c,
      totalVodViews: db.prepare('SELECT COALESCE(SUM(views), 0) AS c FROM vod_programs').get().c,
      totalRegions: db.prepare('SELECT COUNT(*) AS c FROM regions').get().c,
      totalAdmins: db.prepare('SELECT COUNT(*) AS c FROM admins').get().c
    };
    const liveStream = db.prepare('SELECT * FROM live_streams ORDER BY id ASC LIMIT 1').get();
    const radio = db.prepare('SELECT * FROM radio_podcasts ORDER BY id ASC LIMIT 1').get();
    const recentNews = db.prepare('SELECT id, title, category, region, views, published_at FROM news ORDER BY id DESC LIMIT 5').all();
    const activityLogs = db.prepare('SELECT * FROM activity_logs ORDER BY id DESC LIMIT 15').all();
    const analytics = getLiveAnalyticsSummary();
    if (liveStream) liveStream.viewer_count = analytics.onlineNow;
    res.json({ stats, analytics, liveStream, radio, recentNews, activityLogs });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Reset all analytics & view counters back to 0 (Superadmin)
app.post('/api/admin/analytics/reset', requireAdmin, requireSuperAdmin, (req, res) => {
  try {
    db.exec(`
      UPDATE news SET views = 0;
      UPDATE vod_programs SET views = 0;
      UPDATE live_streams SET viewer_count = 0;
      UPDATE radio_podcasts SET listeners = 0;
      DELETE FROM site_analytics;
    `);
    activeViewers.clear();
    logActivity(req.admin, 'RESET_STATS', 'site_analytics', 'Mereset seluruh statistik penonton, klik, dan tayangan ke 0');
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Image upload endpoint (clean Multer error handling for large/phone photos)
app.post('/api/admin/upload', requireAdmin, (req, res) => {
  upload.single('image')(req, res, (err) => {
    if (err) {
      return res.status(400).json({ error: err.message || 'Gagal mengunggah file gambar.' });
    }
    if (!req.file) {
      return res.status(400).json({ error: 'Tidak ada file gambar yang diunggah.' });
    }
    const url = `/uploads/${req.file.filename}`;
    logActivity(req.admin, 'UPLOAD', 'media', `Mengunggah gambar ${req.file.filename}`);
    res.json({ url, filename: req.file.filename });
  });
});

// Audio / Music upload endpoint for Standby Foto & Radio
app.post('/api/admin/upload-audio', requireAdmin, (req, res) => {
  uploadAudio.single('audio')(req, res, (err) => {
    if (err) {
      return res.status(400).json({ error: err.message || 'Gagal mengunggah file musik.' });
    }
    if (!req.file) {
      return res.status(400).json({ error: 'Tidak ada file musik yang dipilih.' });
    }
    const url = `/uploads/audio/${req.file.filename}`;
    logActivity(req.admin, 'UPLOAD', 'audio', `Mengunggah musik standby ${req.file.filename}`);
    res.json({ url, filename: req.file.filename });
  });
});

// Video upload endpoint for Playout Client (handles large broadcast files up to 5GB)
app.post('/api/admin/upload-video', requireAdmin, (req, res) => {
  uploadVideo.single('video')(req, res, (err) => {
    if (err) {
      console.error('Upload video error:', err);
      const msg = err.code === 'LIMIT_FILE_SIZE'
        ? 'Ukuran file video melebihi batas maksimal 5 GB.'
        : (err.message || 'Gagal mengunggah file video.');
      return res.status(400).json({ error: msg });
    }
    if (!req.file) {
      return res.status(400).json({ error: 'Tidak ada file video yang diunggah.' });
    }
    const url = `/uploads/videos/${req.file.filename}`;
    logActivity(req.admin, 'UPLOAD_VIDEO', 'playout_media', `Mengunggah video playout ${req.file.originalname} (${(req.file.size / (1024 * 1024)).toFixed(1)} MB)`);
    res.json({
      url,
      filename: req.file.originalname || req.file.filename,
      storedName: req.file.filename,
      size: req.file.size
    });
  });
});

// Fast Chunked Video Upload (bypasses shared-hosting large POST throttling & supports auto-retry)
const VIDEO_CHUNK_TMP_DIR = path.join(os.tmpdir(), 'tv-maluku-video-chunks');
const CHUNK_VIDEO_EXTS = new Set(['.mp4', '.m4v', '.webm', '.mov', '.mkv', '.ogg', '.avi', '.mpeg', '.mpg']);

function cleanupOldVideoChunks() {
  try {
    if (!fs.existsSync(VIDEO_CHUNK_TMP_DIR)) return;
    const cutoff = Date.now() - 2 * 60 * 60 * 1000;
    for (const entry of fs.readdirSync(VIDEO_CHUNK_TMP_DIR)) {
      const full = path.join(VIDEO_CHUNK_TMP_DIR, entry);
      try {
        const st = fs.statSync(full);
        if (st.mtimeMs < cutoff) fs.rmSync(full, { recursive: true, force: true });
      } catch {}
    }
  } catch {}
}

app.post(
  '/api/admin/upload-video-chunk',
  requireAdmin,
  express.raw({ type: 'application/octet-stream', limit: '5mb' }),
  (req, res) => {
    try {
      const uploadId = String(req.headers['x-upload-id'] || '').trim();
      const chunkIndex = parseInt(String(req.headers['x-chunk-index'] || ''), 10);
      const totalChunks = parseInt(String(req.headers['x-total-chunks'] || ''), 10);

      if (!/^[a-zA-Z0-9_-]{8,64}$/.test(uploadId)) {
        return res.status(400).json({ error: 'ID upload tidak valid.' });
      }
      if (!Number.isInteger(chunkIndex) || !Number.isInteger(totalChunks) || chunkIndex < 0 || totalChunks < 1 || chunkIndex >= totalChunks || totalChunks > 2000) {
        return res.status(400).json({ error: 'Indeks chunk video tidak valid.' });
      }
      if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
        return res.status(400).json({ error: 'Data chunk video kosong.' });
      }

      if (chunkIndex === 0) cleanupOldVideoChunks();
      const dir = path.join(VIDEO_CHUNK_TMP_DIR, uploadId);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, `${String(chunkIndex).padStart(6, '0')}.part`), req.body);

      res.json({ ok: true, uploadId, chunkIndex, receivedBytes: req.body.length });
    } catch (err) {
      console.error('Upload video chunk error:', err);
      res.status(500).json({ error: 'Gagal menyimpan potongan video.' });
    }
  }
);

app.post('/api/admin/upload-video-complete', requireAdmin, async (req, res) => {
  const uploadId = String(req.body?.uploadId || '').trim();
  const totalChunks = parseInt(String(req.body?.totalChunks || ''), 10);
  const rawFilename = String(req.body?.filename || 'video.mp4').trim();

  if (!/^[a-zA-Z0-9_-]{8,64}$/.test(uploadId)) {
    return res.status(400).json({ error: 'ID upload tidak valid.' });
  }
  if (!Number.isInteger(totalChunks) || totalChunks < 1 || totalChunks > 2000) {
    return res.status(400).json({ error: 'Jumlah chunk tidak valid.' });
  }

  const dir = path.join(VIDEO_CHUNK_TMP_DIR, uploadId);
  try {
    for (let i = 0; i < totalChunks; i++) {
      const partPath = path.join(dir, `${String(i).padStart(6, '0')}.part`);
      if (!fs.existsSync(partPath)) {
        return res.status(400).json({ error: `Potongan video #${i + 1} belum diterima server.` });
      }
    }

    const origExt = path.extname(rawFilename).toLowerCase();
    const safeExt = CHUNK_VIDEO_EXTS.has(origExt) ? origExt : '.mp4';
    const base = path.basename(rawFilename, path.extname(rawFilename))
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/(^-|-$)/g, '')
      .slice(0, 50) || 'video';
    const storedName = `${base}-${Date.now()}${safeExt}`;
    const outPath = path.join(VIDEO_UPLOADS_DIR, storedName);

    fs.mkdirSync(VIDEO_UPLOADS_DIR, { recursive: true });
    const ws = fs.createWriteStream(outPath);
    let totalSize = 0;

    for (let i = 0; i < totalChunks; i++) {
      const partPath = path.join(dir, `${String(i).padStart(6, '0')}.part`);
      await new Promise((resolve, reject) => {
        const rs = fs.createReadStream(partPath);
        rs.on('data', (buf) => { totalSize += buf.length; });
        rs.on('error', reject);
        ws.on('error', reject);
        rs.on('end', resolve);
        rs.pipe(ws, { end: false });
      });
    }
    await new Promise((resolve, reject) => {
      ws.on('error', reject);
      ws.end(resolve);
    });

    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}

    const url = `/uploads/videos/${storedName}`;
    logActivity(req.admin, 'UPLOAD_VIDEO', 'playout_media', `Mengunggah video cepat ${rawFilename} (${(totalSize / (1024 * 1024)).toFixed(1)} MB)`);
    res.json({
      url,
      filename: rawFilename || storedName,
      storedName,
      size: totalSize
    });
  } catch (err) {
    console.error('Complete video upload error:', err);
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
    res.status(500).json({ error: 'Gagal menyusun file video di server.' });
  }
});

// ============================================================
// PLAYOUT CLIENT ADMIN API (Channel 1 Master Control & Clip Bin)
// ============================================================

function isAutoLiveTerkiniEnabled() {
  const row = db.prepare("SELECT value FROM site_settings WHERE key = 'playout_auto_live_terkini'").get();
  if (!row) {
    db.prepare("INSERT OR REPLACE INTO site_settings (key, value) VALUES ('playout_auto_live_terkini', '1')").run();
    return true;
  }
  return row.value === '1';
}

function cutInLiveTerkiniItem({ title, media_type, media_url, thumbnail_url, duration_sec, filename, media_id }) {
  const validType = ['mp4', 'youtube', 'hls', 'studio', 'camera'].includes(media_type) ? media_type : 'camera';
  const finalTitle = (title || 'LIVE TERKINI TV Maluku').trim();
  const finalUrl = (media_url || 'webrtc://main').trim();
  const finalThumb = (thumbnail_url || '/api/camera/snapshot.jpg').trim();
  const dur = Math.max(15, parseInt(duration_sec, 10) || 3600);
  const finalFile = (filename || `LIVE_TERKINI_${(slugify(finalTitle) || 'ONAIR').toUpperCase().slice(0, 26)}.live`).trim();

  // Reuse existing playout_items row for the same live URL if present, otherwise insert new
  let itemRow = db.prepare('SELECT id FROM playout_items WHERE media_url = ? AND media_type = ? ORDER BY id DESC LIMIT 1').get(finalUrl, validType);
  let itemId;
  if (itemRow) {
    itemId = itemRow.id;
    db.prepare(`
      UPDATE playout_items
      SET title = ?, filename = ?, category = 'Live Terkini', thumbnail_url = ?, duration_sec = ?
      WHERE id = ?
    `).run(finalTitle, finalFile, finalThumb, dur, itemId);
  } else {
    const maxOrder = db.prepare('SELECT COALESCE(MAX(sort_order), 0) AS m FROM playout_items').get().m;
    const ins = db.prepare(`
      INSERT INTO playout_items (media_id, filename, title, category, media_type, media_url, thumbnail_url, duration_sec, sort_order, status)
      VALUES (?, ?, ?, 'Live Terkini', ?, ?, ?, ?, ?, 'playing')
    `).run(media_id || null, finalFile, finalTitle, validType, finalUrl, finalThumb, dur, maxOrder + 1);
    itemId = Number(ins.lastInsertRowid);
  }

  // Switch Channel 1 Playout ON AIR immediately to this Live Terkini item!
  const items = db.prepare('SELECT id FROM playout_items ORDER BY sort_order ASC, id ASC').all();
  const targetIdx = items.findIndex((x) => x.id === itemId);
  db.prepare(`
    UPDATE playout_state
    SET status = 'PLAYING', is_enabled = 1, current_item_id = ?, started_at_ms = ?, paused_offset_sec = 0,
        updated_at = datetime('now', 'localtime')
    WHERE id = 1
  `).run(itemId, Date.now());
  const upd = db.prepare('UPDATE playout_items SET status = ? WHERE id = ?');
  items.forEach((it, idx) => upd.run(idx < targetIdx ? 'played' : idx === targetIdx ? 'playing' : 'queued', it.id));

  return itemId;
}

app.get('/api/admin/playout', requireAdmin, (_req, res) => {
  try {
    const snap = computeAndAdvancePlayout();
    const mediaLibrary = db.prepare('SELECT * FROM playout_media ORDER BY id DESC').all();
    res.json({ ...snap, autoLiveTerkini: isAutoLiveTerkiniEnabled(), standby: getPlayoutStandbyConfig(), mediaLibrary });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/admin/playout/standby', requireAdmin, (req, res) => {
  try {
    const { enabled, image_url, title, subtitle, audio_url, audio_volume, audio_loop } = req.body || {};
    const upsert = db.prepare('INSERT INTO site_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
    if (enabled !== undefined) upsert.run('playout_standby_enabled', enabled ? '1' : '0');
    if (image_url !== undefined) upsert.run('playout_standby_image', String(image_url || '/images/studio-live.jpg').trim());
    if (title !== undefined) upsert.run('playout_standby_title', String(title || 'STANDBY — SIARAN SEGERA DIMULAI').trim());
    if (subtitle !== undefined) upsert.run('playout_standby_subtitle', String(subtitle || 'TV Maluku Online • Televisi Terpercaya Maluku').trim());
    if (audio_url !== undefined) upsert.run('playout_standby_audio', String(audio_url || '').trim());
    if (audio_volume !== undefined) upsert.run('playout_standby_volume', String(Math.max(0, Math.min(100, parseInt(audio_volume, 10) || 80))));
    if (audio_loop !== undefined) upsert.run('playout_standby_loop', audio_loop ? '1' : '0');

    const standby = getPlayoutStandbyConfig();
    logActivity(
      req.admin,
      'PLAYOUT_STANDBY',
      'playout_state',
      standby.enabled
        ? `Mode Standby Foto${standby.audio_url ? ' + Musik' : ''} AKTIF (${standby.image_url})`
        : 'Mode Standby Foto DIMATIKAN (Kembali ke Siaran)'
    );
    const snap = computeAndAdvancePlayout();
    const mediaLibrary = db.prepare('SELECT * FROM playout_media ORDER BY id DESC').all();
    res.json({ ...snap, autoLiveTerkini: isAutoLiveTerkiniEnabled(), standby, mediaLibrary });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/admin/playout/control', requireAdmin, (req, res) => {
  try {
    const { action, item_id } = req.body || {};
    const snap = computeAndAdvancePlayout();
    const state = snap.state;
    const items = db.prepare('SELECT * FROM playout_items ORDER BY sort_order ASC, id ASC').all();
    const now = Date.now();

    const syncStatuses = (activeIdx, isStopped = false) => {
      const upd = db.prepare('UPDATE playout_items SET status = ? WHERE id = ?');
      items.forEach((it, idx) => {
        const st = isStopped ? 'queued' : idx < activeIdx ? 'played' : idx === activeIdx ? 'playing' : 'queued';
        upd.run(st, it.id);
      });
    };

    const currentIdx = Math.max(0, items.findIndex((i) => i.id === state.current_item_id));

    if (action === 'play') {
      if (!items.length) return res.status(400).json({ error: 'Playlist Channel 1 kosong.' });
      const offsetMs = state.status === 'PAUSED' ? Math.round((state.paused_offset_sec || 0) * 1000) : 0;
      const targetId = items[currentIdx].id;
      db.prepare(`
        UPDATE playout_state
        SET status = 'PLAYING', current_item_id = ?, started_at_ms = ?, paused_offset_sec = 0,
            updated_at = datetime('now', 'localtime')
        WHERE id = 1
      `).run(targetId, now - offsetMs);
      syncStatuses(currentIdx);
      logActivity(req.admin, 'PLAYOUT_PLAY', 'playout_state', `Menjalankan Playout Channel 1: ${items[currentIdx].filename}`);
    } else if (action === 'pause') {
      db.prepare(`
        UPDATE playout_state
        SET status = 'PAUSED', paused_offset_sec = ?, updated_at = datetime('now', 'localtime')
        WHERE id = 1
      `).run(snap.elapsedSec);
      logActivity(req.admin, 'PLAYOUT_PAUSE', 'playout_state', `Jeda Playout pada detik ${snap.elapsedSec}s`);
    } else if (action === 'stop') {
      db.prepare(`
        UPDATE playout_state
        SET status = 'STOPPED', paused_offset_sec = 0, updated_at = datetime('now', 'localtime')
        WHERE id = 1
      `).run();
      syncStatuses(0, true);
      logActivity(req.admin, 'PLAYOUT_STOP', 'playout_state', 'Menghentikan Playout Channel 1');
    } else if (action === 'next' && items.length) {
      const nextIdx = (currentIdx + 1) % items.length;
      db.prepare(`
        UPDATE playout_state
        SET status = 'PLAYING', current_item_id = ?, started_at_ms = ?, paused_offset_sec = 0,
            updated_at = datetime('now', 'localtime')
        WHERE id = 1
      `).run(items[nextIdx].id, now);
      syncStatuses(nextIdx);
      logActivity(req.admin, 'PLAYOUT_NEXT', 'playout_state', `Lanjut ke klip: ${items[nextIdx].filename}`);
    } else if (action === 'prev' && items.length) {
      const prevIdx = (currentIdx - 1 + items.length) % items.length;
      db.prepare(`
        UPDATE playout_state
        SET status = 'PLAYING', current_item_id = ?, started_at_ms = ?, paused_offset_sec = 0,
            updated_at = datetime('now', 'localtime')
        WHERE id = 1
      `).run(items[prevIdx].id, now);
      syncStatuses(prevIdx);
      logActivity(req.admin, 'PLAYOUT_PREV', 'playout_state', `Kembali ke klip: ${items[prevIdx].filename}`);
    } else if (action === 'jump' && item_id) {
      const targetIdx = items.findIndex((i) => i.id === Number(item_id));
      if (targetIdx === -1) return res.status(404).json({ error: 'Item playlist tidak ditemukan.' });
      db.prepare(`
        UPDATE playout_state
        SET status = 'PLAYING', current_item_id = ?, started_at_ms = ?, paused_offset_sec = 0,
            updated_at = datetime('now', 'localtime')
        WHERE id = 1
      `).run(items[targetIdx].id, now);
      syncStatuses(targetIdx);
      logActivity(req.admin, 'PLAYOUT_JUMP', 'playout_state', `Putar langsung: ${items[targetIdx].filename}`);
    } else if (action === 'toggle_enabled') {
      const nextEnabled = state.is_enabled ? 0 : 1;
      db.prepare("UPDATE playout_state SET is_enabled = ?, updated_at = datetime('now', 'localtime') WHERE id = 1").run(nextEnabled);
      logActivity(req.admin, 'PLAYOUT_SYNC', 'playout_state', `Sinkronisasi Playout ke Web/Live: ${nextEnabled ? 'AKTIF' : 'NONAKTIF'}`);
    } else if (action === 'toggle_loop') {
      const nextLoop = state.loop_playlist ? 0 : 1;
      db.prepare("UPDATE playout_state SET loop_playlist = ?, updated_at = datetime('now', 'localtime') WHERE id = 1").run(nextLoop);
    } else if (action === 'toggle_auto_live') {
      const nextVal = isAutoLiveTerkiniEnabled() ? '0' : '1';
      db.prepare("INSERT OR REPLACE INTO site_settings (key, value) VALUES ('playout_auto_live_terkini', ?)").run(nextVal);
      logActivity(req.admin, 'PLAYOUT_AUTOLIVE', 'site_settings', `Auto-Masuk Live Terkini: ${nextVal === '1' ? 'ON' : 'OFF'}`);
    } else if (action === 'reset_rundown' && items.length) {
      db.prepare(`
        UPDATE playout_state
        SET status = 'PLAYING', current_item_id = ?, started_at_ms = ?, paused_offset_sec = 0,
            updated_at = datetime('now', 'localtime')
        WHERE id = 1
      `).run(items[0].id, now);
      syncStatuses(0);
      logActivity(req.admin, 'PLAYOUT_RESET', 'playout_state', 'Mengulang rundown Channel 1 dari awal');
    }

    const updated = computeAndAdvancePlayout();
    const mediaLibrary = db.prepare('SELECT * FROM playout_media ORDER BY id DESC').all();
    res.json({ ...updated, autoLiveTerkini: isAutoLiveTerkiniEnabled(), mediaLibrary });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/admin/playout/items', requireAdmin, (req, res) => {
  try {
    const {
      media_id,
      filename,
      title,
      category,
      media_type,
      media_url,
      thumbnail_url,
      duration_sec,
      after_item_id,
      play_now,
      save_to_library
    } = req.body || {};
    let clip = { filename, title, category, media_type, media_url, thumbnail_url, duration_sec };
    let resolvedMediaId = media_id ? Number(media_id) : null;

    if (resolvedMediaId) {
      const m = db.prepare('SELECT * FROM playout_media WHERE id = ?').get(resolvedMediaId);
      if (!m) return res.status(404).json({ error: 'Media tidak ditemukan di Clip Bin.' });
      clip = {
        filename: filename || m.filename,
        title: title || m.title,
        category: category || m.category,
        media_type: media_type || m.media_type,
        media_url: media_url !== undefined && media_url !== '' ? media_url : m.media_url,
        thumbnail_url: thumbnail_url || m.thumbnail_url,
        duration_sec: duration_sec || m.duration_sec
      };
    }

    if (!clip.filename && !clip.title) {
      return res.status(400).json({ error: 'Nama file atau judul program wajib diisi.' });
    }

    const validType = ['mp4', 'youtube', 'hls', 'studio', 'camera'].includes(clip.media_type) ? clip.media_type : 'studio';
    const dur = Math.max(5, parseInt(clip.duration_sec, 10) || 30);
    const finalFile = (clip.filename || clip.title).trim();
    const finalTitle = (clip.title || clip.filename).trim();
    const finalCat = (clip.category || 'Program').trim();
    const finalUrl = String(clip.media_url || '').trim();
    const finalThumb = (clip.thumbnail_url || '/images/studio-live.jpg').trim();

    if (!resolvedMediaId && save_to_library) {
      const mRes = db.prepare(`
        INSERT INTO playout_media (filename, title, category, media_type, media_url, thumbnail_url, duration_sec)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(finalFile, finalTitle, finalCat, validType, finalUrl, finalThumb, dur);
      resolvedMediaId = Number(mRes.lastInsertRowid);
    }

    let insertOrder = db.prepare('SELECT COALESCE(MAX(sort_order), 0) AS m FROM playout_items').get().m + 1;
    if (after_item_id) {
      const anchor = db.prepare('SELECT id, sort_order FROM playout_items WHERE id = ?').get(Number(after_item_id));
      if (anchor) {
        db.prepare('UPDATE playout_items SET sort_order = sort_order + 1 WHERE sort_order > ?').run(anchor.sort_order);
        insertOrder = anchor.sort_order + 1;
      }
    }

    const result = db.prepare(`
      INSERT INTO playout_items (media_id, filename, title, category, media_type, media_url, thumbnail_url, duration_sec, sort_order, status)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued')
    `).run(
      resolvedMediaId,
      finalFile,
      finalTitle,
      finalCat,
      validType,
      finalUrl,
      finalThumb,
      dur,
      insertOrder
    );

    const newItemId = Number(result.lastInsertRowid);
    if (play_now) {
      // Turn off standby photo automatically when operator cuts breaking broadcast ON AIR!
      db.prepare("INSERT INTO site_settings (key, value) VALUES ('playout_standby_enabled', '0') ON CONFLICT(key) DO UPDATE SET value = '0'").run();
      const items = db.prepare('SELECT id FROM playout_items ORDER BY sort_order ASC, id ASC').all();
      const targetIdx = items.findIndex((x) => x.id === newItemId);
      const upd = db.prepare('UPDATE playout_items SET status = ? WHERE id = ?');
      items.forEach((x, idx) => upd.run(idx < targetIdx ? 'played' : idx === targetIdx ? 'playing' : 'queued', x.id));
      db.prepare(`
        UPDATE playout_state
        SET status = 'PLAYING', is_enabled = 1, current_item_id = ?, started_at_ms = ?, paused_offset_sec = 0,
            updated_at = datetime('now', 'localtime')
        WHERE id = 1
      `).run(newItemId, Date.now());
    }

    const created = db.prepare('SELECT * FROM playout_items WHERE id = ?').get(newItemId);
    const note = after_item_id ? `Menyisipkan di sela siaran (Ch 1): ${created.filename}` : `Menambah ke Channel 1: ${created.filename} (${dur}d)`;
    logActivity(req.admin, 'CREATE', 'playout_items', note);
    res.status(201).json(created);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/admin/playout/items/:id', requireAdmin, (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    const existing = db.prepare('SELECT * FROM playout_items WHERE id = ?').get(id);
    if (!existing) return res.status(404).json({ error: 'Item playout tidak ditemukan.' });

    const { filename, title, category, media_type, media_url, thumbnail_url, duration_sec } = req.body || {};
    const validType = ['mp4', 'youtube', 'hls', 'studio', 'camera'].includes(media_type) ? media_type : existing.media_type;
    const dur = duration_sec !== undefined ? Math.max(5, parseInt(duration_sec, 10) || existing.duration_sec) : existing.duration_sec;

    db.prepare(`
      UPDATE playout_items
      SET filename = ?, title = ?, category = ?, media_type = ?, media_url = ?, thumbnail_url = ?, duration_sec = ?
      WHERE id = ?
    `).run(
      (filename || existing.filename).trim(),
      (title || existing.title).trim(),
      category || existing.category,
      validType,
      media_url !== undefined ? media_url : existing.media_url,
      thumbnail_url || existing.thumbnail_url,
      dur,
      id
    );
    res.json(db.prepare('SELECT * FROM playout_items WHERE id = ?').get(id));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/admin/playout/items/:id/move', requireAdmin, (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    const { direction } = req.body || {};
    const items = db.prepare('SELECT id, sort_order FROM playout_items ORDER BY sort_order ASC, id ASC').all();
    const idx = items.findIndex((x) => x.id === id);
    if (idx === -1) return res.status(404).json({ error: 'Item tidak ditemukan.' });

    const swapIdx = direction === 'up' ? idx - 1 : idx + 1;
    if (swapIdx >= 0 && swapIdx < items.length) {
      const a = items[idx];
      const b = items[swapIdx];
      // Normalize sequential sort_order then swap
      const upd = db.prepare('UPDATE playout_items SET sort_order = ? WHERE id = ?');
      items.forEach((it, i) => upd.run(i + 1, it.id));
      upd.run(swapIdx + 1, a.id);
      upd.run(idx + 1, b.id);
    }
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/admin/playout/items/:id', requireAdmin, (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    const existing = db.prepare('SELECT filename FROM playout_items WHERE id = ?').get(id);
    if (!existing) return res.status(404).json({ error: 'Item tidak ditemukan.' });
    db.prepare('DELETE FROM playout_items WHERE id = ?').run(id);
    logActivity(req.admin, 'DELETE', 'playout_items', `Menghapus dari Channel 1: ${existing.filename}`);
    res.json({ ok: true, id });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/admin/playout/media', requireAdmin, (req, res) => {
  try {
    const { filename, title, category, media_type, media_url, thumbnail_url, duration_sec, add_to_channel } = req.body || {};
    if (!filename && !title) {
      return res.status(400).json({ error: 'Nama file atau judul media wajib diisi.' });
    }
    const validType = ['mp4', 'youtube', 'hls', 'studio', 'camera'].includes(media_type) ? media_type : (media_url ? 'mp4' : 'studio');
    const dur = Math.max(5, parseInt(duration_sec, 10) || 30);

    const result = db.prepare(`
      INSERT INTO playout_media (filename, title, category, media_type, media_url, thumbnail_url, duration_sec)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(
      (filename || title).trim(),
      (title || filename).trim(),
      category || 'Program',
      validType,
      media_url || '',
      thumbnail_url || '/images/studio-live.jpg',
      dur
    );
    const created = db.prepare('SELECT * FROM playout_media WHERE id = ?').get(result.lastInsertRowid);

    if (add_to_channel) {
      const maxOrder = db.prepare('SELECT COALESCE(MAX(sort_order), 0) AS m FROM playout_items').get().m;
      db.prepare(`
        INSERT INTO playout_items (media_id, filename, title, category, media_type, media_url, thumbnail_url, duration_sec, sort_order, status)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued')
      `).run(created.id, created.filename, created.title, created.category, created.media_type, created.media_url, created.thumbnail_url, created.duration_sec, maxOrder + 1);
    }

    logActivity(req.admin, 'CREATE', 'playout_media', `Menambah klip media: ${created.filename}`);
    res.status(201).json(created);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/admin/playout/media/:id', requireAdmin, (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    const existing = db.prepare('SELECT * FROM playout_media WHERE id = ?').get(id);
    if (!existing) return res.status(404).json({ error: 'Media tidak ditemukan.' });
    const { filename, title, category, media_type, media_url, thumbnail_url, duration_sec } = req.body || {};
    const validType = ['mp4', 'youtube', 'hls', 'studio', 'camera'].includes(media_type) ? media_type : existing.media_type;
    const dur = duration_sec !== undefined ? Math.max(5, parseInt(duration_sec, 10) || existing.duration_sec) : existing.duration_sec;

    db.prepare(`
      UPDATE playout_media
      SET filename = ?, title = ?, category = ?, media_type = ?, media_url = ?, thumbnail_url = ?, duration_sec = ?
      WHERE id = ?
    `).run(
      (filename || existing.filename).trim(),
      (title || existing.title).trim(),
      category || existing.category,
      validType,
      media_url !== undefined ? media_url : existing.media_url,
      thumbnail_url || existing.thumbnail_url,
      dur,
      id
    );
    logActivity(req.admin, 'UPDATE', 'playout_media', `Mengedit klip media #${id}: ${(title || existing.title).trim()}`);
    res.json(db.prepare('SELECT * FROM playout_media WHERE id = ?').get(id));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Direct Breaking "Live Terkini" cut-in into Channel 1 Playout
app.post('/api/admin/playout/live-terkini', requireAdmin, (req, res) => {
  try {
    const { title, media_type, media_url, thumbnail_url, duration_sec } = req.body || {};
    const { active } = getActiveCameraSummary();

    const useType = media_type || (active && active.live ? 'camera' : 'youtube');
    const useUrl = (media_url || (active && active.live ? active.streamUrl : 'webrtc://main')).trim();
    const useTitle = (title || (active && active.live ? `LIVE TERKINI: ${active.label}` : 'LIVE TERKINI TV Maluku')).trim();
    const useThumb = (thumbnail_url || (active && active.live ? active.snapshotUrl : '/images/studio-live.jpg')).trim();
    const dur = Math.max(15, parseInt(duration_sec, 10) || 3600);
    const fname = `LIVE_TERKINI_${(slugify(useTitle) || 'ONAIR').toUpperCase().slice(0, 26)}.live`;

    // Ensure saved in playout_media as well
    let mediaId = null;
    const exMedia = db.prepare('SELECT id FROM playout_media WHERE media_url = ? AND media_type = ?').get(useUrl, useType);
    if (exMedia) {
      mediaId = exMedia.id;
      db.prepare('UPDATE playout_media SET title = ?, filename = ?, thumbnail_url = ?, duration_sec = ? WHERE id = ?')
        .run(useTitle, fname, useThumb, dur, mediaId);
    } else {
      const mRes = db.prepare(`
        INSERT INTO playout_media (filename, title, category, media_type, media_url, thumbnail_url, duration_sec)
        VALUES (?, ?, 'Live Terkini', ?, ?, ?, ?)
      `).run(fname, useTitle, useType, useUrl, useThumb, dur);
      mediaId = Number(mRes.lastInsertRowid);
    }

    const itemId = cutInLiveTerkiniItem({
      title: useTitle,
      media_type: useType,
      media_url: useUrl,
      thumbnail_url: useThumb,
      duration_sec: dur,
      filename: fname,
      media_id: mediaId
    });

    logActivity(req.admin, 'LIVE_TERKINI', 'playout_items', `Live Terkini langsung ON AIR: ${useTitle}`);
    const snap = computeAndAdvancePlayout();
    const mediaLibrary = db.prepare('SELECT * FROM playout_media ORDER BY id DESC').all();
    res.status(201).json({ ...snap, autoLiveTerkini: isAutoLiveTerkiniEnabled(), mediaLibrary, itemId });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/admin/playout/media/bulk-delete', requireAdmin, (req, res) => {
  try {
    const deleteAll = Boolean(req.body?.all);
    if (deleteAll) {
      const info = db.prepare('DELETE FROM playout_media').run();
      logActivity(req.admin, 'BULK_DELETE', 'playout_media', `Menghapus semua klip Media Library (${info.changes} klip)`);
      return res.json({ ok: true, deletedCount: info.changes });
    }
    const rawIds = Array.isArray(req.body?.ids) ? req.body.ids : [];
    const ids = [...new Set(rawIds.map((x) => parseInt(x, 10)).filter((n) => Number.isInteger(n) && n > 0))];
    if (!ids.length) {
      return res.status(400).json({ error: 'Pilih minimal 1 klip untuk dihapus.' });
    }
    const placeholders = ids.map(() => '?').join(',');
    const info = db.prepare(`DELETE FROM playout_media WHERE id IN (${placeholders})`).run(...ids);
    logActivity(req.admin, 'BULK_DELETE', 'playout_media', `Menghapus ${info.changes} klip terpilih dari Media Library`);
    res.json({ ok: true, deletedCount: info.changes, ids });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/admin/playout/media/:id', requireAdmin, (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    db.prepare('DELETE FROM playout_media WHERE id = ?').run(id);
    res.json({ ok: true, id });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ============================================================
// LIVE PHONE CAMERA -> WEBRTC 30FPS HD SIGNALING & PLAYOUT DB
// ============================================================
const cameraChannels = new Map(); // camId -> channel object (WebRTC + Thumbnail + MJPEG fallback)

function getOrCreateCamChannel(camId = 'main') {
  const id = slugify(camId) || 'main';
  if (!cameraChannels.has(id)) {
    cameraChannels.set(id, {
      id,
      mode: 'webrtc', // 'webrtc' | 'mjpeg'
      isBroadcasterOnline: false,
      broadcasterSse: null,
      viewers: new Map(), // viewerId -> res (SSE)
      latestFrame: null,
      lastFrameAt: 0,
      lastHeartbeatAt: 0,
      lastSeq: 0,
      label: 'Kamera HP Reporter',
      fps: 30,
      resolution: '720p HD',
      frameCounter: 0,
      fpsWindowStart: Date.now(),
      clients: new Set(),
      dbMediaId: null
    });
  }
  return cameraChannels.get(id);
}

function sendSseEvent(res, payload) {
  if (!res || res.writableEnded) return false;
  try {
    res.write(`data: ${JSON.stringify(payload)}\n\n`);
    return true;
  } catch {
    return false;
  }
}

// SSE keep-alive ping every 15s (prevents Cloudflare Tunnel / 4G proxy idle timeouts)
setInterval(() => {
  const now = Date.now();
  for (const ch of cameraChannels.values()) {
    if (ch.broadcasterSse) {
      if (!sendSseEvent(ch.broadcasterSse, { type: 'ping', t: now })) {
        ch.broadcasterSse = null;
        ch.isBroadcasterOnline = false;
      }
    }
    for (const [vid, vRes] of ch.viewers.entries()) {
      if (!sendSseEvent(vRes, { type: 'ping', t: now })) {
        ch.viewers.delete(vid);
      }
    }
  }
}, 15000);

// Keep MJPEG connections alive with last crisp frame during brief 4G dips (prevents broken/black screens)
setInterval(() => {
  const now = Date.now();
  for (const ch of cameraChannels.values()) {
    if (!ch.clients.size || !ch.latestFrame) continue;
    if (now - ch.lastFrameAt >= 2800 && now - ch.lastFrameAt < 18000) {
      const header = `--tvcamera\r\nContent-Type: image/jpeg\r\nContent-Length: ${ch.latestFrame.length}\r\n\r\n`;
      for (const clientRes of ch.clients) {
        if (clientRes.writableLength > 200 * 1024) continue;
        try {
          clientRes.write(header);
          clientRes.write(ch.latestFrame);
          clientRes.write('\r\n');
        } catch {
          ch.clients.delete(clientRes);
        }
      }
    }
  }
}, 2800);

// Primary default channel reference
getOrCreateCamChannel('main');

// Public HTTPS Tunnel (Cloudflare Quick Tunnel) so reporters on 4G/5G outside the studio can connect!
const publicTunnel = {
  proc: null,
  url: '',
  status: 'idle', // 'idle' | 'starting' | 'online' | 'error'
  error: ''
};

function startPublicHttpsTunnel() {
  if (publicTunnel.status === 'starting' || (publicTunnel.status === 'online' && publicTunnel.url)) {
    return Promise.resolve(publicTunnel.url);
  }
  publicTunnel.status = 'starting';
  publicTunnel.error = '';

  return new Promise(async (resolve) => {
    try {
      const cf = require('cloudflared');
      if (!fs.existsSync(cf.bin)) {
        await cf.install(cf.bin);
      }
      const tun = cf.Tunnel.quick(`http://localhost:${PORT}`);
      publicTunnel.proc = tun;

      let settled = false;
      const timeout = setTimeout(() => {
        if (!settled) {
          settled = true;
          if (!publicTunnel.url) {
            publicTunnel.status = 'error';
            publicTunnel.error = 'Waktu koneksi tunnel internet habis. Periksa koneksi internet studio.';
          }
          resolve(publicTunnel.url || '');
        }
      }, 25000);

      tun.once('url', (url) => {
        publicTunnel.url = url;
        publicTunnel.status = 'online';
        publicTunnel.error = '';
        try {
          db.prepare("INSERT OR REPLACE INTO site_settings (key, value) VALUES ('public_tunnel_url', ?)").run(url);
        } catch {}
        console.log(`Link Kamera HP Luar Studio (HTTPS): ${url}/camera?pin=${getStudioCameraPin()}`);
        if (!settled) {
          settled = true;
          clearTimeout(timeout);
          resolve(url);
        }
      });

      tun.on('exit', () => {
        publicTunnel.proc = null;
        if (publicTunnel.status !== 'idle') {
          publicTunnel.status = 'idle';
          publicTunnel.url = '';
        }
      });

      tun.on('error', (err) => {
        publicTunnel.status = 'error';
        publicTunnel.error = err.message || 'Gagal menjalankan tunnel internet.';
        if (!settled) {
          settled = true;
          clearTimeout(timeout);
          resolve('');
        }
      });
    } catch (err) {
      publicTunnel.status = 'error';
      publicTunnel.error = err.message || 'Cloudflared tidak tersedia.';
      resolve('');
    }
  });
}

function stopPublicHttpsTunnel() {
  if (publicTunnel.proc) {
    try { publicTunnel.proc.stop(); } catch {}
    publicTunnel.proc = null;
  }
  publicTunnel.url = '';
  publicTunnel.status = 'idle';
  publicTunnel.error = '';
}

function getStudioCameraPin() {
  const row = db.prepare("SELECT value FROM site_settings WHERE key = 'camera_pin'").get();
  if (row && row.value) return row.value;
  db.prepare("INSERT OR REPLACE INTO site_settings (key, value) VALUES ('camera_pin', '123456')").run();
  return '123456';
}

function getLanCameraUrls() {
  const urls = [];
  const pin = getStudioCameraPin();
  const nets = os.networkInterfaces();
  for (const name of Object.keys(nets)) {
    for (const net of nets[name] || []) {
      if (net.family === 'IPv4' && !net.internal) {
        urls.push(`http://${net.address}:${PORT}/vmix-mobile/?pin=${pin}`);
      }
    }
  }
  urls.push(`http://localhost:${PORT}/vmix-mobile/?pin=${pin}`);
  return urls;
}

function isCameraAuthorized(req) {
  const pin = getStudioCameraPin();
  const supplied = String(req.headers['x-camera-pin'] || req.query.pin || (req.body && req.body.pin) || '').trim();
  if (supplied && supplied === pin) return true;
  const token = getAuthToken(req);
  if (!token) return false;
  const session = db.prepare('SELECT admin_id FROM admin_sessions WHERE token = ?').get(token);
  return !!session;
}

// Auto-register connected remote phone camera directly into playout_media DB table!
function ensureCameraRegisteredInPlayoutDb(ch) {
  const streamUrl = ch.mode === 'webrtc'
    ? `webrtc://${ch.id}`
    : (ch.id === 'main' ? '/api/camera/mjpeg' : `/api/camera/mjpeg?cam=${encodeURIComponent(ch.id)}`);
  const thumbUrl = ch.id === 'main' ? '/api/camera/snapshot.jpg' : `/api/camera/snapshot.jpg?cam=${encodeURIComponent(ch.id)}`;
  const safeFilename = `LIVE_HP_${(slugify(ch.label) || ch.id).toUpperCase().slice(0, 32)}.live`;

  const existing = db.prepare("SELECT id, title, media_url FROM playout_media WHERE media_type = 'camera' AND (media_url = ? OR media_url = ?)").get(
    `webrtc://${ch.id}`,
    ch.id === 'main' ? '/api/camera/mjpeg' : `/api/camera/mjpeg?cam=${encodeURIComponent(ch.id)}`
  );
  if (existing) {
    ch.dbMediaId = existing.id;
    db.prepare('UPDATE playout_media SET title = ?, filename = ?, media_url = ?, thumbnail_url = ? WHERE id = ?')
      .run(ch.label, safeFilename, streamUrl, thumbUrl, existing.id);
    // Keep any queued/playing playout_items synced to the latest WebRTC URL & title too
    db.prepare("UPDATE playout_items SET title = ?, filename = ?, media_url = ?, thumbnail_url = ? WHERE media_id = ? AND media_type = 'camera'")
      .run(ch.label, safeFilename, streamUrl, thumbUrl, existing.id);
    return existing.id;
  }

  const res = db.prepare(`
    INSERT INTO playout_media (filename, title, category, media_type, media_url, thumbnail_url, duration_sec)
    VALUES (?, ?, 'Kamera HP Live', 'camera', ?, ?, 3600)
  `).run(safeFilename, ch.label, streamUrl, thumbUrl);

  ch.dbMediaId = Number(res.lastInsertRowid);
  logActivity(null, 'CAMERA_CONNECT', 'playout_media', `Live Reporter HP (HD WebRTC) terbaca di Database Playout: ${ch.label}`);
  return ch.dbMediaId;
}

function broadcastCameraFrame(ch, buf, seq = 0) {
  // Ignore stale out-of-order pipelined frames so video motion stays 100% smooth
  if (seq > 0 && ch.lastSeq > 0 && seq < ch.lastSeq && (ch.lastSeq - seq) < 50) {
    return;
  }
  if (seq > 0) ch.lastSeq = seq;

  const wasOffline = !ch.lastFrameAt || (Date.now() - ch.lastFrameAt) > 15000;
  ch.latestFrame = buf;
  ch.lastFrameAt = Date.now();
  ch.frameCounter += 1;
  const elapsed = Date.now() - ch.fpsWindowStart;
  if (elapsed >= 1000) {
    ch.fps = Math.round((ch.frameCounter * 1000) / elapsed);
    ch.frameCounter = 0;
    ch.fpsWindowStart = Date.now();
  }

  // Automatically register in SQLite playout_media as soon as remote camera goes live!
  if (wasOffline || !ch.dbMediaId) {
    ensureCameraRegisteredInPlayoutDb(ch);
  }

  const header = `--tvcamera\r\nContent-Type: image/jpeg\r\nContent-Length: ${buf.length}\r\n\r\n`;
  for (const clientRes of ch.clients) {
    // Drop intermediate frames for congested viewer sockets so playback never accumulates lag!
    if (clientRes.writableLength > 220 * 1024) continue;
    try {
      clientRes.write(header);
      clientRes.write(buf);
      clientRes.write('\r\n');
    } catch {
      ch.clients.delete(clientRes);
    }
  }
}

// Shared cross-worker WebRTC signaling & live frame cache (works on cPanel LiteSpeed + multi-worker Passenger!)
try {
  db.exec(`
    CREATE TABLE IF NOT EXISTS webrtc_broadcasters (
      cam_id TEXT PRIMARY KEY,
      label TEXT NOT NULL DEFAULT 'Kamera HP Reporter',
      resolution TEXT NOT NULL DEFAULT '720p HD',
      fps INTEGER NOT NULL DEFAULT 30,
      db_media_id INTEGER,
      updated_at_ms INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS webrtc_signals (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      cam_id TEXT NOT NULL,
      target_role TEXT NOT NULL,
      target_id TEXT NOT NULL DEFAULT '',
      sender_id TEXT NOT NULL DEFAULT '',
      msg_type TEXT NOT NULL,
      payload TEXT NOT NULL DEFAULT '{}',
      created_at_ms INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_webrtc_sig_lookup ON webrtc_signals (cam_id, target_role, target_id, id);
  `);
} catch (err) {
  console.warn('WebRTC signaling table init warning:', err.message);
}

const SHARED_FRAME_DIR = path.join(os.tmpdir(), 'tv-maluku-live-frames');
try { fs.mkdirSync(SHARED_FRAME_DIR, { recursive: true }); } catch {}

function getSharedFramePath(camId) {
  const safe = (slugify(camId) || 'main').slice(0, 40);
  return path.join(SHARED_FRAME_DIR, `cam-${safe}.jpg`);
}

function saveSharedCamFrame(camId, buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 150) return;
  try {
    const tmp = `${getSharedFramePath(camId)}.tmp`;
    const dst = getSharedFramePath(camId);
    fs.writeFileSync(tmp, buf);
    fs.renameSync(tmp, dst);
  } catch {}
}

function readSharedCamFrame(camId, maxAgeMs = 25000) {
  try {
    const dst = getSharedFramePath(camId);
    if (fs.existsSync(dst)) {
      const st = fs.statSync(dst);
      if (Date.now() - st.mtimeMs < maxAgeMs && st.size > 150) {
        return fs.readFileSync(dst);
      }
    }
    // If requesting 'main', fallback to most recently updated live camera frame across workers
    if ((slugify(camId) || 'main') === 'main' && fs.existsSync(SHARED_FRAME_DIR)) {
      let newestPath = null;
      let newestMtime = 0;
      for (const f of fs.readdirSync(SHARED_FRAME_DIR)) {
        if (!f.endsWith('.jpg')) continue;
        const p = path.join(SHARED_FRAME_DIR, f);
        try {
          const st = fs.statSync(p);
          if (Date.now() - st.mtimeMs < maxAgeMs && st.size > 150 && st.mtimeMs > newestMtime) {
            newestMtime = st.mtimeMs;
            newestPath = p;
          }
        } catch {}
      }
      if (newestPath) return fs.readFileSync(newestPath);
    }
  } catch {}
  return null;
}

function upsertWebRtcBroadcasterDb(camId, label, resolution, fps, dbMediaId) {
  try {
    db.prepare(`
      INSERT INTO webrtc_broadcasters (cam_id, label, resolution, fps, db_media_id, updated_at_ms)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(cam_id) DO UPDATE SET
        label = excluded.label,
        resolution = excluded.resolution,
        fps = excluded.fps,
        db_media_id = COALESCE(excluded.db_media_id, webrtc_broadcasters.db_media_id),
        updated_at_ms = excluded.updated_at_ms
    `).run(camId, label || 'Kamera HP Reporter', resolution || '720p HD', Number(fps) || 30, dbMediaId || null, Date.now());
  } catch {}
}

function removeWebRtcBroadcasterDb(camId) {
  try {
    db.prepare('DELETE FROM webrtc_broadcasters WHERE cam_id = ?').run(camId);
  } catch {}
}

function getFreshDbBroadcasters(maxAgeMs = 25000) {
  try {
    const cutoff = Date.now() - maxAgeMs;
    return db.prepare('SELECT * FROM webrtc_broadcasters WHERE updated_at_ms >= ? ORDER BY updated_at_ms DESC').all(cutoff);
  } catch {
    return [];
  }
}

function pushWebRtcSignal(camId, targetRole, targetId, senderId, msgType, payloadObj = {}) {
  try {
    const now = Date.now();
    // Prune stale signals > 60s old
    db.prepare('DELETE FROM webrtc_signals WHERE created_at_ms < ?').run(now - 60000);
    db.prepare(`
      INSERT INTO webrtc_signals (cam_id, target_role, target_id, sender_id, msg_type, payload, created_at_ms)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(camId, targetRole, targetId || '', senderId || '', msgType, JSON.stringify(payloadObj || {}), now);
  } catch {}
}

function getActiveCameraSummary() {
  const now = Date.now();
  const byId = new Map();

  // Merge fresh cross-worker broadcasters from SQLite first
  for (const row of getFreshDbBroadcasters(25000)) {
    const ch = getOrCreateCamChannel(row.cam_id);
    ch.label = row.label || ch.label;
    ch.resolution = row.resolution || ch.resolution;
    ch.fps = row.fps || 30;
    ch.dbMediaId = row.db_media_id || ch.dbMediaId;
    ch.lastHeartbeatAt = Math.max(ch.lastHeartbeatAt, row.updated_at_ms);
    ch.isBroadcasterOnline = true;
    ch.mode = 'webrtc';
  }

  for (const ch of cameraChannels.values()) {
    const webrtcLive = ch.isBroadcasterOnline && (now - ch.lastHeartbeatAt) < 30000;
    const mjpegLive = ch.lastFrameAt > 0 && (now - ch.lastFrameAt) < 15000;
    const live = webrtcLive || mjpegLive;
    if (live || ch.id === 'main') {
      const mode = webrtcLive ? 'webrtc' : 'mjpeg';
      byId.set(ch.id, {
        id: ch.id,
        live,
        mode,
        label: ch.label,
        fps: webrtcLive ? (ch.fps || 30) : (mjpegLive ? ch.fps : 0),
        resolution: ch.resolution || '720p HD',
        viewers: webrtcLive ? ch.viewers.size : ch.clients.size,
        dbMediaId: ch.dbMediaId,
        streamUrl: mode === 'webrtc'
          ? `webrtc://${ch.id}`
          : (ch.id === 'main' ? '/api/camera/mjpeg' : `/api/camera/mjpeg?cam=${encodeURIComponent(ch.id)}`),
        snapshotUrl: ch.id === 'main' ? '/api/camera/snapshot.jpg' : `/api/camera/snapshot.jpg?cam=${encodeURIComponent(ch.id)}`
      });
    }
  }
  const list = Array.from(byId.values());
  const active =
    list.find((c) => c.live && c.id === 'vmix-hp') ||
    list.find((c) => c.live && c.mode === 'webrtc') ||
    list.find((c) => c.live) ||
    list[0];
  return { active, list };
}

// ============================================================
// WEBRTC 30FPS HD SIGNALING ENDPOINTS (HTTP POLLING + SSE COMPAT)
// ============================================================

function resolveActiveCamIdForViewer(requestedCamId) {
  const reqId = slugify(requestedCamId || 'main') || 'main';
  const fresh = getFreshDbBroadcasters(25000);
  const directDb = fresh.find((r) => r.cam_id === reqId);
  if (directDb) return directDb.cam_id;
  const directMem = cameraChannels.get(reqId);
  if (directMem && directMem.isBroadcasterOnline && (Date.now() - directMem.lastHeartbeatAt) < 30000) return directMem.id;
  if (fresh.length > 0) return fresh[0].cam_id;
  for (const ch of cameraChannels.values()) {
    if (ch.isBroadcasterOnline && (Date.now() - ch.lastHeartbeatAt) < 30000) return ch.id;
  }
  return reqId;
}

// Helper: resolve which broadcaster channel should serve a viewer (if viewer asks for 'main', auto-route to any live broadcaster!)
function resolveBroadcasterForViewer(requestedCamId) {
  const resolvedId = resolveActiveCamIdForViewer(requestedCamId);
  return getOrCreateCamChannel(resolvedId);
}

// 0A. Hosting-Proof HTTP Join (replaces LiteSpeed-buffered SSE!)
app.post('/api/webrtc/join', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const body = req.body || {};
  const role = String(body.role || req.query.role || 'viewer');
  const rawCam = body.cam || req.query.cam || 'main';
  const camId = slugify(rawCam) || 'main';
  const viewerId = String(body.viewerId || req.query.viewerId || '').trim();

  if (role === 'broadcaster') {
    if (!isCameraAuthorized(req)) {
      return res.status(401).json({ error: 'PIN Studio tidak valid.' });
    }
    const ch = getOrCreateCamChannel(camId);
    ch.mode = 'webrtc';
    ch.isBroadcasterOnline = true;
    ch.lastHeartbeatAt = Date.now();
    if (body.label) ch.label = String(body.label).slice(0, 70);
    if (body.res) ch.resolution = String(body.res).slice(0, 24);
    ch.fps = parseInt(body.fps, 10) || 30;
    const dbMediaId = ensureCameraRegisteredInPlayoutDb(ch);
    upsertWebRtcBroadcasterDb(ch.id, ch.label, ch.resolution, ch.fps, dbMediaId);

    // Auto-Masuk Live Terkini: automatically cut reporter's/vMix live broadcast into Channel 1 ON AIR -> Homepage & /live!
    if (isAutoLiveTerkiniEnabled() && body.autoCut !== false) {
      cutInLiveTerkiniItem({
        title: ch.label,
        media_type: 'camera',
        media_url: `webrtc://${ch.id}`,
        thumbnail_url: ch.id === 'main' ? '/api/camera/snapshot.jpg' : `/api/camera/snapshot.jpg?cam=${encodeURIComponent(ch.id)}`,
        duration_sec: 3600,
        media_id: dbMediaId
      });
    }

    const lastRow = db.prepare('SELECT COALESCE(MAX(id), 0) AS maxId FROM webrtc_signals').get();
    return res.json({
      ok: true,
      cam: ch.id,
      dbMediaId,
      label: ch.label,
      lastId: Number(lastRow?.maxId || 0)
    });
  }

  // Viewer join
  if (!viewerId) return res.status(400).json({ error: 'viewerId wajib diisi.' });
  const targetCamId = resolveActiveCamIdForViewer(camId);
  const fresh = getFreshDbBroadcasters(25000);
  const bcRow = fresh.find((r) => r.cam_id === targetCamId);
  const bcCh = getOrCreateCamChannel(targetCamId);
  const isLive = Boolean(bcRow) || (bcCh.isBroadcasterOnline && (Date.now() - bcCh.lastHeartbeatAt) < 30000);

  const lastRow = db.prepare('SELECT COALESCE(MAX(id), 0) AS maxId FROM webrtc_signals').get();
  if (isLive) {
    pushWebRtcSignal(targetCamId, 'broadcaster', '', viewerId, 'viewer_join', { viewerId });
    if (bcCh.broadcasterSse) {
      sendSseEvent(bcCh.broadcasterSse, { type: 'viewer_join', viewerId });
    }
  }
  return res.json({
    ok: true,
    cam: targetCamId,
    live: isLive,
    label: (bcRow && bcRow.label) || bcCh.label,
    snapshotUrl: targetCamId === 'main' ? '/api/camera/snapshot.jpg' : `/api/camera/snapshot.jpg?cam=${encodeURIComponent(targetCamId)}`,
    lastId: Number(lastRow?.maxId || 0)
  });
});

// 0B. Hosting-Proof HTTP Signal Polling (never buffered by LiteSpeed, works across Passenger workers!)
app.get('/api/webrtc/poll', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const role = String(req.query.role || 'viewer');
  const camId = slugify(req.query.cam || 'main') || 'main';
  const viewerId = String(req.query.viewerId || '').trim();
  const since = Math.max(0, parseInt(req.query.since, 10) || 0);

  if (role === 'broadcaster') {
    if (!isCameraAuthorized(req)) {
      return res.status(401).json({ error: 'PIN Studio tidak valid.' });
    }
    const ch = getOrCreateCamChannel(camId);
    ch.isBroadcasterOnline = true;
    ch.lastHeartbeatAt = Date.now();
    upsertWebRtcBroadcasterDb(ch.id, ch.label, ch.resolution, ch.fps, ch.dbMediaId);

    const rows = db.prepare(`
      SELECT id, sender_id, msg_type, payload
      FROM webrtc_signals
      WHERE cam_id = ? AND target_role = 'broadcaster' AND id > ?
      ORDER BY id ASC LIMIT 40
    `).all(camId, since);

    const messages = rows.map((r) => {
      let parsed = {};
      try { parsed = JSON.parse(r.payload || '{}'); } catch {}
      return { id: r.id, type: r.msg_type, viewerId: r.sender_id || parsed.viewerId, ...parsed };
    });
    const lastId = rows.length ? rows[rows.length - 1].id : since;
    return res.json({ ok: true, cam: camId, lastId, messages });
  }

  // Viewer poll
  const targetCamId = resolveActiveCamIdForViewer(camId);
  const fresh = getFreshDbBroadcasters(25000);
  const isLive = fresh.some((r) => r.cam_id === targetCamId);

  const rows = db.prepare(`
    SELECT id, cam_id, sender_id, msg_type, payload
    FROM webrtc_signals
    WHERE target_role = 'viewer' AND (target_id = ? OR target_id = '*') AND id > ?
      AND (cam_id = ? OR cam_id = ?)
    ORDER BY id ASC LIMIT 40
  `).all(viewerId, since, targetCamId, camId);

  const messages = rows.map((r) => {
    let parsed = {};
    try { parsed = JSON.parse(r.payload || '{}'); } catch {}
    return { id: r.id, type: r.msg_type, cam: r.cam_id, ...parsed };
  });
  const lastId = rows.length ? rows[rows.length - 1].id : since;
  return res.json({
    ok: true,
    cam: targetCamId,
    live: isLive,
    snapshotUrl: targetCamId === 'main' ? '/api/camera/snapshot.jpg' : `/api/camera/snapshot.jpg?cam=${encodeURIComponent(targetCamId)}`,
    lastId,
    messages
  });
});

// 1. SSE Event Stream for Broadcaster (Reporter Phone) or Viewers (Admin, Homepage, /live)
app.get('/api/webrtc/events', (req, res) => {
  const role = String(req.query.role || 'viewer');
  const camId = slugify(req.query.cam || 'main') || 'main';
  const viewerId = String(req.query.viewerId || '');
  const ch = getOrCreateCamChannel(camId);

  if (role === 'broadcaster' && !isCameraAuthorized(req)) {
    return res.status(401).json({ error: 'PIN Studio tidak valid.' });
  }

  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-store, must-revalidate',
    'Connection': 'keep-alive',
    'X-Accel-Buffering': 'no'
  });
  res.flushHeaders?.();

  if (role === 'broadcaster') {
    ch.mode = 'webrtc';
    ch.broadcasterSse = res;
    ch.isBroadcasterOnline = true;
    ch.lastHeartbeatAt = Date.now();
    if (req.query.label) ch.label = String(req.query.label).slice(0, 70);
    if (req.query.res) ch.resolution = String(req.query.res).slice(0, 20);
    ch.fps = parseInt(req.query.fps, 10) || 30;
    const dbMediaId = ensureCameraRegisteredInPlayoutDb(ch);

    // Auto-Masuk Live Terkini: automatically cut reporter's live broadcast directly into Channel 1 ON AIR!
    if (isAutoLiveTerkiniEnabled()) {
      cutInLiveTerkiniItem({
        title: ch.label,
        media_type: 'camera',
        media_url: `webrtc://${ch.id}`,
        thumbnail_url: ch.id === 'main' ? '/api/camera/snapshot.jpg' : `/api/camera/snapshot.jpg?cam=${encodeURIComponent(ch.id)}`,
        duration_sec: 3600,
        media_id: dbMediaId
      });
    }

    sendSseEvent(res, { type: 'ready', cam: ch.id, dbMediaId, viewers: ch.viewers.size });

    // Notify viewers waiting on THIS channel AND viewers waiting on 'main' master channel!
    const mainCh = getOrCreateCamChannel('main');
    const notifyViewersFrom = (sourceCh) => {
      for (const [vid, vRes] of sourceCh.viewers.entries()) {
        sendSseEvent(vRes, { type: 'broadcaster_online', cam: ch.id, label: ch.label });
        sendSseEvent(res, { type: 'viewer_join', viewerId: vid });
      }
    };
    notifyViewersFrom(ch);
    if (ch.id !== 'main') notifyViewersFrom(mainCh);

    req.on('close', () => {
      if (ch.broadcasterSse === res) {
        ch.broadcasterSse = null;
        ch.isBroadcasterOnline = false;
        for (const vRes of ch.viewers.values()) {
          sendSseEvent(vRes, { type: 'broadcaster_offline', cam: ch.id });
        }
        if (ch.id !== 'main') {
          for (const vRes of mainCh.viewers.values()) {
            sendSseEvent(vRes, { type: 'broadcaster_offline', cam: ch.id });
          }
        }
      }
    });
  } else {
    if (!viewerId) {
      res.end();
      return;
    }
    ch.viewers.set(viewerId, res);
    const activeBroadcaster = resolveBroadcasterForViewer(camId);
    sendSseEvent(res, {
      type: 'connected',
      cam: activeBroadcaster.id,
      live: activeBroadcaster.isBroadcasterOnline,
      label: activeBroadcaster.label
    });

    // Tell broadcaster a new viewer wants a WebRTC HD stream!
    if (activeBroadcaster.isBroadcasterOnline && activeBroadcaster.broadcasterSse) {
      sendSseEvent(activeBroadcaster.broadcasterSse, { type: 'viewer_join', viewerId });
    }

    req.on('close', () => {
      if (ch.viewers.get(viewerId) === res) {
        ch.viewers.delete(viewerId);
        const bc = resolveBroadcasterForViewer(camId);
        if (bc.broadcasterSse) {
          sendSseEvent(bc.broadcasterSse, { type: 'viewer_leave', viewerId });
        }
      }
    });
  }
});

// 2. Relay SDP Offer / Answer / ICE Candidates (single or batched) between Broadcaster & Viewer (SQLite + SSE)
app.post('/api/webrtc/signal', (req, res) => {
  const { cam, from, viewerId, type, sdp, candidate, candidates } = req.body || {};
  const ch = getOrCreateCamChannel(cam || 'main');

  if (from === 'broadcaster') {
    if (!isCameraAuthorized(req)) {
      return res.status(401).json({ error: 'PIN Studio tidak valid.' });
    }
    ch.lastHeartbeatAt = Date.now();
    pushWebRtcSignal(ch.id, 'viewer', viewerId || '*', ch.id, type, { sdp, candidate, candidates });
    // Also deliver to any local SSE viewer
    const vRes = ch.viewers.get(viewerId) || getOrCreateCamChannel('main').viewers.get(viewerId);
    if (vRes) {
      sendSseEvent(vRes, { type, sdp, candidate, candidates, cam: ch.id });
    }
    return res.json({ ok: true });
  }

  // Signal from Viewer -> Active Broadcaster
  const targetCamId = resolveActiveCamIdForViewer(cam || 'main');
  pushWebRtcSignal(targetCamId, 'broadcaster', '', viewerId || '', type, { sdp, candidate, candidates, viewerId });
  const targetBc = getOrCreateCamChannel(targetCamId);
  if (targetBc.broadcasterSse) {
    sendSseEvent(targetBc.broadcasterSse, { type, sdp, candidate, candidates, viewerId, cam: targetBc.id });
  }
  res.json({ ok: true });
});

// 3. Broadcaster heartbeat + live video frame cache (keeps cross-worker preview & HTTPS fallback smooth!)
app.post('/api/webrtc/heartbeat', express.raw({ type: ['image/jpeg', 'application/octet-stream'], limit: '2mb' }), (req, res) => {
  if (!isCameraAuthorized(req)) {
    return res.status(401).json({ error: 'PIN Studio tidak valid.' });
  }
  const ch = getOrCreateCamChannel(req.query.cam || 'main');
  ch.lastHeartbeatAt = Date.now();
  ch.isBroadcasterOnline = true;
  ch.mode = 'webrtc';
  if (req.query.label) ch.label = String(req.query.label).slice(0, 70);
  if (req.query.fps) ch.fps = parseInt(req.query.fps, 10) || 30;
  if (req.query.res) ch.resolution = String(req.query.res).slice(0, 24);
  if (Buffer.isBuffer(req.body) && req.body.length > 200) {
    ch.latestFrame = req.body;
    ch.lastFrameAt = Date.now();
    saveSharedCamFrame(ch.id, req.body);
    // Mirror snapshot to 'main' if main is idle
    if (ch.id !== 'main') {
      const mainCh = getOrCreateCamChannel('main');
      if (!mainCh.isBroadcasterOnline) {
        mainCh.latestFrame = req.body;
        mainCh.lastFrameAt = Date.now();
        saveSharedCamFrame('main', req.body);
      }
    }
  }
  const dbMediaId = ensureCameraRegisteredInPlayoutDb(ch);
  upsertWebRtcBroadcasterDb(ch.id, ch.label, ch.resolution, ch.fps, dbMediaId);
  res.json({ ok: true, cam: ch.id, dbMediaId, viewers: ch.viewers.size });
});

// Receive live JPEG frame from Phone Camera (/camera — works over 4G/5G Internet or Wi-Fi)
app.post('/api/camera/frame', express.raw({ type: ['image/jpeg', 'application/octet-stream'], limit: '3mb' }), (req, res) => {
  if (!isCameraAuthorized(req)) {
    return res.status(401).json({ error: 'PIN Kamera tidak valid.' });
  }
  const ch = getOrCreateCamChannel(req.query.cam || 'main');
  if (req.query.label) {
    ch.label = String(req.query.label).slice(0, 60);
  }
  const seq = parseInt(req.query.seq, 10) || 0;
  let buf = null;
  if (Buffer.isBuffer(req.body) && req.body.length > 0) {
    buf = req.body;
  } else if (req.body && typeof req.body.image === 'string') {
    const clean = req.body.image.replace(/^data:image\/\w+;base64,/, '');
    buf = Buffer.from(clean, 'base64');
  }
  if (!buf || buf.length < 100) {
    return res.status(400).json({ error: 'Frame gambar kamera kosong.' });
  }
  broadcastCameraFrame(ch, buf, seq);
  // Mirror to 'main' if main is not currently streaming so default preview always shows the active field reporter!
  if (ch.id !== 'main') {
    const mainCh = getOrCreateCamChannel('main');
    if (!mainCh.lastFrameAt || (Date.now() - mainCh.lastFrameAt) > 15000 || mainCh.label === ch.label) {
      mainCh.latestFrame = buf;
      mainCh.lastFrameAt = Date.now();
      mainCh.label = ch.label;
      mainCh.fps = ch.fps;
      const header = `--tvcamera\r\nContent-Type: image/jpeg\r\nContent-Length: ${buf.length}\r\n\r\n`;
      for (const clientRes of mainCh.clients) {
        if (clientRes.writableLength > 220 * 1024) continue;
        try { clientRes.write(header); clientRes.write(buf); clientRes.write('\r\n'); } catch { mainCh.clients.delete(clientRes); }
      }
    }
  }
  res.json({ ok: true, cam: ch.id, dbMediaId: ch.dbMediaId, viewers: ch.clients.size, fps: ch.fps });
});

app.post('/api/camera/stop', (req, res) => {
  if (!isCameraAuthorized(req)) {
    return res.status(401).json({ error: 'PIN Kamera tidak valid.' });
  }
  const ch = getOrCreateCamChannel(req.query.cam || 'main');
  ch.isBroadcasterOnline = false;
  ch.lastFrameAt = 0;
  ch.fps = 0;
  removeWebRtcBroadcasterDb(ch.id);
  pushWebRtcSignal(ch.id, 'viewer', '*', ch.id, 'broadcaster_offline', {});
  try {
    const p = getSharedFramePath(ch.id);
    if (fs.existsSync(p)) fs.unlinkSync(p);
  } catch {}
  if (ch.broadcasterSse) {
    try { ch.broadcasterSse.end(); } catch {}
    ch.broadcasterSse = null;
  }
  for (const vRes of ch.viewers.values()) {
    sendSseEvent(vRes, { type: 'broadcaster_offline', cam: ch.id });
  }
  res.json({ ok: true });
});

app.get('/api/camera/status', (req, res) => {
  const { active, list } = getActiveCameraSummary();
  res.json({
    live: active ? active.live : false,
    label: active ? active.label : 'Kamera HP Reporter',
    fps: active ? active.fps : 0,
    viewers: active ? active.viewers : 0,
    streamUrl: active ? active.streamUrl : '/api/camera/mjpeg',
    snapshotUrl: active ? active.snapshotUrl : '/api/camera/snapshot.jpg',
    cameras: list
  });
});

app.get('/api/admin/camera/info', requireAdmin, (req, res) => {
  const { active, list } = getActiveCameraSummary();
  const pin = getStudioCameraPin();
  const configuredPublicBase = String(process.env.PUBLIC_BASE_URL || '').trim().replace(/\/+$/, '');
  const reqHost = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
  const reqProto = String(req.headers['x-forwarded-proto'] || req.protocol || 'https').split(',')[0].trim();
  const isHostedDomain = reqHost && !/^(localhost|127\.0\.0\.1|0\.0\.0\.0|192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/i.test(reqHost);
  const effectivePublicBase = configuredPublicBase || publicTunnel.url || (isHostedDomain ? `${reqProto}://${reqHost}` : '');
  const publicCameraUrl = effectivePublicBase ? `${effectivePublicBase}/vmix-mobile/?pin=${pin}` : '';
  const publicSiteUrl = effectivePublicBase || '';
  const effectiveStatus = effectivePublicBase ? 'online' : publicTunnel.status;
  res.json({
    live: active ? active.live : false,
    mode: active ? active.mode : 'webrtc',
    resolution: active ? active.resolution : '720p HD',
    label: active ? active.label : 'vMix Mobile HP',
    fps: active ? active.fps : 0,
    viewers: active ? active.viewers : 0,
    activeCamId: active ? active.id : 'vmix-hp',
    cameras: list,
    pin,
    publicTunnel: {
      status: effectiveStatus,
      baseUrl: publicSiteUrl,
      cameraUrl: publicCameraUrl,
      error: effectivePublicBase ? '' : publicTunnel.error
    },
    lanUrls: isHostedDomain && publicCameraUrl ? [publicCameraUrl] : getLanCameraUrls(),
    streamUrl: active ? active.streamUrl : 'webrtc://vmix-hp',
    snapshotUrl: active ? active.snapshotUrl : '/api/camera/snapshot.jpg?cam=vmix-hp'
  });
});

app.post('/api/admin/camera/tunnel/start', requireAdmin, async (req, res) => {
  try {
    const pin = getStudioCameraPin();
    const configuredPublicBase = String(process.env.PUBLIC_BASE_URL || '').trim().replace(/\/+$/, '');
    if (configuredPublicBase) {
      return res.json({
        status: 'online',
        baseUrl: configuredPublicBase,
        cameraUrl: `${configuredPublicBase}/vmix-mobile/?pin=${pin}`
      });
    }
    stopPublicHttpsTunnel();
    const url = await startPublicHttpsTunnel();
    if (!url) {
      return res.status(500).json({ error: publicTunnel.error || 'Gagal membuat link HTTPS publik.' });
    }
    logActivity(req.admin, 'TUNNEL_START', 'site_settings', `Link vMix Mobile Internet aktif: ${url}`);
    res.json({
      status: publicTunnel.status,
      baseUrl: url,
      cameraUrl: `${url}/vmix-mobile/?pin=${pin}`
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/admin/camera/tunnel/stop', requireAdmin, (_req, res) => {
  stopPublicHttpsTunnel();
  res.json({ ok: true, status: 'idle' });
});

// Latest single frame snapshot (RAM + cross-worker shared /tmp cache, always valid image/jpeg!)
app.get('/api/camera/snapshot.jpg', (req, res) => {
  const isLivePoll = Boolean(req.query.t);
  res.setHeader('Content-Type', 'image/jpeg');
  res.setHeader('Cache-Control', isLivePoll ? 'no-store, no-cache, must-revalidate' : 'public, max-age=3');
  const camId = slugify(req.query.cam || 'main') || 'main';
  const ch = getOrCreateCamChannel(camId);
  if (ch.latestFrame && (Date.now() - ch.lastFrameAt) < 120000) {
    res.setHeader('X-Live-Frame', '1');
    return res.send(ch.latestFrame);
  }
  const sharedBuf = readSharedCamFrame(camId, 120000);
  if (sharedBuf) {
    res.setHeader('X-Live-Frame', '1');
    return res.send(sharedBuf);
  }
  // If requested cam is offline, try active live broadcaster frame before studio poster
  const fallbackLive = readSharedCamFrame('main', 60000);
  if (fallbackLive) {
    res.setHeader('X-Live-Frame', '1');
    return res.send(fallbackLive);
  }
  res.setHeader('X-Live-Frame', '0');
  const posterPath = path.join(__dirname, 'public', 'images', 'studio-live.jpg');
  try {
    return res.send(fs.readFileSync(posterPath));
  } catch {
    return res.sendFile(posterPath);
  }
});

// Live MJPEG broadcast stream (works natively across Admin, Homepage, and /live TV)
app.get('/api/camera/mjpeg', (req, res) => {
  const ch = getOrCreateCamChannel(req.query.cam || 'main');
  res.writeHead(200, {
    'Content-Type': 'multipart/x-mixed-replace; boundary=tvcamera',
    'Cache-Control': 'no-cache, no-store, must-revalidate',
    'Connection': 'keep-alive',
    'Pragma': 'no-cache'
  });
  ch.clients.add(res);

  const initial = (ch.latestFrame && (Date.now() - ch.lastFrameAt) < 20000)
    ? ch.latestFrame
    : fs.readFileSync(path.join(__dirname, 'public', 'images', 'studio-live.jpg'));
  try {
    res.write(`--tvcamera\r\nContent-Type: image/jpeg\r\nContent-Length: ${initial.length}\r\n\r\n`);
    res.write(initial);
    res.write('\r\n');
  } catch {}

  req.on('close', () => {
    ch.clients.delete(res);
  });
});

// Phone Camera native video recording upload directly into Playout Channel 1
app.post('/api/camera/record-upload', (req, res) => {
  if (!isCameraAuthorized(req)) {
    return res.status(401).json({ error: 'PIN Kamera tidak valid.' });
  }
  uploadVideo.single('video')(req, res, (err) => {
    if (err) {
      return res.status(400).json({ error: err.message || 'Gagal mengunggah rekaman kamera HP.' });
    }
    if (!req.file) {
      return res.status(400).json({ error: 'File video kamera HP tidak ditemukan.' });
    }
    const url = `/uploads/videos/${req.file.filename}`;
    const title = String(req.body.title || req.file.originalname || 'Liputan Kamera HP').replace(/\.[^.]+$/, '').trim();
    const dur = Math.max(5, parseInt(req.body.duration_sec, 10) || 60);
    const playNow = req.body.play_now === '1' || req.body.play_now === 'true';

    const mediaRes = db.prepare(`
      INSERT INTO playout_media (filename, title, category, media_type, media_url, thumbnail_url, duration_sec)
      VALUES (?, ?, 'Kamera HP', 'mp4', ?, '/images/studio-live.jpg', ?)
    `).run(req.file.originalname || req.file.filename, title, url, dur);

    const maxOrder = db.prepare('SELECT COALESCE(MAX(sort_order), 0) AS m FROM playout_items').get().m;
    const itemRes = db.prepare(`
      INSERT INTO playout_items (media_id, filename, title, category, media_type, media_url, thumbnail_url, duration_sec, sort_order, status)
      VALUES (?, ?, ?, 'Kamera HP', 'mp4', ?, '/images/studio-live.jpg', ?, ?, 'queued')
    `).run(mediaRes.lastInsertRowid, req.file.originalname || req.file.filename, title, url, dur, maxOrder + 1);

    if (playNow) {
      db.prepare(`
        UPDATE playout_state
        SET status = 'PLAYING', is_enabled = 1, current_item_id = ?, started_at_ms = ?, paused_offset_sec = 0,
            updated_at = datetime('now', 'localtime')
        WHERE id = 1
      `).run(itemRes.lastInsertRowid, Date.now());
    }

    logActivity(null, 'CAMERA_UPLOAD', 'playout_items', `Rekaman Kamera HP masuk ke Channel 1: ${title}`);
    res.status(201).json({ ok: true, url, title, itemId: itemRes.lastInsertRowid });
  });
});

// Admin one-click: Add Phone Camera Live feed into Playout Channel 1 (and optionally go ON AIR)
app.post('/api/admin/playout/camera-input', requireAdmin, (req, res) => {
  try {
    const { title, stream_url, duration_sec, play_now } = req.body || {};
    const { active } = getActiveCameraSummary();
    const hasLiveActive = active && active.live;
    const finalTitle = (title || (hasLiveActive && active.label) || 'LIVE vMix Mobile — TV Maluku Online').trim();
    const finalUrl = (stream_url || (hasLiveActive && active.streamUrl) || 'webrtc://vmix-hp').trim();
    const thumbUrl = (hasLiveActive && active.snapshotUrl) || '/api/camera/snapshot.jpg?cam=vmix-hp';
    const dur = Math.max(15, parseInt(duration_sec, 10) || 3600);
    const filename = finalUrl.startsWith('webrtc://')
      ? `LIVE_HD_${(slugify(finalTitle) || 'HP').toUpperCase().slice(0, 28)}.live`
      : finalUrl.startsWith('/api/camera/mjpeg') ? 'LIVE_KAMERA_HP.cam' : 'IP_KAMERA_HP.cam';

    let mediaId = null;
    const existingMedia = db.prepare("SELECT id FROM playout_media WHERE media_type = 'camera' AND media_url = ?").get(finalUrl);
    if (existingMedia) {
      mediaId = existingMedia.id;
      db.prepare('UPDATE playout_media SET title = ?, duration_sec = ? WHERE id = ?').run(finalTitle, dur, mediaId);
    } else {
      const mediaRes = db.prepare(`
        INSERT INTO playout_media (filename, title, category, media_type, media_url, thumbnail_url, duration_sec)
        VALUES (?, ?, 'Kamera HP Live', 'camera', ?, ?, ?)
      `).run(filename, finalTitle, finalUrl, thumbUrl, dur);
      mediaId = Number(mediaRes.lastInsertRowid);
    }

    const maxOrder = db.prepare('SELECT COALESCE(MAX(sort_order), 0) AS m FROM playout_items').get().m;
    const itemRes = db.prepare(`
      INSERT INTO playout_items (media_id, filename, title, category, media_type, media_url, thumbnail_url, duration_sec, sort_order, status)
      VALUES (?, ?, ?, 'Kamera HP Live', 'camera', ?, ?, ?, ?, 'queued')
    `).run(mediaId, filename, finalTitle, finalUrl, thumbUrl, dur, maxOrder + 1);

    if (play_now) {
      const items = db.prepare('SELECT id FROM playout_items ORDER BY sort_order ASC, id ASC').all();
      const targetIdx = items.findIndex((x) => x.id === Number(itemRes.lastInsertRowid));
      db.prepare(`
        UPDATE playout_state
        SET status = 'PLAYING', is_enabled = 1, current_item_id = ?, started_at_ms = ?, paused_offset_sec = 0,
            updated_at = datetime('now', 'localtime')
        WHERE id = 1
      `).run(itemRes.lastInsertRowid, Date.now());
      const upd = db.prepare('UPDATE playout_items SET status = ? WHERE id = ?');
      items.forEach((it, idx) => upd.run(idx < targetIdx ? 'played' : idx === targetIdx ? 'playing' : 'queued', it.id));
    }

    logActivity(req.admin, 'CAMERA_PLAYOUT', 'playout_items', `Input Kamera HP ke Channel 1: ${finalTitle} (${play_now ? 'ON AIR' : 'Antrean'})`);
    const snap = computeAndAdvancePlayout();
    const mediaLibrary = db.prepare('SELECT * FROM playout_media ORDER BY id DESC').all();
    res.status(201).json({ ...snap, mediaLibrary, itemId: itemRes.lastInsertRowid });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- LIVE STREAMING ---
app.get('/api/admin/live', requireAdmin, (req, res) => {
  const row = db.prepare('SELECT * FROM live_streams ORDER BY id ASC LIMIT 1').get();
  res.json(row || {});
});

app.put('/api/admin/live', requireAdmin, (req, res) => {
  try {
    const {
      title,
      program_name,
      ticker_label,
      ticker_text,
      stream_url,
      stream_type,
      poster_url,
      is_live,
      viewer_count
    } = req.body || {};

    const existing = db.prepare('SELECT id FROM live_streams ORDER BY id ASC LIMIT 1').get();
    const validType = ['hls', 'youtube', 'mp4', 'demo'].includes(stream_type) ? stream_type : 'demo';

    if (existing) {
      db.prepare(`
        UPDATE live_streams
        SET title = ?, program_name = ?, ticker_label = ?, ticker_text = ?,
            stream_url = ?, stream_type = ?, poster_url = ?, is_live = ?, viewer_count = ?,
            updated_at = datetime('now', 'localtime')
        WHERE id = ?
      `).run(
        title || 'Warta Maluku Malam',
        program_name || title || 'Warta Maluku Malam',
        ticker_label || 'TV MALUKU ONLINE',
        ticker_text || '',
        stream_url || '',
        validType,
        poster_url || '/images/studio-live.jpg',
        is_live ? 1 : 0,
        parseInt(viewer_count, 10) || 0,
        existing.id
      );
    } else {
      db.prepare(`
        INSERT INTO live_streams (title, program_name, ticker_label, ticker_text, stream_url, stream_type, poster_url, is_live, viewer_count)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        title || 'Warta Maluku Malam',
        program_name || 'Warta Maluku Malam',
        ticker_label || 'TV MALUKU ONLINE',
        ticker_text || '',
        stream_url || '',
        validType,
        poster_url || '/images/studio-live.jpg',
        is_live ? 1 : 0,
        parseInt(viewer_count, 10) || 1200
      );
    }

    logActivity(req.admin, 'UPDATE', 'live_streams', `Memperbarui siaran langsung: ${title} (${is_live ? 'ON AIR' : 'OFF AIR'})`);
    res.json(db.prepare('SELECT * FROM live_streams ORDER BY id ASC LIMIT 1').get());
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- NEWS CRUD ---
app.get('/api/admin/news', requireAdmin, (req, res) => {
  const rows = db.prepare('SELECT * FROM news ORDER BY published_at DESC, id DESC').all();
  res.json(rows);
});

function normalizeDateTimeLocal(val) {
  if (!val || !String(val).trim()) return '';
  const s = String(val).trim().replace('T', ' ');
  return s.length === 16 ? `${s}:00` : s;
}

function inferRegionFromCategory(cat, explicitRegion) {
  if (explicitRegion && explicitRegion.trim()) return explicitRegion.trim();
  const map = {
    'Ambon': 'Ambon',
    'Kota Ambon': 'Ambon',
    'Maluku Tengah': 'Maluku Tengah',
    'Buru Selatan': 'Buru',
    'Namrole': 'Buru',
    'Seram Bagian Timur': 'SBT & SBB'
  };
  return map[cat] || 'Ambon';
}

function syncNewsRundownSchedule(article) {
  if (!article || !article.rundown_time || article.status !== 'Published') return;
  const timeSlot = String(article.rundown_time).trim().slice(0, 5);
  if (!timeSlot) return;
  const existing = db.prepare('SELECT id FROM schedules WHERE time_slot = ? AND title = ?').get(timeSlot, article.title);
  if (!existing) {
    db.prepare(`
      INSERT INTO schedules (time_slot, title, subtitle, region, thumbnail_url, is_live_now, sort_order)
      VALUES (?, ?, ?, ?, ?, 0, 5)
    `).run(timeSlot, article.title, article.category || article.region || 'TV Maluku Online', article.region || 'Ambon', article.image_url || '/images/news-banda.jpg');
  }
}

app.post('/api/admin/news', requireAdmin, (req, res) => {
  try {
    const {
      title,
      slug: rawSlug,
      category,
      region,
      excerpt,
      content,
      image_url,
      image_caption,
      video_url,
      media_mode,
      author,
      access_level,
      status,
      published_at,
      expires_at,
      rundown_time,
      is_featured
    } = req.body || {};

    if (!title || !title.trim()) {
      return res.status(400).json({ error: 'Judul berita (Title) wajib diisi.' });
    }
    const baseSlug = slugify(rawSlug || title) || `berita-${Date.now()}`;
    let slug = baseSlug;
    let counter = 1;
    while (db.prepare('SELECT id FROM news WHERE slug = ?').get(slug)) {
      slug = `${baseSlug}-${counter++}`;
    }

    const validAccess = ['Free', 'Basic', 'Premium', 'Vip'].includes(access_level) ? access_level : 'Free';
    const validStatus = ['Published', 'Draft'].includes(status) ? status : 'Published';
    const validMediaMode = media_mode === 'video' ? 'video' : 'photo';
    const cleanVideoUrl = String(video_url || '').trim();
    const catVal = (category || 'Terkini').trim();
    const regVal = inferRegionFromCategory(catVal, region);
    const plainExcerpt = excerpt && excerpt.trim()
      ? excerpt.trim()
      : String(content || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 180);
    const pubAt = normalizeDateTimeLocal(published_at) || new Date().toISOString().replace('T', ' ').slice(0, 19);
    const expAt = normalizeDateTimeLocal(expires_at);
    const rundownVal = String(rundown_time || '').trim();

    const result = db.prepare(`
      INSERT INTO news (
        title, slug, category, region, excerpt, content, image_url, image_caption, video_url, media_mode,
        author, access_level, status, is_featured, published_at, expires_at, rundown_time
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      title.trim(),
      slug,
      catVal,
      regVal,
      plainExcerpt,
      content || plainExcerpt || '',
      image_url || '/images/news-banda.jpg',
      String(image_caption || '').trim(),
      cleanVideoUrl,
      validMediaMode,
      (author || req.admin.full_name || 'Tim Redaksi TV Maluku Online').trim(),
      validAccess,
      validStatus,
      is_featured !== undefined ? (is_featured ? 1 : 0) : 1,
      pubAt,
      expAt,
      rundownVal
    );

    const created = db.prepare('SELECT * FROM news WHERE id = ?').get(result.lastInsertRowid);
    syncNewsRundownSchedule(created);
    logActivity(req.admin, 'CREATE', 'news', `Membuat berita (${created.status}/${created.access_level}): ${created.title}`);
    res.status(201).json(created);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/admin/news/:id', requireAdmin, (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    const existing = db.prepare('SELECT * FROM news WHERE id = ?').get(id);
    if (!existing) return res.status(404).json({ error: 'Berita tidak ditemukan.' });

    const {
      title,
      slug: rawSlug,
      category,
      region,
      excerpt,
      content,
      image_url,
      image_caption,
      video_url,
      media_mode,
      author,
      access_level,
      status,
      published_at,
      expires_at,
      rundown_time,
      is_featured
    } = req.body || {};

    let nextSlug = existing.slug;
    if (rawSlug && rawSlug.trim() && slugify(rawSlug) !== existing.slug) {
      const candidate = slugify(rawSlug);
      if (candidate && !db.prepare('SELECT id FROM news WHERE slug = ? AND id != ?').get(candidate, id)) {
        nextSlug = candidate;
      }
    }

    const validAccess = ['Free', 'Basic', 'Premium', 'Vip'].includes(access_level) ? access_level : (existing.access_level || 'Free');
    const validStatus = ['Published', 'Draft'].includes(status) ? status : (existing.status || 'Published');
    const validMediaMode = ['photo', 'video'].includes(media_mode) ? media_mode : (existing.media_mode || 'photo');
    const nextVideoUrl = video_url !== undefined ? String(video_url).trim() : (existing.video_url || '');
    const catVal = (category || existing.category).trim();
    const regVal = inferRegionFromCategory(catVal, region || existing.region);
    const nextContent = content !== undefined ? content : existing.content;
    const nextExcerpt = excerpt !== undefined && String(excerpt).trim()
      ? String(excerpt).trim()
      : String(nextContent || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 180);
    const pubAt = published_at !== undefined && published_at !== '' ? normalizeDateTimeLocal(published_at) : existing.published_at;
    const expAt = expires_at !== undefined ? normalizeDateTimeLocal(expires_at) : (existing.expires_at || '');
    const rundownVal = rundown_time !== undefined ? String(rundown_time).trim() : (existing.rundown_time || '');

    db.prepare(`
      UPDATE news
      SET title = ?, slug = ?, category = ?, region = ?, excerpt = ?, content = ?,
          image_url = ?, image_caption = ?, video_url = ?, media_mode = ?, author = ?, access_level = ?, status = ?,
          is_featured = ?, published_at = ?, expires_at = ?, rundown_time = ?
      WHERE id = ?
    `).run(
      (title || existing.title).trim(),
      nextSlug,
      catVal,
      regVal,
      nextExcerpt,
      nextContent,
      image_url || existing.image_url,
      image_caption !== undefined ? String(image_caption).trim() : (existing.image_caption || ''),
      nextVideoUrl,
      validMediaMode,
      (author || existing.author).trim(),
      validAccess,
      validStatus,
      is_featured !== undefined ? (is_featured ? 1 : 0) : existing.is_featured,
      pubAt,
      expAt,
      rundownVal,
      id
    );

    const updated = db.prepare('SELECT * FROM news WHERE id = ?').get(id);
    syncNewsRundownSchedule(updated);
    logActivity(req.admin, 'UPDATE', 'news', `Mengubah berita #${id} (${updated.status}): ${updated.title}`);
    res.json(updated);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/admin/news/:id', requireAdmin, (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    const existing = db.prepare('SELECT title FROM news WHERE id = ?').get(id);
    if (!existing) return res.status(404).json({ error: 'Berita tidak ditemukan.' });
    db.prepare('DELETE FROM news WHERE id = ?').run(id);
    logActivity(req.admin, 'DELETE', 'news', `Menghapus berita #${id}: ${existing.title}`);
    res.json({ ok: true, id });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- SCHEDULES CRUD ---
app.get('/api/admin/schedules', requireAdmin, (req, res) => {
  const rows = db.prepare('SELECT * FROM schedules ORDER BY sort_order ASC, time_slot ASC').all();
  res.json(rows);
});

app.post('/api/admin/schedules', requireAdmin, (req, res) => {
  try {
    const { time_slot, title, subtitle, region, thumbnail_url, is_live_now, sort_order } = req.body || {};
    if (!time_slot || !title) {
      return res.status(400).json({ error: 'Jam tayang dan nama program wajib diisi.' });
    }
    if (is_live_now) {
      db.prepare('UPDATE schedules SET is_live_now = 0').run();
    }
    const result = db.prepare(`
      INSERT INTO schedules (time_slot, title, subtitle, region, thumbnail_url, is_live_now, sort_order)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(
      time_slot.trim(),
      title.trim(),
      subtitle || '',
      region || 'Ambon',
      thumbnail_url || '/images/studio-live.jpg',
      is_live_now ? 1 : 0,
      parseInt(sort_order, 10) || 10
    );
    const created = db.prepare('SELECT * FROM schedules WHERE id = ?').get(result.lastInsertRowid);
    logActivity(req.admin, 'CREATE', 'schedules', `Menambah jadwal ${created.time_slot} - ${created.title}`);
    res.status(201).json(created);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/admin/schedules/:id', requireAdmin, (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    const existing = db.prepare('SELECT * FROM schedules WHERE id = ?').get(id);
    if (!existing) return res.status(404).json({ error: 'Jadwal tidak ditemukan.' });

    const { time_slot, title, subtitle, region, thumbnail_url, is_live_now, sort_order } = req.body || {};
    if (is_live_now) {
      db.prepare('UPDATE schedules SET is_live_now = 0 WHERE id != ?').run(id);
    }
    db.prepare(`
      UPDATE schedules
      SET time_slot = ?, title = ?, subtitle = ?, region = ?, thumbnail_url = ?, is_live_now = ?, sort_order = ?
      WHERE id = ?
    `).run(
      (time_slot || existing.time_slot).trim(),
      (title || existing.title).trim(),
      subtitle !== undefined ? subtitle : existing.subtitle,
      region || existing.region,
      thumbnail_url || existing.thumbnail_url,
      is_live_now !== undefined ? (is_live_now ? 1 : 0) : existing.is_live_now,
      sort_order !== undefined ? parseInt(sort_order, 10) : existing.sort_order,
      id
    );
    const updated = db.prepare('SELECT * FROM schedules WHERE id = ?').get(id);
    logActivity(req.admin, 'UPDATE', 'schedules', `Mengubah jadwal #${id}: ${updated.time_slot} ${updated.title}`);
    res.json(updated);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/admin/schedules/:id', requireAdmin, (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    const existing = db.prepare('SELECT title FROM schedules WHERE id = ?').get(id);
    if (!existing) return res.status(404).json({ error: 'Jadwal tidak ditemukan.' });
    db.prepare('DELETE FROM schedules WHERE id = ?').run(id);
    logActivity(req.admin, 'DELETE', 'schedules', `Menghapus jadwal #${id}: ${existing.title}`);
    res.json({ ok: true, id });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- VOD PROGRAMS CRUD ---
app.get('/api/admin/vod', requireAdmin, (req, res) => {
  const rows = db.prepare('SELECT * FROM vod_programs ORDER BY sort_order ASC, id DESC').all();
  res.json(rows);
});

app.post('/api/admin/vod', requireAdmin, (req, res) => {
  try {
    const { title, category, duration, video_url, thumbnail_url, description, sort_order } = req.body || {};
    if (!title || !title.trim()) {
      return res.status(400).json({ error: 'Nama program VOD wajib diisi.' });
    }
    const result = db.prepare(`
      INSERT INTO vod_programs (title, category, duration, video_url, thumbnail_url, description, sort_order)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(
      title.trim(),
      category || 'Program TV',
      duration || '20:00',
      video_url || '',
      thumbnail_url || '/images/vod-dendang.jpg',
      description || '',
      parseInt(sort_order, 10) || 10
    );
    const created = db.prepare('SELECT * FROM vod_programs WHERE id = ?').get(result.lastInsertRowid);
    logActivity(req.admin, 'CREATE', 'vod_programs', `Menambah VOD: ${created.title}`);
    res.status(201).json(created);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/admin/vod/:id', requireAdmin, (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    const existing = db.prepare('SELECT * FROM vod_programs WHERE id = ?').get(id);
    if (!existing) return res.status(404).json({ error: 'Program VOD tidak ditemukan.' });

    const { title, category, duration, video_url, thumbnail_url, description, sort_order } = req.body || {};
    db.prepare(`
      UPDATE vod_programs
      SET title = ?, category = ?, duration = ?, video_url = ?, thumbnail_url = ?, description = ?, sort_order = ?
      WHERE id = ?
    `).run(
      (title || existing.title).trim(),
      category || existing.category,
      duration || existing.duration,
      video_url !== undefined ? video_url : existing.video_url,
      thumbnail_url || existing.thumbnail_url,
      description !== undefined ? description : existing.description,
      sort_order !== undefined ? parseInt(sort_order, 10) : existing.sort_order,
      id
    );
    const updated = db.prepare('SELECT * FROM vod_programs WHERE id = ?').get(id);
    logActivity(req.admin, 'UPDATE', 'vod_programs', `Mengubah VOD #${id}: ${updated.title}`);
    res.json(updated);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/admin/vod/:id', requireAdmin, (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    const existing = db.prepare('SELECT title FROM vod_programs WHERE id = ?').get(id);
    if (!existing) return res.status(404).json({ error: 'Program VOD tidak ditemukan.' });
    db.prepare('DELETE FROM vod_programs WHERE id = ?').run(id);
    logActivity(req.admin, 'DELETE', 'vod_programs', `Menghapus VOD #${id}: ${existing.title}`);
    res.json({ ok: true, id });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- RADIO & PODCAST ---
app.get('/api/admin/radio', requireAdmin, (req, res) => {
  res.json(db.prepare('SELECT * FROM radio_podcasts ORDER BY id ASC LIMIT 1').get() || {});
});

app.put('/api/admin/radio', requireAdmin, (req, res) => {
  try {
    const { title, subtitle, host, audio_url, is_live, listeners } = req.body || {};
    const existing = db.prepare('SELECT id FROM radio_podcasts ORDER BY id ASC LIMIT 1').get();
    if (existing) {
      db.prepare(`
        UPDATE radio_podcasts
        SET title = ?, subtitle = ?, host = ?, audio_url = ?, is_live = ?, listeners = ?,
            updated_at = datetime('now', 'localtime')
        WHERE id = ?
      `).run(
        title || 'LIVE RADIO & PODCAST',
        subtitle || 'Suara Ambon FM 98.4',
        host || 'Penyiar TV Maluku',
        audio_url || '',
        is_live ? 1 : 0,
        parseInt(listeners, 10) || 0,
        existing.id
      );
    }
    logActivity(req.admin, 'UPDATE', 'radio_podcasts', `Memperbarui siaran radio: ${subtitle || title}`);
    res.json(db.prepare('SELECT * FROM radio_podcasts ORDER BY id ASC LIMIT 1').get());
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- REGIONS CRUD ---
app.get('/api/admin/regions', requireAdmin, (req, res) => {
  res.json(db.prepare('SELECT * FROM regions ORDER BY sort_order ASC, name ASC').all());
});

app.post('/api/admin/regions', requireAdmin, (req, res) => {
  try {
    const { name, description, sort_order } = req.body || {};
    if (!name || !name.trim()) return res.status(400).json({ error: 'Nama wilayah wajib diisi.' });
    const slug = slugify(name);
    const result = db.prepare('INSERT INTO regions (name, slug, description, sort_order) VALUES (?, ?, ?, ?)')
      .run(name.trim(), slug, description || '', parseInt(sort_order, 10) || 10);
    const created = db.prepare('SELECT * FROM regions WHERE id = ?').get(result.lastInsertRowid);
    logActivity(req.admin, 'CREATE', 'regions', `Menambah wilayah: ${created.name}`);
    res.status(201).json(created);
  } catch (err) {
    res.status(400).json({ error: 'Nama wilayah sudah terdaftar atau tidak valid.' });
  }
});

app.delete('/api/admin/regions/:id', requireAdmin, (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    const existing = db.prepare('SELECT name FROM regions WHERE id = ?').get(id);
    if (!existing) return res.status(404).json({ error: 'Wilayah tidak ditemukan.' });
    db.prepare('DELETE FROM regions WHERE id = ?').run(id);
    logActivity(req.admin, 'DELETE', 'regions', `Menghapus wilayah: ${existing.name}`);
    res.json({ ok: true, id });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- ADMIN USERS CRUD (Database Admin) ---
app.get('/api/admin/users', requireAdmin, (req, res) => {
  const rows = db.prepare(
    'SELECT id, username, email, full_name, role, is_active, last_login_at, created_at FROM admins ORDER BY id ASC'
  ).all();
  res.json(rows);
});

app.post('/api/admin/users', requireAdmin, requireSuperAdmin, (req, res) => {
  try {
    const { username, email, full_name, role, password } = req.body || {};
    if (!username || !email || !full_name || !password) {
      return res.status(400).json({ error: 'Username, email, nama lengkap, dan password wajib diisi.' });
    }
    if (password.length < 6) {
      return res.status(400).json({ error: 'Password minimal 6 karakter.' });
    }
    const validRole = ['superadmin', 'editor', 'operator'].includes(role) ? role : 'editor';
    const result = db.prepare(
      'INSERT INTO admins (username, email, full_name, role, password_hash) VALUES (?, ?, ?, ?, ?)'
    ).run(username.trim(), email.trim(), full_name.trim(), validRole, hashPassword(password));
    const created = db.prepare(
      'SELECT id, username, email, full_name, role, is_active, created_at FROM admins WHERE id = ?'
    ).get(result.lastInsertRowid);
    logActivity(req.admin, 'CREATE', 'admins', `Menambah akun admin: ${created.username} (${created.role})`);
    res.status(201).json(created);
  } catch (err) {
    res.status(400).json({ error: 'Username atau email sudah digunakan.' });
  }
});

app.put('/api/admin/users/:id', requireAdmin, requireSuperAdmin, (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    const existing = db.prepare('SELECT * FROM admins WHERE id = ?').get(id);
    if (!existing) return res.status(404).json({ error: 'Admin tidak ditemukan.' });

    const { full_name, email, role, is_active, password } = req.body || {};
    const validRole = ['superadmin', 'editor', 'operator'].includes(role) ? role : existing.role;
    const nextHash = password && password.length >= 6 ? hashPassword(password) : existing.password_hash;

    db.prepare(`
      UPDATE admins SET full_name = ?, email = ?, role = ?, is_active = ?, password_hash = ?
      WHERE id = ?
    `).run(
      full_name || existing.full_name,
      email || existing.email,
      validRole,
      is_active !== undefined ? (is_active ? 1 : 0) : existing.is_active,
      nextHash,
      id
    );
    logActivity(req.admin, 'UPDATE', 'admins', `Mengubah akun admin: ${existing.username}`);
    const updated = db.prepare(
      'SELECT id, username, email, full_name, role, is_active, last_login_at, created_at FROM admins WHERE id = ?'
    ).get(id);
    res.json(updated);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.delete('/api/admin/users/:id', requireAdmin, requireSuperAdmin, (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (id === req.admin.id) {
      return res.status(400).json({ error: 'Tidak dapat menghapus akun yang sedang login.' });
    }
    const existing = db.prepare('SELECT username FROM admins WHERE id = ?').get(id);
    if (!existing) return res.status(404).json({ error: 'Admin tidak ditemukan.' });
    db.prepare('DELETE FROM admins WHERE id = ?').run(id);
    logActivity(req.admin, 'DELETE', 'admins', `Menghapus akun admin: ${existing.username}`);
    res.json({ ok: true, id });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- SITE SETTINGS ---
app.get('/api/admin/settings', requireAdmin, (req, res) => {
  const rows = db.prepare('SELECT key, value FROM site_settings').all();
  res.json(Object.fromEntries(rows.map((r) => [r.key, r.value])));
});

app.put('/api/admin/settings', requireAdmin, (req, res) => {
  try {
    const upsert = db.prepare('INSERT INTO site_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
    for (const [k, v] of Object.entries(req.body || {})) {
      upsert.run(String(k), String(v ?? ''));
    }
    logActivity(req.admin, 'UPDATE', 'site_settings', 'Memperbarui pengaturan website');
    const rows = db.prepare('SELECT key, value FROM site_settings').all();
    res.json(Object.fromEntries(rows.map((r) => [r.key, r.value])));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- ENVIRONMENT (.env) VIEW & MANAGEMENT ---
app.get('/api/admin/env', requireAdmin, (req, res) => {
  try {
    const fileExists = fs.existsSync(ENV_FILE_PATH);
    const fileVars = fileExists ? parseEnvContent(fs.readFileSync(ENV_FILE_PATH, 'utf8')) : {};
    const settingsRows = db.prepare('SELECT key, value FROM site_settings').all();
    const siteSettings = Object.fromEntries(settingsRows.map((r) => [r.key, r.value]));

    const reqHost = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
    const reqProto = String(req.headers['x-forwarded-proto'] || req.protocol || 'https').split(',')[0].trim();
    const detectedBase = reqHost ? `${reqProto}://${reqHost}` : `http://localhost:${PORT}`;

    const envValues = {
      APP_NAME: process.env.APP_NAME || fileVars.APP_NAME || siteSettings.site_name || 'TV Maluku Online',
      APP_ENV: process.env.APP_ENV || fileVars.APP_ENV || process.env.NODE_ENV || 'production',
      APP_KEY: process.env.APP_KEY || fileVars.APP_KEY || 'base64:TVMalukuOnlineSecureKey2026GantiDiHosting=',
      APP_DEBUG: String(process.env.APP_DEBUG ?? fileVars.APP_DEBUG ?? 'false'),
      APP_TIMEZONE: process.env.APP_TIMEZONE || fileVars.APP_TIMEZONE || process.env.TZ || 'Asia/Jayapura',
      APP_URL: process.env.APP_URL || fileVars.APP_URL || process.env.PUBLIC_BASE_URL || detectedBase,
      PLAYOUT_API_TOKEN: process.env.PLAYOUT_API_TOKEN || fileVars.PLAYOUT_API_TOKEN || 'tvmaluku-ambon-playout-2026',
      NODE_ENV: process.env.NODE_ENV || fileVars.NODE_ENV || 'production',
      PORT: String(process.env.PORT || fileVars.PORT || 3000),
      TZ: process.env.TZ || fileVars.TZ || 'Asia/Jayapura',
      PUBLIC_BASE_URL: process.env.PUBLIC_BASE_URL || fileVars.PUBLIC_BASE_URL || detectedBase,
      SITE_DOMAIN: process.env.SITE_DOMAIN || fileVars.SITE_DOMAIN || reqHost || siteSettings.site_domain || 'tv.maluku.detikambon.com',
      SITE_NAME: process.env.SITE_NAME || fileVars.SITE_NAME || siteSettings.site_name || 'TV MALUKU ONLINE',
      SITE_TAGLINE: process.env.SITE_TAGLINE || fileVars.SITE_TAGLINE || siteSettings.site_tagline || 'Televisi Terpercaya Maluku',
      CONTACT_EMAIL: process.env.CONTACT_EMAIL || fileVars.CONTACT_EMAIL || siteSettings.contact_email || 'redaksi@tvmalukuonline.com',
      CONTACT_PHONE: process.env.CONTACT_PHONE || fileVars.CONTACT_PHONE || siteSettings.contact_phone || '(0911) 354-8890',
      STUDIO_ADDRESS: process.env.STUDIO_ADDRESS || fileVars.STUDIO_ADDRESS || siteSettings.studio_address || 'Jl. Pattimura No. 28, Kota Ambon, Provinsi Maluku 97124',
      CAMERA_PIN: process.env.CAMERA_PIN || fileVars.CAMERA_PIN || siteSettings.camera_pin || '123456',
      RTMP_PORT: String(process.env.RTMP_PORT || fileVars.RTMP_PORT || 1935),
      DISABLE_AUTO_TUNNEL: String(process.env.DISABLE_AUTO_TUNNEL ?? fileVars.DISABLE_AUTO_TUNNEL ?? (isHostedEnvironment ? '1' : '0')),
      DISABLE_AUTO_RTMP: String(process.env.DISABLE_AUTO_RTMP ?? fileVars.DISABLE_AUTO_RTMP ?? (isHostedEnvironment ? '1' : '0')),
      DB_CONNECTION: process.env.DB_CONNECTION || fileVars.DB_CONNECTION || 'sqlite',
      DB_HOST: process.env.DB_HOST || fileVars.DB_HOST || '127.0.0.1',
      DB_PORT: String(process.env.DB_PORT || fileVars.DB_PORT || 3306),
      DB_DATABASE: process.env.DB_DATABASE || fileVars.DB_DATABASE || '',
      DB_USERNAME: process.env.DB_USERNAME || fileVars.DB_USERNAME || '',
      DB_PASSWORD: process.env.DB_PASSWORD || fileVars.DB_PASSWORD || ''
    };

    res.json({
      fileExists,
      envPath: '.env',
      values: envValues,
      mysqlStatus: getMysqlStatus(),
      runtime: {
        nodeVersion: process.version,
        platform: process.platform,
        isHosted: isHostedEnvironment,
        uptimeSec: Math.round(process.uptime())
      }
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/admin/env', requireAdmin, async (req, res) => {
  try {
    const body = req.body || {};
    const saved = writeEnvFile(body);

    // Sync website-facing env values directly into site_settings so changes appear on website immediately
    const upsert = db.prepare('INSERT INTO site_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
    const syncMap = {
      SITE_NAME: 'site_name',
      SITE_TAGLINE: 'site_tagline',
      SITE_DOMAIN: 'site_domain',
      CONTACT_EMAIL: 'contact_email',
      CONTACT_PHONE: 'contact_phone',
      STUDIO_ADDRESS: 'studio_address',
      CAMERA_PIN: 'camera_pin',
      PUBLIC_BASE_URL: 'public_tunnel_url'
    };
    for (const [envKey, dbKey] of Object.entries(syncMap)) {
      if (saved[envKey] !== undefined && saved[envKey] !== '') {
        upsert.run(dbKey, saved[envKey]);
      }
    }

    let mysqlSyncResult = null;
    if (String(saved.DB_CONNECTION || '').toLowerCase() === 'mysql' && saved.DB_DATABASE && saved.DB_USERNAME) {
      try {
        mysqlSyncResult = await syncSqliteToMysql(db);
      } catch (mErr) {
        mysqlSyncResult = { ok: false, error: mErr.message };
      }
    }

    logActivity(req.admin, 'UPDATE', 'env_config', `Memperbarui konfigurasi Environment (.env) [${saved.DB_CONNECTION || 'sqlite'}]`);
    res.json({ ok: true, values: saved, mysqlSyncResult, mysqlStatus: getMysqlStatus() });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/admin/env/test-mysql', requireAdmin, async (req, res) => {
  try {
    const body = req.body || {};
    const overrideCfg = body.DB_DATABASE
      ? {
          enabled: true,
          host: String(body.DB_HOST || '127.0.0.1').trim(),
          port: Number(body.DB_PORT || 3306) || 3306,
          database: String(body.DB_DATABASE || '').trim(),
          user: String(body.DB_USERNAME || '').trim(),
          password: String(body.DB_PASSWORD ?? '')
        }
      : null;

    const testRes = await testMysqlConnection(overrideCfg);
    const syncRes = await syncSqliteToMysql(db, overrideCfg ? { ...overrideCfg, enabled: true } : null);
    logActivity(req.admin, 'MYSQL_SYNC', 'database', `Sinkronisasi MySQL cPanel (${testRes.database}): ${syncRes.tables} tabel, ${syncRes.rows} baris`);
    res.json({
      ok: true,
      version: testRes.version,
      database: testRes.database,
      tables: syncRes.tables,
      rows: syncRes.rows,
      mysqlStatus: getMysqlStatus()
    });
  } catch (err) {
    res.status(400).json({ error: err.message || 'Gagal terhubung ke MySQL cPanel.' });
  }
});

app.get('/api/admin/database/export/mysql-schema', requireAdmin, (_req, res) => {
  res.download(MYSQL_SCHEMA_PATH, 'tv_maluku_cpanel_mysql.sql');
});

// --- DATABASE INSPECTOR & EXPORT ---
const ALLOWED_TABLES = [
  'admins',
  'live_streams',
  'playout_state',
  'playout_items',
  'playout_media',
  'broadcast_inputs',
  'broadcast_outputs',
  'site_analytics',
  'security_alerts',
  'blocked_ips',
  'schedules',
  'news',
  'vod_programs',
  'radio_podcasts',
  'regions',
  'site_settings',
  'activity_logs'
];

app.get('/api/admin/database/info', requireAdmin, (req, res) => {
  try {
    const fileStats = fs.existsSync(DB_PATH) ? fs.statSync(DB_PATH) : { size: 0 };
    const tables = ALLOWED_TABLES.map((name) => {
      const count = db.prepare(`SELECT COUNT(*) AS c FROM ${name}`).get().c;
      const columns = db.prepare(`PRAGMA table_info(${name})`).all().map((c) => ({
        name: c.name,
        type: c.type,
        pk: !!c.pk,
        notnull: !!c.notnull
      }));
      return { name, count, columns };
    });
    const schemaSql = fs.readFileSync(SCHEMA_PATH, 'utf8');
    res.json({
      engine: 'SQLite 3 (Native Node.js DatabaseSync)',
      dbPath: DB_PATH,
      sizeBytes: fileStats.size,
      tables,
      schemaSql
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/admin/database/table/:name', requireAdmin, (req, res) => {
  const tableName = req.params.name;
  if (!ALLOWED_TABLES.includes(tableName)) {
    return res.status(400).json({ error: 'Nama tabel tidak valid.' });
  }
  try {
    let rows = db.prepare(`SELECT * FROM ${tableName} ORDER BY rowid DESC LIMIT 100`).all();
    if (tableName === 'admins') {
      rows = rows.map(({ password_hash, ...safe }) => ({ ...safe, password_hash: '•••••••• (scrypt)' }));
    }
    res.json({ table: tableName, rows });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/admin/database/export/sql', requireAdmin, (req, res) => {
  res.setHeader('Content-Disposition', 'attachment; filename="tv_maluku_schema.sql"');
  res.sendFile(SCHEMA_PATH);
});

app.get('/api/admin/database/export/db', requireAdmin, requireSuperAdmin, (req, res) => {
  res.setHeader('Content-Disposition', 'attachment; filename="tv_maluku_backup.db"');
  res.sendFile(DB_PATH);
});

// ============================================================
// vMix / OBS RTMP INGEST & YOUTUBE / FACEBOOK LIVE OUTPUT ENGINE
// ============================================================
function detectFfmpegBin() {
  try {
    execSync('ffmpeg -version', { stdio: 'ignore' });
    return 'ffmpeg';
  } catch {
    return null;
  }
}

const FFMPEG_BIN = detectFfmpegBin();

function getLanIpv4List() {
  const ips = [];
  const nets = os.networkInterfaces();
  for (const name of Object.keys(nets)) {
    for (const net of nets[name] || []) {
      if (net.family === 'IPv4' && !net.internal) ips.push(net.address);
    }
  }
  return ips.length ? ips : ['127.0.0.1'];
}

// 1. Real Built-in RTMP Server (NodeMediaServer on Port 1935: vMix / OBS -> Live HLS -> Playout DB)
const RTMP_PORT = parseInt(process.env.RTMP_PORT, 10) || 1935;
const rtmpIngest = {
  nms: null,
  proc: null,
  status: 'STOPPED', // 'STOPPED' | 'LISTENING' | 'LIVE' | 'ERROR'
  streamKey: 'vmix',
  activeStreamPath: '',
  port: RTMP_PORT,
  hlsUrl: '/live-hls/vmix/index.m3u8',
  fps: '',
  bitrate: '',
  lastLog: '',
  startedAt: 0,
  dbMediaId: null
};

function ensureVmixInPlayoutDb(streamKey, title = 'Live Input vMix / OBS Studio') {
  const safeKey = slugify(streamKey) || 'vmix';
  const hlsUrl = `/live-hls/${safeKey}/index.m3u8`;
  const fname = `LIVE_VMIX_OBS_${safeKey.toUpperCase().slice(0, 24)}.m3u8`;

  const existing = db.prepare("SELECT id FROM playout_media WHERE media_type = 'hls' AND media_url = ?").get(hlsUrl);
  if (existing) {
    rtmpIngest.dbMediaId = existing.id;
    db.prepare('UPDATE playout_media SET title = ?, filename = ? WHERE id = ?').run(title, fname, existing.id);
    db.prepare("UPDATE broadcast_inputs SET playout_media_id = ?, stream_key = ?, source_url = ?, updated_at = datetime('now', 'localtime') WHERE input_mode = 'rtmp_ingest'")
      .run(existing.id, safeKey, hlsUrl);
    return existing.id;
  }

  const ins = db.prepare(`
    INSERT INTO playout_media (filename, title, category, media_type, media_url, thumbnail_url, duration_sec)
    VALUES (?, ?, 'vMix / OBS Live', 'hls', ?, '/images/studio-live.jpg', 3600)
  `).run(fname, title, hlsUrl);
  rtmpIngest.dbMediaId = Number(ins.lastInsertRowid);
  db.prepare("UPDATE broadcast_inputs SET playout_media_id = ?, stream_key = ?, source_url = ?, updated_at = datetime('now', 'localtime') WHERE input_mode = 'rtmp_ingest'")
    .run(rtmpIngest.dbMediaId, safeKey, hlsUrl);
  logActivity(null, 'VMIX_OBS_IN', 'playout_media', `Input vMix/OBS terhubung ke Database Playout: ${hlsUrl}`);
  return rtmpIngest.dbMediaId;
}

function stopIngestHlsTranscoder() {
  if (rtmpIngest.proc) {
    try { rtmpIngest.proc.kill('SIGTERM'); } catch {}
    rtmpIngest.proc = null;
  }
}

function startIngestHlsFromRtmp(streamPath) {
  stopIngestHlsTranscoder();
  const rawKey = String(streamPath || '').split('/').filter(Boolean).pop() || 'vmix';
  const safeKey = slugify(rawKey) || 'vmix';
  const outDir = path.join(LIVE_HLS_DIR, safeKey);
  fs.mkdirSync(outDir, { recursive: true });
  for (const f of fs.readdirSync(outDir)) {
    try { fs.unlinkSync(path.join(outDir, f)); } catch {}
  }

  rtmpIngest.streamKey = rawKey;
  rtmpIngest.activeStreamPath = streamPath;
  rtmpIngest.hlsUrl = `/live-hls/${safeKey}/index.m3u8`;
  rtmpIngest.status = 'LIVE';
  rtmpIngest.lastLog = `vMix / OBS terhubung di ${streamPath} — mengonversi ke Live HLS...`;

  ensureVmixInPlayoutDb(safeKey, `Live Studio vMix / OBS (${rawKey})`);

  if (!FFMPEG_BIN) {
    rtmpIngest.lastLog = 'vMix/OBS tersambung ke RTMP, namun FFmpeg tidak ditemukan untuk konversi HLS.';
    return;
  }

  const outPlaylist = path.join(outDir, 'index.m3u8');
  const args = [
    '-y',
    '-i', `rtmp://127.0.0.1:${rtmpIngest.port}${streamPath}`,
    '-c:v', 'copy',
    '-c:a', 'aac',
    '-b:a', '128k',
    '-ar', '44100',
    '-ac', '2',
    '-f', 'hls',
    '-hls_time', '2',
    '-hls_list_size', '5',
    '-hls_flags', 'delete_segments+independent_segments',
    '-hls_segment_filename', path.join(outDir, 'seg_%05d.ts'),
    outPlaylist
  ];

  const proc = spawn(FFMPEG_BIN, args, { stdio: ['ignore', 'pipe', 'pipe'] });
  rtmpIngest.proc = proc;

  proc.stderr.on('data', (chunk) => {
    const line = chunk.toString('utf8').trim();
    if (!line) return;
    const lastLine = line.split(/\r?\n/).pop() || line;
    rtmpIngest.lastLog = lastLine.slice(0, 180);
    if (line.includes('frame=')) {
      rtmpIngest.status = 'LIVE';
      const fpsM = line.match(/fps=\s*([\d.]+)/);
      const brM = line.match(/bitrate=\s*([^\s]+)/);
      if (fpsM) rtmpIngest.fps = fpsM[1];
      if (brM) rtmpIngest.bitrate = brM[1];
    }
  });

  proc.on('close', () => {
    if (rtmpIngest.proc === proc) rtmpIngest.proc = null;
    if (rtmpIngest.nms && rtmpIngest.status === 'LIVE' && !rtmpIngest.activeStreamPath) {
      rtmpIngest.status = 'LISTENING';
    }
  });
}

function startRtmpIngest(streamKey = 'vmix', title = 'Live Input vMix / OBS Studio') {
  if (rtmpIngest.nms) {
    rtmpIngest.streamKey = streamKey || rtmpIngest.streamKey;
    if (rtmpIngest.status === 'STOPPED') rtmpIngest.status = 'LISTENING';
    rtmpIngest.lastLog = `RTMP Server aktif di port ${rtmpIngest.port} — siap menerima vMix / OBS (Stream Key bebas atau "${rtmpIngest.streamKey}")`;
    return true;
  }

  try {
    const nms = new NodeMediaServer({
      logType: 1,
      rtmp: {
        port: rtmpIngest.port,
        chunk_size: 60000,
        gop_cache: true,
        ping: 30,
        ping_timeout: 60
      },
      http: {
        port: rtmpIngest.port + 6065, // e.g. 8000 (internal NMS HTTP-FLV port)
        allow_origin: '*'
      }
    });

    nms.on('postPublish', (_id, StreamPath) => {
      console.log(`[RTMP vMix/OBS] Connected & Publishing: ${StreamPath}`);
      startIngestHlsFromRtmp(StreamPath);
    });

    nms.on('donePublish', (_id, StreamPath) => {
      console.log(`[RTMP vMix/OBS] Disconnected: ${StreamPath}`);
      if (rtmpIngest.activeStreamPath === StreamPath) {
        rtmpIngest.activeStreamPath = '';
        stopIngestHlsTranscoder();
        rtmpIngest.status = 'LISTENING';
        rtmpIngest.fps = '';
        rtmpIngest.bitrate = '';
        rtmpIngest.lastLog = `vMix / OBS selesai. RTMP Server tetap siaga di port ${rtmpIngest.port}.`;
      }
    });

    nms.run();
    rtmpIngest.nms = nms;
    rtmpIngest.streamKey = streamKey || 'vmix';
    rtmpIngest.status = 'LISTENING';
    rtmpIngest.startedAt = Date.now();
    rtmpIngest.lastLog = `RTMP Server aktif di port ${rtmpIngest.port} — siap menerima koneksi vMix & OBS (Stream Key apa saja diterima!).`;
    ensureVmixInPlayoutDb(rtmpIngest.streamKey, title);
    console.log(`RTMP Server (vMix / OBS) aktif di rtmp://127.0.0.1:${rtmpIngest.port}/live`);
    return true;
  } catch (err) {
    rtmpIngest.status = 'ERROR';
    rtmpIngest.lastLog = `Gagal membuka RTMP port ${rtmpIngest.port}: ${err.message}`;
    return false;
  }
}

function stopRtmpIngest() {
  stopIngestHlsTranscoder();
  rtmpIngest.activeStreamPath = '';
  if (rtmpIngest.nms) {
    try { rtmpIngest.nms.stop(); } catch {}
    rtmpIngest.nms = null;
  }
  rtmpIngest.status = 'STOPPED';
  rtmpIngest.fps = '';
  rtmpIngest.bitrate = '';
}

// 2. Playout OUT -> YouTube Live / Facebook Live / Custom RTMP Multistream Engine
const outputRuntime = new Map(); // outputId -> { proc, status, fps, bitrate, time, currentSource, lastLog, startedAt, wantRunning }

function resolvePlayoutSourceForFfmpeg() {
  const snap = computeAndAdvancePlayout();
  const cur = snap.currentItem;

  // Prefer current Playout item if it's a local MP4 or HLS stream
  if (cur && cur.media_url) {
    const u = cur.media_url.trim();
    if (u.startsWith('/uploads/videos/')) {
      const fp = path.join(__dirname, 'public', u.replace(/^\//, ''));
      if (fs.existsSync(fp)) {
        return { kind: 'file', input: fp, label: cur.title, seekSec: Math.floor(snap.elapsedSec || 0), itemId: cur.id };
      }
    }
    if (u.startsWith('/live-hls/')) {
      const fp = path.join(__dirname, 'public', u.replace(/^\//, ''));
      if (fs.existsSync(fp)) {
        return { kind: 'hls', input: fp, label: cur.title, seekSec: 0, itemId: cur.id };
      }
    }
    if (u.startsWith('http://') || u.startsWith('https://')) {
      return { kind: 'url', input: u, label: cur.title, seekSec: 0, itemId: cur.id };
    }
  }

  // Fallback: first available local MP4 in playout_items, or studio poster broadcast card
  for (const it of snap.items || []) {
    if (it.media_url && it.media_url.startsWith('/uploads/videos/')) {
      const fp = path.join(__dirname, 'public', it.media_url.replace(/^\//, ''));
      if (fs.existsSync(fp)) {
        return { kind: 'file', input: fp, label: it.title, seekSec: 0, itemId: it.id };
      }
    }
  }

  const poster = path.join(__dirname, 'public', 'images', 'studio-live.jpg');
  return { kind: 'image', input: poster, label: (cur && cur.title) || 'TV Maluku Online Studio', seekSec: 0, itemId: cur ? cur.id : 0 };
}

function buildTargetRtmpFullUrl(row) {
  const base = String(row.rtmp_url || '').trim().replace(/\/+$/, '');
  const key = String(row.stream_key || '').trim().replace(/^\/+/, '');
  if (!base || !key) return '';
  return `${base}/${key}`;
}

function startBroadcastOutput(outputId) {
  const row = db.prepare('SELECT * FROM broadcast_outputs WHERE id = ?').get(outputId);
  if (!row) return { error: 'Tujuan output tidak ditemukan.' };
  if (!FFMPEG_BIN) return { error: 'FFmpeg tidak ditemukan di komputer ini.' };

  const targetUrl = buildTargetRtmpFullUrl(row);
  if (!targetUrl || !/^rtmps?:\/\//i.test(targetUrl)) {
    return { error: `Stream Key untuk ${row.name} belum diisi atau URL RTMP tidak valid.` };
  }

  stopBroadcastOutput(outputId);

  const src = resolvePlayoutSourceForFfmpeg();
  const [w, h] = String(row.resolution || '1280x720').split('x').map((n) => parseInt(n, 10) || 720);
  const vBitrate = row.video_bitrate || '2500k';
  const bufSize = `${Math.round((parseInt(vBitrate, 10) || 2500) * 2)}k`;

  const args = ['-y'];
  if (src.kind === 'file') {
    args.push('-re', '-stream_loop', '-1');
    if (src.seekSec > 1) args.push('-ss', String(src.seekSec));
    args.push('-i', src.input);
  } else if (src.kind === 'hls' || src.kind === 'url') {
    args.push('-re', '-i', src.input);
  } else {
    // Clean studio card + silent 44.1kHz stereo audio (required by YouTube & Facebook Live!)
    args.push('-re', '-loop', '1', '-i', src.input, '-f', 'lavfi', '-i', 'anullsrc=channel_layout=stereo:sample_rate=44100');
  }

  args.push(
    '-vf', `scale=${w}:${h}:force_original_aspect_ratio=decrease,pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2,format=yuv420p`,
    '-c:v', 'libx264',
    '-preset', 'veryfast',
    '-tune', 'zerolatency',
    '-b:v', vBitrate,
    '-maxrate', vBitrate,
    '-bufsize', bufSize,
    '-r', '30',
    '-g', '60',
    '-c:a', 'aac',
    '-b:a', '128k',
    '-ar', '44100',
    '-ac', '2',
    '-f', 'flv',
    targetUrl
  );

  const rt = {
    proc: null,
    status: 'STARTING',
    fps: '',
    bitrate: '',
    time: '00:00:00',
    currentSource: src.label,
    sourceItemId: src.itemId,
    lastLog: `Menyambungkan ke ${row.name}...`,
    startedAt: Date.now(),
    wantRunning: true
  };
  outputRuntime.set(outputId, rt);

  const proc = spawn(FFMPEG_BIN, args, { stdio: ['ignore', 'pipe', 'pipe'] });
  rt.proc = proc;

  proc.stderr.on('data', (chunk) => {
    const txt = chunk.toString('utf8').trim();
    if (!txt) return;
    const lastLine = txt.split(/\r?\n/).pop() || txt;
    // Mask stream key in logs for safety
    rt.lastLog = lastLine.replace(row.stream_key, '****').slice(0, 180);
    if (txt.includes('frame=')) {
      rt.status = 'LIVE';
      const fpsM = txt.match(/fps=\s*([\d.]+)/);
      const brM = txt.match(/bitrate=\s*([^\s]+)/);
      const tmM = txt.match(/time=\s*([\d:.]+)/);
      if (fpsM) rt.fps = fpsM[1];
      if (brM) rt.bitrate = brM[1];
      if (tmM) rt.time = tmM[1];
    }
  });

  proc.on('close', (code) => {
    if (rt.proc === proc) rt.proc = null;
    if (rt.wantRunning) {
      rt.status = code === 0 ? 'STOPPED' : 'ERROR';
      if (code !== 0 && !rt.lastLog) rt.lastLog = `Koneksi RTMP terputus (kode ${code}). Periksa Stream Key & jaringan.`;
    } else {
      rt.status = 'STOPPED';
    }
  });

  proc.on('error', (err) => {
    rt.status = 'ERROR';
    rt.lastLog = err.message;
  });

  return { ok: true, status: rt.status };
}

function stopBroadcastOutput(outputId) {
  const rt = outputRuntime.get(outputId);
  if (rt) {
    rt.wantRunning = false;
    if (rt.proc) {
      try { rt.proc.kill('SIGTERM'); } catch {}
      rt.proc = null;
    }
    rt.status = 'STOPPED';
    rt.fps = '';
    rt.bitrate = '';
  }
}

function stopAllBroadcastProcesses() {
  stopRtmpIngest();
  for (const id of outputRuntime.keys()) stopBroadcastOutput(id);
}

// --- Admin Broadcast I/O Endpoints (vMix / OBS & YouTube / Facebook Live) ---
app.get('/api/admin/broadcast/io', requireAdmin, (req, res) => {
  const inputs = db.prepare('SELECT * FROM broadcast_inputs ORDER BY id ASC').all();
  const outputs = db.prepare('SELECT * FROM broadcast_outputs ORDER BY id ASC').all().map((o) => {
    const rt = outputRuntime.get(o.id);
    return {
      ...o,
      runtime: rt
        ? { status: rt.status, fps: rt.fps, bitrate: rt.bitrate, time: rt.time, currentSource: rt.currentSource, lastLog: rt.lastLog }
        : { status: 'STOPPED', fps: '', bitrate: '', time: '', currentSource: '', lastLog: '' }
    };
  });
  const lanIps = getLanIpv4List();
  const pin = getStudioCameraPin();
  const configuredPublicBase = String(process.env.PUBLIC_BASE_URL || '').trim().replace(/\/+$/, '');
  const reqHost = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
  const reqProto = String(req.headers['x-forwarded-proto'] || req.protocol || 'https').split(',')[0].trim();
  const isHostedReq = isHostedEnvironment || (reqHost && !/^(localhost|127\.0\.0\.1|0\.0\.0\.0|192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/i.test(reqHost));
  const publicBase = configuredPublicBase || publicTunnel.url || (isHostedReq && reqHost ? `${reqProto}://${reqHost}` : `http://localhost:${PORT}`);

  const { list: camList } = getActiveCameraSummary();
  const vmixHpCam = camList.find((c) => c.id === 'vmix-hp' && c.live) || camList.find((c) => c.live && c.id !== 'vmix-vcam');
  const vmixMobileUrl = `${publicBase}/vmix-mobile/?pin=${pin}`;
  const vmixReceiverUrl = `${publicBase}/vmix-mobile/receiver.html?cam=${encodeURIComponent(vmixHpCam ? vmixHpCam.id : 'vmix-hp')}`;

  res.json({
    ffmpegAvailable: !!FFMPEG_BIN,
    isHosted: isHostedReq,
    lanIps,
    rtmpServerUrl: isHostedReq ? vmixMobileUrl : `rtmp://${lanIps[0]}:${rtmpIngest.port}/live`,
    cleanOutUrl: `${publicBase}/playout-out/`,
    cleanOutLanUrl: isHostedReq ? vmixReceiverUrl : `http://${lanIps[0]}:${PORT}/playout-out`,
    vmixMobile: {
      live: Boolean(vmixHpCam && vmixHpCam.live),
      camId: vmixHpCam ? vmixHpCam.id : 'vmix-hp',
      label: vmixHpCam ? vmixHpCam.label : 'vMix Mobile HP',
      resolution: vmixHpCam ? vmixHpCam.resolution : '720p HD',
      fps: vmixHpCam ? vmixHpCam.fps : 0,
      streamUrl: vmixHpCam ? vmixHpCam.streamUrl : 'webrtc://vmix-hp',
      snapshotUrl: vmixHpCam ? vmixHpCam.snapshotUrl : '/api/camera/snapshot.jpg?cam=vmix-hp',
      appUrl: vmixMobileUrl,
      receiverUrl: vmixReceiverUrl
    },
    rtmpIngest: {
      status: rtmpIngest.status,
      streamKey: rtmpIngest.streamKey,
      port: rtmpIngest.port,
      hlsUrl: rtmpIngest.hlsUrl,
      fps: rtmpIngest.fps,
      bitrate: rtmpIngest.bitrate,
      lastLog: rtmpIngest.lastLog,
      dbMediaId: rtmpIngest.dbMediaId
    },
    inputs,
    outputs
  });
});

app.post('/api/admin/broadcast/rtmp-ingest/start', requireAdmin, (req, res) => {
  const { stream_key, title } = req.body || {};
  const ok = startRtmpIngest(stream_key || 'vmix', title || 'Live Input vMix / OBS Studio');
  if (!ok) return res.status(500).json({ error: rtmpIngest.lastLog || 'Gagal menjalankan penerima RTMP.' });
  logActivity(req.admin, 'RTMP_IN_START', 'broadcast_inputs', `Penerima RTMP vMix/OBS aktif (key: ${rtmpIngest.streamKey})`);
  res.json({ ok: true, status: rtmpIngest.status, hlsUrl: rtmpIngest.hlsUrl, dbMediaId: rtmpIngest.dbMediaId });
});

app.post('/api/admin/broadcast/rtmp-ingest/stop', requireAdmin, (req, res) => {
  stopRtmpIngest();
  logActivity(req.admin, 'RTMP_IN_STOP', 'broadcast_inputs', 'Penerima RTMP vMix/OBS dihentikan');
  res.json({ ok: true, status: 'STOPPED' });
});

app.post('/api/admin/broadcast/input-to-playout', requireAdmin, (req, res) => {
  try {
    const { title, media_type, media_url, play_now } = req.body || {};
    const { list: camList } = getActiveCameraSummary();
    const vmixHpCam = camList.find((c) => c.id === 'vmix-hp' && c.live) || camList.find((c) => c.live && c.id !== 'vmix-vcam');
    const localVcamLive = camList.some((c) => c.id === 'vmix-vcam' && c.live);

    let useType = ['hls', 'camera', 'mp4', 'youtube'].includes(media_type) ? media_type : 'hls';
    let useUrl = (media_url || rtmpIngest.hlsUrl || '/live-hls/vmix/index.m3u8').trim();
    let useTitle = (title || 'Live Studio vMix / OBS').trim();
    let useThumb = '/images/studio-live.jpg';

    // Auto-route to active vMix Mobile feed when RTMP/local vCam isn't active (especially on cPanel hosting!)
    if (vmixHpCam && ((useType === 'hls' && rtmpIngest.status !== 'LIVE') || (useUrl === 'webrtc://vmix-vcam' && !localVcamLive))) {
      useType = 'camera';
      useUrl = vmixHpCam.streamUrl;
      useTitle = (title && title !== 'Live Studio vMix / OBS' && title !== 'Live Studio vMix / OBS VirtualCam')
        ? title.trim()
        : (vmixHpCam.label || 'LIVE vMix Mobile — TV Maluku Online');
      useThumb = vmixHpCam.snapshotUrl || '/api/camera/snapshot.jpg?cam=vmix-hp';
    } else if (useUrl.startsWith('webrtc://')) {
      const cid = useUrl.replace('webrtc://', '').trim() || 'vmix-hp';
      useThumb = `/api/camera/snapshot.jpg?cam=${encodeURIComponent(cid)}`;
    }

    const fname = `LIVE_VMIX_OBS_${(slugify(useTitle) || 'IN').toUpperCase().slice(0, 24)}.${useType === 'camera' ? 'live' : 'm3u8'}`;

    let mediaId = null;
    const ex = db.prepare('SELECT id FROM playout_media WHERE media_url = ?').get(useUrl);
    if (ex) {
      mediaId = ex.id;
      db.prepare('UPDATE playout_media SET title = ?, filename = ?, media_type = ?, thumbnail_url = ? WHERE id = ?')
        .run(useTitle, fname, useType, useThumb, mediaId);
    } else {
      const mRes = db.prepare(`
        INSERT INTO playout_media (filename, title, category, media_type, media_url, thumbnail_url, duration_sec)
        VALUES (?, ?, 'vMix / OBS Live', ?, ?, ?, 3600)
      `).run(fname, useTitle, useType, useUrl, useThumb);
      mediaId = Number(mRes.lastInsertRowid);
    }

    let itemId = null;
    if (play_now) {
      itemId = cutInLiveTerkiniItem({
        title: useTitle,
        media_type: useType,
        media_url: useUrl,
        thumbnail_url: useThumb,
        duration_sec: 3600,
        filename: fname,
        media_id: mediaId
      });
    } else {
      const maxOrder = db.prepare('SELECT COALESCE(MAX(sort_order), 0) AS m FROM playout_items').get().m;
      const ins = db.prepare(`
        INSERT INTO playout_items (media_id, filename, title, category, media_type, media_url, thumbnail_url, duration_sec, sort_order, status)
        VALUES (?, ?, ?, 'vMix / OBS Live', ?, ?, ?, 3600, ?, 'queued')
      `).run(mediaId, fname, useTitle, useType, useUrl, useThumb, maxOrder + 1);
      itemId = Number(ins.lastInsertRowid);
    }

    logActivity(req.admin, 'VMIX_TO_PLAYOUT', 'playout_items', `Input vMix/OBS masuk ke Channel 1: ${useTitle} (${play_now ? 'ON AIR' : 'Antrean'})`);
    res.status(201).json({ ok: true, mediaId, itemId });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/admin/broadcast/outputs/:id', requireAdmin, (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    const existing = db.prepare('SELECT * FROM broadcast_outputs WHERE id = ?').get(id);
    if (!existing) return res.status(404).json({ error: 'Tujuan output tidak ditemukan.' });

    const { name, rtmp_url, stream_key, resolution, video_bitrate, is_enabled } = req.body || {};
    db.prepare(`
      UPDATE broadcast_outputs
      SET name = ?, rtmp_url = ?, stream_key = ?, resolution = ?, video_bitrate = ?, is_enabled = ?,
          updated_at = datetime('now', 'localtime')
      WHERE id = ?
    `).run(
      (name || existing.name).trim(),
      (rtmp_url !== undefined ? rtmp_url : existing.rtmp_url).trim(),
      (stream_key !== undefined ? stream_key : existing.stream_key).trim(),
      resolution || existing.resolution,
      video_bitrate || existing.video_bitrate,
      is_enabled !== undefined ? (is_enabled ? 1 : 0) : existing.is_enabled,
      id
    );
    logActivity(req.admin, 'UPDATE', 'broadcast_outputs', `Simpan pengaturan output live: ${(name || existing.name).trim()}`);
    res.json(db.prepare('SELECT * FROM broadcast_outputs WHERE id = ?').get(id));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/admin/broadcast/outputs/:id/start', requireAdmin, (req, res) => {
  const id = parseInt(req.params.id, 10);
  const result = startBroadcastOutput(id);
  if (result.error) return res.status(400).json({ error: result.error });
  logActivity(req.admin, 'RTMP_OUT_START', 'broadcast_outputs', `Mulai Playout OUT Live #${id}`);
  res.json(result);
});

app.post('/api/admin/broadcast/outputs/:id/stop', requireAdmin, (req, res) => {
  const id = parseInt(req.params.id, 10);
  stopBroadcastOutput(id);
  logActivity(req.admin, 'RTMP_OUT_STOP', 'broadcast_outputs', `Hentikan Playout OUT Live #${id}`);
  res.json({ ok: true, status: 'STOPPED' });
});

app.post('/api/admin/broadcast/outputs/start-all', requireAdmin, (req, res) => {
  const rows = db.prepare("SELECT id, name, stream_key FROM broadcast_outputs WHERE is_enabled = 1 AND TRIM(stream_key) != ''").all();
  if (!rows.length) {
    return res.status(400).json({ error: 'Belum ada tujuan YouTube / Facebook dengan Stream Key yang diisi dan diaktifkan.' });
  }
  const results = rows.map((r) => ({ id: r.id, name: r.name, ...startBroadcastOutput(r.id) }));
  logActivity(req.admin, 'RTMP_OUT_ALL', 'broadcast_outputs', `Mulai Multistream Live ke ${rows.map((r) => r.name).join(', ')}`);
  res.json({ ok: true, results });
});

app.post('/api/admin/broadcast/outputs/stop-all', requireAdmin, (req, res) => {
  for (const id of outputRuntime.keys()) stopBroadcastOutput(id);
  logActivity(req.admin, 'RTMP_OUT_STOPALL', 'broadcast_outputs', 'Menghentikan semua output YouTube/Facebook Live');
  res.json({ ok: true });
});

// ============================================================
// ADMIN SECURITY CENTER & INTRUSION NOTIFICATION APIs
// ============================================================
app.get('/api/admin/security/summary', requireAdmin, (_req, res) => {
  try {
    const unreadCount = db.prepare('SELECT COUNT(*) AS c FROM security_alerts WHERE is_read = 0').get().c;
    const totalAlerts = db.prepare('SELECT COUNT(*) AS c FROM security_alerts').get().c;
    const blockedCount = db.prepare('SELECT COUNT(*) AS c FROM blocked_ips').get().c;
    const latestUnread = db.prepare('SELECT * FROM security_alerts WHERE is_read = 0 ORDER BY id DESC LIMIT 1').get() || null;
    res.json({ unreadCount, totalAlerts, blockedCount, latestUnread });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/admin/security/overview', requireAdmin, (_req, res) => {
  try {
    const alerts = db.prepare('SELECT * FROM security_alerts ORDER BY id DESC LIMIT 60').all();
    const blockedIps = db.prepare('SELECT * FROM blocked_ips ORDER BY id DESC').all();
    const unreadCount = db.prepare('SELECT COUNT(*) AS c FROM security_alerts WHERE is_read = 0').get().c;
    const totalAlerts = db.prepare('SELECT COUNT(*) AS c FROM security_alerts').get().c;
    const criticalCount = db.prepare("SELECT COUNT(*) AS c FROM security_alerts WHERE severity = 'CRITICAL'").get().c;
    const activeSessions = db.prepare("SELECT COUNT(*) AS c FROM admin_sessions WHERE expires_at > datetime('now')").get().c;
    res.json({
      firewallStatus: 'AKTIF (6 Lapis Proteksi)',
      unreadCount,
      totalAlerts,
      criticalCount,
      blockedCount: blockedIps.length,
      activeSessions,
      alerts,
      blockedIps
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/admin/security/alerts/read-all', requireAdmin, (req, res) => {
  db.prepare('UPDATE security_alerts SET is_read = 1 WHERE is_read = 0').run();
  logActivity(req.admin, 'SECURITY_READ', 'security_alerts', 'Menandai semua notifikasi keamanan sebagai sudah dibaca');
  res.json({ ok: true });
});

app.post('/api/admin/security/block-ip', requireAdmin, requireSuperAdmin, (req, res) => {
  const { ip_address, reason, duration_minutes } = req.body || {};
  const ip = String(ip_address || '').trim();
  if (!ip) return res.status(400).json({ error: 'Alamat IP wajib diisi.' });
  if (ip === '127.0.0.1' || ip === '::1' || ip === 'localhost') {
    return res.status(400).json({ error: 'Tidak disarankan memblokir IP localhost studio sendiri.' });
  }
  blockIpAddress(ip, reason || 'Diblokir manual oleh Superadmin', parseInt(duration_minutes, 10) || 0);
  logActivity(req.admin, 'BLOCK_IP', 'blocked_ips', `Memblokir IP ${ip}: ${reason || 'Manual'}`);
  res.json({ ok: true });
});

app.delete('/api/admin/security/block-ip/:id', requireAdmin, requireSuperAdmin, (req, res) => {
  const id = parseInt(req.params.id, 10);
  const row = db.prepare('SELECT ip_address FROM blocked_ips WHERE id = ?').get(id);
  if (row) {
    db.prepare('DELETE FROM blocked_ips WHERE id = ?').run(id);
    invalidateBlockedIpCache();
    loginFailTracker.delete(row.ip_address);
    logActivity(req.admin, 'UNBLOCK_IP', 'blocked_ips', `Membuka blokir IP ${row.ip_address}`);
  }
  res.json({ ok: true });
});

app.post('/api/admin/security/revoke-other-sessions', requireAdmin, (req, res) => {
  const result = db.prepare('DELETE FROM admin_sessions WHERE token != ?').run(req.sessionToken);
  for (const key of sessionCache.keys()) {
    if (key !== req.sessionToken) sessionCache.delete(key);
  }
  logActivity(req.admin, 'REVOKE_SESSIONS', 'admin_sessions', `Mengeluarkan ${result.changes} sesi login admin lainnya`);
  res.json({ ok: true, revoked: result.changes });
});

// Clean Program Output page for OBS Browser Source / vMix Web Input
app.get('/playout-out', (_req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'playout-out', 'index.html'));
});

// Live Streaming Full-Screen TV Digital route
app.get('/live', (_req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'live', 'index.html'));
});

// Mobile Phone Camera Reporter route
app.get('/camera', (_req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'camera', 'index.html'));
});

// Admin route shortcut
app.get('/admin', (_req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'admin.html'));
});

// Error handler for Multer/JSON
app.use((err, _req, res, _next) => {
  if (err) {
    return res.status(400).json({ error: err.message || 'Terjadi kesalahan pada permintaan.' });
  }
  res.status(404).json({ error: 'Endpoint tidak ditemukan.' });
});

const server = app.listen(PORT, () => {
  console.log(`TV Maluku Online server aktif di http://localhost:${PORT}`);
  console.log(`Admin Dashboard aktif di     http://localhost:${PORT}/admin`);
  // Auto-sync to cPanel MySQL on startup if DB_CONNECTION=mysql is configured in .env
  if (String(process.env.DB_CONNECTION || '').toLowerCase() === 'mysql' && process.env.DB_DATABASE && process.env.DB_USERNAME) {
    scheduleMysqlSync(db, 1500);
  }
  // Auto-start built-in RTMP Server on port 1935 on local studio server (skipped on shared cPanel hosting)
  if (!process.env.DISABLE_AUTO_RTMP && !isHostedEnvironment) {
    startRtmpIngest('vmix', 'Live Studio vMix / OBS');
  }
  // Automatically spin up HTTPS Internet Tunnel on local studio server (skipped when hosted on public domain)
  if (!process.env.DISABLE_AUTO_TUNNEL && !isHostedEnvironment) {
    startPublicHttpsTunnel().catch(() => {});
  }
});

process.on('SIGINT', () => { stopAllBroadcastProcesses(); stopPublicHttpsTunnel(); process.exit(0); });
process.on('SIGTERM', () => { stopAllBroadcastProcesses(); stopPublicHttpsTunnel(); process.exit(0); });

// Prevent large broadcast video uploads from timing out on local network
server.requestTimeout = 0;
server.timeout = 0;
server.keepAliveTimeout = 120000;

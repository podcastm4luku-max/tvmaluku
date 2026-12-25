-- ============================================================
-- TV MALUKU ONLINE - Relational Database Schema (SQLite 3)
-- ============================================================
PRAGMA foreign_keys = ON;

-- 1. Tabel Admin & Pengguna CMS
CREATE TABLE IF NOT EXISTS admins (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT UNIQUE NOT NULL,
  email TEXT UNIQUE NOT NULL,
  full_name TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'editor' CHECK(role IN ('superadmin', 'editor', 'operator')),
  password_hash TEXT NOT NULL,
  is_active INTEGER NOT NULL DEFAULT 1,
  last_login_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
);

-- 2. Tabel Sesi Login Admin
CREATE TABLE IF NOT EXISTS admin_sessions (
  token TEXT PRIMARY KEY,
  admin_id INTEGER NOT NULL,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
  FOREIGN KEY (admin_id) REFERENCES admins(id) ON DELETE CASCADE
);

-- 3. Tabel Live Streaming TV (Hero Player)
CREATE TABLE IF NOT EXISTS live_streams (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  program_name TEXT NOT NULL,
  ticker_label TEXT NOT NULL DEFAULT 'TV MALUKU ONLINE',
  ticker_text TEXT NOT NULL,
  stream_url TEXT NOT NULL DEFAULT '',
  stream_type TEXT NOT NULL DEFAULT 'hls' CHECK(stream_type IN ('hls', 'youtube', 'mp4', 'demo')),
  poster_url TEXT NOT NULL DEFAULT '/images/studio-live.jpg',
  is_live INTEGER NOT NULL DEFAULT 1,
  viewer_count INTEGER NOT NULL DEFAULT 1284,
  updated_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
);

-- 4. Tabel Jadwal Tayang / EPG ("Sedang Tayang / Jadwal Hari Ini")
CREATE TABLE IF NOT EXISTS schedules (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  time_slot TEXT NOT NULL,
  title TEXT NOT NULL,
  subtitle TEXT NOT NULL DEFAULT '',
  region TEXT NOT NULL DEFAULT 'Ambon',
  thumbnail_url TEXT NOT NULL DEFAULT '/images/studio-live.jpg',
  is_live_now INTEGER NOT NULL DEFAULT 0,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
);

-- 5. Tabel Berita Terbaru & Populer
CREATE TABLE IF NOT EXISTS news (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  slug TEXT UNIQUE NOT NULL,
  category TEXT NOT NULL DEFAULT 'Berita',
  region TEXT NOT NULL DEFAULT 'Ambon',
  excerpt TEXT NOT NULL DEFAULT '',
  content TEXT NOT NULL DEFAULT '',
  image_url TEXT NOT NULL DEFAULT '/images/news-banda.jpg',
  image_caption TEXT NOT NULL DEFAULT '',
  video_url TEXT NOT NULL DEFAULT '',
  media_mode TEXT NOT NULL DEFAULT 'photo',
  author TEXT NOT NULL DEFAULT 'Redaksi TV Maluku',
  access_level TEXT NOT NULL DEFAULT 'Free',
  status TEXT NOT NULL DEFAULT 'Published',
  views INTEGER NOT NULL DEFAULT 0,
  is_featured INTEGER NOT NULL DEFAULT 1,
  published_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
  expires_at TEXT DEFAULT '',
  rundown_time TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
);

-- 6. Tabel Video On Demand / Program Unggulan
CREATE TABLE IF NOT EXISTS vod_programs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  category TEXT NOT NULL DEFAULT 'Program TV',
  duration TEXT NOT NULL DEFAULT '24:00',
  video_url TEXT NOT NULL DEFAULT '',
  thumbnail_url TEXT NOT NULL DEFAULT '/images/vod-dendang.jpg',
  description TEXT NOT NULL DEFAULT '',
  views INTEGER NOT NULL DEFAULT 0,
  is_featured INTEGER NOT NULL DEFAULT 1,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
);

-- 7. Tabel Live Radio & Podcast
CREATE TABLE IF NOT EXISTS radio_podcasts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  subtitle TEXT NOT NULL DEFAULT 'Siaran Langsung Radio Maluku FM 98.4',
  host TEXT NOT NULL DEFAULT 'Penyiar TV Maluku',
  audio_url TEXT NOT NULL DEFAULT '',
  is_live INTEGER NOT NULL DEFAULT 1,
  listeners INTEGER NOT NULL DEFAULT 342,
  updated_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
);

-- 8. Tabel Wilayah / Regional Maluku
CREATE TABLE IF NOT EXISTS regions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT UNIQUE NOT NULL,
  slug TEXT UNIQUE NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  sort_order INTEGER NOT NULL DEFAULT 0
);

-- 9. Tabel Pengaturan Situs
CREATE TABLE IF NOT EXISTS site_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- 10. Tabel Log Aktivitas Admin (Audit Trail)
CREATE TABLE IF NOT EXISTS activity_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  admin_id INTEGER,
  admin_name TEXT NOT NULL,
  action TEXT NOT NULL,
  target_table TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
  FOREIGN KEY (admin_id) REFERENCES admins(id) ON DELETE SET NULL
);

-- 11. Tabel Playout Automation State (Channel 1 Master Control)
CREATE TABLE IF NOT EXISTS playout_state (
  id INTEGER PRIMARY KEY CHECK(id = 1),
  channel_name TEXT NOT NULL DEFAULT 'Channel 1',
  status TEXT NOT NULL DEFAULT 'PLAYING' CHECK(status IN ('PLAYING', 'PAUSED', 'STOPPED')),
  is_enabled INTEGER NOT NULL DEFAULT 1,
  loop_playlist INTEGER NOT NULL DEFAULT 1,
  current_item_id INTEGER,
  started_at_ms INTEGER NOT NULL DEFAULT 0,
  paused_offset_sec REAL NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
);

-- 12. Tabel Media Library / Clip Bin (Sumber Video Playout)
CREATE TABLE IF NOT EXISTS playout_media (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  filename TEXT NOT NULL,
  title TEXT NOT NULL,
  category TEXT NOT NULL DEFAULT 'Program',
  media_type TEXT NOT NULL DEFAULT 'studio' CHECK(media_type IN ('mp4', 'youtube', 'hls', 'studio', 'camera')),
  media_url TEXT NOT NULL DEFAULT '',
  thumbnail_url TEXT NOT NULL DEFAULT '/images/studio-live.jpg',
  duration_sec INTEGER NOT NULL DEFAULT 30,
  created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
);

-- 13. Tabel Playout Rundown / Playlist Channel 1
CREATE TABLE IF NOT EXISTS playout_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  media_id INTEGER,
  filename TEXT NOT NULL,
  title TEXT NOT NULL,
  category TEXT NOT NULL DEFAULT 'Program',
  media_type TEXT NOT NULL DEFAULT 'studio' CHECK(media_type IN ('mp4', 'youtube', 'hls', 'studio', 'camera')),
  media_url TEXT NOT NULL DEFAULT '',
  thumbnail_url TEXT NOT NULL DEFAULT '/images/studio-live.jpg',
  duration_sec INTEGER NOT NULL DEFAULT 30,
  sort_order INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'queued' CHECK(status IN ('played', 'playing', 'queued')),
  created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
  FOREIGN KEY (media_id) REFERENCES playout_media(id) ON DELETE SET NULL
);

-- 14. Tabel Input Studio vMix / OBS -> Playout Database
CREATE TABLE IF NOT EXISTS broadcast_inputs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  software TEXT NOT NULL DEFAULT 'vmix' CHECK(software IN ('vmix', 'obs', 'rtmp', 'virtualcam')),
  input_mode TEXT NOT NULL DEFAULT 'rtmp_ingest' CHECK(input_mode IN ('rtmp_ingest', 'virtualcam', 'hls_url')),
  stream_key TEXT NOT NULL DEFAULT 'vmix',
  source_url TEXT NOT NULL DEFAULT '/live-hls/vmix/index.m3u8',
  playout_media_id INTEGER,
  updated_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
  FOREIGN KEY (playout_media_id) REFERENCES playout_media(id) ON DELETE SET NULL
);

-- 15. Tabel Playout Output (Live Multistream ke YouTube & Facebook Live)
CREATE TABLE IF NOT EXISTS broadcast_outputs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  platform TEXT NOT NULL CHECK(platform IN ('youtube', 'facebook', 'custom')),
  name TEXT NOT NULL,
  rtmp_url TEXT NOT NULL,
  stream_key TEXT NOT NULL DEFAULT '',
  resolution TEXT NOT NULL DEFAULT '1280x720',
  video_bitrate TEXT NOT NULL DEFAULT '2500k',
  is_enabled INTEGER NOT NULL DEFAULT 1,
  updated_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
);

-- 16. Tabel Analitik Real-Time (Kunjungan, Penonton Live, & Klik Website)
CREATE TABLE IF NOT EXISTS site_analytics (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  event_type TEXT NOT NULL CHECK(event_type IN ('visit', 'click', 'live_watch', 'news_read', 'vod_watch', 'radio_play')),
  page TEXT NOT NULL DEFAULT '/',
  target_label TEXT NOT NULL DEFAULT '',
  visitor_id TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
);

-- 17. Tabel Deteksi Serangan & Notifikasi Keamanan (IDS / WAF Alerts)
CREATE TABLE IF NOT EXISTS security_alerts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  severity TEXT NOT NULL DEFAULT 'HIGH' CHECK(severity IN ('CRITICAL', 'HIGH', 'MEDIUM', 'INFO')),
  attack_type TEXT NOT NULL,
  ip_address TEXT NOT NULL DEFAULT '',
  method TEXT NOT NULL DEFAULT 'GET',
  path TEXT NOT NULL DEFAULT '',
  detail TEXT NOT NULL DEFAULT '',
  user_agent TEXT NOT NULL DEFAULT '',
  is_read INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
);

-- 18. Tabel Daftar IP Terblokir (Auto-Ban & Manual Firewall)
CREATE TABLE IF NOT EXISTS blocked_ips (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ip_address TEXT UNIQUE NOT NULL,
  reason TEXT NOT NULL DEFAULT 'Aktivitas mencurigakan terdeteksi',
  expires_at TEXT DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
);





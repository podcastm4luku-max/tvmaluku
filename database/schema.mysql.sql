-- ============================================================
-- TV MALUKU ONLINE - Relational Database Schema (MySQL / MariaDB cPanel)
-- Siap di-import ke phpMyAdmin atau otomatis dibuat via mysql-sync.js
-- ============================================================
SET NAMES utf8mb4;
SET FOREIGN_KEY_CHECKS = 0;

-- 1. Tabel Admin & Pengguna CMS
CREATE TABLE IF NOT EXISTS `admins` (
  `id` INT NOT NULL AUTO_INCREMENT,
  `username` VARCHAR(100) NOT NULL,
  `email` VARCHAR(191) NOT NULL,
  `full_name` VARCHAR(191) NOT NULL,
  `role` VARCHAR(32) NOT NULL DEFAULT 'editor',
  `password_hash` VARCHAR(255) NOT NULL,
  `is_active` TINYINT(1) NOT NULL DEFAULT 1,
  `last_login_at` VARCHAR(64) DEFAULT NULL,
  `created_at` VARCHAR(64) NOT NULL DEFAULT '',
  PRIMARY KEY (`id`),
  UNIQUE KEY `uniq_admins_username` (`username`),
  UNIQUE KEY `uniq_admins_email` (`email`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 2. Tabel Sesi Login Admin
CREATE TABLE IF NOT EXISTS `admin_sessions` (
  `token` VARCHAR(128) NOT NULL,
  `admin_id` INT NOT NULL,
  `expires_at` VARCHAR(64) NOT NULL,
  `created_at` VARCHAR(64) NOT NULL DEFAULT '',
  PRIMARY KEY (`token`),
  KEY `idx_admin_sessions_admin_id` (`admin_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 3. Tabel Live Streaming TV (Hero Player)
CREATE TABLE IF NOT EXISTS `live_streams` (
  `id` INT NOT NULL AUTO_INCREMENT,
  `title` VARCHAR(255) NOT NULL,
  `program_name` VARCHAR(255) NOT NULL,
  `ticker_label` VARCHAR(100) NOT NULL DEFAULT 'TV MALUKU ONLINE',
  `ticker_text` TEXT NOT NULL,
  `stream_url` TEXT NOT NULL,
  `stream_type` VARCHAR(32) NOT NULL DEFAULT 'hls',
  `poster_url` VARCHAR(512) NOT NULL DEFAULT '/images/studio-live.jpg',
  `is_live` TINYINT(1) NOT NULL DEFAULT 1,
  `viewer_count` INT NOT NULL DEFAULT 0,
  `updated_at` VARCHAR(64) NOT NULL DEFAULT '',
  PRIMARY KEY (`id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 4. Tabel Jadwal Tayang / EPG
CREATE TABLE IF NOT EXISTS `schedules` (
  `id` INT NOT NULL AUTO_INCREMENT,
  `time_slot` VARCHAR(32) NOT NULL,
  `title` VARCHAR(255) NOT NULL,
  `subtitle` VARCHAR(255) NOT NULL DEFAULT '',
  `region` VARCHAR(100) NOT NULL DEFAULT 'Ambon',
  `thumbnail_url` VARCHAR(512) NOT NULL DEFAULT '/images/studio-live.jpg',
  `is_live_now` TINYINT(1) NOT NULL DEFAULT 0,
  `sort_order` INT NOT NULL DEFAULT 0,
  `created_at` VARCHAR(64) NOT NULL DEFAULT '',
  PRIMARY KEY (`id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 5. Tabel Berita Terbaru & Populer
CREATE TABLE IF NOT EXISTS `news` (
  `id` INT NOT NULL AUTO_INCREMENT,
  `title` VARCHAR(255) NOT NULL,
  `slug` VARCHAR(191) NOT NULL,
  `category` VARCHAR(100) NOT NULL DEFAULT 'Berita',
  `region` VARCHAR(100) NOT NULL DEFAULT 'Ambon',
  `excerpt` TEXT NOT NULL,
  `content` LONGTEXT NOT NULL,
  `image_url` VARCHAR(512) NOT NULL DEFAULT '/images/news-banda.jpg',
  `image_caption` VARCHAR(512) NOT NULL DEFAULT '',
  `video_url` TEXT NOT NULL,
  `media_mode` VARCHAR(32) NOT NULL DEFAULT 'photo',
  `author` VARCHAR(150) NOT NULL DEFAULT 'Redaksi TV Maluku',
  `access_level` VARCHAR(32) NOT NULL DEFAULT 'Free',
  `status` VARCHAR(32) NOT NULL DEFAULT 'Published',
  `views` INT NOT NULL DEFAULT 0,
  `is_featured` TINYINT(1) NOT NULL DEFAULT 1,
  `published_at` VARCHAR(64) NOT NULL DEFAULT '',
  `expires_at` VARCHAR(64) DEFAULT '',
  `rundown_time` VARCHAR(64) NOT NULL DEFAULT '',
  `created_at` VARCHAR(64) NOT NULL DEFAULT '',
  PRIMARY KEY (`id`),
  UNIQUE KEY `uniq_news_slug` (`slug`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 6. Tabel Video On Demand / Program Unggulan
CREATE TABLE IF NOT EXISTS `vod_programs` (
  `id` INT NOT NULL AUTO_INCREMENT,
  `title` VARCHAR(255) NOT NULL,
  `category` VARCHAR(100) NOT NULL DEFAULT 'Program TV',
  `duration` VARCHAR(32) NOT NULL DEFAULT '24:00',
  `video_url` TEXT NOT NULL,
  `thumbnail_url` VARCHAR(512) NOT NULL DEFAULT '/images/vod-dendang.jpg',
  `description` TEXT NOT NULL,
  `views` INT NOT NULL DEFAULT 0,
  `is_featured` TINYINT(1) NOT NULL DEFAULT 1,
  `sort_order` INT NOT NULL DEFAULT 0,
  `created_at` VARCHAR(64) NOT NULL DEFAULT '',
  PRIMARY KEY (`id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 7. Tabel Live Radio & Podcast
CREATE TABLE IF NOT EXISTS `radio_podcasts` (
  `id` INT NOT NULL AUTO_INCREMENT,
  `title` VARCHAR(255) NOT NULL,
  `subtitle` VARCHAR(255) NOT NULL DEFAULT 'Siaran Langsung Radio Maluku FM 98.4',
  `host` VARCHAR(150) NOT NULL DEFAULT 'Penyiar TV Maluku',
  `audio_url` TEXT NOT NULL,
  `is_live` TINYINT(1) NOT NULL DEFAULT 1,
  `listeners` INT NOT NULL DEFAULT 0,
  `updated_at` VARCHAR(64) NOT NULL DEFAULT '',
  PRIMARY KEY (`id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 8. Tabel Wilayah / Regional Maluku
CREATE TABLE IF NOT EXISTS `regions` (
  `id` INT NOT NULL AUTO_INCREMENT,
  `name` VARCHAR(150) NOT NULL,
  `slug` VARCHAR(150) NOT NULL,
  `description` TEXT NOT NULL,
  `sort_order` INT NOT NULL DEFAULT 0,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uniq_regions_name` (`name`),
  UNIQUE KEY `uniq_regions_slug` (`slug`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 9. Tabel Pengaturan Situs
CREATE TABLE IF NOT EXISTS `site_settings` (
  `key` VARCHAR(150) NOT NULL,
  `value` LONGTEXT NOT NULL,
  PRIMARY KEY (`key`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 10. Tabel Log Aktivitas Admin (Audit Trail)
CREATE TABLE IF NOT EXISTS `activity_logs` (
  `id` INT NOT NULL AUTO_INCREMENT,
  `admin_id` INT DEFAULT NULL,
  `admin_name` VARCHAR(150) NOT NULL,
  `action` VARCHAR(64) NOT NULL,
  `target_table` VARCHAR(100) NOT NULL,
  `detail` TEXT NOT NULL,
  `created_at` VARCHAR(64) NOT NULL DEFAULT '',
  PRIMARY KEY (`id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 11. Tabel Playout Automation State (Channel 1 Master Control)
CREATE TABLE IF NOT EXISTS `playout_state` (
  `id` INT NOT NULL,
  `channel_name` VARCHAR(100) NOT NULL DEFAULT 'Channel 1',
  `status` VARCHAR(32) NOT NULL DEFAULT 'PLAYING',
  `is_enabled` TINYINT(1) NOT NULL DEFAULT 1,
  `loop_playlist` TINYINT(1) NOT NULL DEFAULT 1,
  `current_item_id` INT DEFAULT NULL,
  `started_at_ms` BIGINT NOT NULL DEFAULT 0,
  `paused_offset_sec` DOUBLE NOT NULL DEFAULT 0,
  `updated_at` VARCHAR(64) NOT NULL DEFAULT '',
  PRIMARY KEY (`id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 12. Tabel Media Library / Clip Bin (Sumber Video Playout)
CREATE TABLE IF NOT EXISTS `playout_media` (
  `id` INT NOT NULL AUTO_INCREMENT,
  `filename` VARCHAR(255) NOT NULL,
  `title` VARCHAR(255) NOT NULL,
  `category` VARCHAR(100) NOT NULL DEFAULT 'Program',
  `media_type` VARCHAR(32) NOT NULL DEFAULT 'studio',
  `media_url` TEXT NOT NULL,
  `thumbnail_url` VARCHAR(512) NOT NULL DEFAULT '/images/studio-live.jpg',
  `duration_sec` INT NOT NULL DEFAULT 30,
  `created_at` VARCHAR(64) NOT NULL DEFAULT '',
  PRIMARY KEY (`id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 13. Tabel Playout Rundown / Playlist Channel 1
CREATE TABLE IF NOT EXISTS `playout_items` (
  `id` INT NOT NULL AUTO_INCREMENT,
  `media_id` INT DEFAULT NULL,
  `filename` VARCHAR(255) NOT NULL,
  `title` VARCHAR(255) NOT NULL,
  `category` VARCHAR(100) NOT NULL DEFAULT 'Program',
  `media_type` VARCHAR(32) NOT NULL DEFAULT 'studio',
  `media_url` TEXT NOT NULL,
  `thumbnail_url` VARCHAR(512) NOT NULL DEFAULT '/images/studio-live.jpg',
  `duration_sec` INT NOT NULL DEFAULT 30,
  `sort_order` INT NOT NULL DEFAULT 0,
  `status` VARCHAR(32) NOT NULL DEFAULT 'queued',
  `created_at` VARCHAR(64) NOT NULL DEFAULT '',
  PRIMARY KEY (`id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 14. Tabel Input Studio vMix / OBS -> Playout Database
CREATE TABLE IF NOT EXISTS `broadcast_inputs` (
  `id` INT NOT NULL AUTO_INCREMENT,
  `name` VARCHAR(255) NOT NULL,
  `software` VARCHAR(32) NOT NULL DEFAULT 'vmix',
  `input_mode` VARCHAR(32) NOT NULL DEFAULT 'rtmp_ingest',
  `stream_key` VARCHAR(150) NOT NULL DEFAULT 'vmix',
  `source_url` VARCHAR(512) NOT NULL DEFAULT '/live-hls/vmix/index.m3u8',
  `playout_media_id` INT DEFAULT NULL,
  `updated_at` VARCHAR(64) NOT NULL DEFAULT '',
  PRIMARY KEY (`id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 15. Tabel Playout Output (Live Multistream ke YouTube & Facebook Live)
CREATE TABLE IF NOT EXISTS `broadcast_outputs` (
  `id` INT NOT NULL AUTO_INCREMENT,
  `platform` VARCHAR(32) NOT NULL,
  `name` VARCHAR(255) NOT NULL,
  `rtmp_url` VARCHAR(512) NOT NULL,
  `stream_key` VARCHAR(255) NOT NULL DEFAULT '',
  `resolution` VARCHAR(32) NOT NULL DEFAULT '1280x720',
  `video_bitrate` VARCHAR(32) NOT NULL DEFAULT '2500k',
  `is_enabled` TINYINT(1) NOT NULL DEFAULT 1,
  `updated_at` VARCHAR(64) NOT NULL DEFAULT '',
  PRIMARY KEY (`id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 16. Tabel Analitik Real-Time
CREATE TABLE IF NOT EXISTS `site_analytics` (
  `id` INT NOT NULL AUTO_INCREMENT,
  `event_type` VARCHAR(32) NOT NULL,
  `page` VARCHAR(255) NOT NULL DEFAULT '/',
  `target_label` VARCHAR(255) NOT NULL DEFAULT '',
  `visitor_id` VARCHAR(128) NOT NULL DEFAULT '',
  `created_at` VARCHAR(64) NOT NULL DEFAULT '',
  PRIMARY KEY (`id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 17. Tabel Deteksi Serangan & Notifikasi Keamanan (IDS / WAF Alerts)
CREATE TABLE IF NOT EXISTS `security_alerts` (
  `id` INT NOT NULL AUTO_INCREMENT,
  `severity` VARCHAR(32) NOT NULL DEFAULT 'HIGH',
  `attack_type` VARCHAR(191) NOT NULL,
  `ip_address` VARCHAR(64) NOT NULL DEFAULT '',
  `method` VARCHAR(16) NOT NULL DEFAULT 'GET',
  `path` VARCHAR(512) NOT NULL DEFAULT '',
  `detail` TEXT NOT NULL,
  `user_agent` VARCHAR(512) NOT NULL DEFAULT '',
  `is_read` TINYINT(1) NOT NULL DEFAULT 0,
  `created_at` VARCHAR(64) NOT NULL DEFAULT '',
  PRIMARY KEY (`id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 18. Tabel Daftar IP Terblokir (Auto-Ban & Manual Firewall)
CREATE TABLE IF NOT EXISTS `blocked_ips` (
  `id` INT NOT NULL AUTO_INCREMENT,
  `ip_address` VARCHAR(64) NOT NULL,
  `reason` VARCHAR(255) NOT NULL DEFAULT 'Aktivitas mencurigakan terdeteksi',
  `expires_at` VARCHAR(64) DEFAULT '',
  `created_at` VARCHAR(64) NOT NULL DEFAULT '',
  PRIMARY KEY (`id`),
  UNIQUE KEY `uniq_blocked_ips_addr` (`ip_address`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

SET FOREIGN_KEY_CHECKS = 1;

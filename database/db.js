const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

const DB_DIR = __dirname;
const DB_PATH = path.join(DB_DIR, 'tv_maluku.db');
const SCHEMA_PATH = path.join(DB_DIR, 'schema.sql');

let dbInstance = null;

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${hash}`;
}

function verifyPassword(password, storedHash) {
  if (!storedHash || !storedHash.includes(':')) return false;
  const [salt, key] = storedHash.split(':');
  const derived = crypto.scryptSync(password, salt, 64);
  const keyBuf = Buffer.from(key, 'hex');
  if (derived.length !== keyBuf.length) return false;
  return crypto.timingSafeEqual(derived, keyBuf);
}

function verifyPasswordAsync(password, storedHash) {
  return new Promise((resolve) => {
    if (!storedHash || !storedHash.includes(':')) return resolve(false);
    const [salt, key] = storedHash.split(':');
    crypto.scrypt(password, salt, 64, (err, derived) => {
      if (err) return resolve(false);
      const keyBuf = Buffer.from(key, 'hex');
      if (derived.length !== keyBuf.length) return resolve(false);
      resolve(crypto.timingSafeEqual(derived, keyBuf));
    });
  });
}

function slugify(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, '')
    .trim()
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .slice(0, 90);
}

function getDb() {
  if (dbInstance) return dbInstance;
  if (!fs.existsSync(DB_DIR)) {
    fs.mkdirSync(DB_DIR, { recursive: true });
  }
  dbInstance = new DatabaseSync(DB_PATH);
  dbInstance.exec('PRAGMA journal_mode = WAL;');
  dbInstance.exec('PRAGMA synchronous = NORMAL;');
  dbInstance.exec('PRAGMA busy_timeout = 5000;');
  dbInstance.exec('PRAGMA temp_store = MEMORY;');
  dbInstance.exec('PRAGMA cache_size = -16000;');
  dbInstance.exec('PRAGMA foreign_keys = ON;');
  return dbInstance;
}

function migratePlayoutCameraType(db) {
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'playout_items'").get();
  if (!row || !row.sql || row.sql.includes("'camera'")) return;
  db.exec(`
    PRAGMA foreign_keys = OFF;
    BEGIN TRANSACTION;
    CREATE TABLE playout_media_v2 (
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
    INSERT INTO playout_media_v2 SELECT * FROM playout_media;
    DROP TABLE playout_media;
    ALTER TABLE playout_media_v2 RENAME TO playout_media;

    CREATE TABLE playout_items_v2 (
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
    INSERT INTO playout_items_v2 SELECT * FROM playout_items;
    DROP TABLE playout_items;
    ALTER TABLE playout_items_v2 RENAME TO playout_items;
    COMMIT;
    PRAGMA foreign_keys = ON;
  `);
}

function migrateNewsEditorialColumns(db) {
  const cols = db.prepare('PRAGMA table_info(news)').all().map((c) => c.name);
  const additions = [
    ['image_caption', "TEXT NOT NULL DEFAULT ''"],
    ['access_level', "TEXT NOT NULL DEFAULT 'Free'"],
    ['status', "TEXT NOT NULL DEFAULT 'Published'"],
    ['expires_at', "TEXT DEFAULT ''"],
    ['rundown_time', "TEXT NOT NULL DEFAULT ''"],
    ['video_url', "TEXT NOT NULL DEFAULT ''"],
    ['media_mode', "TEXT NOT NULL DEFAULT 'photo'"]
  ];
  for (const [col, def] of additions) {
    if (!cols.includes(col)) {
      db.exec(`ALTER TABLE news ADD COLUMN ${col} ${def};`);
    }
  }
}

function resetDummyStatsOnce(db) {
  const done = db.prepare("SELECT value FROM site_settings WHERE key = 'analytics_zero_reset_done'").get();
  if (done && done.value === '1') return;
  db.exec(`
    UPDATE news SET views = 0;
    UPDATE vod_programs SET views = 0;
    UPDATE live_streams SET viewer_count = 0;
    UPDATE radio_podcasts SET listeners = 0;
    DELETE FROM site_analytics;
  `);
  db.prepare("INSERT OR REPLACE INTO site_settings (key, value) VALUES ('analytics_zero_reset_done', '1')").run();
}

function initializeDatabase() {
  const db = getDb();
  const schemaSql = fs.readFileSync(SCHEMA_PATH, 'utf8');
  db.exec(schemaSql);
  migratePlayoutCameraType(db);
  migrateNewsEditorialColumns(db);
  seedDefaultData(db);
  resetDummyStatsOnce(db);
  return db;
}

function seedDefaultData(db) {
  // 1. Seed Default Admin Accounts
  const adminCount = db.prepare('SELECT COUNT(*) AS count FROM admins').get().count;
  if (adminCount === 0) {
    const insertAdmin = db.prepare(
      'INSERT INTO admins (username, email, full_name, role, password_hash) VALUES (?, ?, ?, ?, ?)'
    );
    insertAdmin.run('admin', 'admin@tvmalukuonline.com', 'Administrator Utama', 'superadmin', hashPassword('admin123'));
    insertAdmin.run('redaksi', 'redaksi@tvmalukuonline.com', 'Tim Redaksi Maluku', 'editor', hashPassword('redaksi123'));
  }

  // 2. Seed Site Settings
  const settingCount = db.prepare('SELECT COUNT(*) AS count FROM site_settings').get().count;
  if (settingCount === 0) {
    const insertSetting = db.prepare('INSERT INTO site_settings (key, value) VALUES (?, ?)');
    const defaults = [
      ['site_name', 'TV MALUKU ONLINE'],
      ['site_tagline', 'Televisi Terpercaya Maluku'],
      ['site_domain', 'tvmalukuonline.com'],
      ['about_text', 'TV Maluku Online adalah portal siaran televisi digital, live streaming berita, budaya, pariwisata, dan informasi daerah terpercaya untuk masyarakat Maluku di seluruh Nusantara dan dunia.'],
      ['contact_email', 'redaksi@tvmalukuonline.com'],
      ['contact_phone', '(0911) 354-8890'],
      ['studio_address', 'Jl. Pattimura No. 28, Kota Ambon, Provinsi Maluku 97124']
    ];
    for (const [k, v] of defaults) insertSetting.run(k, v);
  }

  // 3. Seed Live Stream
  const streamCount = db.prepare('SELECT COUNT(*) AS count FROM live_streams').get().count;
  if (streamCount === 0) {
    db.prepare(`
      INSERT INTO live_streams (title, program_name, ticker_label, ticker_text, stream_url, stream_type, poster_url, is_live, viewer_count)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      'Warta Maluku Malam',
      'Warta Maluku Malam',
      'TV MALUKU ONLINE',
      'SEPUTAR MALUKU: PEMBANGUNAN INFRASTRUKTUR MARITIM DI KEPULAUAN MALUKU  •  FESTIVAL BUDAYA BANDA NEIRA RESMI DIBUKA  •  PENINGKATAN FASILITAS PELABUHAN AMBON DUKUNG EKONOMI DAERAH',
      '',
      'demo',
      '/images/studio-live.jpg',
      1,
      0
    );
  }

  // 4. Seed Regions (Regional Maluku)
  const regionCount = db.prepare('SELECT COUNT(*) AS count FROM regions').get().count;
  if (regionCount === 0) {
    const insertRegion = db.prepare('INSERT INTO regions (name, slug, description, sort_order) VALUES (?, ?, ?, ?)');
    const regions = [
      ['Ambon', 'ambon', 'Ibu Kota Provinsi Maluku, Kota Musik Dunia dan pusat pemerintahan serta ekonomi maritim.', 1],
      ['Maluku Tengah', 'maluku-tengah', 'Kabupaten dengan kekayaan bahari, sejarah Banda Neira, dan keindahan Pantai Liang.', 2],
      ['Maluku Tenggara', 'maluku-tenggara', 'Kepulauan Kei yang terkenal dengan hamparan pasir putih Ngurbloat dan budaya Larvul Ngabal.', 3],
      ['SBT & SBB', 'sbt-sbb', 'Seram Bagian Timur dan Seram Bagian Barat, lumbung pangan, rempah, dan ekowisata Pulau Seram.', 4],
      ['Kepulauan Aru', 'kepulauan-aru', 'Gugusan kepulauan mutiara di tenggara Maluku dengan potensi perikanan unggulan.', 5],
      ['Buru', 'buru', 'Pulau penghasil minyak kayu putih terbaik Nusantara dan pesona Danau Rana.', 6],
      ['Ternate', 'ternate', 'Kota sejarah kesultanan rempah cengkeh dan panorama Gunung Gamalama.', 7],
      ['Banda', 'banda', 'Kepulauan Rempah bersejarah dengan keindahan bawah laut dan Benteng Belgica.', 8],
      ['Kei', 'kei', 'Destinasi wisata bahari kelas dunia dengan tradisi budaya bahari yang lestari.', 9]
    ];
    for (const r of regions) insertRegion.run(...r);
  }

  // 5. Seed Daily Schedules ("Sedang Tayang / Jadwal Hari Ini")
  const schedCount = db.prepare('SELECT COUNT(*) AS count FROM schedules').get().count;
  if (schedCount === 0) {
    const insertSched = db.prepare(`
      INSERT INTO schedules (time_slot, title, subtitle, region, thumbnail_url, is_live_now, sort_order)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);
    const schedules = [
      ['18:30', 'Warta Maluku Malam (Live)', 'Ambon', 'Ambon', '/images/studio-live.jpg', 1, 1],
      ['19:30', 'Pesona Budaya Maluku', 'Jembatan Merah Putih', 'Ambon', '/images/news-banda.jpg', 0, 2],
      ['20:00', 'Talkshow Suara Rakyat', 'Talkshow Suara Rakyat', 'Ambon', '/images/sched-talkshow.jpg', 0, 3],
      ['21:00', 'Dokumenter Banda Neira', 'Dokumenter Banda Neira', 'Banda', '/images/sched-banda-doc.jpg', 0, 4],
      ['22:00', 'Kilas Berita Nusantara', 'Studio Ambon', 'Ambon', '/images/news-pelabuhan.jpg', 0, 5]
    ];
    for (const s of schedules) insertSched.run(...s);
  }

  // 6. Seed News ("BERITA TERBARU & POPULER")
  const newsCount = db.prepare('SELECT COUNT(*) AS count FROM news').get().count;
  if (newsCount === 0) {
    const now = Date.now();
    const hoursAgo = (h) => new Date(now - h * 3600 * 1000).toISOString().replace('T', ' ').slice(0, 19);
    const insertNews = db.prepare(`
      INSERT INTO news (title, slug, category, region, excerpt, content, image_url, author, views, is_featured, published_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const articles = [
      [
        'Festival Budaya Banda Neira Resmi Dibuka Hari Ini',
        'festival-budaya-banda-neira-resmi-dibuka-hari-ini',
        'Budaya',
        'Banda',
        'Ribuan pengunjung memadati pelataran bersejarah Benteng Belgica untuk menyaksikan tarian Cakalele kolosal dan karnaval budaya rempah.',
        'BANDA NEIRA — Festival Budaya Banda Neira tahun ini resmi dibuka dengan semarak tarian tradisional Cakalele dan parade perahu kora-kora di Teluk Banda. Acara yang berlangsung selama lima hari ini menampilkan beragam atraksi seni, pameran sejarah jalur rempah, serta bazar UMKM kuliner khas Maluku.\n\nPemerintah Provinsi Maluku berharap perhelatan tahunan ini semakin memperkuat daya tarik wisata budaya kepulauan Banda di kancah internasional sekaligus menggerakkan perekonomian masyarakat lokal.',
        '/images/news-banda.jpg',
        'Maria Pattinama',
        1245,
        1,
        hoursAgo(2)
      ],
      [
        'Peningkatan Fasilitas Pelabuhan Ambon Dukung Ekonomi Daerah',
        'peningkatan-fasilitas-pelabuhan-ambon-dukung-ekonomi-daerah',
        'Ekonomi',
        'Ambon',
        'Modernisasi dermaga peti kemas dan crane bongkar muat di Pelabuhan Yos Sudarso mempercepat distribusi logistik antar pulau di Maluku.',
        'AMBON — Proyek peningkatan fasilitas bongkar muat dan perluasan lapangan penumpukan kontainer di Pelabuhan Ambon mulai beroperasi penuh pekan ini. Kehadiran alat derek modern diharapkan mampu memangkas waktu sandar kapal barang hingga 35 persen.\n\nKepala Dinas Perhubungan Maluku menegaskan bahwa efisiensi logistik maritim merupakan kunci menjaga stabilitas harga kebutuhan pokok serta memperluas ekspor hasil perikanan dan rempah Maluku.',
        '/images/news-pelabuhan.jpg',
        'Hendrik Latuperissa',
        980,
        1,
        hoursAgo(4)
      ],
      [
        'Keindahan Pantai Liang Tarik Wisatawan Domestik dan Mancanegara',
        'keindahan-pantai-liang-tarik-wisatawan-domestik-dan-mancanegara',
        'Wisata',
        'Maluku Tengah',
        'Hamparan pasir putih dan kejernihan air laut Pantai Hunimua Liang kembali menjadi primadona liburan keluarga sepanjang akhir pekan.',
        'MALUKU TENGAH — Pantai Liang atau yang dikenal sebagai Pantai Hunimua di Kecamatan Salahutu mencatat lonjakan kunjungan wisatawan domestik maupun mancanegara. Selain panorama laut berwarna biru toska yang tenang, pengelola setempat juga terus memperbarui fasilitas gazebo, pusat kuliner ikan bakar, dan wahana snorkeling.\n\nPara pelaku wisata lokal optimis sektor pariwisata bahari Maluku Tengah akan tumbuh signifikan di kuartal mendatang.',
        '/images/news-pantai-liang.jpg',
        'Dewi Rahawarin',
        1530,
        1,
        hoursAgo(5)
      ],
      [
        'Gubernur Maluku Tinjau Pelaksanaan Program Pendidikan di Pulau Seram',
        'gubernur-maluku-tinjau-pelaksanaan-program-pendidikan-di-pulau-seram',
        'Pemerintahan',
        'SBT & SBB',
        'Kunjungan kerja di Pulau Seram difokuskan pada pemerataan akses digital sekolah, bantuan beasiswa, dan peningkatan kompetensi guru.',
        'SERAM — Pemerintah Provinsi Maluku melaksanakan peninjauan langsung pelaksanaan program revitalisasi pendidikan dan bantuan perangkat pembelajaran digital di sejumlah SMA dan SMK di wilayah Pulau Seram.\n\nDalam sambutannya, rombongan pemerintah menyerahkan piagam penghargaan bagi sekolah berprestasi serta memastikan distribusi jaringan internet pendidikan menjangkau daerah kepulauan dan pedalaman.',
        '/images/news-gubernur.jpg',
        'Rizal Ohorella',
        870,
        1,
        hoursAgo(6)
      ],
      [
        'Ekowisata Air Terjun Pedalaman Seram Siap Sambut Wisatawan Alam',
        'ekowisata-air-terjun-pedalaman-seram-siap-sambut-wisatawan-alam',
        'Wisata',
        'SBT & SBB',
        'Kelompok sadar wisata setempat meresmikan jalur trekking ramah lingkungan menuju kawasan air terjun jernih di hutan tropis Seram.',
        'SERAM — Keindahan alam Pulau Seram tidak hanya terbentang di pesisir pantai, melainkan juga di kawasan hutan hujan tropisnya. Kelompok sadar wisata lokal kini telah menata jalur trekking aman lengkap dengan pemandu lokal menuju air terjun alami yang masih asri.\n\nProgram ekowisata berbasis masyarakat ini dirancang agar kelestarian hutan tetap terjaga sekaligus membuka lapangan kerja baru bagi pemuda desa.',
        '/images/news-airterjun.jpg',
        'Yuliana Soumokil',
        640,
        1,
        hoursAgo(8)
      ],
      [
        'Pesona Pasir Halus Pantai Ngurbloat Kepulauan Kei Mendunia',
        'pesona-pasir-halus-pantai-ngurbloat-kepulauan-kei-mendunia',
        'Budaya & Wisata',
        'Maluku Tenggara',
        'Pantai Ngurbloat dengan pasir sehalus tepung kembali masuk daftar destinasi bahari unggulan Indonesia Timur.',
        'MALUKU TENGGARA — Hamparan pasir putih sepanjang tiga kilometer di Pantai Ngurbloat, Kepulauan Kei, terus memikat fotografer dan pelancong dari berbagai negara. Pemerintah Kabupaten Maluku Tenggara bersinergi dengan pelaku pariwisata untuk menghadirkan kalender event budaya bahari sepanjang tahun.',
        '/images/news-kei.jpg',
        'Agus Renyaan',
        795,
        1,
        hoursAgo(10)
      ],
      [
        'Turnamen Sepak Bola Piala Maluku Muda Resmi Bergulir di Ambon',
        'turnamen-sepak-bola-piala-maluku-muda-resmi-bergulir-di-ambon',
        'Olahraga',
        'Ambon',
        'Sebanyak 24 tim muda dari kabupaten dan kota se-Maluku bersaing memperebutkan piala bergilir dan pembinaan atlet daerah.',
        'AMBON — Antusiasme penonton mewarnai laga pembuka Turnamen Sepak Bola Piala Maluku Muda. Ajang ini menjadi wadah pencarian bakat pesepak bola muda potensial dari Ambon, Buru, Kepulauan Aru, hingga Maluku Tenggara untuk dipersiapkan menuju kompetisi nasional.',
        '/images/vod-olahraga.jpg',
        'Fajar Tuasikal',
        512,
        1,
        hoursAgo(12)
      ]
    ];
    for (const a of articles) insertNews.run(...a);
  }

  // 7. Seed VOD Programs ("VIDEO ON DEMAND / PROGRAM UNGGULAN")
  const vodCount = db.prepare('SELECT COUNT(*) AS count FROM vod_programs').get().count;
  if (vodCount === 0) {
    const insertVod = db.prepare(`
      INSERT INTO vod_programs (title, category, duration, video_url, thumbnail_url, description, views, is_featured, sort_order)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const vods = [
      ['Suara Maluku', 'Talkshow', '32:15', '', '/images/news-banda.jpg', 'Program dialog inspiratif mengangkat suara dan aspirasi masyarakat kepulauan Maluku.', 2410, 1, 1],
      ['Dendang Maluku', 'Musik & Budaya', '28:40', '', '/images/vod-dendang.jpg', 'Sajian musik akustik, tifa, dan lagu-lagu daerah Maluku bersama musisi kebanggaan Ambon.', 3180, 1, 2],
      ['Jelajah Rempah', 'Dokumenter', '24:10', '', '/images/vod-rempah.jpg', 'Menelusuri jejak sejarah cengkeh dan pala di Kepulauan Maluku yang mendunia.', 1960, 1, 3],
      ['Pesona Kepulauan', 'Wisata', '19:45', '', '/images/news-pantai-liang.jpg', 'Eksplorasi keindahan pantai, teluk, dan terumbu karang terbaik dari Ambon hingga Kei.', 1720, 1, 4],
      ['Suara Rakyat', 'Berita Khusus', '41:20', '', '/images/sched-talkshow.jpg', 'Diskusi mendalam pembangunan maritim, pendidikan, dan ekonomi bersama narasumber ahli.', 1490, 1, 5],
      ['Arena Maluku', 'Olahraga', '15:30', '', '/images/vod-olahraga.jpg', 'Rangkuman pertandingan dan profil atlet berprestasi dari seluruh penjuru Maluku.', 1120, 1, 6]
    ];
    for (const v of vods) insertVod.run(...v);
  }

  // 8. Seed Live Radio & Podcast
  const radioCount = db.prepare('SELECT COUNT(*) AS count FROM radio_podcasts').get().count;
  if (radioCount === 0) {
    db.prepare(`
      INSERT INTO radio_podcasts (title, subtitle, host, audio_url, is_live, listeners)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(
      'LIVE RADIO & PODCAST',
      'Suara Ambon FM 98.4 • Dendang & Berita Sore',
      'Bung Andre & Kakak Siska',
      '',
      1,
      0
    );
  }

  // 9. Seed Playout Media Library (Clip Bin) & Channel 1 Rundown
  const mediaCount = db.prepare('SELECT COUNT(*) AS count FROM playout_media').get().count;
  if (mediaCount === 0) {
    const insertMedia = db.prepare(`
      INSERT INTO playout_media (filename, title, category, media_type, media_url, thumbnail_url, duration_sec)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);
    const clips = [
      ['id stasiun 2.mp4', 'ID Stasiun TV Maluku Online', 'Station ID', 'studio', '', '/images/studio-live.jpg', 20],
      ['Warta Maluku Malam.mp4', 'Warta Maluku Malam (Live Studio)', 'Berita', 'studio', '', '/images/studio-live.jpg', 45],
      ['Jejak Masa Silam Lukisan Purba.mp4', 'Jejak Masa Silam — Lukisan Purba Maluku', 'Dokumenter', 'studio', '', '/images/sched-banda-doc.jpg', 40],
      ['MALUKUPEDIA_SAPARUA DALAM RASA.mp4', 'MALUKUPEDIA: Saparua Dalam Rasa', 'Budaya', 'studio', '', '/images/vod-rempah.jpg', 35],
      ['MALUKUPEDIA - SEMPE.mp4', 'MALUKUPEDIA: Sempe & Kuliner Tradisional', 'Budaya', 'studio', '', '/images/news-banda.jpg', 35],
      ['PENYEJUK KALBU_MALUKU.mp4', 'Penyejuk Kalbu — Harmoni Pela Gandong', 'Religi', 'studio', '', '/images/news-gubernur.jpg', 45],
      ['PROMO - PESONA INDONESIA - MALUKU.mp4', 'Promo Pesona Indonesia — Pantai Liang & Kei', 'Promo', 'studio', '', '/images/news-pantai-liang.jpg', 25],
      ['DENDANG MALUKU_SPESIAL.mp4', 'Dendang Maluku — Musik Akustik Ambon', 'Musik', 'studio', '', '/images/vod-dendang.jpg', 40]
    ];
    for (const c of clips) insertMedia.run(...c);
  }

  const playoutItemCount = db.prepare('SELECT COUNT(*) AS count FROM playout_items').get().count;
  if (playoutItemCount === 0) {
    const mediaRows = db.prepare('SELECT * FROM playout_media ORDER BY id ASC').all();
    const insertItem = db.prepare(`
      INSERT INTO playout_items (media_id, filename, title, category, media_type, media_url, thumbnail_url, duration_sec, sort_order, status)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const byName = Object.fromEntries(mediaRows.map((m) => [m.filename, m]));
    const rundownNames = [
      'id stasiun 2.mp4',
      'Warta Maluku Malam.mp4',
      'id stasiun 2.mp4',
      'Jejak Masa Silam Lukisan Purba.mp4',
      'MALUKUPEDIA_SAPARUA DALAM RASA.mp4',
      'MALUKUPEDIA - SEMPE.mp4',
      'id stasiun 2.mp4',
      'PENYEJUK KALBU_MALUKU.mp4',
      'PROMO - PESONA INDONESIA - MALUKU.mp4',
      'DENDANG MALUKU_SPESIAL.mp4'
    ];
    rundownNames.forEach((fname, idx) => {
      const m = byName[fname] || mediaRows[idx % mediaRows.length];
      if (!m) return;
      const status = idx === 0 ? 'played' : idx === 1 ? 'playing' : 'queued';
      insertItem.run(m.id, m.filename, m.title, m.category, m.media_type, m.media_url, m.thumbnail_url, m.duration_sec, idx + 1, status);
    });
  }

  const stateRow = db.prepare('SELECT id FROM playout_state WHERE id = 1').get();
  if (!stateRow) {
    const firstPlaying = db.prepare("SELECT id FROM playout_items WHERE status = 'playing' ORDER BY sort_order ASC LIMIT 1").get()
      || db.prepare('SELECT id FROM playout_items ORDER BY sort_order ASC LIMIT 1').get();
    db.prepare(`
      INSERT INTO playout_state (id, channel_name, status, is_enabled, loop_playlist, current_item_id, started_at_ms, paused_offset_sec)
      VALUES (1, 'Channel 1', 'PLAYING', 1, 1, ?, ?, 0)
    `).run(firstPlaying ? firstPlaying.id : null, Date.now());
  }

  // 10. Seed vMix / OBS Inputs & YouTube/Facebook Live Outputs
  const biCount = db.prepare('SELECT COUNT(*) AS count FROM broadcast_inputs').get().count;
  if (biCount === 0) {
    const insIn = db.prepare(`
      INSERT INTO broadcast_inputs (name, software, input_mode, stream_key, source_url)
      VALUES (?, ?, ?, ?, ?)
    `);
    insIn.run('vMix / OBS Studio (RTMP Port 1935)', 'vmix', 'rtmp_ingest', 'vmix', '/live-hls/vmix/index.m3u8');
    insIn.run('vMix / OBS Virtual Camera (30fps HD)', 'obs', 'virtualcam', 'vmix-vcam', 'webrtc://vmix-vcam');
  }

  const boCount = db.prepare('SELECT COUNT(*) AS count FROM broadcast_outputs').get().count;
  if (boCount === 0) {
    const insOut = db.prepare(`
      INSERT INTO broadcast_outputs (platform, name, rtmp_url, stream_key, resolution, video_bitrate, is_enabled)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);
    insOut.run('youtube', 'YouTube Live — TV Maluku Online', 'rtmp://a.rtmp.youtube.com/live2', '', '1280x720', '2500k', 1);
    insOut.run('facebook', 'Facebook Live — TV Maluku Online', 'rtmps://live-api-s.facebook.com:443/rtmp/', '', '1280x720', '2500k', 1);
    insOut.run('custom', 'Server RTMP Cadangan / Multistream', 'rtmp://', '', '1280x720', '2500k', 0);
  }
}

function logActivity(admin, action, targetTable, detail = '') {
  try {
    const db = getDb();
    db.prepare(
      'INSERT INTO activity_logs (admin_id, admin_name, action, target_table, detail) VALUES (?, ?, ?, ?, ?)'
    ).run(admin ? admin.id : null, admin ? admin.full_name : 'System', action, targetTable, detail);
  } catch (err) {
    console.error('Activity log error:', err.message);
  }
}

module.exports = {
  DB_PATH,
  SCHEMA_PATH,
  getDb,
  initializeDatabase,
  hashPassword,
  verifyPassword,
  verifyPasswordAsync,
  slugify,
  logActivity
};

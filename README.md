# TV Maluku Online — Website TV Online & Database Admin CMS

Portal website **TV Maluku Online** (*Televisi Terpercaya Maluku*) berbasis **Node.js + Express + SQLite 3** lengkap dengan tampilan modern sesuai desain broadcast, Live Streaming TV, Berita Terbaru & Populer, Jadwal Tayang Harian (EPG), Video On Demand (VOD), Live Radio & Podcast, Regional Maluku, serta **Dashboard Admin & Database Explorer**.

## Fitur Utama

### 1. Website Publik (`http://localhost:3000`)
- **Live Streaming TV Player**: Mendukung siaran langsung **HLS (`.m3u8`)**, **YouTube Live**, **MP4**, serta mode **Studio Demo Interaktif** lengkap dengan badge `● LIVE`, jumlah penonton, jam WIT, dan running text lower-third dinamis.
- **Sedang Tayang / Jadwal Hari Ini (EPG)**: Daftar program harian dengan penanda program yang sedang tayang.
- **Berita Terbaru & Populer**: Grid berita 4 kolom dengan filter kategori, filter wilayah, pencarian, dan modal baca berita lengkap (penghitung views otomatis).
- **Live Radio & Podcast**: Kartu pemutar audio interaktif lengkap dengan animasi equalizer.
- **Video On Demand (VOD) / Program Unggulan**: Grid 3×2 program unggulan dengan modal pemutar video.
- **Regional Maluku**: Filter cepat berita per daerah (`Ambon`, `Maluku Tengah`, `Maluku Tenggara`, `SBT & SBB`, `Kepulauan Aru`, `Buru`, `Ternate`, `Banda`, `Kei`).

### 2. Panel Admin & Database CMS (`http://localhost:3000/admin`)
- **Autentikasi Aman**: Hashing password dengan `crypto.scrypt` + salt dan sesi token HTTP-only cookie (`admin_sessions`).
- **Kontrol Live Streaming**: Ubah judul, URL stream (`.m3u8`/YouTube/MP4), teks running ticker, upload poster studio, dan switch `ON AIR / OFF AIR`.
- **CRUD Lengkap**: Kelola **Berita** (dengan upload gambar), **Jadwal Tayang**, **Program VOD**, **Live Radio**, **Wilayah Regional**, **Pengaturan Situs**, dan **Akun Admin**.
- **SQLite Database Explorer & Backup**: Inspeksi langsung isi semua tabel database, lihat skema SQL, serta download backup `.sql` dan `.db`.
- **Audit Trail**: Pencatatan otomatis setiap aktivitas login, penambahan, perubahan, dan penghapusan data oleh admin.

## Akun Login Admin Default
| Role | Username | Password |
| :--- | :--- | :--- |
| Superadmin | `admin` | `admin123` |
| Editor Redaksi | `redaksi` | `redaksi123` |

## Cara Menjalankan

```bash
npm install
npm start
```

Lalu buka di browser:
- Website Utama: `http://localhost:3000`
- Dashboard Admin: `http://localhost:3000/admin`

## Struktur Tabel Database (`database/schema.sql`)
1. `admins` — Data akun admin & role (`superadmin`, `editor`, `operator`)
2. `admin_sessions` — Token sesi login admin
3. `live_streams` — Konfigurasi siaran langsung TV & running ticker
4. `schedules` — Jadwal tayang harian (EPG)
5. `news` — Artikel berita terbaru & populer
6. `vod_programs` — Daftar Video On Demand / Program Unggulan
7. `radio_podcasts` — Konfigurasi Live Radio & Podcast
8. `regions` — Daftar wilayah / regional Maluku
9. `site_settings` — Pengaturan umum website
10. `activity_logs` — Log aktivitas admin (audit trail)

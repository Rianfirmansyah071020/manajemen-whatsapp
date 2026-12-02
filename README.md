# wa-multi-gateway

Layanan gateway WhatsApp multi-akun berbasis Node.js, `whatsapp-web.js`, Express.js, SQLite (`better-sqlite3`), BullMQ/Redis (dengan fallback antrean in-memory per sesi), dan Socket.IO beserta Dashboard Admin multi-menu bergaya Bento Grid UI.

## Arsitektur dan Fitur Utama

- **Dual Authentication (Login Pengguna + `X-API-Key` Eksternal)**:
  - **Login Dashboard (`username` & `password`)**: Hash password memakai `crypto.scrypt` dengan random salt dan token sesi JWT HMAC-SHA256 dalam cookie `HttpOnly`, dilengkapi pembatas percobaan login gagal (rate limit 5 kali per 5 menit) serta banner pengingat jika admin masih memakai password bawaan (`admin12345`).
  - **Peran Admin dan Pengguna Biasa (Pola A + Pola B)**:
    - **Admin**: Mengelola semua pengguna, mengatur izin dan kuota sesi tiap pengguna, menugaskan pengguna ke akun WhatsApp tertentu (**Pola A**), mengelola seluruh sesi, pengaturan anti-bot dan gateway, audit log keamanan, serta pembersihan log.
    - **Pengguna Biasa**: Melihat dan mengoperasikan akun WhatsApp yang ditugaskan Admin sebagai `operator` (**Pola A**), mengelola buku kontak akun tersebut, serta dapat membuat dan mengelola akun WhatsApp miliknya sendiri sebagai `owner` sesuai kuota (**Pola B**).
  - **Integrasi Eksternal (`X-API-Key`)**: `MASTER_API_KEY` dan `api_key` unik tiap sesi (`wa_sk_...`) tetap berjalan penuh untuk integrasi sistem eksternal (SIMRS, bot, atau skrip backend).
- **Manajemen Kontak & Segmen Terisolasi Per-Akun (`contactController`)**:
  - Setiap akun WhatsApp (`session_id`) mengelola buku kontak pribadinya (`session_contacts`), label/segmen (`session_contact_tags`), atribut custom dinamis (`custom_fields_json`), impor CSV kolom bebas, sinkronisasi kontak WhatsApp (`client.getContacts()`), serta status **Opt-Out** otomatis saat penerima membalas kata kunci seperti `STOP` atau `BERHENTI`.
- **Template Fleksibel & Mesin Variasi Anti-Bot (`MessageComposerService`)**:
  - Mendukung variabel bebas apapun (`{{poli}}`, `{{dokter}}`), nilai default (`{{nama|Bapak/Ibu}}`), token waktu/konteks otomatis (`{{sapaan_waktu}}`, `{{tanggal_hari_ini}}`, `{{hari}}`, `{{nama_akun}}`), sintaks Spintax bersarang (`{Halo|Selamat {{sapaan_waktu}} {Bapak|Ibu}}`), serta rotasi **Multi-Varian Template** (`variants_json`) agar pesan tidak identik seperti bot.
  - Simulasi status mengetik manusia (_typing indicator_ `sendStateTyping()`), jeda acak anti-ban, cooldown batch per N pesan, dan dukungan Jam Kirim Aman (_Quiet Hours_).
- **Multi-Session Concurrency (`SessionManager`) & Antrean Per-Sesi (`QueueService`)**:
  - Mengelola banyak instance `Client` dengan `LocalAuth` terisolasi per `session_id`, penemuan grup WhatsApp (`@g.us`), batas refresh QR, dan _staggered auto-restore_.
  - Setiap akun memiliki antrean `concurrency: 1` (BullMQ atau fallback in-memory `Map`) dengan kontrol `pause`, `resume`, `drain`, serta batch cooldown dinamis.
- **Jadwal Campaign Massal & Berulang (`SchedulerService`)**:
  - Memproses pesan terjadwal satuan (`scheduled_messages`) maupun campaign massal (`scheduled_campaigns`) berbasis **Tag Kontak**, **Pilihan Kontak**, atau **CSV Kolom Bebas** dengan frekuensi **Sekali**, **Harian**, **Mingguan**, atau **Bulanan**, jeda toleransi reconnect (_grace window_), penghormatan _Quiet Hours_, serta log eksekusi per penerima (`scheduled_campaign_runs`).
- **Persistensi SQLite (`better-sqlite3`) & Webhook (`WebhookService`)**:
  - Mode WAL aktif untuk tabel operasional, pengiriman webhook bertanda tangan HMAC-SHA256 (`X-Webhook-Signature`), riwayat `webhook_logs`, serta endpoint uji ping (`webhook.test`).
- **Dashboard Multi-Menu & Aset Lokal Offline (`public/`)**:
  - 7 area kerja terstruktur (`Dasbor & Akun`, `Kirim & Broadcast`, `Kontak & Segmen`, `Riwayat & Antrean` beserta **Kotak Masuk Obrolan Dua Arah / Live Inbox**, `Template & Auto-Reply`, `Webhook & API`, dan `Sistem & Pengguna` khusus Admin) lengkap dengan drawer navigasi mobile ("Menu"), tema Terang/Gelap, serta komponen **Live Search (`LiveSelect`)** dengan dukungan keyboard penuh pada seluruh dropdown `<select>`.
  - Seluruh aset CSS Tailwind dan ikon Lucide dibundel secara lokal di `public/vendor/` sehingga berjalan penuh tanpa ketergantungan CDN internet.
- **Keamanan & Kuota Operasional**:
  - Pencabutan sesi JWT seketika lewat `token_version` saat password diubah atau user dinonaktifkan, pembatas laju request (`SlidingRateLimiter`), proteksi SSRF untuk URL webhook dan lampiran media, header keamanan HTTP, pembatas kuota kirim harian per sesi (`daily_limit`) maupun default sistem (`default_daily_limit`), log file rotasi harian (`logs/gateway-YYYY-MM-DD.log`), dan endpoint unduh backup database `.db`.

## Struktur Folder

```text
wa-multi-gateway/
├── DESIGN.md
├── public/
│   ├── vendor/
│   │   ├── tailwind.min.css
│   │   └── lucide.min.js
│   ├── index.html
│   └── js/
│       ├── app.js
│       ├── utils.js
│       ├── live-select.js
│       ├── target-picker.js
│       └── modules/       # api, auth, automation, contacts, history, home, integration, messaging, router, sessions, socket, state, system, ui
├── src/
│   ├── config/
│   │   ├── db.js
│   │   └── redis.js
│   ├── middlewares/
│   │   └── authMiddleware.js
│   ├── services/
│   │   ├── AuthService.js
│   │   ├── MessageComposerService.js
│   │   ├── SessionManager.js
│   │   ├── QueueService.js
│   │   ├── SchedulerService.js
│   │   └── WebhookService.js
│   ├── styles/
│   │   └── tailwind.css
│   ├── utils/
│   │   ├── logger.js
│   │   └── mediaStore.js
│   ├── controllers/
│   │   ├── authController.js
│   │   ├── userController.js
│   │   ├── sessionController.js
│   │   ├── contactController.js
│   │   ├── messageController.js
│   │   ├── automationController.js
│   │   └── systemController.js
│   ├── routes/
│   │   ├── authRoutes.js
│   │   ├── userRoutes.js
│   │   ├── sessionRoutes.js
│   │   ├── messageRoutes.js
│   │   ├── automationRoutes.js
│   │   └── systemRoutes.js
│   └── app.js
├── tests/
│   ├── audit-fixes.test.js
│   ├── contacts-campaigns.test.js
│   ├── gateway.test.js
│   ├── hardening-ops.test.js
│   ├── phases1-3.test.js
│   ├── public-registration.test.js
│   ├── rbac-auth.test.js
│   └── session-manager.test.js
├── .env.example
├── ecosystem.config.js
├── package.json
├── tailwind.config.js
└── README.md
```

## Instalasi dan Menjalankan Server

1. Pasang dependensi:

```bash
npm install
```

2. Salin konfigurasi contoh dan sesuaikan rahasia di `.env`:

```bash
cp .env.example .env
```

Pada Windows PowerShell:

```powershell
Copy-Item .env.example .env
```

Variabel autentikasi dan operasional penting di `.env`:

- `INITIAL_ADMIN_USERNAME` dan `INITIAL_ADMIN_PASSWORD`: Kredensial akun admin awal yang otomatis dibuat saat tabel `users` masih kosong. Segera ubah password melalui banner pengingat atau menu profil setelah login pertama.
- `AUTH_TOKEN_SECRET`: Kunci rahasia penandatangan token login dashboard.
- `DEFAULT_USER_MAX_SESSIONS`: Kuota bawaan jumlah akun WhatsApp milik sendiri bagi pengguna baru (`0` untuk tanpa batas).
- `ALLOW_PUBLIC_REGISTRATION`, `REGISTRATION_DEFAULT_CAN_CREATE`, dan `REGISTRATION_DEFAULT_MAX_SESSIONS`: Nilai awal kebijakan pendaftaran mandiri pengguna biasa melalui halaman `/register` (dapat diubah dinamis oleh Admin di panel Sistem & Pengguna).
- `MASTER_API_KEY`: Kunci master untuk integrasi aplikasi eksternal tingkat admin melalui header `X-API-Key`.
- `REDIS_ENABLED`: Ubah ke `false` untuk langsung menggunakan mode antrean in-memory saat Redis tidak dijalankan.
- `QUEUE_MIN_DELAY_MS` dan `QUEUE_MAX_DELAY_MS`: Nilai awal jeda anti-ban saat inisialisasi `gateway_settings` (dapat diubah dinamis oleh Admin dari menu **Sistem & Pengguna**).
- `SESSION_RESTORE_DELAY_MS`: Jeda milidetik antar pemulihan sesi saat startup (bawaan `4000`).
- `MAX_ACTIVE_SESSIONS`: Batas maksimum jumlah instance Chrome/Puppeteer aktif bersamaan (`0` untuk tanpa batas).
- `API_RATE_LIMIT_MAX`: Batas maksimal permintaan `/api` per menit per klien (`0` menonaktifkan pembatas).
- `TRUST_PROXY`: Mode trust proxy Express di belakang Nginx/Caddy/IIS (`loopback` secara bawaan; atur `1` atau `false` sesuai topologi).
- `CORS_ORIGIN`: Daftar origin CORS lintas-domain yang diizinkan (pisahkan dengan koma). Kosong = same-origin saja, `*` = tanpa kredensial, daftar eksplisit = kredensial diizinkan hanya untuk origin tersebut.
- `MEDIA_STORAGE_PATH`: Direktori penyimpanan lampiran media lokal yang dibagikan per referensi (`local://...`) dan dibersihkan otomatis saat retensi log berjalan (bawaan `./data/media`).
- `BLOCK_PRIVATE_WEBHOOKS`: Set ke `true` pada server publik untuk memblokir URL webhook/media ke IP LAN/localhost (bawaan `false` untuk memudahkan integrasi SIMRS intranet; alamat metadata cloud selalu diblokir).

3. (Opsional) Jika mengubah kelas Tailwind pada HTML/JS, bangun ulang bundel CSS offline:

```bash
npm run build:css
```

4. Jalankan server langsung atau via PM2 (wajib 1 instance fork untuk LocalAuth WhatsApp):

```bash
npm start
# atau dengan PM2:
pm2 start ecosystem.config.js
```

Buka `http://localhost:3000` untuk halaman beranda publik (`/`), `/register` untuk pendaftaran mandiri pengguna biasa, `/login` untuk masuk konsol, dan `/dashboard` untuk ruang kerja multi-akun.

## Referensi REST API

Endpoint terproteksi menerima cookie login `wa_gw_token`, header `Authorization: Bearer <token>`, atau header `X-API-Key` (`MASTER_API_KEY` / `api_key` sesi).

### Autentikasi (`/api/auth`)

- `POST /api/auth/login`: Login dengan `{ "username", "password" }`, menyetel cookie `HttpOnly` `wa_gw_token`.
- `POST /api/auth/register`: Registrasi mandiri pengguna biasa (`full_name`, `username`, `password`, `confirmPassword`) ketika fitur dibuka oleh Admin; langsung membuat user aktif ber-peran `user` dan menyetel cookie `wa_gw_token`.
- `POST /api/auth/logout`: Menghapus cookie sesi login.
- `GET /api/auth/status`: Memeriksa status login aktif beserta flag `usingDefaultPassword`, `registrationEnabled`, dan `registrationDefaults`.
- `GET /api/auth/me`: Mengambil profil pengguna aktif, kuota, dan daftar sesi yang dapat diakses.
- `POST /api/auth/change-password`: Mengubah password pengguna yang sedang login (`{ "currentPassword", "newPassword" }`).

### Manajemen Pengguna & Hak Akses (`/api/users`, Khusus Admin)

- `GET /api/users`: Daftar pengguna beserta sesi yang ditugaskan.
- `POST /api/users`: Buat pengguna baru (`username`, `full_name`, `password`, `role`, `can_create_sessions`, `max_sessions`, `is_active`, `session_assignments`).
- `PATCH /api/users/:userId`: Ubah profil, peran, kuota, reset password, atau penugasan sesi.
- `DELETE /api/users/:userId`: Hapus pengguna (admin aktif terakhir tidak dapat dihapus).
- `PUT /api/users/:userId/sessions`: Perbarui daftar akses sesi untuk pengguna tertentu.

### Manajemen Sesi, Kontak Per-Akun, Grup & Webhook (`/api/sessions`)

- `GET /api/sessions`, `POST /api/sessions`: Daftar atau buat akun WhatsApp baru.
- `GET /api/sessions/:sessionId`, `PATCH /api/sessions/:sessionId`, `DELETE /api/sessions/:sessionId`: Detail, ubah metadata/rotasi `api_key`, atau hapus sesi.
- `POST /api/sessions/:sessionId/start`, `POST /api/sessions/:sessionId/logout`, `GET /api/sessions/:sessionId/qr`: Kontrol siklus koneksi dan QR code.
- `GET /api/sessions/:sessionId/groups`: Ambil daftar grup WhatsApp tersimpan milik sesi (otomatis sinkron pertama kali jika sesi terhubung dan belum pernah disinkronkan).
- `POST /api/sessions/:sessionId/groups/sync`: Sinkronisasi ulang daftar grup WhatsApp (`@g.us`) dari akun terhubung ke penyimpanan sesi.
- `DELETE /api/sessions/:sessionId/groups/:groupId`, `DELETE /api/sessions/:sessionId/groups`, `POST /api/sessions/:sessionId/groups/bulk-delete`: Hapus satu grup, banyak grup terpilih (`{ groupIds }`), atau seluruh grup tersinkron milik sesi (`{ all: true }`).
- `GET /api/sessions/:sessionId/contacts`, `POST /api/sessions/:sessionId/contacts`, `PATCH /api/sessions/:sessionId/contacts/:contactId`, `DELETE /api/sessions/:sessionId/contacts/:contactId`: Kelola kontak, atribut custom (`custom_fields`), tag, dan status `is_opted_out` per akun.
- `DELETE /api/sessions/:sessionId/contacts`, `POST /api/sessions/:sessionId/contacts/bulk-delete`: Hapus banyak kontak terpilih (`{ contactIds }`) atau hapus semua kontak milik sesi tersebut (`{ all: true }`, opsional filter).
- `POST /api/sessions/:sessionId/contacts/import`: Impor massal kontak via JSON atau `csvText` kolom bebas ke akun sesi tertentu (otomatis mendeteksi pemisah `,` maupun `;` Excel Indonesia).
- `GET /api/sessions/:sessionId/contacts/export`: Ekspor buku kontak milik sesi menjadi file CSV ber-BOM UTF-8 dengan filter opsional (`q`, `tagId`, `optedOut`).
- `POST /api/sessions/:sessionId/contacts/bulk-action`: Aksi massal kontak terpilih (`add_tag`, `remove_tag`, `opt_out`, `opt_in`).
- `POST /api/sessions/:sessionId/contacts/sync`: Sinkronisasi kontak tersimpan langsung dari akun WhatsApp terhubung (`client.getContacts()`).
- `GET /api/sessions/:sessionId/tags`, `POST /api/sessions/:sessionId/tags`, `DELETE /api/sessions/:sessionId/tags/:tagId`: Kelola label/segmen kontak milik akun sesi terkait.
- `POST /api/sessions/:sessionId/webhook-test`, `GET /api/sessions/:sessionId/webhook-logs`: Uji ping webhook dan lihat log pengiriman HTTP.
- `GET /api/sessions/:sessionId/access`, `PUT /api/sessions/:sessionId/access`, `DELETE /api/sessions/:sessionId/access/:userId`: Atur daftar operator/owner per sesi (khusus Admin).

### Pengiriman, Broadcast & Kontrol Antrean (`/api/messages`)

- `POST /api/messages/send`: Kirim teks/media per sesi; mendukung `template_id`, `variables`, `compose`, `simulateTyping`, serta validasi kuota harian (`429`).
- `POST /api/messages/check-numbers`: Cek status registrasi nomor WhatsApp aktif via sesi terhubung (`sessionId` + `numbers`, hingga 50 nomor per request).
- `POST /api/messages/send-bulk`: Broadcast hingga 500 penerima via `contact_ids`, `recipients` (termasuk grup `@g.us`), `tag_id`, atau gabungan keduanya tanpa perlu CSV; otomatis melewati kontak `is_opted_out`, mendukung lampiran `mediaUrl`/`mediaBase64` terdeduplikasi di `mediaStore`, merotasi varian template, dan mengeksekusi Spintax.
- `GET /api/messages/logs`, `GET /api/messages/logs/export`, `POST /api/messages/retry/:logId`: Audit riwayat terpaginasi dengan filter rentang tanggal WIB (`dateFrom`/`dateTo`), ekspor CSV aman rumus hingga 5.000 baris, dan antrekan ulang pesan gagal (beserta media & cek kuota).
- `GET /api/messages/conversations`, `GET /api/messages/conversations/:peer`, `GET /api/messages/media/:logId`: Daftar percakapan terindeks `peer_key`, utas obrolan dua arah per kontak/grup beserta identitas pengirim grup (`sender_jid`), dan unduh aman lampiran media lokal per `logId`.
- `GET /api/messages/queues`, `POST /api/messages/queues/:sessionId/pause|resume|drain`: Statistik dan kendali antrean terisolasi per sesi.

### Otomasi: Template Multi-Varian, Auto-Reply, & Campaign Terjadwal (`/api`)

- `GET /api/templates`, `POST /api/templates`, `PUT /api/templates/:id`, `DELETE /api/templates/:id`: Kelola template fleksibel beserta array `variants`.
- `POST /api/templates/preview`: Uji acak beberapa variasi pesan hasil kombinasi token dinamis, Spintax, dan multi-varian.
- `GET /api/auto-replies`, `POST /api/auto-replies`, `PATCH /api/auto-replies/:id`, `DELETE /api/auto-replies/:id`: Balasan kata kunci otomatis (mendukung Spintax, variabel kontak, `media_url`, jendela jam aktif WIB `active_start`/`active_end`, serta `cooldown_seconds` per pengirim).
- `GET /api/campaigns`, `POST /api/campaigns`, `PUT /api/campaigns/:id`, `GET /api/campaigns/:id/runs`, `POST /api/campaigns/:id/pause|resume|cancel`, `DELETE /api/campaigns/:id`: Kelola dan edit campaign terjadwal ke banyak kontak maupun grup WA `@g.us` (`contacts` campuran, `tag`, atau `csv`) dengan frekuensi `once`, `daily`, `weekly`, atau `monthly` serta kepatuhan kuota harian.
- `GET /api/schedules`, `POST /api/schedules`, `POST /api/schedules/:id/cancel`, `DELETE /api/schedules/:id`: Endpoint penjadwal tunggal untuk kompatibilitas mundur.

### Administrasi Sistem (`/api/system`, Khusus Admin)

- `GET /api/system/metrics`: Metrik proses Node.js, mode Redis/BullMQ, jumlah instance browser aktif, ukuran database SQLite, tren lalu lintas 7 hari (`dailyChart`), dan ringkasan database.
- `GET /api/system/backup`: Unduh salinan database SQLite aktif secara aman via SQLite online backup API.
- `GET /api/system/settings`, `PUT /api/system/settings`: Pengaturan gateway, cooldown batch (`batch_cooldown_every`, `batch_cooldown_ms`), Jam Kirim Aman (`quiet_hours_enabled`, `quiet_hours_start`, `quiet_hours_end`), simulasi mengetik (`typing_simulation_enabled`), kuota harian default per sesi (`default_daily_limit`), serta auto opt-out (`auto_optout_enabled`, `auto_optout_keywords`).
- `GET /api/system/audit-logs`, `POST /api/system/logs/prune`: Audit log keamanan dan pemangkasan log retensi.

## Pengujian Otomatis

```bash
npm test
```

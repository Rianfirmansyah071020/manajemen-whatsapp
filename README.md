# wa-multi-gateway

Layanan gateway WhatsApp multi-akun berbasis Node.js (`24+`), `whatsapp-web.js` dan Meta WhatsApp Cloud API resmi (`v21.0`), Express.js, SQLite (`better-sqlite3`), BullMQ/Redis (dengan fallback antrean in-memory per sesi), dan Socket.IO beserta Dashboard Admin multi-menu offline-ready.

## Arsitektur & Fitur Utama

- **Dual Authentication & 4-Tier RBAC (`AuthService`, `authMiddleware`)**:
  - **Login Dashboard (`username` & `password`)**: Hash `crypto.scrypt` dengan salt acak, token JWT HMAC-SHA256 dalam cookie `HttpOnly` + perlindungan CSRF (`wa_gw_csrf` double-submit token & validasi `Sec-Fetch-Site` / `Origin`), lockout kegagalan login, pencabutan sesi perangkat per JTI, dan 2FA TOTP + kode pemulihan.
  - **Login API Key Tanpa Penyimpanan Plaintext (`POST /api/auth/login-key`)**: Menukarkan `MASTER_API_KEY` atau session API key menjadi cookie `HttpOnly` + CSRF cookie.
  - **4 Peran Sesi Tergranular (`owner`, `operator`, `agent`, `viewer`) + Scoped API Keys (`wa_uk_...`)**: Admin mengelola pengguna & kuota; akses sesi terbagi atas `viewer` (baca/analitik), `agent` (kotak masuk & balas pesan), `operator` (QR/kontak/otomasi/bulk), dan `owner` (kendali penuh termasuk drain antrean & rotasi key); Scoped API Keys mendukung pembatasan scope dan CIDR IPv4/IPv6 (`net.BlockList`).
- **Transport Driver Modular (`WwebjsDriver` & `CloudApiDriver`) + Proxy + Auto-Hibernasi**:
  - Mendukung driver **WhatsApp Web (`wwebjs`)** via Chromium `LocalAuth` terisolasi per sesi (opsional proxy HTTP/HTTPS/SOCKS4/SOCKS5 per sesi & autentikasi proxy, serta **Auto-Hibernasi Idle** untuk membebaskan RAM Chromium saat idle dan bangun otomatis saat ada pesan baru).
  - Mendukung driver **Meta WhatsApp Cloud API (`cloud_api`)** langsung melalui Graph API v21.0 tanpa browser Chromium, lengkap dengan webhook receiver bertanda tangan `X-Hub-Signature-256` di `/api/webhooks/meta-cloud/:sessionId`.
  - Mendukung pemisahan peran proses opsional via `GATEWAY_ROLE` (`all`, `api`, `worker` / `src/worker.js`) ketika Redis aktif.
- **Migrasi Skema Terversi (`migrator.js`) & Kinerja Database**:
  - Migrasi idempoten tercatat di tabel `schema_migrations`, indeks FTS5 trigram untuk pencarian kontak, serta tabel materialisasi `conversations` untuk daftar obrolan Inbox dan indikator SLA balasan secara instan.
- **Team Inbox Dua Arah, SLA & Mode Petugas (Human Handoff)**:
  - Filter SLA waktu tunggu balasan (`waitSeconds`), klaim penugasan operator, status tiket (`open`/`pending`/`resolved`), catatan internal tim, arsip/bisu chat, shortcut keyboard (`Ctrl+Enter` kirim, `Alt+Up/Down` pindah utas), dan **Mode Petugas (`human-handoff`)** yang menjeda bot/flow selama petugas melayani percakapan.
- **Chatbot Flow Multi-Langkah, Smart Auto-Reply & AI Fallback (`FlowEngineService`, `AutoReplySmartEngine`)**:
  - Builder alur percakapan JSON (`question`, `menu`, `http_lookup` untuk integrasi API SIMRS internal berproteksi SSRF, dan `handoff` eskalasi ke petugas).
  - Kamus sinonim cerdas dinamis (`smart_synonyms`) yang dapat dikelola dari dashboard, ditambah **Auto Opt-Out & Resubscribe** dengan balasan konfirmasi serta opsional **AI/LLM Webhook Fallback**.
- **Antrean Anti-Ban, Multi-Webhook Tahan Gagal & Backup Terenkripsi**:
  - Pengiriman pesan bertipe `text`, `mediaItems` (multi-media + validasi magic bytes), `vcard`, `location`, `poll`, `event`, dan `cron` 5-field WIB pada campaign terjadwal serta ekspor CSV log target.
  - Multi-endpoint webhook fan-out (`webhook_endpoints`), header anti-replay `X-Webhook-Timestamp` + `X-Webhook-Signature-V2` (kompatibel dengan `X-Webhook-Signature`), kompresi payload >16KB, dan antrean retry persisten di SQLite + Circuit Breaker.
  - Snapshot SQLite otomatis terjadwal (`BackupService`), kompresi gzip, enkripsi AES-256-GCM opsional (`cryptoStore`), retensi, dan restore aman dengan `PRAGMA integrity_check` + snapshot pra-restore.

## Struktur Folder Utama

```text
wa-multi-gateway/
├── scripts/
│   └── rotate-encryption-key.js  # Rotasi kunci DATA_ENCRYPTION_KEY secara atomik
├── public/
│   ├── vendor/                   # Aset offline Tailwind CSS, Lucide icons, SweetAlert2
│   ├── index.html                # Dashboard Bento Grid multi-menu (aksesibilitas & WCAG)
│   └── js/modules/               # api, auth, automation, contacts, history, home, integration, messaging, router, sessions, socket, state, system, ui
├── src/
│   ├── config/                   # db.js, redis.js
│   ├── db/                       # migrator, core, schema, users, sessions, messages, contacts, automation, tokens, maintenance
│   ├── middlewares/              # authMiddleware.js (4-tier RBAC, CIDR, CSRF), compressionMiddleware.js
│   ├── routes/                   # auth, user, session, group, message, automation, system, webhookIngress
│   ├── controllers/              # auth, user, session, contact, group, message, automation, system
│   ├── services/
│   │   ├── drivers/              # WaTransportAdapter, WwebjsDriver, CloudApiDriver
│   │   ├── AuthService.js
│   │   ├── AutoReplySmartEngine.js
│   │   ├── BackupService.js
│   │   ├── FlowEngineService.js
│   │   ├── MessageComposerService.js
│   │   ├── QueueService.js
│   │   ├── SchedulerService.js
│   │   ├── SessionManager.js
│   │   └── WebhookService.js
│   ├── utils/                    # cryptoStore, csvStream, errorSanitizer, logger (AsyncLocalStorage/JSON), mediaStore, openapiSpec
│   ├── app.js                    # Express API, Socket.IO, Prometheus /metrics, probes & startup role
│   └── worker.js                 # Dedicated headless worker role (GATEWAY_ROLE=worker)
├── tests/                        # Suite pengujian node:test terintegrasi
├── Dockerfile
├── docker-compose.yml
├── ecosystem.config.js
└── package.json
```

## Instalasi & Menjalankan

1. Pasang dependensi:

```bash
npm install
```

2. Salin `.env.example` ke `.env` dan isi rahasia unik (`DATA_ENCRYPTION_KEY`, `AUTH_TOKEN_SECRET`, `MASTER_API_KEY`, dll.). Lihat komentar lengkap di `.env.example`.

3. Jalankan server atau kontainer Docker:

```bash
npm start
# atau mode terpisah API + Worker (memerlukan Redis):
# GATEWAY_ROLE=api node src/app.js
# GATEWAY_ROLE=worker node src/worker.js
# atau Docker Compose:
docker compose up -d --build
```

Untuk membangun ulang CSS Tailwind setelah mengubah kelas HTML/JS:

```bash
npm run build:css
```

Untuk merotasi `DATA_ENCRYPTION_KEY`:

```bash
node scripts/rotate-encryption-key.js --old-key="<KUNCI_LAMA>" --new-key="<KUNCI_BARU>" --dry-run
node scripts/rotate-encryption-key.js --old-key="<KUNCI_LAMA>" --new-key="<KUNCI_BARU>"
```

## Ringkasan API Baru & Terupgrade

Spesifikasi lengkap interaktif tersedia langsung di `/api/docs/openapi.json`, `/api/docs/postman.json`, serta tab **Webhook & API** pada dashboard:

- **Auth & Sesi**: `POST /api/auth/login-key`, `POST /api/sessions` / `PATCH /api/sessions/:sessionId` (`driver_type`, `driver_config`, `idle_hibernate_minutes`), `GET/POST /api/sessions/:sessionId/webhooks`, `PATCH/DELETE /api/sessions/:sessionId/webhooks/:endpointId`, `GET/POST /api/webhooks/meta-cloud/:sessionId`.
- **Inbox & Handoff**: `GET /api/messages/conversations?sla=unanswered_5m|unanswered_15m|handoff`, `POST /api/messages/conversations/:peer/handoff`.
- **Otomasi & Campaign**: `GET/POST /api/flows`, `PUT/DELETE /api/flows/:id`, `GET/POST /api/smart-synonyms`, `PUT/DELETE /api/smart-synonyms/:id`, `GET /api/campaigns/:id/runs/export`, recurrence `cron` (`cron_expression`).
- **Backup & Observability**: `GET /api/system/backups`, `POST /api/system/backups/run`, `POST /api/system/backups/restore`, Prometheus metrics `GET /metrics`, probes `/api/livez` dan `/api/readyz`, serta header korelasi `X-Request-Id`.

## Pengujian Otomatis

```bash
npm test
```

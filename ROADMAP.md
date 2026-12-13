# Roadmap

Ide pengembangan berikutnya, diurutkan menurut dampak. Setiap item bisa
dikerjakan sendiri-sendiri.

## Integrasi email nyata

- [x] **Inbound**: handler `email()` untuk Cloudflare Email Routing sudah ada
  (dibagi dengan endpoint HTTP `/inbound`); tinggal mengaktifkan Email Routing
  di dashboard untuk domain produksi.
- [x] **Outbound**: bila binding `send_email` tersedia, `messages/send`
  mengirim lewat Cloudflare; tanpa binding pesan hanya disimpan
  (`delivered: false`). Aktifkan binding di `wrangler.toml` bila domain sudah
  punya Email Routing.
- [x] **DNS & verifikasi domain**: endpoint record DNS (SPF/DMARC/verifikasi) dan
  verifikasi otomatis via DoH (TXT token atau MX Cloudflare).
- **DKIM milik sendiri**: saat ini outbound memakai DKIM Cloudflare Email Routing.

## Multi-tenancy & keamanan

- [x] Organisasi/tenant di atas API key (tabel organizations, key punya organization_id, domain & inbox terisolasi per organisasi).
- [x] Rate limiting per API key (fixed window di D1, `RATE_LIMIT_PER_MINUTE`).
- [x] Expiry & scope API key (`*`, `read`, `write`); rotasi = buat key baru lalu hapus yang lama.
- [x] Autentikasi request inbound (verifikasi signature provider): `POST /inbound`
  mewajibkan header `Mgent-Signature` (`t=<ts>,v1=<hex>`, HMAC-SHA256 atas
  `<ts>.<body>`) bila `INBOUND_SIGNING_SECRET` di-set; signature kedaluwarsa
  (toleransi 5 menit) ditolak. Jalur `email()` Cloudflare Email Routing sudah
  terautentikasi oleh Cloudflare sehingga tidak memerlukan signature.

## Fitur produk

- [x] Pencarian tersimpan & filter lanjutan (label, tanggal, thread): filter
  `labels`/`from`/`to`/`subject`/`before`/`after`/`thread_id` dan `q` pada list
  pesan, plus saved search per inbox (`/v0/inboxes/:id/searches`).
- [x] Lampiran penuh: isi lampiran inbound dan outbound disimpan ke bucket dengan
  metadata asli (nama, tipe, ukuran), bisa diunduh langsung atau lewat signed URL
  (`/v0/inboxes/:id/messages/:msgId/attachments/:attId/url`).
- [x] Scheduled send: worker cron memproses `scheduled_for`. Kegagalan
  pengiriman dicatat di tabel `scheduled_failures` (attempt, error, waktu retry)
  dan dicoba ulang dengan backoff eksponensial (maks 1 jam, 8 percobaan);
  `POST /scheduled` menjalankan proses yang sama secara manual.
- [x] Webhook: retry dengan backoff, event delivery log, signing yang konsisten
  (`src/lib/signature.ts` dipakai semua jalur pengiriman, termasuk inbound).
- [x] Export/import mailbox (JSONL lewat `/messages/export` dan `/messages/import`).

## Kualitas

- [x] Test untuk `src/middleware/auth.ts` dan jalur S3 `StorageService`
  (sekarang 98% dan 100% baris).
- Coverage ambang minimum di CI (mis. 70%).
- `npm audit` di CI; perbarui dependensi yang rentan.
- [x] E2E dengan `wrangler dev` di CI (miniflare) selain unit test
  (`npm run test:e2e`, D1 lokal di direktori sementara).

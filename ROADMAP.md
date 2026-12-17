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
- [x] **DKIM milik sendiri**: `src/services/dkim.ts` menandatangani MIME mentah
  (relaxed/relaxed, RSA-SHA256) dengan kunci `DKIM_PRIVATE_KEY` + `DKIM_SELECTOR`;
  outbound mengirim `EmailMessage` mentah lewat binding `send_email`, dan record
  TXT `v=DKIM1` tersedia lewat `GET /v0/domains/:id/dns` setelah public key
  didaftarkan (`PATCH /v0/domains/:id`). Tanpa kunci, tetap memakai DKIM
  Cloudflare. Buat kunci dengan `scripts/generate-dkim-key.mjs`.
  Penerima `cc`/`bcc` ikut dimasukkan ke dalam envelope SMTP pada jalur bertanda
  tangan (header `Cc` saja tidak mengalamatkan siapa pun), `bcc` tidak pernah
  masuk ke pesan, dan `messages/send` menyimpan serta mengirimkan `cc`/`bcc`.

## Multi-tenancy & keamanan

- [x] Organisasi/tenant di atas API key (tabel organizations, key punya organization_id, domain & inbox terisolasi per organisasi).
- [x] Isolasi tenant ditegakkan di semua jalur API: `migrations/010_tenant_isolation.sql`
  menambahkan `organization_id` ke `inboxes` dan `webhooks` (backfill mengikuti
  domain pemilik), setiap route men-gate `:inboxId`, webhook, dan API key dengan
  organisasi pemanggil — termasuk route nested messages/threads/drafts/searches
  yang sebelumnya hanya mencocokkan `inboxId` dari URL — pembuatan webhook
  memvalidasi `inbox_ids` milik tenant, key baru mewarisi organisasi pembuatnya
  (list dan delete key pun per-organisasi), dan inbox yang diprovision otomatis
  dari email masuk mengikuti organisasi domainnya. Duplikat nama domain dan URL
  webhook tetap unik global karena constraint di skema.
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
- [x] Lampiran draft: `GET /v0/inboxes/:id/drafts/:draftId/attachments/:attId`
  mengunduh isi lampiran draft (konten draft disimpan inline sebagai base64,
  jadi tanpa putaran bucket). Setiap lampiran kini punya `id` yang dibuat
  server saat create/update dan dipertahankan saat PATCH; unduhan jatuh ke
  nama berkas untuk draft yang tersimpan sebelum ada `id`.
- [x] Scheduled send: worker cron memproses `scheduled_for`. Kegagalan
  pengiriman dicatat di tabel `scheduled_failures` (attempt, error, waktu retry)
  dan dicoba ulang dengan backoff eksponensial (maks 1 jam, 8 percobaan);
  `POST /scheduled` menjalankan proses yang sama secara manual.
- [x] Webhook: retry dengan backoff, event delivery log, signing yang konsisten
  (`src/lib/signature.ts` dipakai semua jalur pengiriman, termasuk inbound).
- [x] Export/import mailbox (JSONL lewat `/messages/export` dan `/messages/import`).
- [x] Webhook `message.sent`: setiap pengiriman keluar yang berhasil (`send`,
  `reply`, `reply-all`, `forward`, kirim draft, dan scheduled send) mengantrekan
  event `message.sent` ke `WEBHOOK_QUEUE` untuk webhook yang berlangganan pada
  inbox tersebut, dengan payload `send: { inboxId, threadId, messageId,
  timestamp, recipients }` (termasuk `cc`/`bcc`); pesan yang hanya disimpan
  (tanpa binding `send_email`) atau yang pengirimannya gagal tidak menghasilkan
  event. Pengantrean tidak pernah menggagalkan request pengiriman, dan
  pengantrean lewat antrian membuat konsumen (retry + delivery log) dipakai di
  jalur keluar.
- [x] Webhook `domain.verified`: status domain berubah menjadi `verified` —
  lewat `POST /v0/domains/:id/verify` saat rekaman DNS cocok (TXT kepemilikan
  atau MX Email Routing) maupun lewat `PATCH /v0/domains/:id` — mengantrekan
  event ke `WEBHOOK_QUEUE` dengan payload `domain: { domain, domainId, status,
  verifiedAt, method }`. Hanya transisi ke `verified` yang memancarkan event
  (verifikasi ulang domain yang sudah `verified` diam); cakupan webhook tanpa
  `inbox_ids` atau yang diikat ke inbox pada domain itu menerimanya, webhook
  terputus dilewati, dan kegagalan queue dicatat tanpa menggagalkan request.
- [x] Paginasi list: `next_page_token` sebelumnya selalu kosong (placeholder
  `undefined` di `DatabaseService`), jadi klien tidak pernah bisa halaman
  lanjut. Kini `page_token` berjalan di `/v0/inboxes`,
  `/v0/inboxes/:id/messages`, `/v0/inboxes/:id/threads` dan hasil saved search
  memakai keyset cursor opaque (`src/lib/pagination.ts`) dengan tie-break id,
  sehingga halaman tidak pernah melewatkan atau mengulang baris walau
  `created_at`/`last_message_at` sama; token rusak dijawab `400`.

## Bug yang diketahui

- [x] `reply-all` dan `forward` sudah diimplementasikan penuh seperti `reply`:
  `reply-all` membangun MIME dengan penerima asli (sender + semua penerima
  kecuali inbox sendiri, plus `cc` tambahan) beserta `In-Reply-To`/
  `References`, `forward` membuat thread baru ber-subjek `Fwd:` dan menyalin
  lampiran aslinya; keduanya menyimpan pesan dan mengirim lewat binding
  `send_email` dengan respons `{ message_id, thread_id, delivered }`. `reply`
  juga ikut dikirim dan kini menerima `cc`.

## Kualitas

- [x] Test untuk `src/middleware/auth.ts` dan jalur S3 `StorageService`
  (sekarang 98% dan 100% baris).
- [x] Coverage ambang minimum di CI: 70% baris/statement, 60% fungsi, 55% cabang di `vitest.config.ts`; CI menjalankan `npm run test:coverage`.
- [x] `npm audit` di CI; 0 kerentanan pada dependensi produksi (vitest sudah diperbarui karena advisory tinypool).
- [x] E2E dengan `wrangler dev` di CI (miniflare) selain unit test
  (`npm run test:e2e`, D1 lokal di direktori sementara).
- [x] Skill OpenCode untuk repo ini: `mailgent`, `mailgent-agent`, `mailgent-deploy`
  di `.opencode/skills/`, dipetakan di `AGENTS.md` dan divalidasi
  `npm run check:skills` di CI.

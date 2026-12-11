# Roadmap

Ide pengembangan berikutnya, diurutkan menurut dampak. Setiap item bisa
dikerjakan sendiri-sendiri.

## Integrasi email nyata

- **Inbound**: sambungkan Cloudflare Email Routing ke worker (`email()`
  handler menerima `EmailMessage`), bukan endpoint HTTP `/inbound`.
- **Outbound**: kirim email lewat provider SMTP/API (mis. Resend, Postmark,
  Amazon SES) - saat ini `messages/send` hanya menyimpan pesan.
- **DKIM/SPF/DMARC**: generate pasangan kunci per domain, tampilkan record DNS
  yang dibutuhkan, verifikasi otomatis status domain.

## Multi-tenancy & keamanan

- Organisasi/tenant di atas API key (saat ini semua key satu scope).
- Rate limiting per API key (middleware berbasis Durable Object atau KV).
- Rotasi & expiry API key, scope per key (read-only, admin).
- Autentikasi request inbound (verifikasi signature provider).

## Fitur produk

- Pencarian tersimpan & filter lanjutan (label, tanggal, thread).
- Lampiran penuh: penyimpanan ke bucket, download via signed URL.
- Scheduled send: worker cron memproses `scheduled_for`.
- Webhook: retry dengan backoff, event delivery log, signing yang konsisten
  (`src/lib/signature.ts` vs salinan lokal di `email-inbound.ts`).
- Export/import mailbox.

## Kualitas

- Test untuk `src/middleware/auth.ts` dan jalur S3 `StorageService`
  (saat ini ~31% dan ~42%).
- Coverage ambang minimum di CI (mis. 70%).
- `npm audit` di CI; perbarui dependensi yang rentan.
- E2E dengan `wrangler dev` di CI (miniflare) selain unit test.

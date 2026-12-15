---
name: Mailgent API
description: Call a deployed Mailgent HTTP API - authentication, inboxes, messages, search, drafts, threads, domains, webhooks and attachments. Use when writing curl/fetch/SDK examples, building a client or integration, verifying webhooks, or debugging requests against a Mailgent deployment. Gunakan saat memakai API Mailgent.
---

# Mailgent API

Base URL: `https://mailgent.ibraramdan376.workers.dev` (production) or
`http://localhost:8787` (`npm run dev`). Everything is under `/v0` except
`/health` and `/inbound`.

`references/endpoints.md` has the complete endpoint table.

## Authentication

```bash
curl -s "$BASE/v0/inboxes" -H "Authorization: Bearer $MAILGENT_API_KEY"
```

- Keys look like `mg_<64 hex>`; only the hash is stored, so the value is shown
  once at creation.
- Create one with `POST /v0/auth/api-keys`:
  `{ "name": "agent", "scopes": ["*"], "expiresAt": "2027-01-01" }`.
  On a fresh deployment the **first** key needs no auth; after that the call
  requires an existing key.
- Scopes: `*` (full), `read` (GET/HEAD), `write` (everything else). A missing
  permission is `403`.
- `GET /v0/auth/me` returns the organization id and key id.
- Rate limit: 120 requests/minute per key by default
  (`RATE_LIMIT_PER_MINUTE`). Over the limit: `429` with `Retry-After`.

## Conventions

- Errors: `{ "name": "Error" | "ValidationError" | "RateLimitError",
  "message"?: string, "errors"?: [{ "field", "message" }] }`.
- Lists take `limit` (max 100, default 20), `ascending=true`, and return
  `{ count, limit, data }`.
- Dates accept ISO 8601 or epoch milliseconds.
- A message needs `text` and/or `html`.
- Inboxes on a non-default domain require a verified domain of the same
  organization. `mailgent.local` is the default domain.

## Endpoint map

| Resource | Endpoints |
| --- | --- |
| Auth | `GET /v0/auth/me`, `GET/POST /v0/auth/api-keys`, `DELETE /v0/auth/api-keys/:id` |
| Inboxes | `GET/POST /v0/inboxes`, `GET/PATCH/DELETE /v0/inboxes/:id` |
| Domains | `GET/POST /v0/domains`, `GET/PATCH/DELETE /v0/domains/:id`, `GET /v0/domains/:id/dns`, `POST /v0/domains/:id/verify` |
| Messages | list/search/send/reply/reply-all/forward/get/raw/patch/delete, `export`, `import`, attachment download and signed URL |
| Searches | `GET/POST /v0/inboxes/:id/searches`, `GET/DELETE /v0/inboxes/:id/searches/:sid`, `GET .../:sid/messages` |
| Threads | `GET /v0/inboxes/:id/threads`, `GET .../threads/search`, `GET/PATCH/DELETE .../threads/:tid` |
| Drafts | `GET/POST /v0/inboxes/:id/drafts`, `GET/PATCH/DELETE .../:did`, `POST .../:did/send` |
| Webhooks | `GET/POST /v0/webhooks`, `GET/PATCH/DELETE /v0/webhooks/:id`, `GET /v0/webhooks/:id/deliveries` |

## Recipes

### Create an inbox

```bash
curl -s -X POST "$BASE/v0/inboxes" \
  -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' \
  -d '{"username":"agent","domain":"example.com"}'
```

The domain must already be registered and `verified`; otherwise `400`.

### Send a message

```bash
curl -s -X POST "$BASE/v0/inboxes/$INBOX/messages/send" \
  -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' \
  -d '{"to":["you@example.org"],"subject":"Hello","text":"Hi from Mailgent"}'
```

Response: `{ "message_id", "thread_id", "delivered" }`. `delivered` is `false`
when the deployment has no `send_email` binding: the message is stored and
visible in the inbox, but Cloudflare did not send it.

Add `"scheduledFor":"2026-12-16T09:00:00Z"` to queue it; the cron sends it
within 5 minutes of that time.

### List, filter and search

```bash
# newest first
curl -s "$BASE/v0/inboxes/$INBOX/messages?limit=50" -H "Authorization: Bearer $KEY"

# full-text + filters (all filters are ANDed)
curl -s "$BASE/v0/inboxes/$INBOX/messages?q=invoice&labels=sent&from=billing@&after=2026-01-01" \
  -H "Authorization: Bearer $KEY"

# dedicated FTS endpoint
curl -s "$BASE/v0/inboxes/$INBOX/messages/search?q=invoice" -H "Authorization: Bearer $KEY"
```

Filters: `q`, `labels` (repeatable or comma-separated, all must match), `from`,
`to`, `subject`, `before`, `after`, `thread_id`.

### Saved searches

```bash
curl -s -X POST "$BASE/v0/inboxes/$INBOX/searches" \
  -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' \
  -d '{"name":"Invoices","query":"invoice","from":["billing@"],"after":"2026-01-01"}'

curl -s "$BASE/v0/inboxes/$INBOX/searches/$SEARCH/messages" \
  -H "Authorization: Bearer $KEY"
```

### Export and import a mailbox

```bash
curl -s "$BASE/v0/inboxes/$INBOX/messages/export" -H "Authorization: Bearer $KEY" -o mailbox.jsonl
curl -s -X POST "$BASE/v0/inboxes/$INBOX/messages/import" \
  -H "Authorization: Bearer $KEY" --data-binary @mailbox.jsonl
```

JSONL, one message per line, oldest first. Import is idempotent: messages that
already exist are skipped, threads and replies are re-linked, and attachments
are copied when still present in the bucket.

### Attachments

```bash
# download through the API
curl -s "$BASE/v0/inboxes/$INBOX/messages/$MSG/attachments/$ATT" \
  -H "Authorization: Bearer $KEY" -o file.pdf

# or get a pre-signed URL (60..86400 seconds, default 3600)
curl -s "$BASE/v0/inboxes/$INBOX/messages/$MSG/attachments/$ATT/url?expires_in=600" \
  -H "Authorization: Bearer $KEY"
```

### Webhooks

```bash
curl -s -X POST "$BASE/v0/webhooks" \
  -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' \
  -d '{"url":"https://example.org/hook","eventTypes":["message.received","message.sent"]}'
```

The response includes the signing `secret` (shown once). Each delivery sends:

```
Mgent-Signature: t=<unix-seconds>,v1=<hex>
Mgent-Timestamp: <unix-seconds>
```

Verify HMAC-SHA256 over `<timestamp>.<raw body>` with the secret and compare in
constant time; reject timestamps older than a few minutes. Events:
`message.received`, `message.received.spam`, `message.received.blocked`,
`message.received.unauthenticated`, `message.sent`, `message.delivered`,
`message.bounced`, `message.complained`, `message.rejected`,
`domain.verified`. Failures retry with backoff and are visible in
`GET /v0/webhooks/:id/deliveries`.

### Inbound over HTTP

`POST /inbound` with a raw RFC 822 body. When `INBOUND_SIGNING_SECRET` is set,
send `Mgent-Signature: t=<ts>,v1=<hex>` over `<ts>.<body>`; unsigned or stale
requests get `401`. Cloudflare Email Routing deliveries do not need it.

### Domain verification

```bash
curl -s -X POST "$BASE/v0/domains" -H "Authorization: Bearer $KEY" \
  -H 'Content-Type: application/json' -d '{"name":"example.com"}'

curl -s "$BASE/v0/domains/$DOMAIN_ID/dns" -H "Authorization: Bearer $KEY"   # records to publish
curl -s -X POST "$BASE/v0/domains/$DOMAIN_ID/verify" -H "Authorization: Bearer $KEY"
```

`GET /dns` returns the TXT verification token, SPF/DMARC hints and the DKIM
record when a public key is registered. Verification also succeeds when
Cloudflare MX records are already present.

## Notes

- The production API key for this deployment is in
  `/home/boxd/mailgent-production.key` (mode 600). Never print or commit it.
- All resources are scoped to the API key's organization; a key cannot see or
  use another organization's domains/inboxes.
- A deleted domain with inboxes returns `409`.

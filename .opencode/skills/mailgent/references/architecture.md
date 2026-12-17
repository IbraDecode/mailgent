# Architecture

## HTTP request

```
Client --Bearer key--> Worker (Hono)
                         |-> rate-limit middleware (D1 counter, 120/min/key)
                         |-> auth middleware (hash key, check expiry + scopes,
                         |                    set apiKey + identity on context)
                         |-> route module (src/api/*)
                         |-> DatabaseService (D1)
                         `-> StorageService (S3) for bodies/attachments
```

Errors are JSON: `{ "name": "Error" | "ValidationError" | "RateLimitError",
"message"?: string, "errors"?: [{ "field", "message" }] }`.

## Inbound email

Two entry points share `processInboundEmail()`:

1. Cloudflare Email Routing calls `email(message, env)` in `src/index.ts`
   (already authenticated by Cloudflare).
2. `POST /inbound` accepts a raw RFC 822 body; when `INBOUND_SIGNING_SECRET` is
   set it requires `Mgent-Signature: t=<ts>,v1=<hex>`.

Processing:

1. Parse the MIME message (`src/services/mime.ts`): headers, text, HTML,
   attachments, references/in-reply-to.
2. Resolve the inbox by recipient. A verified domain auto-provisions any
   recipient (`src/handlers/email-inbound.ts`); an unknown domain is a 404 and
   `email()` rejects it.
3. Put the raw body in S3 (`messages/<messageId>`) and attachments in
   `attachments/<messageId>/<attachmentId>/<filename>`.
4. Insert the thread (or reuse one by references/subject) and the message.
5. Dispatch `message.received` (or `.spam`) webhooks to `WEBHOOK_QUEUE`.

## Outbound email

`POST /v0/inboxes/:id/messages/send`:

1. Build the MIME body (`EmailService.buildEmail`).
2. Store the raw body and outbound attachments in S3.
3. Insert the message with the `sent` (or `scheduled`) label.
4. If the `SEND_EMAIL` binding exists, send through Cloudflare Email Routing
   (optionally DKIM-signed with `DKIM_PRIVATE_KEY`); the response carries
   `delivered: true`. Without the binding the message is stored and
   `delivered: false`.
5. Dispatch `message.sent`.

Scheduled messages stay in D1 until the cron (`*/5 * * * *`) or
`POST /scheduled` calls `processScheduled()`.

## Webhooks

```
event -> WEBHOOK_QUEUE.send(...) -> queue() consumer
       -> fetch(webhook.url, Mgent-Signature, Mgent-Timestamp)
       -> webhook_deliveries row (status, attempts, error)
       -> on failure: retry with exponential backoff, then DLQ
```

`max_retries = 5`, DLQ `mailgent-webhooks-dlq`, consumer batch 10 / 5 s.

## Cron

Every 5 minutes: deliver due scheduled messages and drafts, retrying failures
with exponential backoff (capped at 1 hour, 8 attempts) and recording them in
`scheduled_failures`.

## Data model

| Table | Purpose |
| --- | --- |
| `organizations` | Tenant boundary; a default organization always exists |
| `api_keys` | Hashed keys, scopes, expiry, `organization_id`, last use |
| `domains` | Registered domains, status, verification token, DKIM public key, `organization_id` |
| `inboxes` | `username@domain`, display name, client id |
| `threads` | Conversation grouping, subject, labels |
| `messages` | Message metadata, direction, labels, S3 key, attachments JSON, `scheduled_for` |
| `messages_fts` | FTS5 index over subject/body/sender for search |
| `drafts` | Draft messages and their attachments |
| `saved_searches` | Named filter sets per inbox (`params` JSON) |
| `webhooks` | URL, event types, inbox filter, secret, status |
| `webhook_events` | Queued event payloads |
| `webhook_deliveries` | Delivery log: status, attempts, response, error |
| `rate_limits` | Fixed-window counters per key hash |
| `scheduled_failures` | Failed scheduled sends with attempt/retry time |

## Storage layout

```
messages/<messageId>                                  raw RFC 822
attachments/<messageId>/<attachmentId>/<filename>     attachment bytes
```

`StorageService` also produces pre-signed URLs for attachment downloads
(`expires_in` 60..86400 s, default 3600).

## Auth and tenancy

- API keys are random `mg_<64 hex>`; only the SHA-256 hash is stored.
- Scopes: `*`, `read` (GET/HEAD), `write`; optional `expiresAt`.
- The first key can be created unauthenticated on a fresh deployment; once a
  key exists, `POST /v0/auth/api-keys` requires one.
- `identity = { scopeType: 'organization', scopeId, organizationId, apiKeyId }`.
- Domains are listed/created within the caller's organization; an inbox on a
  non-default domain must belong to a verified domain of that organization.

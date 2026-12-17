# Endpoint reference

Base URL: `/v0` unless noted. All routes need
`Authorization: Bearer <key>` except `POST /v0/auth/api-keys` on a deployment
with no keys yet, `GET /health`, and `POST /inbound` (signature instead when
configured).

## Health

| Method | Path | Notes |
| --- | --- | --- |
| GET | `/health` | `{ status: 'ok', version }`, no auth |

## Auth

| Method | Path | Body / notes |
| --- | --- | --- |
| GET | `/v0/auth/me` | `{ scope_type, scope_id, organization_id, api_key_id }` |
| GET | `/v0/auth/api-keys` | `?limit=`; never returns the key value |
| POST | `/v0/auth/api-keys` | `{ name, scopes?, expiresAt? }`; returns `key` once |
| DELETE | `/v0/auth/api-keys/:id` | Cannot delete the key making the call |

## Inboxes

| Method | Path | Body / notes |
| --- | --- | --- |
| GET | `/v0/inboxes` | `?limit=&ascending=` |
| POST | `/v0/inboxes` | `{ username, domain?, displayName?, clientId? }` |
| GET | `/v0/inboxes/:id` | |
| PATCH | `/v0/inboxes/:id` | `{ displayName?, clientId? }` |
| DELETE | `/v0/inboxes/:id` | |

`domain` defaults to `mailgent.local`; any other domain must be registered and
verified for the caller's organization.

## Domains

| Method | Path | Body / notes |
| --- | --- | --- |
| GET | `/v0/domains` | `?limit=&ascending=` |
| POST | `/v0/domains` | `{ name }` |
| GET | `/v0/domains/:id` | |
| PATCH | `/v0/domains/:id` | `{ status?, dkimPublicKey? }` (`pending`, `verified`, `disabled`) |
| DELETE | `/v0/domains/:id` | `409` while inboxes use it |
| GET | `/v0/domains/:id/dns` | Records to publish: TXT token, SPF/DMARC hints, DKIM |
| POST | `/v0/domains/:id/verify` | Checks DNS over DoH (TXT token or Cloudflare MX) |

## Messages

All paths are `/v0/inboxes/:inboxId/...`.

| Method | Path | Body / notes |
| --- | --- | --- |
| GET | `/messages` | `q`, `labels`, `from`, `to`, `subject`, `before`, `after`, `thread_id`, `limit`, `ascending` |
| GET | `/messages/search` | `q` (required), `limit` |
| GET | `/messages/export` | JSONL attachment, oldest first |
| POST | `/messages/import` | Raw JSONL body |
| GET | `/messages/:messageId` | Full message with bodies/attachments |
| GET | `/messages/:messageId/raw` | Raw RFC 822 |
| POST | `/messages/send` | `{ to, cc?, bcc?, subject, text?|body?, html?, attachments?, scheduledFor? }` |
| POST | `/messages/:messageId/reply` | `{ text?|body?, html?, cc?, attachments?, labels? }` |
| POST | `/messages/:messageId/reply-all` | Same; `to` is the original sender plus everyone on the message except this inbox |
| POST | `/messages/:messageId/forward` | `{ to, text?|body?, html?, attachments?, labels? }`, new thread, original attachments copied |
| PATCH | `/messages/:messageId` | `{ labels?, isRead? }` |
| DELETE | `/messages/:messageId` | |
| GET | `/messages/:messageId/attachments/:attachmentId` | Download bytes |
| GET | `/messages/:messageId/attachments/:attachmentId/url` | `?expires_in=60..86400`, default 3600 |

Send response: `{ message_id, thread_id, delivered }`. Without the
`send_email` binding, `delivered` is `false` but the message is stored.
`reply`, `reply-all` and `forward` build, store and deliver the same way and
return the same shape.

## Saved searches

| Method | Path | Body / notes |
| --- | --- | --- |
| GET | `/v0/inboxes/:id/searches` | |
| POST | `/v0/inboxes/:id/searches` | `{ name, query?, labels?, from?, to?, subject?, before?, after?, threadId? }` |
| GET | `/v0/inboxes/:id/searches/:sid` | |
| GET | `/v0/inboxes/:id/searches/:sid/messages` | Runs the saved search |
| DELETE | `/v0/inboxes/:id/searches/:sid` | |

## Threads

| Method | Path | Body / notes |
| --- | --- | --- |
| GET | `/v0/inboxes/:id/threads` | `?limit=&ascending=` |
| GET | `/v0/inboxes/:id/threads/search` | `q` |
| GET | `/v0/inboxes/:id/threads/:tid` | Thread with its messages |
| PATCH | `/v0/inboxes/:id/threads/:tid` | `{ labels? }` |
| DELETE | `/v0/inboxes/:id/threads/:tid` | |
| GET | `/v0/inboxes/:id/threads/:tid/attachments/:aid` | Download |

## Drafts

| Method | Path | Body / notes |
| --- | --- | --- |
| GET | `/v0/inboxes/:id/drafts` | |
| POST | `/v0/inboxes/:id/drafts` | `{ to?, cc?, bcc?, subject?, text?|body?, html?, sendAt? }` |
| GET | `/v0/inboxes/:id/drafts/:did` | |
| PATCH | `/v0/inboxes/:id/drafts/:did` | Same fields |
| DELETE | `/v0/inboxes/:id/drafts/:did` | |
| POST | `/v0/inboxes/:id/drafts/:did/send` | Sends now; request body is optional (`{ to? }`); `400` if the draft is empty |
| GET | `/v0/inboxes/:id/drafts/:did/attachments/:aid` | Download |

## Webhooks

| Method | Path | Body / notes |
| --- | --- | --- |
| GET | `/v0/webhooks` | |
| POST | `/v0/webhooks` | `{ url, eventTypes, inboxIds? }`; returns `secret` once |
| GET | `/v0/webhooks/:id` | |
| PATCH | `/v0/webhooks/:id` | `{ url?, eventTypes?, inboxIds?, status? }` |
| DELETE | `/v0/webhooks/:id` | |
| GET | `/v0/webhooks/:id/deliveries` | Delivery log: status, attempts, response, error |

Event types: `message.received`, `message.received.spam`,
`message.received.blocked`, `message.received.unauthenticated`, `message.sent`,
`message.delivered`, `message.bounced`, `message.complained`,
`message.rejected`, `domain.verified`.

Delivery headers:

```
Content-Type: application/json
Mgent-Signature: t=<unix-seconds>,v1=<hex hmac-sha256 of "<ts>.<body>">
Mgent-Timestamp: <unix-seconds>
```

## Inbound and maintenance

| Method | Path | Notes |
| --- | --- | --- |
| POST | `/inbound` | Raw RFC 822; `Mgent-Signature` required when `INBOUND_SIGNING_SECRET` is set |
| POST | `/scheduled` | Runs the same delivery pass as the cron |
| POST | `/process-webhooks` | Drains the webhook queue over HTTP (testing/ops) |

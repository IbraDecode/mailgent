<img width="2000" height="500" alt="image" src="https://github.com/user-attachments/assets/97c8a480-f5e2-42cd-9557-3d52741888c5" />

# Mailgent

> Open-source email infrastructure for AI agents, running on **Cloudflare Workers**. Send, receive, and act upon emails — no SaaS dependency, no servers to manage.

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.0-3178C6?logo=typescript&logoColor=white)](./src)
[![Cloudflare Workers](https://img.shields.io/badge/Cloudflare-Workers%20%2B%20D1%20%2B%20R2-F38020?logo=cloudflare&logoColor=white)](./SETUP.md)

**Jump to:** [Quick Start](#quick-start) · [Features](#features) · [API](#api) · [Architecture](#architecture) · [Install](#install) · [Development](#development)

---

## Contents

- [Features](#features)
- [Quick Start](#quick-start)
- [Install](#install)
- [API](#api)
- [Architecture](#architecture)
- [Development](#development)
- [Project Layout](#project-layout)

## Features

| Feature | What you get | Deep dive |
|---|---|---|
| **API-First** | RESTful API with SDK compatibility | [below](#api) |
| **Cloudflare-Native** | Built on Workers, D1, R2, Queues | [SETUP.md](./SETUP.md) |
| **Agent-Friendly** | Extracted reply content, no quoted history | [below](#reply-reconstruction) |
| **Self-Hosted** | No servers to manage, no SaaS dependency | Below |
| **Webhook Events** | Real-time notifications for incoming/outgoing emails | [below](#webhooks) |
| **Scheduled Sending** | Queue emails for future delivery | Coming soon |

## Quick Start

### Prerequisites

- Node.js 18+
- Wrangler CLI (`npm install -g wrangler`)
- Cloudflare account with Workers, D1, R2 enabled

### Install

```bash
npm install
```

### Configure Cloudflare resources

```bash
# Create D1 database
wrangler d1 create mailgent-db

# Create R2 bucket
wrangler r2 bucket create mailgent-storage

# Create Queue (optional, for async webhooks)
wrangler queues create mailgent-webhooks
```

Update `wrangler.toml` with your database ID and bucket name. See [SETUP.md](./SETUP.md) for detailed configuration.

### Run

```bash
npm run db:migrate    # Apply D1 migrations
npm run dev           # Start dev server
```

### Create your first inbox

```bash
# Create an API key first
curl -X POST http://localhost:8787/v0/auth/api-keys \
  -H "Content-Type: application/json" \
  -d '{"name": "my-first-key"}'

# Create an inbox
curl -X POST http://localhost:8787/v0/inboxes \
  -H "Authorization: Bearer YOUR_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"username": "my-agent", "domain": "example.com"}'
```

## Install

See [SETUP.md](./SETUP.md) for full Cloudflare setup instructions including:
- D1 database creation and migrations
- R2 bucket configuration
- Queue setup (optional)
- Email routing configuration

## API

Base URL: `/v0`

### Authentication

All API endpoints require authentication via Bearer token:

```bash
curl -H "Authorization: Bearer your-api-key" https://your-worker.workers.dev/v0/inboxes
```

> **Note**: API keys are only shown once at creation. Store them securely!

### Pagination

List endpoints (`/v0/inboxes`, `/v0/inboxes/:id/messages`,
`/v0/inboxes/:id/threads` and the results of a saved search) return
`next_page_token` whenever more rows exist. Send it back as `page_token` to
fetch the following page:

```bash
curl -H "Authorization: Bearer $KEY" \
  'https://your-worker.workers.dev/v0/inboxes?limit=20&page_token=...'
```

The token is an opaque keyset cursor over the list's sort order (ties broken by
id), so pages never overlap or skip rows even when several rows share a
timestamp. `limit` caps at 100, `ascending=true` reverses the order, and a
malformed token is answered with `400` instead of silently restarting at page
one.

### Inbound email

`POST /inbound` accepts a raw RFC 822 message. When the deployment sets
`INBOUND_SIGNING_SECRET`, the request must include an `Mgent-Signature` header
(`t=<timestamp>,v1=<hex>`, an HMAC-SHA256 of `<timestamp>.<raw body>`) and
unsigned, tampered or expired signatures get a `401`. Without the secret the
endpoint is open, so set it whenever `/inbound` is reachable from the internet.
Cloudflare Email Routing deliveries through the worker's `email()` handler are
already authenticated by Cloudflare and do not need a signature.

### Inboxes

| Method | Path | Purpose |
|--------|------|---------|
| `GET` | `/v0/inboxes` | List all inboxes |
| `POST` | `/v0/inboxes` | Create inbox |
| `GET` | `/v0/inboxes/:id` | Get inbox details |
| `PATCH` | `/v0/inboxes/:id` | Update inbox |
| `DELETE` | `/v0/inboxes/:id` | Delete inbox |

### Domains

A non-default inbox domain must be registered and verified first.

| Method | Path | Purpose |
|--------|------|---------|
| `GET` | `/v0/domains` | List domains |
| `POST` | `/v0/domains` | Register a domain |
| `GET` | `/v0/domains/:id` | Get domain details |
| `PATCH` | `/v0/domains/:id` | Update status (`pending`, `verified`, `disabled`) |
| `DELETE` | `/v0/domains/:id` | Delete a domain (409 while inboxes use it) |

### Messages

| Method | Path | Purpose |
|--------|------|---------|
| `GET` | `/v0/inboxes/:id/messages` | List messages |
| `GET` | `/v0/inboxes/:id/messages/search` | Search messages |
| `POST` | `/v0/inboxes/:id/messages/send` | Send email |
| `POST` | `/v0/inboxes/:id/messages/:msgId/reply` | Reply to message |
| `POST` | `/v0/inboxes/:id/messages/:msgId/reply-all` | Reply all |
| `POST` | `/v0/inboxes/:id/messages/:msgId/forward` | Forward message |
| `GET` | `/v0/inboxes/:id/messages/:msgId` | Get message |
| `GET` | `/v0/inboxes/:id/messages/:msgId/raw` | Get raw email |
| `GET` | `/v0/inboxes/:id/messages/:msgId/attachments/:attId` | Download an attachment |
| `GET` | `/v0/inboxes/:id/messages/:msgId/attachments/:attId/url` | Pre-signed attachment URL (`expires_in`, default 3600s) |
| `GET` | `/v0/inboxes/:id/messages/export` | Export the mailbox as JSONL |
| `POST` | `/v0/inboxes/:id/messages/import` | Import a mailbox from JSONL |
| `DELETE` | `/v0/inboxes/:id/messages/:msgId` | Delete message |

`GET /v0/inboxes/:id/messages` accepts advanced filters (repeatable or
comma-separated): `labels` (all must match), `from`, `to`, `subject`,
`before`/`after` (ISO date or epoch ms), `thread_id`, and `q` to combine a
full-text query with the filters.

The export endpoint returns one message per line, oldest first. Import accepts
that JSONL, keeps thread grouping and re-links replies, copies bodies and
attachments that still exist in the bucket (rebuilding the raw body from the
extracted text otherwise), and skips messages already imported, so importing
the same file twice is idempotent.

`send` accepts `cc` and `bcc`; both are stored on the message and delivered.
`bcc` is carried by the SMTP envelope only and never written into the message,
so blind copies stay invisible to the other recipients.

`reply`, `reply-all` and `forward` build, store and deliver the outgoing
message like `send` does, returning `{ message_id, thread_id, delivered }`.
`reply-all` addresses the original sender and every recipient except the
inbox itself, plus any `cc` you add; `forward` starts a new thread with a
`Fwd:` subject and carries the original attachments into it.

### Saved Searches

Named filter sets stored per inbox. A saved search takes the same filters as
the messages list (`query`, `labels`, `from`, `to`, `subject`, `before`,
`after`, `threadId`) and can be run again at any time.

| Method | Path | Purpose |
|--------|------|---------|
| `GET` | `/v0/inboxes/:id/searches` | List saved searches |
| `POST` | `/v0/inboxes/:id/searches` | Create a saved search |
| `GET` | `/v0/inboxes/:id/searches/:id` | Get a saved search |
| `GET` | `/v0/inboxes/:id/searches/:id/messages` | Run a saved search |
| `DELETE` | `/v0/inboxes/:id/searches/:id` | Delete a saved search |

### Threads

| Method | Path | Purpose |
|--------|------|---------|
| `GET` | `/v0/inboxes/:id/threads` | List threads |
| `GET` | `/v0/inboxes/:id/threads/:id` | Get thread with messages |
| `PATCH` | `/v0/inboxes/:id/threads/:id` | Update thread labels |
| `DELETE` | `/v0/inboxes/:id/threads/:id` | Delete thread |

### Drafts

| Method | Path | Purpose |
|--------|------|---------|
| `GET` | `/v0/inboxes/:id/drafts` | List drafts |
| `POST` | `/v0/inboxes/:id/drafts` | Create draft |
| `GET` | `/v0/inboxes/:id/drafts/:id/attachments/:id` | Download a draft attachment (by id or filename) |
| `POST` | `/v0/inboxes/:id/drafts/:id/send` | Send draft (no request body needed) |

Drafts and messages accept `body` as an alias for `text`. Sending a draft that
has no `text`, `html` or attachments returns `400` instead of sending an empty
message, and a missing or malformed JSON body returns `400`, never `500`.

### Webhooks

| Method | Path | Purpose |
|--------|------|---------|
| `GET` | `/v0/webhooks` | List webhooks |
| `POST` | `/v0/webhooks` | Register webhook |
| `GET` | `/v0/webhooks/:id` | Get webhook |
| `GET` | `/v0/webhooks/:id/deliveries` | Delivery log (audit + retry history) |
| `PATCH` | `/v0/webhooks/:id` | Update webhook |
| `DELETE` | `/v0/webhooks/:id` | Delete webhook |

### Auth

| Method | Path | Purpose |
|--------|------|---------|
| `GET` | `/v0/auth/me` | Get current identity |
| `GET` | `/v0/auth/api-keys` | List API keys |
| `POST` | `/v0/auth/api-keys` | Create API key |
| `DELETE` | `/v0/auth/api-keys/:id` | Delete API key |

### Webhook Events

Webhooks can subscribe to these event types:

| Event | Description |
|-------|-------------|
| `message.received` | New email received |
| `message.received.spam` | Spam email received |
| `message.received.blocked` | Email blocked before delivery |
| `message.received.unauthenticated` | Email that failed authentication |
| `message.sent` | Email successfully sent |
| `message.delivered` | Email delivered confirmation |
| `message.bounced` | Email bounced |
| `message.complained` | Spam complaint |
| `message.rejected` | Email rejected |
| `domain.verified` | Domain became ready for mail |

Three of them are emitted today: `message.received` when inbound mail is
stored; `message.sent` whenever an outbound send actually succeeds — `send`,
`reply`, `reply-all`, `forward`, sending a draft and the scheduled cron (a
message that is only stored, with no `send_email` binding, or whose send fails,
produces no event); and `domain.verified` when a domain's status becomes
`verified`, either because the DNS check passed (`POST /v0/domains/:id/verify`)
or because an operator set `status: verified` over `PATCH`. Only webhooks
subscribed to the event and scoped to the inbox are notified — for
`domain.verified` that means a webhook with no inbox scope or one pinned to an
inbox on that domain — and only a transition into `verified` emits the event,
so re-verifying an already verified domain stays quiet. Events travel through
the `mailgent-webhooks` queue, so the API never waits on your endpoint and
failures are retried with backoff by the queue consumer.

### Reply Reconstruction

Mailgent extracts the new reply content and strips quoted history from incoming emails, giving AI agents clean context without the noise of previous conversation threads.

### Webhooks

Real-time notifications for email events. Configure webhook endpoints to receive events when emails are received, sent, bounced, or complained about.

## Architecture

```
┌─────────────────────────────────────────────────────────────┐
│                    Cloudflare Workers                       │
├─────────────────────────────────────────────────────────────┤
│  API Server (Hono)                                          │
│  ├─ /v0/inboxes/*                                           │
│  ├─ /v0/inboxes/:id/messages/*                              │
│  ├─ /v0/webhooks/*                                          │
│  └─ /v0/auth/*                                              │
├─────────────────────────────────────────────────────────────┤
│  Handlers                                                   │
│  ├─ Email Inbound (Workers Email Routing)                   │
│  └─ Webhook Queue Consumer                                  │
├─────────────────────────────────────────────────────────────┤
│  Services                                                   │
│  ├─ Database (D1) - Metadata, indexes                       │
│  ├─ Storage (R2) - Email bodies, attachments                │
│  ├─ Email - Building/parsing                                │
│  └─ Quote - Reply reconstruction                            │
└─────────────────────────────────────────────────────────────┘
```

### Cloudflare Resources

- **D1 Database**: Stores inboxes, messages, threads, webhooks
- **R2 Bucket**: Stores raw email bodies and attachments
- **Queues**: Webhook dispatch queue (optional)

## Development

```bash
# Install dependencies
npm install

# Run type checking
npm run typecheck

# Run linting
npm run lint

# Run tests
npm test

# Build for production
npm run build

# Apply D1 migrations
npm run db:migrate

# Start dev server
npm run dev
```

## Project Layout

```
mailgent/
├── src/
│   ├── api/           # API route handlers
│   ├── handlers/      # Email inbound, webhook queue
│   ├── services/      # Database, storage, email, quote
│   ├── middleware/    # Auth middleware
│   ├── lib/           # Utilities, signature
│   ├── types/         # TypeScript types
│   └── index.ts       # Worker entry point
├── migrations/        # D1 schema
├── test/              # Unit and integration tests
├── wrangler.toml      # Cloudflare configuration
└── package.json
```

## License

[MIT](./LICENSE) © 2026 Ran Aroussi

---

Built with [Hono](https://hono.dev) + Cloudflare Workers

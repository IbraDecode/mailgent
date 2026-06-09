<img width="2000" height="500" alt="image" src="https://github.com/user-attachments/assets/97c8a480-f5e2-42cd-9557-3d52741888c5" />

# Mailgent

**Open-source email infrastructure for AI agents, running on Cloudflare Workers.**

Mailgent provides API-first email inboxes that allow autonomous agents to send, receive, and act upon emails — without requiring a SaaS subscription or cloud dependency.

> **Note**: This is an early-stage project. The API is designed for 80%+ compatibility with [AgentMail](https://www.agentmail.to), allowing for easy migration.

## Features

- **API-First**: RESTful API with drop-in SDK compatibility
- **Cloudflare-Native**: Built on Workers, D1, R2, and Queues
- **Agent-Friendly**: Extracted reply content (no quoted history)
- **Self-Hosted**: No servers to manage, no SaaS dependency
- **Webhook Events**: Real-time notifications for incoming/outgoing emails
- **Scheduled Sending**: Queue emails for future delivery

## Quick Start

### Prerequisites

- Node.js 18+
- Wrangler CLI (`npm install -g wrangler`)
- Cloudflare account with Workers, D1, and R2 enabled

### Setup

1. **Clone and install dependencies:**
```bash
npm install
```

2. **Configure Cloudflare resources:**
```bash
# Create D1 database
wrangler d1 create mailgent-db

# Create R2 bucket
wrangler r2 bucket create mailgent-storage

# Create Queue (optional, for async webhooks)
wrangler queues create mailgent-webhooks

# Update wrangler.toml with your database ID and bucket name
# See SETUP.md for detailed configuration instructions
```

3. **Run migrations:**
```bash
npm run db:migrate
```

4. **Start development server:**
```bash
npm run dev
```

5. **Create an API key:**
```bash
# Via the API
curl -X POST http://localhost:8787/v0/auth/api-keys \
  -H "Content-Type: application/json" \
  -d '{"name": "my-first-key"}'
```

> **Tip**: For full Cloudflare setup instructions, see [SETUP.md](./SETUP.md)

## API Reference

Base URL: `/v0`

### Authentication

All API endpoints (except email inbound) require authentication via Bearer token:

```bash
curl -H "Authorization: Bearer your-api-key" https://your-worker.workers.dev/v0/inboxes
```

> **Note**: API keys are only shown once at creation. Store them securely!

### Endpoints

| Method | Endpoint | Description |
|--------|----------|-------------|
| **Inboxes** |||
| `GET` | `/v0/inboxes` | List all inboxes |
| `POST` | `/v0/inboxes` | Create inbox |
| `GET` | `/v0/inboxes/:id` | Get inbox details |
| `PATCH` | `/v0/inboxes/:id` | Update inbox |
| `DELETE` | `/v0/inboxes/:id` | Delete inbox |
| **Messages** |||
| `POST` | `/v0/inboxes/:id/messages/send` | Send email |
| `POST` | `/v0/inboxes/:id/messages/:msgId/reply` | Reply to message |
| `POST` | `/v0/inboxes/:id/messages/:msgId/reply-all` | Reply all |
| `POST` | `/v0/inboxes/:id/messages/:msgId/forward` | Forward message |
| `GET` | `/v0/inboxes/:id/messages` | List messages |
| `GET` | `/v0/inboxes/:id/messages/search` | Search messages |
| `GET` | `/v0/inboxes/:id/messages/:msgId` | Get message |
| `GET` | `/v0/inboxes/:id/messages/:msgId/raw` | Get raw email |
| `DELETE` | `/v0/inboxes/:id/messages/:msgId` | Delete message |
| **Threads** |||
| `GET` | `/v0/inboxes/:id/threads` | List threads |
| `GET` | `/v0/inboxes/:id/threads/:id` | Get thread with messages |
| `PATCH` | `/v0/inboxes/:id/threads/:id` | Update thread labels |
| `DELETE` | `/v0/inboxes/:id/threads/:id` | Delete thread |
| **Drafts** |||
| `GET` | `/v0/inboxes/:id/drafts` | List drafts |
| `POST` | `/v0/inboxes/:id/drafts` | Create draft |
| `POST` | `/v0/inboxes/:id/drafts/:id/send` | Send draft |
| **Webhooks** |||
| `POST` | `/v0/webhooks` | Register webhook |
| `GET` | `/v0/webhooks` | List webhooks |
| `GET` | `/v0/webhooks/:id` | Get webhook |
| `PATCH` | `/v0/webhooks/:id` | Update webhook |
| `DELETE` | `/v0/webhooks/:id` | Delete webhook |
| **Auth** |||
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
| `message.sent` | Email successfully sent |
| `message.delivered` | Email delivered confirmation |
| `message.bounced` | Email bounced |
| `message.complained` | Spam complaint |
| `domain.verified` | Domain verification complete |

### SDK Usage

**TypeScript:**
```typescript
import { AgentMailClient } from 'mailgent';

const client = new AgentMailClient({
  apiKey: process.env.MAILGENT_API_KEY,
  baseUrl: 'https://your-worker.workers.dev',
});

// Create inbox
const inbox = await client.inboxes.create({
  username: 'my-agent',
  domain: 'example.com',
});

// Send email
await client.inboxes.messages.send(inbox.id, {
  to: 'recipient@example.com',
  subject: 'Hello',
  text: 'This is a test email.',
});

// Reply to message
await client.inboxes.messages.reply(inbox.id, messageId, {
  text: 'Thanks for your message!',
});
```

**Python:**
```python
from mailgent import AgentMail

client = AgentMail(api_key=os.getenv("MAILGENT_API_KEY"))

# Create inbox
inbox = client.inboxes.create(username="my-agent", domain="example.com")

# Send email
client.inboxes.messages.send(
    inbox_id=inbox.id,
    to="recipient@example.com",
    subject="Hello",
    text="This is a test email.",
)
```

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

## Configuration

### Environment Variables

| Variable | Description |
|----------|-------------|
| `MGENT_VERSION` | Version string (auto-set) |
| `MGENT_INITIAL_API_KEY` | Initial API key hash |

### Cloudflare Resources

- **D1 Database**: Stores inboxes, messages, threads, webhooks
- **R2 Bucket**: Stores raw email bodies and attachments
- **Queues**: Webhook dispatch queue (optional)

## Development

```bash
# Run tests
npm test

# Type checking
npm run typecheck

# Lint
npm run lint

# Build
npm run build
```

## Project Structure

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

## Status

**Roadmap:**

- [x] Project scaffolding
- [x] D1 schema
- [x] Core API endpoints
- [x] Email parsing/building
- [x] Reply quote reconstruction
- [x] Webhook system
- [ ] Attachment support
- [ ] Scheduled sending
- [ ] Full-text search
- [ ] SDKs (TS, Python)
- [ ] Documentation

## License

MIT

---

Built with [Hono](https://hono.dev) + Cloudflare Workers

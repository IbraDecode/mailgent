# MailGent PRD

**Status**: Draft  
**Last Updated**: 2025-06-09

---

## 1. Concept & Vision

**MailGent** is an open-source, self-hosted email infrastructure for AI agents. It provides API-first email inboxes that allow autonomous agents to send, receive, and act upon emails — without requiring a SaaS subscription or cloud dependency.

Think of it as "AgentMail, but you run it yourself."

**Guiding Principles:**
- **Drop-in compatible**: 80%+ API parity with AgentMail for easy migration
- **Cloudflare-native**: Built on Workers, D1, R2, and Queues — no servers to manage
- **Agent-friendly**: Extracted reply content (no quoted history), structured metadata
- **Self-hosted only**: No multi-tenancy, no billing, no OTP flows. Single-org deployment.

---

## 2. Target Users

- Developers building AI agents that need email capabilities
- Teams running self-hosted LLM stacks (LangGraph, AutoGen, custom agents)
- Organizations with compliance/data-residency requirements
- Hobbyists and researchers experimenting with agentic email workflows

**Not targeted:**
- SaaS providers needing multi-tenant email infrastructure
- Teams without Cloudflare access

---

## 3. Architecture

### Stack
- **Runtime**: Cloudflare Workers (TypeScript)
- **Database**: Cloudflare D1 (SQLite metadata, indexes)
- **Storage**: Cloudflare R2 (email bodies, attachments)
- **Email Sending**: Cloudflare Email Workers (transactional email)
- **Email Receiving**: Inbound via Cloudflare Email Routing → Worker handler
- **Background Jobs**: Cloudflare Queues (webhook dispatch, scheduled sends)

### Data Flow

```
INBOUND EMAIL
  Cloudflare Email Routing
        ↓
  Workers Email Handler
        ↓
  Parse → Extract Headers → Store in R2 → Write to D1
        ↓
  Dispatch Webhooks (via Queue)

OUTBOUND EMAIL
  API Request
        ↓
  Workers API Handler
        ↓
  Cloudflare Email Workers (send)
        ↓
  Update D1 (message status) → Dispatch Webhooks

WEBHOOK DISPATCH
  Cloudflare Queue
        ↓
  Queue Consumer Worker
        ↓
  POST to registered URLs → Track failures → Disconnect after 5 failures
```

---

## 4. API Design

### Base URL
```
/v0/*
```

### Authentication
- `X-API-Key` header (Bearer token)
- API keys stored as SHA-256 hashes in D1
- Single-org, no per-resource scoping needed (simplified from AgentMail)

### Response Format

**Success:**
```json
{
  // Resource-specific fields
}
```

**Error:**
```json
{
  "name": "ErrorName",
  "message": "Human-readable description"
}
```

**Validation Error:**
```json
{
  "name": "ValidationError",
  "errors": [
    { "field": "to", "message": "At least one recipient required" }
  ]
}
```

### Pagination
- `limit`: Max items per page (default: 20, max: 100)
- `page_token`: Opaque cursor for next page
- Response includes `next_page_token` if more exist

---

## 5. Endpoint Reference

### Parity Target: 85%

| Category | Endpoint | AgentMail Parity | Notes |
|----------|----------|------------------|-------|
| **Inboxes** | | | |
| | `POST /v0/inboxes` | ✅ Full | Create inbox with username/domain |
| | `GET /v0/inboxes` | ✅ Full | List with pagination |
| | `GET /v0/inboxes/:id` | ✅ Full | Get inbox details |
| | `PATCH /v0/inboxes/:id` | ✅ Full | Update display_name, metadata |
| | `DELETE /v0/inboxes/:id` | ✅ Full | Soft delete to trash |
| **Messages** | | | |
| | `POST /v0/inboxes/:id/messages/send` | ✅ Full | Send with to/cc/bcc/subject/text/html/attachments |
| | `POST /v0/inboxes/:id/messages/:msgId/reply` | ✅ Full | Reply with quote reconstruction |
| | `POST /v0/inboxes/:id/messages/:msgId/reply-all` | ✅ Full | Reply all participants |
| | `POST /v0/inboxes/:id/messages/:msgId/forward` | ✅ Full | Forward to new recipients |
| | `GET /v0/inboxes/:id/messages` | ✅ Full | List with filters (labels, from, to, subject, time) |
| | `GET /v0/inboxes/:id/messages/search` | ✅ Full | Full-text search |
| | `GET /v0/inboxes/:id/messages/:msgId` | ✅ Full | Get with extracted_text/html |
| | `GET /v0/inboxes/:id/messages/:msgId/raw` | ✅ Full | Raw RFC 5322 email from R2 |
| | `GET /v0/inboxes/:id/messages/:msgId/attachments/:attId` | ✅ Full | Stream attachment |
| | `PATCH /v0/inboxes/:id/messages/:msgId` | ✅ Full | Update labels |
| | `DELETE /v0/inboxes/:id/messages/:msgId` | ⚠️ Simplified | Hard delete (no trash) |
| | `POST /v0/inboxes/:id/messages/batch-get` | ✅ Full | Fetch up to 500 messages |
| **Threads** | | | |
| | `GET /v0/inboxes/:id/threads` | ✅ Full | List with filters |
| | `GET /v0/inboxes/:id/threads/search` | ✅ Full | Full-text search |
| | `GET /v0/inboxes/:id/threads/:threadId` | ✅ Full | Get with all messages |
| | `GET /v0/inboxes/:id/threads/:threadId/attachments/:attId` | ✅ Full | Stream attachment |
| | `PATCH /v0/inboxes/:id/threads/:threadId` | ✅ Full | Update labels |
| | `DELETE /v0/inboxes/:id/threads/:threadId` | ⚠️ Simplified | Hard delete |
| **Drafts** | | | |
| | `POST /v0/inboxes/:id/drafts` | ✅ Full | Create with optional send_at |
| | `GET /v0/inboxes/:id/drafts` | ✅ Full | List drafts |
| | `GET /v0/inboxes/:id/drafts/:draftId` | ✅ Full | Get draft |
| | `PATCH /v0/inboxes/:id/drafts/:draftId` | ✅ Full | Update draft |
| | `DELETE /v0/inboxes/:id/drafts/:draftId` | ✅ Full | Cancel draft |
| | `POST /v0/inboxes/:id/drafts/:draftId/send` | ✅ Full | Send immediately |
| | `GET /v0/inboxes/:id/drafts/:draftId/attachments/:attId` | ✅ Full | Stream attachment |
| **Webhooks** | | | |
| | `POST /v0/webhooks` | ✅ Full | Register with url, event_types, inbox_ids |
| | `GET /v0/webhooks` | ✅ Full | List webhooks |
| | `GET /v0/webhooks/:id` | ✅ Full | Get webhook with secret |
| | `PATCH /v0/webhooks/:id` | ✅ Full | Update event_types, inbox_ids |
| | `DELETE /v0/webhooks/:id` | ✅ Full | Deregister |
| **Attachments** | | | |
| | `GET /v0/inboxes/:id/messages/:msgId/attachments/:attId` | ✅ Full | Download attachment |
| | `GET /v0/inboxes/:id/threads/:threadId/attachments/:attId` | ✅ Full | Download attachment |
| **Labels** | | | |
| | System labels: received, sent, draft, scheduled, spam, blocked, trash | ✅ Full | Auto-applied |
| | Custom labels: add via PATCH message/thread | ✅ Full | User-defined |
| **API Keys** | | | |
| | `POST /v0/api-keys` | ✅ Full | Create new API key |
| | `GET /v0/api-keys` | ✅ Full | List (show names only, not values) |
| | `DELETE /v0/api-keys/:id` | ✅ Full | Revoke key |
| **Auth** | | | |
| | `GET /v0/auth/me` | ✅ Full | Get identity info |

### NOT In Scope (SaaS-specific)

| Feature | Reason |
|---------|--------|
| `/v0/agent/sign-up` | No OTP/self-signup flow |
| `/v0/agent/verify` | No OTP verification |
| `/v0/domains/*` | Domain setup is manual OOS |
| `/v0/pods/*` | No multi-tenant isolation needed |
| `/v0/organizations/*` | Single-org deployment |
| `/v0/lists/*` | Allowlist/blocklist per inbox (defer) |
| `/v0/inboxes/:id/lists/*` | Allowlist/blocklist per inbox (defer) |
| `/v0/inboxes/:id/events` | IMAP UID projection (defer) |
| `/v0/inboxes/:id/api-keys` | Inbox-scoped keys (defer) |
| `/v0/metrics` | Analytics dashboard (defer) |
| WebSocket `/v0/websockets/*` | Webhook-based real-time only |

---

## 6. Data Model

### D1 Schema

```sql
-- API Keys
CREATE TABLE api_keys (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  key_hash TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL,
  last_used_at INTEGER
);

-- Inboxes
CREATE TABLE inboxes (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL,
  domain TEXT NOT NULL,
  display_name TEXT,
  email TEXT GENERATED ALWAYS AS (username || '@' || domain) STORED,
  status TEXT DEFAULT 'active', -- active, suspended
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

-- Threads
CREATE TABLE threads (
  id TEXT PRIMARY KEY,
  inbox_id TEXT NOT NULL REFERENCES inboxes(id),
  subject TEXT NOT NULL,
  last_message_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);

-- Messages (metadata only, body in R2)
CREATE TABLE messages (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL REFERENCES threads(id),
  inbox_id TEXT NOT NULL REFERENCES inboxes(id),
  
  -- RFC 5322 identifiers
  message_id TEXT NOT NULL UNIQUE,
  in_reply_to TEXT REFERENCES messages(id),
  
  -- Headers
  from_ TEXT NOT NULL,
  to TEXT NOT NULL, -- JSON array
  cc TEXT, -- JSON array
  bcc TEXT, -- JSON array
  subject TEXT NOT NULL,
  
  -- R2 storage
  body_r2_key TEXT NOT NULL,
  attachments_r2_keys TEXT, -- JSON array of {id, filename, content_type, size, inline}
  
  -- AI-friendly content
  extracted_text TEXT, -- Reply content only
  extracted_html TEXT,
  
  -- Threading
  references TEXT, -- JSON array of Message-IDs
  
  -- Status
  labels TEXT NOT NULL DEFAULT '[]', -- JSON array
  direction TEXT NOT NULL, -- inbound, outbound
  
  -- Scheduling
  scheduled_for INTEGER, -- Unix timestamp
  draft_id TEXT, -- Links sent message to draft if created from draft
  
  -- Webhook tracking
  webhook_delivered INTEGER DEFAULT 0,
  
  -- Timestamps
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

-- Drafts
CREATE TABLE drafts (
  id TEXT PRIMARY KEY,
  inbox_id TEXT NOT NULL REFERENCES inboxes(id),
  to TEXT,
  cc TEXT,
  bcc TEXT,
  subject TEXT,
  text TEXT,
  html TEXT,
  attachments TEXT, -- JSON array
  headers TEXT, -- JSON object
  send_at INTEGER, -- Unix timestamp, null = send immediately
  labels TEXT DEFAULT '[]',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

-- Webhooks
CREATE TABLE webhooks (
  id TEXT PRIMARY KEY,
  url TEXT NOT NULL UNIQUE,
  event_types TEXT NOT NULL, -- JSON array
  inbox_ids TEXT, -- JSON array, null = all inboxes
  secret TEXT NOT NULL, -- For Svix signature verification
  status TEXT DEFAULT 'connected', -- connected, disconnected
  consecutive_failures INTEGER DEFAULT 0,
  last_failure_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

-- Webhook Events (for idempotency)
CREATE TABLE webhook_events (
  id TEXT PRIMARY KEY,
  webhook_id TEXT NOT NULL REFERENCES webhooks(id),
  event_type TEXT NOT NULL,
  message_id TEXT REFERENCES messages(id),
  created_at INTEGER NOT NULL
);

-- Indexes
CREATE INDEX idx_threads_inbox ON threads(inbox_id);
CREATE INDEX idx_threads_last_message ON threads(last_message_at);
CREATE INDEX idx_messages_thread ON messages(thread_id);
CREATE INDEX idx_messages_inbox ON messages(inbox_id);
CREATE INDEX idx_messages_created ON messages(created_at);
CREATE INDEX idx_messages_labels ON messages(labels);
CREATE INDEX idx_drafts_inbox ON drafts(inbox_id);
CREATE INDEX idx_drafts_send_at ON drafts(send_at) WHERE send_at IS NOT NULL;
CREATE INDEX idx_webhooks_status ON webhooks(status);
```

### R2 Storage

**Messages:**
- Key: `messages/{uuid}` (raw RFC 5322 email)
- Content-Type: message/rfc822

**Attachments:**
- Key: `attachments/{message_id}/{attachment_id}/{filename}`
- Metadata stored in messages.attachments_r2_keys JSON

---

## 7. Core Features

### 7.1 Email Sending

**Flow:**
1. Receive `POST /v0/inboxes/:id/messages/send`
2. Validate request (to, subject, at least one of text/html)
3. Store raw email in R2
4. Write message metadata to D1
5. Send via Cloudflare Email Workers
6. Update message status to `sent`
7. Dispatch `message.sent` webhook
8. Queue `message.delivered` event check (via bounce handling)

**Send Message Request:**
```typescript
interface SendMessageRequest {
  to: string | string[];
  cc?: string | string[];
  bcc?: string | string[];
  subject: string;
  text?: string;
  html?: string;
  reply_to?: string | string[];
  attachments?: Attachment[];
  headers?: Record<string, string>;
  labels?: string[];
}

interface Attachment {
  filename: string;
  content_type?: string;
  content_disposition?: 'inline' | 'attachment';
  content_id?: string; // For inline images
  content: string; // Base64 encoded
  url?: string; // Or fetch from URL
}
```

**Send Message Response:**
```typescript
interface SendMessageResponse {
  message_id: string;
  thread_id: string;
}
```

### 7.2 Email Receiving

**Flow:**
1. Cloudflare Email Routing receives email for `@yourdomain.com`
2. Routes to Workers Email Handler
3. Parse RFC 5322 email, extract headers
4. Generate Message-ID if missing
5. Thread by In-Reply-To or References header
6. Store raw email in R2
7. Extract reply content (strip quoted blocks from parent)
8. Write message metadata to D1
9. Dispatch `message.received` webhook via Queue
10. Update thread's last_message_at

### 7.3 Reply Quote Reconstruction

```typescript
function stripQuotedBlocks(text: string): string {
  // Remove lines starting with > (including nested quotes)
  const lines = text.split('\n');
  return lines
    .filter(line => !line.trimStart().startsWith('>'))
    .join('\n')
    .trim();
}

function quoteText(text: string): string {
  return text.split('\n').map(line => `> ${line}`).join('\n');
}

// On receiving a reply:
if (inReplyTo) {
  const parent = await db.getMessage(inReplyTo);
  if (parent) {
    const parentContent = parent.extracted_text || await getFromR2(parent.body_r2_key);
    const cleanParent = stripQuotedBlocks(parentContent);
    extractedText = currentText + '\n\n' + quoteText(cleanParent);
  }
}
```

### 7.4 Webhook System

**Registration:**
```typescript
interface CreateWebhookRequest {
  url: string;
  event_types: EventType[];
  inbox_ids?: string[]; // Optional filter
  client_id?: string; // Idempotency key
}
```

**Event Types:**
- `message.received` — Inbound email
- `message.sent` — Outbound delivered to MTA
- `message.delivered` — Recipient server accepted (via webhook from sending provider)
- `message.bounced` — Bounce detected
- `message.complained` — Spam complaint (via FBL)
- `message.rejected` — Validation/policy rejection
- `message.received.spam` — Marked as spam
- `message.received.blocked` — Blocked by list
- `message.received.unauthenticated` — SPF/DKIM failed

**Webhook Payload:**
```typescript
interface WebhookPayload {
  type: 'event';
  event_type: EventType;
  event_id: string;
  message: Message; // Full message object
  thread?: ThreadItem; // For received events
}
```

**Failure Handling:**
```typescript
const MAX_FAILURES = 5;

async function dispatchWebhook(webhook: Webhook, payload: WebhookPayload) {
  try {
    await fetch(webhook.url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Mgent-Signature': signPayload(payload, webhook.secret),
        'Mgent-Timestamp': Date.now().toString(),
      },
      body: JSON.stringify(payload),
    });
    webhook.consecutive_failures = 0;
  } catch (e) {
    webhook.consecutive_failures++;
    webhook.last_failure_at = Date.now();
    
    if (webhook.consecutive_failures >= MAX_FAILURES) {
      webhook.status = 'disconnected';
      // User must re-register to receive events again
    }
  }
  await db.webhooks.update(webhook.id, webhook);
}
```

### 7.5 Scheduled Sending

**Flow:**
1. Create draft with `send_at` timestamp
2. Cron trigger runs every minute
3. Query drafts where `send_at <= now() AND labels contains 'scheduled'`
4. Send each draft via Email Workers
5. Delete draft, create message record
6. Dispatch webhooks

---

## 8. Differences from AgentMail

### Why These Simplifications

| AgentMail Feature | MailGent Approach | Reason |
|-------------------|-------------------|--------|
| Multi-tenant (Pods) | Single-org | Self-hosted use case |
| OTP Sign-up Flow | Pre-created API keys | No email verification needed |
| Domain DNS Management | Manual setup | Out of scope |
| WebSockets | Webhooks only | Simplifies infrastructure |
| Billing/Metering | None | Self-hosted |
| Organization Limits | None | Self-hosted |
| SPF/DKIM Signing | Via Cloudflare Email | Built into CF Email |

### Migration Path

Users can switch from AgentMail to MailGent by:
1. Changing base URL in SDK (`api.agentmail.to` → their MailGent deployment)
2. Updating API key
3. Recreating inboxes (if using different domain)

SDKs can abstract this via environment configuration:
```typescript
const client = new AgentMailClient({
  apiKey: process.env.MAILGENT_API_KEY,
  baseUrl: process.env.MAILGENT_BASE_URL || 'https://api.agentmail.to',
});
```

---

## 9. SDK Compatibility Layer

### TypeScript SDK

```typescript
import { AgentMailClient } from 'mailgent'; // Drop-in for 'agentmail'

// Uses same interface as agentmail SDK
const client = new AgentMailClient({
  apiKey: process.env.MAILGENT_API_KEY || process.env.AGENTMAIL_API_KEY,
});
```

### Python SDK

```python
from mailgent import AgentMail  # Drop-in for agentmail

client = AgentMail(
    api_key=os.getenv("MAILGENT_API_KEY") or os.getenv("AGENTMAIL_API_KEY"),
)
```

---

## 10. Project Structure

```
mailgent/
├── src/
│   ├── api/
│   │   ├── inboxes.ts         # Inbox CRUD
│   │   ├── messages.ts        # Send, receive, list, search
│   │   ├── threads.ts         # Thread management
│   │   ├── drafts.ts          # Draft CRUD + scheduled send
│   │   ├── webhooks.ts        # Register, dispatch, manage
│   │   └── auth.ts            # API key validation, /auth/me
│   ├── handlers/
│   │   ├── email-inbound.ts   # Workers Email handler
│   │   └── webhook-queue.ts   # Queue consumer
│   ├── services/
│   │   ├── email.ts           # Cloudflare Email Workers
│   │   ├── storage.ts         # R2 operations
│   │   ├── db.ts              # D1 operations
│   │   └── quote.ts           # Reply extraction
│   ├── middleware/
│   │   └── auth.ts            # API key middleware
│   ├── lib/
│   │   ├── email-parser.ts    # RFC 5322 parsing
│   │   ├── idempotency.ts     # client_id handling
│   │   └── signature.ts       # Webhook signing
│   ├── types/
│   │   └── index.ts
│   └── index.ts               # Worker entry point
├── test/
│   ├── api/
│   ├── services/
│   └── integration/
├── migrations/
│   └── 001_initial.sql
├── sdk/
│   ├── ts/
│   └── python/
├── wrangler.toml
├── package.json
├── tsconfig.json
└── README.md
```

---

## 11. Roadmap

### Phase 1: Core MVP (2 weeks)
- [ ] Project scaffolding
- [ ] D1 schema + migrations
- [ ] Inbox CRUD
- [ ] Message send (no attachments)
- [ ] Message receive (basic)
- [ ] Thread management
- [ ] Webhook dispatch (no retry)
- [ ] Basic tests

### Phase 2: Features (2 weeks)
- [ ] Attachment support (send + receive)
- [ ] Drafts with scheduling
- [ ] Reply/reply-all/forward
- [ ] Full-text search
- [ ] Webhook retry with disconnect
- [ ] Reply quote reconstruction

### Phase 3: SDKs + Polish (1 week)
- [ ] TypeScript SDK with AgentMail compatibility
- [ ] Python SDK with AgentMail compatibility
- [ ] Documentation
- [ ] Example agents

---

## 12. Open Questions

1. **Email routing**: How to configure Cloudflare Email Routing to route to Workers?
2. **DKIM signing**: Does CF Email handle this automatically or need config?
3. **Bounce handling**: How to receive bounce notifications from CF Email?
4. **Spam detection**: Basic rules-based or defer?
5. **Rate limits**: Should we implement any? (CF Email has limits)

---

## 13. Appendix: AgentMail API Parity Analysis

### Complete Endpoint List

**Core (100% parity):**
- Inboxes: 5/5 endpoints
- Messages: 10/10 endpoints  
- Threads: 6/6 endpoints
- Drafts: 6/6 endpoints
- Webhooks: 5/5 endpoints
- Attachments: 2/2 endpoints
- API Keys: 3/3 endpoints
- Auth: 1/1 endpoint

**Out of scope (SaaS-specific):**
- Agent Sign-up/Verify: 2/2 (100% excluded)
- Domains: 7/7 (100% excluded)
- Pods: 16/16 (100% excluded)
- Organizations: 1/1 (100% excluded)
- Lists (allow/block): 8/8 (100% excluded, defer)
- Inbox Events: 1/1 (100% excluded, defer)
- Metrics: 1/1 (100% excluded, defer)
- WebSockets: 1/1 (100% excluded)

**Total: 42/62 endpoints (68%) with full parity**  
**+ 10 simplified (16%) = 84% coverage**

---

*End of PRD*

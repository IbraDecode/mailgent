---
name: Mailgent
description: Work on the Mailgent codebase - a Cloudflare Workers email API (Hono + D1 + S3-compatible storage + Queues + Email Routing). Load before editing code, fixing a bug, adding an endpoint, migration or test, or reviewing a change in this repository. Gunakan saat mengubah kode Mailgent.
---

# Mailgent

Email infrastructure for AI agents on Cloudflare Workers. One worker does four
jobs:

- serves the HTTP API under `/v0` (Hono),
- receives inbound mail through Cloudflare Email Routing (`email()`),
- dispatches webhooks through a Cloudflare Queue,
- delivers scheduled messages from a 5-minute cron.

Metadata lives in D1; raw message bodies and attachments live in an
S3-compatible bucket (Neon S3, not R2). Production:
`https://mailgent.ibraramdan376.workers.dev`.

Related skills: `mailgent-agent` for using a deployment (inboxes, mail,
domains), `mailgent-deploy` for production operations. Do not load those to
change code.

## Non-negotiables

1. **Run the checks before claiming anything works:**
   `npm run typecheck && npm run lint && CI=true npx vitest run`.
   `npm test` is watch mode; `CI=true` (or `npx vitest run`) makes it one shot.
2. **Return Hono responses:** `return c.json(body, status)`. Never
   `await c.json(...)` - it leaves the context unfinalized.
3. **Auth every route module** with `app.use('/*', authMiddleware())`, then read
   `c.get('identity')`. Keys carry an organization; scope domains and inboxes
   with `identity.organizationId` (fallback `'default'`).
4. **Storage only through `createStorage(env)`** (`src/services/storage.ts`).
   Never talk to the bucket from a handler.
5. **Migrations are append-only:** add `migrations/00N_topic.sql`, never edit an
   applied file. Tests replay every migration into in-memory SQLite, so the SQL
   must be valid SQLite.
6. **Every behavior change gets a test** under `test/`.
7. **No secrets** in code, tests, docs or commits. Local secrets go in
   `.dev.vars` (git-ignored); production secrets with `wrangler secret put`.
8. **Literal routes before params:** `/messages/export` must be registered
   before `/:messageId`, or `export` is read as an id.
9. **Workers runtime:** Web Crypto and `fetch`; no Node-only modules in new
   code even though `nodejs_compat` is enabled.

## Commands

| Command | What it does |
| --- | --- |
| `npm install` | Install dependencies |
| `npm run dev` | Wrangler dev server on `http://localhost:8787` |
| `npm run typecheck` | `tsc --noEmit` |
| `npm run lint` | ESLint over `src/` |
| `CI=true npx vitest run` | Full test suite, one shot |
| `npx vitest run test/api/app.test.ts` | One test file |
| `npm run test:coverage` | Coverage with the CI thresholds |
| `npm run test:e2e` | E2E against `wrangler dev` (miniflare) |
| `npm run db:migrate` | Apply migrations to the local D1 |
| `npm run db:migrate:remote` | Apply migrations to production D1 |

## Layout

| Path | Contents |
| --- | --- |
| `src/index.ts` | Worker entry: fetch, queue, email, scheduled; mounts all routes |
| `src/api/` | Hono route modules (inboxes, messages, threads, drafts, domains, webhooks, searches, auth) |
| `src/handlers/` | `email-inbound.ts`, `webhook-queue.ts`, `scheduled.ts` |
| `src/services/` | `db.ts` (all SQL), `storage.ts` (S3), `email.ts`/`mime.ts` (build MIME), `dkim.ts`, `dns.ts`, `sender.ts`, `outbound.ts`, `webhook.ts`, `quote.ts` |
| `src/middleware/` | `auth.ts` (API keys, scopes, identity), `rate-limit.ts` |
| `src/lib/` | `filters.ts` (query parsing), `idempotency.ts` (ids, dates, validation), `signature.ts` (HMAC), `attachments.ts` |
| `migrations/` | D1 schema, one numbered file per change |
| `test/` | Vitest tests; `test/helpers/env.ts` has the SQLite D1 + memory storage stubs |
| `scripts/` | `smoke-test.mjs`, `setup-email-routing.mjs`, `generate-dkim-key.mjs` |

`references/architecture.md` has the request/data flows and the table map.

## Recipes

### Add or change an endpoint

1. Find the module in `src/api/` (or create one).
2. Keep `app.use('/*', authMiddleware())` at the top; read the org from
   `c.get('identity')`.
3. Validate input; return `{ name: 'ValidationError', errors: [{ field, message }] }`
   with `400` for bad input, `404` for a missing resource.
4. Add the route to `src/index.ts` under `v0.route(...)` if it is a new module.
5. Add the endpoint to the table in `README.md`.
6. Test it in `test/api/` with the real app + `createTestEnv()`.

### Add a migration

1. Create `migrations/00N_topic.sql` with `CREATE TABLE IF NOT EXISTS` /
   `ALTER TABLE ... ADD COLUMN ... DEFAULT ...` and any index.
2. Backfill existing rows in the same file (see `007_organizations.sql`).
3. Run `npm run db:migrate` locally; tests apply it automatically.
4. On deploy: `npm run db:migrate:remote` **before** `npm run deploy`.

### Inbound mail

`src/handlers/email-inbound.ts` parses the raw RFC 822 message, stores the body
in S3, writes the message/thread, links attachments and dispatches webhooks.
A verified domain auto-provisions the inbox for any recipient; an unknown
domain returns 404 and `email()` rejects the message. `POST /inbound` shares the
same code path and requires `Mgent-Signature` when `INBOUND_SIGNING_SECRET` is
set (HMAC-SHA256 over `<timestamp>.<body>`, 5-minute tolerance).

### Search and filters

`src/lib/filters.ts` parses list filters (`labels`, `from`, `to`, `subject`,
`before`/`after`, `thread_id`, `q`) into `SavedSearchParams`.
`DatabaseService.messageFilters()` builds the SQL; full-text search joins
`messages_fts` and orders by `rank`. Reuse these instead of hand-writing
`WHERE` clauses.

### Webhooks and the queue

Register with `POST /v0/webhooks`; events are queued on `WEBHOOK_QUEUE` and
delivered by `src/handlers/webhook-queue.ts` with retry/backoff and a delivery
log (`webhook_deliveries`). Signatures: `Mgent-Signature: t=<ts>,v1=<hex>` and
`Mgent-Timestamp`, HMAC-SHA256 over `<ts>.<body>` using the webhook secret
(`src/lib/signature.ts`). The DLQ is `mailgent-webhooks-dlq`.

### Scheduled send

`messages/send` accepts `scheduledFor` (ISO or epoch ms) and stores the message
with the `scheduled` label. The cron (`*/5 * * * *`) and `POST /scheduled` call
`processScheduled()`, which retries failures with exponential backoff and
records them in `scheduled_failures`.

## Tests

- `test/helpers/env.ts` builds a real in-memory SQLite D1 (all migrations
  applied) and an in-memory S3 stub; use `createTestEnv()`, `seedApiKey()` and
  `authHeader()`.
- Seed a tenant with `seedApiKey(env, 'name', 'org_id')`; resources are isolated
  per organization.
- Follow the `request(env, path, init)` pattern in `test/api/app.test.ts`.
- E2E lives in `test/e2e/` and is excluded from the normal suite.

## Git and pull requests

- Branch from `main`: `feat/<topic>`, `fix/<topic>`, `docs/<topic>`,
  `chore/<topic>`.
- Conventional Commits (`feat:`, `fix:`, `test:`, `docs:`, `chore:`); explain
  *why* in the body.
- Open PRs against `main`; CI runs typecheck, lint, tests with coverage
  thresholds and `npm audit --omit=dev`.
- The autonomous dev loop may commit and push only when typecheck, lint and
  tests pass. It must not deploy, merge the PR, or change credentials/domains.

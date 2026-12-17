---
name: Mailgent Deploy
description: Deploy and operate the Mailgent production Worker on Cloudflare - wrangler deploy, D1 migrations, secrets, queues, cron, Email Routing, domain verification, smoke tests, rollback and incident triage. Use only for deploy/staging/production work, not for normal code changes. Gunakan saat deploy atau menangani production Mailgent.
---

# Mailgent production operations

## Facts

| Item | Value |
| --- | --- |
| Worker | `mailgent` |
| Production URL | `https://mailgent.ibraramdan376.workers.dev` |
| D1 database | `mailgent-db` (`9a11645a-51ec-4f72-9d05-ad6672ff21fb`) |
| Webhook queue | `mailgent-webhooks`, DLQ `mailgent-webhooks-dlq` |
| Cron | `*/5 * * * *` (scheduled messages and drafts) |
| Storage | S3-compatible bucket `mailgent-storage` (Neon, `ap-southeast-1`) |
| Production API key | `/home/boxd/mailgent-production.key` (mode 600) |
| Smoke test | `scripts/smoke-test.mjs` |
| Email Routing setup | `scripts/setup-email-routing.mjs` |

`references/runbook.md` has the full command sequence and incident playbooks.

## Rules

- **Never print, copy into a commit, or paste a secret value.** Read the key
  file into a shell variable only.
- **Deploy only when the task asks for it.** The autonomous dev loop may push
  to the PR branch but must not deploy, merge, or change credentials/domains.
- **Migrations before deploy**, never after: old code must survive the new
  schema.
- **`ibracode.dev` is off-limits.** `isplay.my.id` intentionally forwards to
  Gmail; the other ten domains route to this worker.
- **Do not clear production data** (D1 rows, S3 objects) without explicit
  approval and a fresh export first.
- In this VM, run Wrangler through `boxd machine exec` so it sees the current
  environment (`CLOUDFLARE_API_TOKEN`, S3 secrets):

  ```bash
  boxd machine exec "$BOXD_VM_NAME" -- 'cd /home/boxd/chatgpt/mailgent && npx wrangler ...'
  ```

## Pre-deploy

```bash
cd /home/boxd/chatgpt/mailgent
git status --short                 # know what is being shipped
npm run typecheck && npm run lint && CI=true npx vitest run
```

All three must pass. If a migration is new, apply it locally first
(`npm run db:migrate`) and verify the tests replay it.

## Deploy

```bash
boxd machine exec "$BOXD_VM_NAME" -- 'cd /home/boxd/chatgpt/mailgent && \
  export WRANGLER_HIDE_BANNER=true && \
  npx wrangler d1 migrations apply mailgent-db --remote && \
  npx wrangler deploy'
```

Then verify:

```bash
BASE=https://mailgent.ibraramdan376.workers.dev
curl -s "$BASE/health"                                   # {"status":"ok"}
KEY=$(cat /home/boxd/mailgent-production.key)
MAILGENT_API_KEY=$KEY node scripts/smoke-test.mjs        # all ok, exit 0
curl -s -o /dev/null -w '%{http_code}\n' -X POST "$BASE/v0/auth/api-keys" \
  -H 'Content-Type: application/json' -d '{"name":"probe"}'   # must be 401
```

The last probe matters: the first key is bootstrap-only; once keys exist,
unauthenticated key creation must be rejected.

## Secrets

Current production secrets: `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`.
Optional: `INBOUND_SIGNING_SECRET`, `DKIM_PRIVATE_KEY`, `DKIM_SELECTOR`,
`RATE_LIMIT_PER_MINUTE`.

```bash
npx wrangler secret list                 # names only
npx wrangler secret put NAME             # paste the value when prompted
```

Changing a secret takes effect on the next request; no redeploy needed.

## Domains and Email Routing

Eleven zones are registered and verified in Mailgent:
`aine.web.id`, `baturpay.biz.id`, `dramakita.tech`, `fxplaystation.online`,
`ibra.ai.id`, `ibra.eu.cc`, `ibratv.web.id`, `isplay.my.id`,
`nusadigital.web.id`, `ptero.cloud`, `qrismu.app`.

Ten of them catch-all to the `mailgent` worker; `isplay.my.id` forwards to
`ibradecode@gmail.com` on purpose.

```bash
# dry run first, then for real (excludes ibracode.dev by default)
CLOUDFLARE_API_TOKEN=... node scripts/setup-email-routing.mjs mailgent --dry-run
CLOUDFLARE_API_TOKEN=... node scripts/setup-email-routing.mjs mailgent

# inspect what a domain still needs
curl -s "$BASE/v0/domains" -H "Authorization: Bearer $KEY" | jq '.data[] | {name,status}'
curl -s "$BASE/v0/domains/$ID/dns" -H "Authorization: Bearer $KEY" | jq
curl -s -X POST "$BASE/v0/domains/$ID/verify" -H "Authorization: Bearer $KEY"
```

A verified domain auto-provisions inboxes for any recipient on inbound mail.

## Own DKIM

```bash
node scripts/generate-dkim-key.mjs mailgent example.com
```

It prints the PKCS#8 private key (store as `DKIM_PRIVATE_KEY`), the public key
(`PATCH /v0/domains/:id` with `dkimPublicKey`) and the TXT record to publish at
`mailgent._domainkey.example.com`. Without both secrets, outbound keeps using
Cloudflare's DKIM.

## Rollback

```bash
npx wrangler deployments list
npx wrangler rollback [deployment-id]
```

Rollback reverts the Worker code only; D1 migrations are append-only, so a
rollback is safe for additive changes but cannot undo a destructive one.

## Troubleshooting

| Symptom | Check |
| --- | --- |
| `500` on API calls | `npx wrangler tail`; look for D1/S3 errors in the log |
| `401` everywhere | Key missing/expired; `GET /v0/auth/me`; check scopes |
| `429` | Rate limit (120/min/key); check `Retry-After` |
| Inbound mail missing | Cloudflare Email Routing rule/MX for the zone; `wrangler tail` should show the `email()` call; unknown domain rejects with "Inbox not found" |
| Webhooks not arriving | `GET /v0/webhooks/:id/deliveries`; queue `wrangler queues info mailgent-webhooks`; DLQ for exhausted retries |
| Scheduled mail not sent | `scheduled_failures` rows, `POST /scheduled` to replay the pass |
| Domains not verifying | `GET /v0/domains/:id/dns`; TXT token or Cloudflare MX must resolve over DoH |
| Attachment download fails | S3 credentials/endpoint; object key `attachments/<msg>/<att>/<file>` |

Useful diagnostics:

```bash
npx wrangler tail --format pretty
npx wrangler d1 execute mailgent-db --remote --command "SELECT COUNT(*) FROM messages"
npx wrangler d1 execute mailgent-db --remote --command "SELECT * FROM scheduled_failures ORDER BY created_at DESC LIMIT 5"
```

Never paste query output that contains message bodies or keys into a report.

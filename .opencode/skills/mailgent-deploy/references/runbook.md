# Runbook

## Standard deploy

```bash
cd /home/boxd/chatgpt/mailgent
npm run typecheck && npm run lint && CI=true npx vitest run

boxd machine exec "$BOXD_VM_NAME" -- 'cd /home/boxd/chatgpt/mailgent && \
  export WRANGLER_HIDE_BANNER=true && \
  npx wrangler d1 migrations apply mailgent-db --remote && \
  npx wrangler deploy'

BASE=https://mailgent.ibraramdan376.workers.dev
curl -s "$BASE/health"
KEY=$(cat /home/boxd/mailgent-production.key)
MAILGENT_API_KEY=$KEY node scripts/smoke-test.mjs
```

Expected: `{"status":"ok",...}`, then five `ok` lines from the smoke test,
exit 0.

## Post-deploy checklist

1. `GET /health` returns 200.
2. Smoke test passes.
3. Unauthenticated `POST /v0/auth/api-keys` returns 401 (bootstrap closed).
4. `GET /v0/domains` still lists 11 domains, all `verified`.
5. `GET /v0/inboxes` works with the production key.
6. No error burst in `npx wrangler tail`.

## Verify a domain end to end

```bash
curl -s -X POST "$BASE/v0/domains" -H "Authorization: Bearer $KEY" \
  -H 'Content-Type: application/json' -d '{"name":"example.com"}'

# publish the records printed here (TXT token, and MX/SPF from Email Routing)
curl -s "$BASE/v0/domains/$ID/dns" -H "Authorization: Bearer $KEY" | jq

# once DNS resolves (or Cloudflare MX exists)
curl -s -X POST "$BASE/v0/domains/$ID/verify" -H "Authorization: Bearer $KEY"
```

Then enable Email Routing for the zone with a catch-all action pointing at the
`mailgent` worker (`scripts/setup-email-routing.mjs` does this for all zones).

Send a test message to `anything@example.com`; the inbox is auto-provisioned
and the message appears under `GET /v0/inboxes` shortly after.

## Rotate the production API key

```bash
KEY=$(cat /home/boxd/mailgent-production.key)
NEW=$(curl -s -X POST "$BASE/v0/auth/api-keys" \
  -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' \
  -d '{"name":"production"}' | jq -r .key)
printf '%s' "$NEW" > /home/boxd/mailgent-production.key
chmod 600 /home/boxd/mailgent-production.key
# then delete the old key id from /v0/auth/api-keys
```

Never echo the new key. Keep the old key until the smoke test passes with the
new one.

## Rotate S3 credentials

1. Create a new access key in Neon.
2. `npx wrangler secret put S3_ACCESS_KEY_ID` and
   `S3_SECRET_ACCESS_KEY` (paste at the prompt).
3. Update `.dev.vars` locally (mode 600, git-ignored).
4. Run the smoke test; only then revoke the old key.

## Inbound mail incident

1. Is the zone active in Cloudflare and does it have MX records?
   `dig +short MX example.com` should show `route1.mx.cloudflare.net` etc.
2. Does Email Routing have a catch-all (or the address rule) pointing at the
   `mailgent` worker?
3. `npx wrangler tail` while sending: the `email()` handler logs inbound
   failures; "Inbox not found" means the domain is not registered/verified in
   Mailgent.
4. Check the D1 rows and the S3 object for the message id.

## Webhook incident

1. `GET /v0/webhooks/:id/deliveries` shows status, attempts and the error.
2. `npx wrangler queues info mailgent-webhooks` shows backlog and consumers.
3. `npx wrangler queues info mailgent-webhooks-dlq` for exhausted messages.
4. A receiver must return 2xx quickly; slow endpoints time out and retry.
5. To replay the queue over HTTP: `POST /process-webhooks` (testing/ops only).

## Scheduled send incident

1. `SELECT * FROM scheduled_failures ORDER BY created_at DESC LIMIT 10`.
2. `POST /scheduled` runs the same pass as the cron immediately.
3. Cron runs every 5 minutes; confirm the trigger is still in
   `wrangler.toml` and the deployment shows it (`npx wrangler deployments list`).

## Queue and DLQ

```bash
npx wrangler queues list
npx wrangler queues info mailgent-webhooks
npx wrangler queues info mailgent-webhooks-dlq
```

The consumer retries with exponential backoff (30 s, 60 s, ... capped at 1 h)
up to 5 attempts, then the message goes to the DLQ.

## Restore / disaster recovery

- D1: `npx wrangler d1 export mailgent-db --remote --output backup.sql` before
  risky changes; import with `npx wrangler d1 execute ... --file`.
- S3: objects are addressed by message id; keep the bucket versioned/backed up
  outside the worker.
- Never run a destructive command on production without explicit approval.

## Useful environment

- `CLOUDFLARE_API_TOKEN` is set as a boxd env var; the interactive shell may
  not see new values, so prefer `boxd machine exec "$BOXD_VM_NAME" -- ...`.
- Local development secrets live in `.dev.vars` (git-ignored, mode 600).
- The production API key lives at `/home/boxd/mailgent-production.key`
  (mode 600) and must never be printed.

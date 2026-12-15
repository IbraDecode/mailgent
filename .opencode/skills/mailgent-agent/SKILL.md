---
name: Mailgent for Agents
description: Give an agent a real email address and use it - create an inbox, send or receive mail, wait for a verification code, reply, download attachments, register/verify a domain, or receive webhooks against a running Mailgent deployment. Use whenever a task needs email as a tool. Not for changing Mailgent's source code. Gunakan saat butuh email/inbox, kirim atau terima email, kode verifikasi, atau registrasi domain.
---

# Mailgent for Agents

Mailgent is a **running email service** you call over HTTP. Use it when a task
needs email as a tool - signing up for a service, receiving a verification
code, sending a notification, or owning a support address. This skill is for
*using* the deployment; it is not for editing Mailgent's code.

| You need | Do this |
| --- | --- |
| A mailbox now | `inbox create --username ... --domain ...` |
| An address to give a website | use the returned `email` |
| Wait for a verification email | `wait --inbox <id>` |
| Send mail | `send --inbox <id> --to ... --subject ... --text ...` |
| Read / search / reply | `messages`, `message`, `reply` |
| A file from an email | `attachment ... --out file` |
| A new domain | `domain add`, `domain dns`, `domain verify` |
| Long-running reactions | `webhook create` |

## Connect

The CLI is self-contained (Node 18+, no dependencies) and lives in
`scripts/mailgent.mjs` next to this file. On this VM it is also installed at
`~/.config/opencode/skills/mailgent-agent/scripts/mailgent.mjs`.

```bash
export MAILGENT_URL=https://mailgent.ibraramdan376.workers.dev   # default
export MAILGENT_API_KEY=mg_...        # or:
export MAILGENT_KEY_FILE=/home/boxd/mailgent-production.key       # mode 600

node scripts/mailgent.mjs whoami
```

The key is only shown once when created; never print it, log it or commit it.
A config file at `~/.config/mailgent/config.json` works too:
`{ "url": "...", "keyFile": "/path/to/key" }`.

## Pick an address

An address is `<username>@<domain>`.

- **`mailgent.local`** is internal only. Mail never enters or leaves the
  internet; use it for tests, not for signing up somewhere.
- **Real mail needs a verified domain.** Run `node scripts/mailgent.mjs domains`
  and pick one with `status: "verified"`.
- Domains currently registered in production (snapshot - always verify live):
  `aine.web.id`, `baturpay.biz.id`, `dramakita.tech`, `fxplaystation.online`,
  `ibra.ai.id`, `ibra.eu.cc`, `ibratv.web.id`, `isplay.my.id`,
  `nusadigital.web.id`, `ptero.cloud`, `qrismu.app`.
- **Routing caveat:** ten of them catch-all to Mailgent. `isplay.my.id`
  forwards to Gmail on purpose, so inbound mail to it does **not** reach the
  API. `ibracode.dev` is not connected. If unsure, test with a real send.
- Inbound mail to a verified domain **auto-creates the inbox** for that
  recipient, so you can also just use an address and read it later.

## Workflow: get a mailbox

```bash
node scripts/mailgent.mjs inbox create --username signup-7f3a --domain aine.web.id
```

Returns the inbox including `id` (`ibx_...`) and `email`. Keep the `id`; every
message call needs it. `inbox create` without `--domain` uses `mailgent.local`.

Equivalent API: `POST /v0/inboxes` with `{ "username", "domain" }`.

## Workflow: receive mail / verification code

Start the wait **before** or right after triggering the email:

```bash
node scripts/mailgent.mjs wait --inbox ibx_... --timeout 180
```

It polls until a message arrives and prints the full message, including
`extractedText` and `extractedHtml`. Extract the code from there.

- By default it looks back 2 minutes, so a mail that arrived while the form was
  being submitted is still found. For a reused inbox pass
  `--after <epoch-ms>` to set the window explicitly.
- Exit code `2` means the timeout hit; no message arrived.
- Fallback: `messages --inbox <id> --limit 10`, then
  `message <messageId> --inbox <id>`.
- For an agent that lives longer than a request, register a webhook instead of
  polling (see below).

## Workflow: send mail

```bash
node scripts/mailgent.mjs send --inbox ibx_... \
  --to user@example.org --subject "Hello" --text "Hi from the agent" \
  [--html "<p>Hi</p>"] [--cc ...] [--bcc ...] \
  [--attach report.pdf] [--scheduled-for 2026-12-16T09:00:00Z]
```

Response: `{ "message_id", "thread_id", "delivered" }`.

- `delivered: true` means Cloudflare accepted it for delivery.
- **`delivered: false` means the deployment has no outbound `send_email`
  binding:** the message is stored in the inbox but never reaches the
  recipient. Check this field before telling the user "email sent". Do not
  retry in a loop; ask the operator to enable outbound delivery.
- There is no idempotency key. Send once and check the inbox/thread before
  retrying.

## Workflow: read, search, reply, attachments

```bash
node scripts/mailgent.mjs messages --inbox ibx_... --limit 20
node scripts/mailgent.mjs messages --inbox ibx_... --q invoice --label sent
node scripts/mailgent.mjs message <messageId> --inbox ibx_...
node scripts/mailgent.mjs reply <messageId> --inbox ibx_... --text "Thanks"
node scripts/mailgent.mjs attachment <attachmentId> --inbox ibx_... \
  --message <messageId> --out invoice.pdf
node scripts/mailgent.mjs attachment-url <attachmentId> --inbox ibx_... \
  --message <messageId> --expires 600
node scripts/mailgent.mjs export --inbox ibx_... --out mailbox.jsonl
```

Filters: `--q` (full text), `--label` (repeatable, all must match), `--from`,
`--to`, `--subject`, `--after`, `--before`, `--thread-id`, `--ascending`.
Dates accept ISO 8601 or epoch milliseconds.

## Workflow: webhooks (long-running agents)

```bash
node scripts/mailgent.mjs webhook create --url https://example.org/hook \
  --events message.received,message.sent
node scripts/mailgent.mjs webhook deliveries whk_...
```

The response contains the signing `secret` once. Each delivery sends
`Mgent-Signature: t=<ts>,v1=<hex>` and `Mgent-Timestamp`; verify HMAC-SHA256
over `<timestamp>.<raw body>`, compare in constant time, and reject stale
timestamps. Failures retry with backoff and stay visible in the delivery log.

## Workflow: register a domain

Registering a domain in Mailgent does **not** make it receive mail. The domain
must be a Cloudflare zone you control, with Email Routing enabled and a
catch-all pointing at the `mailgent` worker.

```bash
node scripts/mailgent.mjs domain add example.com
node scripts/mailgent.mjs domain dns dom_...        # records to publish
node scripts/mailgent.mjs domain verify dom_...     # checks DoH
```

1. Publish the TXT record `_mailgent.example.com = mailgent-verify=<token>`
   (or enable Cloudflare Email Routing, whose MX also proves control).
2. Publish SPF/DMARC from `domain dns` when they do not exist.
3. In Cloudflare, enable Email Routing for the zone and set the catch-all
   action to worker `mailgent` (API: `PUT /zones/{zone}/email/routing/rules/catch_all`
   with `actions: [{ type: "worker", value: ["mailgent"] }]`).
4. Send a test message to `anything@example.com`; the inbox is auto-created.

Without Cloudflare access you can only register the domain and report that DNS
and Email Routing still need an operator. **Never modify `ibracode.dev`**, and
leave `isplay.my.id` forwarding to Gmail. `references/domain-setup.md` has the
full record list and Cloudflare calls.

## Anything not wrapped: raw API

```bash
node scripts/mailgent.mjs request GET /v0/domains
node scripts/mailgent.mjs request POST /v0/inboxes \
  --data '{"username":"x","domain":"example.com"}'
node scripts/mailgent.mjs request PATCH /v0/inboxes/ibx_... \
  --data '{"displayName":"Support"}'
node scripts/mailgent.mjs request POST /v0/inbound \
  --content-type message/rfc822 --data @message.eml
```

The full endpoint list, payloads and error formats are in
`references/endpoints.md`. Common response rules: lists return
`{ count, limit, data }`; errors are
`{ name, message }` or `{ name: "ValidationError", errors: [{ field, message }] }`.
Rate limit: 120 requests/minute per key (`429` + `Retry-After`).

## Rules for agents

- **Check `delivered`** before claiming a message was sent.
- **One inbox per task.** Delete throwaway inboxes with `inbox rm <id>` when
  done; do not delete inboxes that hold a user's real mail.
- **Do not spam.** Only send to addresses the user gave you; respect `429`.
- **Prefer `wait` over a tight loop**; it backs off, and a webhook is better
  for anything longer than a few minutes.
- **Never print the API key**; pass it through the environment or a key file.
- Resources are scoped to the key's organization. A key cannot use another
  organization's domains or inboxes.
- On real outbound: if `delivered` is false, stop and report the missing
  `send_email` binding instead of retrying.

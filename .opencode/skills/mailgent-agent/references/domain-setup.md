# Domain setup

## Current production snapshot

Registered and verified in Mailgent:

`aine.web.id`, `baturpay.biz.id`, `dramakita.tech`, `fxplaystation.online`,
`ibra.ai.id`, `ibra.eu.cc`, `ibratv.web.id`, `isplay.my.id`,
`nusadigital.web.id`, `ptero.cloud`, `qrismu.app`.

Routing:

- Ten zones catch-all to the `mailgent` worker.
- `isplay.my.id` forwards to `ibradecode@gmail.com` on purpose; inbound mail to
  it does not reach the API.
- `ibracode.dev` is not connected and must not be modified.
- `mailgent.local` is the internal default domain; it is not routed.

Always confirm with `node scripts/mailgent.mjs domains` before choosing an
address; this list is a snapshot.

## What the API returns

`GET /v0/domains/:id/dns` returns the records to publish:

| Type | Name | Content | Purpose |
| --- | --- | --- | --- |
| TXT | `_mailgent.<domain>` | `mailgent-verify=<token>` | Ownership verification |
| TXT | `<domain>` | `v=spf1 include:_spf.mx.cloudflare.net ~all` | SPF |
| TXT | `_dmarc.<domain>` | `v=DMARC1; p=none; rua=mailto:dmarc@<domain>` | DMARC (report only) |
| TXT | `<selector>._domainkey.<domain>` | `v=DKIM1; k=rsa; p=<public key>` | Only when own DKIM is configured |

MX records are managed by Cloudflare Email Routing
(`route1.mx.cloudflare.net`, `route2...`, `route3...`). Do not invent them.

## Verification

`POST /v0/domains/:id/verify` checks DNS over HTTPS (Cloudflare 1.1.1.1). It
succeeds when either:

- the TXT record `_mailgent.<domain>` contains `mailgent-verify=<token>`, or
- the domain already has Cloudflare MX (`mx.cloudflare.net`), which also proves
  control.

Failure returns `400` with the reason and the record to publish. DNS
propagation can take a minute; retry rather than registering again.

## Enabling inbound mail (Cloudflare)

The domain must be a zone in the Cloudflare account. With a token that has
`Zone:Read`, `DNS:Edit` and `Email Routing:Edit`:

1. Find the zone: `GET /zones?name=<domain>`.
2. Enable routing: `POST /zones/{zone}/email/routing/enable` (idempotent enough;
   check `GET /zones/{zone}/email/routing` first).
3. Set the catch-all action to the worker:

   ```http
   PUT /zones/{zone}/email/routing/rules/catch_all
   {
     "name": "Mailgent",
     "enabled": true,
     "matchers": [{ "type": "all" }],
     "actions": [{ "type": "worker", "value": ["mailgent"] }]
   }
   ```

4. Optionally add DMARC if missing:

   ```http
   POST /zones/{zone}/dns_records
   { "type": "TXT", "name": "_dmarc.<domain>",
     "content": "v=DMARC1; p=none; rua=mailto:dmarc@<domain>", "ttl": 3600 }
   ```

The repository script `scripts/setup-email-routing.mjs` does steps 1-4 for
every zone except `ibracode.dev`; run it with `--dry-run` first. It leaves a
catch-all that already forwards to a mailbox untouched.

## Outbound mail

Inbound works without extra configuration. Real outbound needs the worker to
have a Cloudflare `send_email` binding (`SEND_EMAIL`); without it Mailgent
stores the message and returns `delivered: false`. Enabling it is a deployment
change, not something an API client can do.

For the deployment's own DKIM:

```bash
node scripts/generate-dkim-key.mjs mailgent example.com
```

Store the private key as the `DKIM_PRIVATE_KEY` secret (and the selector as
`DKIM_SELECTOR`), PATCH the public key onto the domain, and publish the TXT
record `mailgent._domainkey.example.com`.

## Adding a new zone end to end

1. Add the zone to Cloudflare (or delegate its nameservers there).
2. `mailgent domain add <domain>`.
3. Publish the TXT token, SPF and DMARC from `mailgent domain dns <id>`.
4. Enable Email Routing and point the catch-all at worker `mailgent`.
5. `mailgent domain verify <id>`.
6. Send a real message to `test@<domain>`; then
   `mailgent inboxes` should show the auto-created inbox and `mailgent messages
   --inbox <id>` the message.
7. Optionally send outbound and check `delivered`.

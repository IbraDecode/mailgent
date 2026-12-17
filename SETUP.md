# Cloudflare Setup Guide for Mailgent

This guide walks you through setting up the required Cloudflare resources to deploy and run Mailgent.

## Prerequisites

- Cloudflare account with Workers and Pages access
- Wrangler CLI installed (`npm install -g wrangler`)
- Command line access

---

## 1. Cloudflare Resources Required

### 1.1 D1 Database

Mailgent uses Cloudflare D1 for storing:
- Inboxes, messages, threads, drafts
- API keys and webhook configurations
- Metadata and labels

**Create the database:**

```bash
wrangler d1 create mailgent-db
```

This will output a binding configuration. Save the `database_id` for later.

**Apply migrations:**

```bash
wrangler d1 migrations apply mailgent-db --local
# Or for production:
wrangler d1 migrations apply mailgent-db --remote
```

### 1.2 R2 Bucket

Mailgent uses Cloudflare R2 for storing:
- Raw email message bodies (`.eml` files)
- Email attachments

**Create the bucket:**

```bash
wrangler r2 bucket create mailgent-storage
```

### 1.3 Queue

Mailgent uses Cloudflare Queues for webhook dispatch:
- Async delivery of webhook events
- Retry logic for failed deliveries

**Create the queue:**

```bash
wrangler queues create mailgent-webhooks
```

---

## 2. Configure `wrangler.toml`

Update your `wrangler.toml` with the resource bindings:

```toml
name = "mailgent"
main = "src/index.ts"
compatibility_date = "2024-01-01"

[env.production]
vars = { ENVIRONMENT = "production" }

[[d1_databases]]
binding = "DB"
database_name = "mailgent-db"
database_id = "YOUR_DATABASE_ID_HERE"

[[r2_buckets]]
binding = "STORAGE"
bucket_name = "mailgent-storage"

[[queues]]
binding = "WEBHOOK_QUEUE"
queue_name = "mailgent-webhooks"
```

### Getting Resource IDs

| Resource | Command to get ID |
|----------|-------------------|
| D1 Database | `wrangler d1 list` |
| R2 Bucket | `wrangler r2 bucket list` |
| Queue | `wrangler queues list` |

---

## 3. Environment Variables

Create a `.dev.vars` file for local development:

```bash
# .dev.vars
# No secrets needed for local development - uses D1/R2 bindings
```

For production, set secrets:

```bash
# Optional: If you add secret-based auth
wrangler secret put API_SECRET_KEY
```

---

## 4. Email Routing (Optional but Recommended)

To receive emails, set up Cloudflare Email Routing:

### 4.1 Add Email Routing Rule

1. Go to [Cloudflare Dashboard](https://dash.cloudflare.com/)
2. Navigate to **Email** → **Email Routing**
3. Create a routing rule:
   - **Custom address**: `your-inbox@yourdomain.com`
   - **Destination**: Your Mailgent worker URL

### 4.2 Configure DNS

Add the following DNS records:

```bash
# MX record for email receiving
yourdomain.com  MX  mail.yourdomain.com

# CNAME for routing
mail.yourdomain.com  CNAME  YOUR_WORKER.workers.dev
```

### 4.3 Own DKIM key (optional)

Outbound mail is signed by Cloudflare Email Routing by default. To sign it with
your own key instead:

1. Generate a key pair (it only prints values, nothing is written):

   ```bash
   node scripts/generate-dkim-key.mjs mailgent yourdomain.com
   ```

2. Store the private key as a secret and set the selector:

   ```bash
   wrangler secret put DKIM_PRIVATE_KEY
   # [vars] DKIM_SELECTOR = "mailgent"   (this is the default)
   ```

3. Publish the printed TXT record at `mailgent._domainkey.yourdomain.com`.
4. Register the public key on the domain:
   `PATCH /v0/domains/:id` with `{ "dkimPublicKey": "..." }`.
   `GET /v0/domains/:id/dns` then lists the DKIM record.

Without `DKIM_PRIVATE_KEY` the worker keeps using Cloudflare's DKIM.

---

## 5. Deploy

### 5.1 Deploy to Cloudflare Workers

```bash
# Deploy to production
wrangler deploy

# Preview locally first
wrangler dev
```

### 5.2 Verify Deployment

```bash
# Check worker status
wrangler info --env production

# View logs
wrangler tail
```

---

## 6. Troubleshooting

### Database Migrations Fail

```bash
# Check D1 status
wrangler d1 get mailgent-db --local

# Reset migrations if needed
wrangler d1 execute mailgent-db --local --file=./migrations/0001_init.sql
```

### R2 Access Issues

Ensure the R2 bucket binding name matches exactly (`STORAGE`).

### Queue Not Processing

Check queue consumer binding in `wrangler.toml` matches the queue name.

---

## 7. Architecture Overview

```
                    ┌─────────────────────────────────────┐
                    │         Cloudflare Workers          │
                    │                                     │
                    │  ┌─────────────┐    ┌────────────┐  │
                    │  │ Email Router│    │   API      │  │
Email ─────────────>│  │ (inbound)   │    │  (REST)    │  │
                    │  └──────┬──────┘    └─────┬──────┘  │
                    │         │                 │         │
                    │         v                 v         │
                    │  ┌──────────────────────────────┐   │
                    │  │        D1 Database           │   │
                    │  └──────────────────────────────┘   │
                    │                                     │
                    │         │                 │         │
                    │         v                 v         │
                    │  ┌─────────────┐    ┌────────────┐  │
                    │  │  R2 Storage │    │   Queues   │  │
                    │  │  (emails)   │    │ (webhooks) │  │
                    │  └─────────────┘    └────────────┘  │
                    └─────────────────────────────────────┘
```

---

## Next Steps

- [Configure API Keys](./README.md#authentication)
- [Set up Webhooks](./README.md#webhooks)
- [Explore the API](./README.md#api-reference)

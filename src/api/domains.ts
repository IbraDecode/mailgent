// ============================================================================
// Domains API
// Sending/receiving domains managed by this deployment.
// ============================================================================

import { Hono } from 'hono';
import type { Env, CreateDomainRequest, UpdateDomainRequest, DomainStatus } from '../types';
import { DatabaseService } from '../services/db';
import { hashApiKey } from '../middleware/auth';
import { generateId, parsePagination, validateRequired } from '../lib/idempotency';
import { domainDnsRecords, checkDomainDns } from '../services/dns';

const app = new Hono<{ Bindings: Env }>();

const DOMAIN_REGEX = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const STATUSES: DomainStatus[] = ['pending', 'verified', 'disabled'];

// =============================================================================
// Middleware - Auth
// =============================================================================

app.use('/*', async (c, next): Promise<Response | void> => {
  const authHeader = c.req.header('Authorization');
  if (!authHeader) {
    return c.json({ name: 'Error', message: 'Authorization header required' }, 401);
  }

  const apiKey = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : authHeader;
  if (!apiKey) {
    return c.json({ name: 'Error', message: 'API key required' }, 401);
  }

  const db = new DatabaseService(c.env.DB);
  const keyRecord = await db.getApiKeyByHash(await hashApiKey(apiKey));
  if (!keyRecord) {
    return c.json({ name: 'Error', message: 'Invalid API key' }, 401);
  }

  await db.updateApiKeyLastUsed(keyRecord.id);
  await next();
});

// =============================================================================
// List Domains
// GET /v0/domains
// =============================================================================

app.get('/', async (c) => {
  const db = new DatabaseService(c.env.DB);
  const { limit, ascending } = parsePagination(c);
  const data = await db.listDomains(limit, ascending);

  return c.json({ count: data.length, limit, data });
});

// =============================================================================
// Create Domain
// POST /v0/domains
// =============================================================================

app.post('/', async (c) => {
  const db = new DatabaseService(c.env.DB);
  const body = await c.req.json<CreateDomainRequest>().catch(() => ({} as CreateDomainRequest));

  const validation = validateRequired(body as unknown as Record<string, unknown>, ['name']);
  if (!validation.valid) {
    return c.json({ name: 'ValidationError', errors: validation.errors }, 400);
  }

  const name = body.name.trim().toLowerCase().replace(/\.$/, '');
  if (!DOMAIN_REGEX.test(name)) {
    return c.json(
      { name: 'ValidationError', errors: [{ field: 'name', message: 'Invalid domain name' }] },
      400
    );
  }

  if (await db.getDomainByName(name)) {
    return c.json({ name: 'Error', message: 'Domain already exists' }, 400);
  }

  const domain = await db.createDomain({ id: generateId('dom'), name });
  return c.json(domain, 201);
});

// =============================================================================
// Get Domain
// GET /v0/domains/:id
// =============================================================================

app.get('/:id', async (c) => {
  const db = new DatabaseService(c.env.DB);
  const domain = await db.getDomain(c.req.param('id'));

  if (!domain) {
    return c.json({ name: 'Error', message: 'Domain not found' }, 404);
  }

  return c.json(domain);
});

// =============================================================================
// Update Domain (verify / disable)
// PATCH /v0/domains/:id
// =============================================================================

app.patch('/:id', async (c) => {
  const db = new DatabaseService(c.env.DB);
  const id = c.req.param('id');
  const body = await c.req.json<UpdateDomainRequest>().catch(() => ({} as UpdateDomainRequest));

  const existing = await db.getDomain(id);
  if (!existing) {
    return c.json({ name: 'Error', message: 'Domain not found' }, 404);
  }

  if (body.status !== undefined && !STATUSES.includes(body.status)) {
    return c.json(
      {
        name: 'ValidationError',
        errors: [{ field: 'status', message: `status must be one of ${STATUSES.join(', ')}` }],
      },
      400
    );
  }

  const domain = await db.updateDomain(id, { status: body.status });
  return c.json(domain);
});

// =============================================================================
// Delete Domain
// DELETE /v0/domains/:id
// Refuses while inboxes still use the domain.
// =============================================================================

app.delete('/:id', async (c) => {
  const db = new DatabaseService(c.env.DB);
  const id = c.req.param('id');

  const existing = await db.getDomain(id);
  if (!existing) {
    return c.json({ name: 'Error', message: 'Domain not found' }, 404);
  }

  const inboxes = await db.countInboxesForDomain(existing.name);
  if (inboxes > 0) {
    return c.json(
      { name: 'Error', message: `Domain is still used by ${inboxes} inbox(es)` },
      409
    );
  }

  await db.deleteDomain(id);
  return c.json({ success: true });
});

// =============================================================================
// Domain DNS records
// GET /v0/domains/:id/dns
// =============================================================================

app.get('/:id/dns', async (c) => {
  const db = new DatabaseService(c.env.DB);
  let domain = await db.getDomain(c.req.param('id'));

  if (!domain) {
    return c.json({ name: 'Error', message: 'Domain not found' }, 404);
  }

  // Domains created before verification existed get a token on first use
  if (!domain.verificationToken) {
    domain = (await db.ensureDomainVerificationToken(domain.id))!;
  }

  return c.json({
    domain: domain.name,
    status: domain.status,
    records: domainDnsRecords(domain),
    notes: [
      'MX records (route1/2/3.mx.cloudflare.net) and SPF are created automatically when Cloudflare Email Routing is enabled.',
      'Catch-all Email Routing rules should point at the mailgent worker.',
    ],
  });
});

// =============================================================================
// Verify Domain via DNS
// POST /v0/domains/:id/verify
// =============================================================================

app.post('/:id/verify', async (c) => {
  const db = new DatabaseService(c.env.DB);
  const id = c.req.param('id');

  let domain = await db.getDomain(id);
  if (!domain) {
    return c.json({ name: 'Error', message: 'Domain not found' }, 404);
  }

  if (!domain.verificationToken) {
    domain = (await db.ensureDomainVerificationToken(id))!;
  }

  const check = await checkDomainDns(domain);
  if (!check.verified) {
    return c.json({ name: 'Error', message: check.reason, verified: false }, 400);
  }

  const updated = await db.updateDomain(id, { status: 'verified' });
  return c.json({ verified: true, reason: check.reason, domain: updated });
});

export default app;

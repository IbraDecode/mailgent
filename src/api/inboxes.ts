// ============================================================================
// Inboxes API
// ============================================================================

import { Hono } from 'hono';
import type { Env, CreateInboxRequest, UpdateInboxRequest } from '../types';
import { DatabaseService } from '../services/db';
import { hashApiKey } from '../middleware/auth';
import { generateId, parsePagination, validateRequired } from '../lib/idempotency';

const app = new Hono<{ Bindings: Env }>();

// =============================================================================
// Middleware - Auth
// =============================================================================

app.use('/*', async (c, next): Promise<Response | void> => {
  const authHeader = c.req.header('Authorization');
  
  if (!authHeader) {
    return c.json({ name: 'Error', message: 'Authorization header required' }, 401);
    return;
  }

  const apiKey = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : authHeader;

  if (!apiKey) {
    return c.json({ name: 'Error', message: 'API key required' }, 401);
    return;
  }

  const db = new DatabaseService(c.env.DB);
  const keyHash = await hashApiKey(apiKey);
  const keyRecord = await db.getApiKeyByHash(keyHash);

  if (!keyRecord) {
    return c.json({ name: 'Error', message: 'Invalid API key' }, 401);
    return;
  }

  await db.updateApiKeyLastUsed(keyRecord.id);
  await next();
});

// =============================================================================
// List Inboxes
// GET /v0/inboxes
// =============================================================================

app.get('/', async (c) => {
  const db = new DatabaseService(c.env.DB);
  const { limit, ascending } = parsePagination(c);
  const result = await db.listInboxes(limit, ascending);
  
  return c.json({
    count: result.data.length,
    limit,
    next_page_token: result.nextPageToken,
    data: result.data,
  });
});

// =============================================================================
// Create Inbox
// POST /v0/inboxes
// =============================================================================

app.post('/', async (c) => {
  const db = new DatabaseService(c.env.DB);
  const body = await c.req.json<CreateInboxRequest>();
  
  // Validate required fields
  const validation = validateRequired(body as unknown as Record<string, unknown>, ['username']);
  if (!validation.valid) {
    return c.json({ name: 'ValidationError', errors: validation.errors }, 400);
  }
  
  // Default domain (could be configurable). A non-default domain must be
  // registered and verified first.
  const domain = (body.domain || 'mailgent.local').toLowerCase();

  if (domain !== 'mailgent.local') {
    const registered = await db.getDomainByName(domain);
    if (!registered || registered.status !== 'verified') {
      return c.json(
        { name: 'Error', message: `Domain ${domain} is not registered or not verified` },
        400
      );
    }
  }
  
  // Check if inbox already exists
  const existing = await db.getInboxByEmail(body.username, domain);
  if (existing) {
    return c.json({ name: 'Error', message: 'Inbox already exists' }, 400);
  }
  
  // Create inbox
  const inbox = await db.createInbox({
    id: generateId('ibx'),
    username: body.username.toLowerCase(),
    domain: domain.toLowerCase(),
    displayName: body.displayName,
    clientId: body.clientId,
  });
  
  return c.json(inbox, 201);
});

// =============================================================================
// Get Inbox
// GET /v0/inboxes/:id
// =============================================================================

app.get('/:id', async (c) => {
  const db = new DatabaseService(c.env.DB);
  const id = c.req.param('id');
  const inbox = await db.getInbox(id);
  
  if (!inbox) {
    return c.json({ name: 'Error', message: 'Inbox not found' }, 404);
  }
  
  return c.json(inbox);
});

// =============================================================================
// Update Inbox
// PATCH /v0/inboxes/:id
// =============================================================================

app.patch('/:id', async (c) => {
  const db = new DatabaseService(c.env.DB);
  const id = c.req.param('id');
  const body = await c.req.json<UpdateInboxRequest>();
  
  const existing = await db.getInbox(id);
  if (!existing) {
    return c.json({ name: 'Error', message: 'Inbox not found' }, 404);
  }
  
  const inbox = await db.updateInbox(id, {
    displayName: body.displayName,
    metadata: body.metadata,
  });
  
  return c.json(inbox);
});

// =============================================================================
// Delete Inbox
// DELETE /v0/inboxes/:id
// =============================================================================

app.delete('/:id', async (c) => {
  const db = new DatabaseService(c.env.DB);
  const id = c.req.param('id');
  
  const existing = await db.getInbox(id);
  if (!existing) {
    return c.json({ name: 'Error', message: 'Inbox not found' }, 404);
  }
  
  await db.deleteInbox(id);
  
  return c.json({ success: true });
});

export default app;

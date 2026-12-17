// ============================================================================
// Webhooks API
// ============================================================================

import { Hono } from 'hono';
import type { Env, CreateWebhookRequest, UpdateWebhookRequest } from '../types';
import { DatabaseService } from '../services/db';
import { authMiddleware, organizationOf } from '../middleware/auth';
import { generateId, validateRequired } from '../lib/idempotency';
import { generateWebhookSecret } from '../lib/signature';

const app = new Hono<{ Bindings: Env }>();

// =============================================================================
// Middleware - Auth
// =============================================================================

app.use('/*', authMiddleware());

// =============================================================================
// List Webhooks
// GET /v0/webhooks
// =============================================================================

app.get('/', async (c) => {
  const db = new DatabaseService(c.env.DB);
  const limit = Math.min(parseInt(c.req.query('limit') || '20', 10), 100);
  const result = await db.listWebhooks(limit, organizationOf(c));
  
  return c.json({ count: result.count, data: result.data });
});

// =============================================================================
// Get Webhook
// GET /v0/webhooks/:id
// =============================================================================

app.get('/:id', async (c) => {
  const db = new DatabaseService(c.env.DB);
  const id = c.req.param('id');
  const webhook = await db.getWebhook(id, organizationOf(c));
  
  if (!webhook) return c.json({ name: 'Error', message: 'Webhook not found' }, 404);
  
  return c.json(webhook);
});

// =============================================================================
// Webhook delivery log
// GET /v0/webhooks/:id/deliveries
// =============================================================================

app.get('/:id/deliveries', async (c) => {
  const db = new DatabaseService(c.env.DB);
  const webhook = await db.getWebhook(c.req.param('id'), organizationOf(c));

  if (!webhook) return c.json({ name: 'Error', message: 'Webhook not found' }, 404);

  const limit = Math.min(parseInt(c.req.query('limit') || '50', 10) || 50, 200);
  const data = await db.listWebhookDeliveries(webhook.id, limit);

  return c.json({ count: data.length, limit, data });
});

// =============================================================================
// Create Webhook
// POST /v0/webhooks
// =============================================================================

app.post('/', async (c) => {
  const db = new DatabaseService(c.env.DB);
  const body = await c.req.json<CreateWebhookRequest>();
  
  const validation = validateRequired(body as unknown as Record<string, unknown>, ['url', 'eventTypes']);
  if (!validation.valid) return c.json({ name: 'ValidationError', errors: validation.errors }, 400);
  
  try {
    new URL(body.url);
  } catch {
    return c.json({ name: 'ValidationError', errors: [{ field: 'url', message: 'Invalid URL format' }] }, 400);
  }
  
  const validEventTypes = [
    'message.received', 'message.received.spam', 'message.received.blocked',
    'message.received.unauthenticated', 'message.sent', 'message.delivered',
    'message.bounced', 'message.complained', 'message.rejected', 'domain.verified',
  ];
  
  for (const eventType of body.eventTypes) {
    if (!validEventTypes.includes(eventType)) {
      return c.json({ name: 'ValidationError', errors: [{ field: 'event_types', message: `Invalid event type: ${eventType}` }] }, 400);
    }
  }
  
  const existing = await db.getWebhookByUrl(body.url);
  if (existing) return c.json({ name: 'Error', message: 'Webhook with this URL already exists' }, 400);
  
  if (body.inboxIds) {
    for (const inboxId of body.inboxIds) {
      const inbox = await db.getInbox(inboxId, organizationOf(c));
      if (!inbox) return c.json({ name: 'ValidationError', errors: [{ field: 'inbox_ids', message: `Inbox not found: ${inboxId}` }] }, 400);
    }
  }
  
  const secret = generateWebhookSecret();
  
  const webhook = await db.createWebhook({
    id: generateId('whk'),
    url: body.url,
    eventTypes: body.eventTypes,
    inboxIds: body.inboxIds,
    secret,
    clientId: body.clientId,
    organizationId: organizationOf(c),
  });
  
  return c.json(webhook, 201);
});

// =============================================================================
// Update Webhook
// PATCH /v0/webhooks/:id
// =============================================================================

app.patch('/:id', async (c) => {
  const db = new DatabaseService(c.env.DB);
  const id = c.req.param('id');
  const body = await c.req.json<UpdateWebhookRequest>();
  
  const existing = await db.getWebhook(id, organizationOf(c));
  if (!existing) return c.json({ name: 'Error', message: 'Webhook not found' }, 404);
  
  if (body.eventTypes !== undefined) {
    const validEventTypes = [
      'message.received', 'message.received.spam', 'message.received.blocked',
      'message.received.unauthenticated', 'message.sent', 'message.delivered',
      'message.bounced', 'message.complained', 'message.rejected', 'domain.verified',
    ];
    
    for (const eventType of body.eventTypes) {
      if (!validEventTypes.includes(eventType)) {
        return c.json({ name: 'ValidationError', errors: [{ field: 'event_types', message: `Invalid event type: ${eventType}` }] }, 400);
      }
    }
  }
  
  if (body.addInboxIds) {
    for (const inboxId of body.addInboxIds) {
      const inbox = await db.getInbox(inboxId, organizationOf(c));
      if (!inbox) return c.json({ name: 'ValidationError', errors: [{ field: 'inbox_ids', message: `Inbox not found: ${inboxId}` }] }, 400);
    }
  }
  
  const webhook = await db.updateWebhook(id, body);
  return c.json(webhook);
});

// =============================================================================
// Delete Webhook
// DELETE /v0/webhooks/:id
// =============================================================================

app.delete('/:id', async (c) => {
  const db = new DatabaseService(c.env.DB);
  const id = c.req.param('id');
  
  const existing = await db.getWebhook(id, organizationOf(c));
  if (!existing) return c.json({ name: 'Error', message: 'Webhook not found' }, 404);
  
  await db.deleteWebhook(id);
  
  return c.json({ success: true });
});

export default app;

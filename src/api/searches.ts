// ============================================================================
// Saved Searches API
// Named message filter sets stored per inbox.
// ============================================================================

import { Hono } from 'hono';
import type { Env, CreateSavedSearchRequest } from '../types';
import { DatabaseService } from '../services/db';
import { authMiddleware, organizationOf } from '../middleware/auth';
import { generateId, parsePagination, validateRequired } from '../lib/idempotency';
import { pageCursorFrom } from '../lib/pagination';
import { filtersFromBody } from '../lib/filters';

const app = new Hono<{ Bindings: Env }>();

// =============================================================================
// Middleware - Auth
// =============================================================================

app.use('/*', authMiddleware());

// =============================================================================
// List Saved Searches
// GET /v0/inboxes/:id/searches
// =============================================================================

app.get('/:inboxId/searches', async (c) => {
  const db = new DatabaseService(c.env.DB);
  const inboxId = c.req.param('inboxId');

  const inbox = await db.getInbox(inboxId, organizationOf(c));
  if (!inbox) return c.json({ name: 'Error', message: 'Inbox not found' }, 404);

  const data = await db.listSavedSearches(inboxId);

  return c.json({ count: data.length, data });
});

// =============================================================================
// Create Saved Search
// POST /v0/inboxes/:id/searches
// =============================================================================

app.post('/:inboxId/searches', async (c) => {
  const db = new DatabaseService(c.env.DB);
  const inboxId = c.req.param('inboxId');

  const inbox = await db.getInbox(inboxId, organizationOf(c));
  if (!inbox) return c.json({ name: 'Error', message: 'Inbox not found' }, 404);

  const body = await c.req.json<CreateSavedSearchRequest>().catch(() => ({} as CreateSavedSearchRequest));

  const validation = validateRequired(body as unknown as Record<string, unknown>, ['name']);
  if (!validation.valid) return c.json({ name: 'ValidationError', errors: validation.errors }, 400);
  if (typeof body.name !== 'string' || !body.name.trim()) {
    return c.json(
      { name: 'ValidationError', errors: [{ field: 'name', message: 'name must be a non-empty string' }] },
      400
    );
  }

  const { params, error } = filtersFromBody(body);
  if (error) {
    return c.json({ name: 'ValidationError', errors: [{ field: 'filters', message: error }] }, 400);
  }

  const search = await db.createSavedSearch({
    id: generateId('sch'),
    inboxId,
    name: body.name.trim(),
    params,
  });

  return c.json(search, 201);
});

// =============================================================================
// Get Saved Search
// GET /v0/inboxes/:id/searches/:searchId
// =============================================================================

app.get('/:inboxId/searches/:searchId', async (c) => {
  const db = new DatabaseService(c.env.DB);
  const { inboxId, searchId } = c.req.param();
  const inbox = await db.getInbox(inboxId, organizationOf(c));
  if (!inbox) return c.json({ name: 'Error', message: 'Inbox not found' }, 404);


  const search = await db.getSavedSearch(searchId);
  if (!search || search.inboxId !== inboxId) {
    return c.json({ name: 'Error', message: 'Saved search not found' }, 404);
  }

  return c.json(search);
});

// =============================================================================
// Run Saved Search
// GET /v0/inboxes/:id/searches/:searchId/messages
// =============================================================================

app.get('/:inboxId/searches/:searchId/messages', async (c) => {
  const db = new DatabaseService(c.env.DB);
  const { inboxId, searchId } = c.req.param();
  const inbox = await db.getInbox(inboxId, organizationOf(c));
  if (!inbox) return c.json({ name: 'Error', message: 'Inbox not found' }, 404);


  const search = await db.getSavedSearch(searchId);
  if (!search || search.inboxId !== inboxId) {
    return c.json({ name: 'Error', message: 'Saved search not found' }, 404);
  }

  const { limit, pageToken, ascending } = parsePagination(c);
  const { cursor, invalid } = pageCursorFrom(pageToken);
  if (invalid) {
    return c.json(
      { name: 'ValidationError', errors: [{ field: 'page_token', message: 'Invalid page token' }] },
      400
    );
  }
  const { query, ...filters } = search.params;

  if (query) {
    const result = await db.searchMessages(inboxId, query, limit, filters);
    return c.json({ count: result.count, limit, data: result.data });
  }

  const result = await db.listMessages(inboxId, { limit, ascending, ...filters, cursor });
  return c.json({
    count: result.data.length,
    limit,
    next_page_token: result.nextPageToken,
    data: result.data,
  });
});

// =============================================================================
// Delete Saved Search
// DELETE /v0/inboxes/:id/searches/:searchId
// =============================================================================

app.delete('/:inboxId/searches/:searchId', async (c) => {
  const db = new DatabaseService(c.env.DB);
  const { inboxId, searchId } = c.req.param();
  const inbox = await db.getInbox(inboxId, organizationOf(c));
  if (!inbox) return c.json({ name: 'Error', message: 'Inbox not found' }, 404);


  const search = await db.getSavedSearch(searchId);
  if (!search || search.inboxId !== inboxId) {
    return c.json({ name: 'Error', message: 'Saved search not found' }, 404);
  }

  await db.deleteSavedSearch(searchId);

  return c.json({ success: true });
});

export default app;

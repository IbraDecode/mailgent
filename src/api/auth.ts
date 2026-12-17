// ============================================================================
// Auth API - Who Am I
// ============================================================================

import { Hono } from 'hono';
import type { Env } from '../types';
import { DatabaseService } from '../services/db';
import { hashApiKey, authMiddleware, organizationOf } from '../middleware/auth';
import { generateId, parseDate } from '../lib/idempotency';

const app = new Hono<{ Bindings: Env }>();

// =============================================================================
// Middleware - Auth
// =============================================================================

// Protect every auth route. Creating the first API key is the one open door:
// a fresh deployment has no key yet. Once any key exists, key creation needs
// authentication - otherwise anyone who knows the URL could mint one.
app.use('/*', async (c, next): Promise<Response | void> => {
  if (c.req.method === 'POST' && c.req.path.endsWith('/auth/api-keys')) {
    const db = new DatabaseService(c.env.DB);
    const { count } = await db.listApiKeys(1);
    if (count === 0) {
      await next();
      return;
    }
  }
  return authMiddleware()(c, next);
});

// =============================================================================
// Who Am I
// GET /v0/auth/me
// =============================================================================

app.get('/me', async (c) => {
  const apiKey = c.get('apiKey');
  
  return c.json({
    scope_type: 'organization',
    scope_id: apiKey?.organizationId || 'default',
    organization_id: apiKey?.organizationId || 'default',
    api_key_id: apiKey?.id,
  });
});

// =============================================================================
// API Keys Management
// =============================================================================

// List API Keys
app.get('/api-keys', async (c) => {
  const db = new DatabaseService(c.env.DB);
  const limit = Math.min(parseInt(c.req.query('limit') || '20', 10), 100);
  const result = await db.listApiKeys(limit, undefined, organizationOf(c));
  
  return c.json({ count: result.count, data: result.data });
});

// Create API Key
app.post('/api-keys', async (c) => {
  const db = new DatabaseService(c.env.DB);
  const body = await c.req.json<{ name: string; scopes?: string[]; expiresAt?: string | number }>();
  
  if (!body.name) {
    return c.json({ name: 'ValidationError', errors: [{ field: 'name', message: 'Name is required' }] }, 400);
  }

  const VALID_SCOPES = ['*', 'read', 'write'];
  if (body.scopes !== undefined) {
    if (!Array.isArray(body.scopes) || body.scopes.length === 0 || !body.scopes.every(s => VALID_SCOPES.includes(s))) {
      return c.json(
        { name: 'ValidationError', errors: [{ field: 'scopes', message: `scopes must be a non-empty subset of ${VALID_SCOPES.join(', ')}` }] },
        400
      );
    }
  }

  let expiresAt: number | undefined;
  if (body.expiresAt !== undefined) {
    expiresAt = typeof body.expiresAt === 'number' ? body.expiresAt : parseDate(body.expiresAt);
    if (!expiresAt) {
      return c.json({ name: 'ValidationError', errors: [{ field: 'expires_at', message: 'Invalid date format' }] }, 400);
    }
  }
  
  const apiKeyValue = generateRandomApiKey();
  const keyHash = await hashApiKey(apiKeyValue);
  
  const apiKey = await db.createApiKey(generateId('key'), body.name, keyHash, {
    expiresAt,
    scopes: body.scopes,
    // A key joins the organization of the key that minted it (or the default
    // organization when the very first key is created unauthenticated).
    organizationId: organizationOf(c),
  });
  
  return c.json({
    id: apiKey?.id,
    name: apiKey?.name,
    key: apiKeyValue,
    scopes: apiKey?.scopes,
    expires_at: apiKey?.expiresAt,
    created_at: apiKey?.createdAt,
  }, 201);
});

// Delete API Key
app.delete('/api-keys/:id', async (c) => {
  const db = new DatabaseService(c.env.DB);
  const id = c.req.param('id');
  
  const currentKey = c.get('apiKey');
  if (currentKey?.id === id) {
    return c.json({ name: 'Error', message: 'Cannot delete the currently active API key' }, 400);
  }
  
  const target = await db.getApiKey(id, organizationOf(c));
  if (!target) {
    return c.json({ name: 'Error', message: 'API key not found' }, 404);
  }
  
  await db.deleteApiKey(id);
  
  return c.json({ success: true });
});

// =============================================================================
// Helper Functions
// =============================================================================

function generateRandomApiKey(): string {
  const array = new Uint8Array(32);
  crypto.getRandomValues(array);
  const prefix = 'mg';
  const randomPart = Array.from(array).map(b => b.toString(16).padStart(2, '0')).join('');
  return `${prefix}_${randomPart}`;
}

export default app;

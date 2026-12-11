// ============================================================================
// Auth API - Who Am I
// ============================================================================

import { Hono } from 'hono';
import type { Env } from '../types';
import { DatabaseService } from '../services/db';
import { hashApiKey } from '../middleware/auth';
import { generateId } from '../lib/idempotency';

const app = new Hono<{ Bindings: Env }>();

// =============================================================================
// Middleware - Auth
// =============================================================================

// Protect every auth route except creating the first API key
app.use('/*', async (c, next): Promise<Response | void> => {
  if (c.req.method === 'POST' && c.req.path.endsWith('/auth/api-keys')) {
    await next();
    return;
  }
  const authHeader = c.req.header('Authorization');
  if (!authHeader) {
    return c.json({ name: 'Error', message: 'Authorization header required' }, 401);
    return;
  }
  
  const apiKey = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : authHeader;
  const db = new DatabaseService(c.env.DB);
  const keyHash = await hashApiKey(apiKey);
  const keyRecord = await db.getApiKeyByHash(keyHash);
  if (!keyRecord) {
    return c.json({ name: 'Error', message: 'Invalid API key' }, 401);
    return;
  }
  
  await db.updateApiKeyLastUsed(keyRecord.id);
  c.set('apiKey', keyRecord);
  await next();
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
  const result = await db.listApiKeys(limit);
  
  return c.json({ count: result.count, data: result.data });
});

// Create API Key
app.post('/api-keys', async (c) => {
  const db = new DatabaseService(c.env.DB);
  const body = await c.req.json<{ name: string }>();
  
  if (!body.name) {
    return c.json({ name: 'ValidationError', errors: [{ field: 'name', message: 'Name is required' }] }, 400);
  }
  
  const apiKeyValue = generateRandomApiKey();
  const keyHash = await hashApiKey(apiKeyValue);
  
  const apiKey = await db.createApiKey(generateId('key'), body.name, keyHash);
  
  return c.json({
    id: apiKey?.id,
    name: apiKey?.name,
    key: apiKeyValue,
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

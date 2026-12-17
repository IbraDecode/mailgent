// ============================================================================
// Auth Middleware - API Key Validation
// ============================================================================

import { Context, Next } from 'hono';
import { DatabaseService } from '../services/db';
import type { Env, ApiKey, Identity } from '../types';

// Extend Hono context with auth data
declare module 'hono' {
  interface ContextVariableMap {
    apiKey: ApiKey;
    identity: Identity;
  }
}

// Hash API key for comparison
export async function hashApiKey(apiKey: string): Promise<string> {
  const encoder = new TextEncoder();
  const data = encoder.encode(apiKey);
  const hashBuffer = await crypto.subtle.digest('SHA-256', data);
  const hashArray = Array.from(new Uint8Array(hashBuffer));
  return hashArray.map(b => b.toString(16).padStart(2, '0')).join('');
}

// The organization the authenticated request acts for. Every tenant-scoped
// lookup filters on it, so one organization never sees another's rows.
export function organizationOf(c: Context<{ Bindings: Env }>): string {
  return c.get('identity')?.organizationId ?? 'default';
}

// Auth middleware: validates the API key, its expiry and its scopes
export function authMiddleware() {
  return async (c: Context<{ Bindings: Env }>, next: Next): Promise<Response | void> => {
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

    if (keyRecord.expiresAt && keyRecord.expiresAt <= Date.now()) {
      return c.json({ name: 'Error', message: 'API key expired' }, 401);
    }

    const scopes = keyRecord.scopes?.length ? keyRecord.scopes : ['*'];
    const isRead = c.req.method === 'GET' || c.req.method === 'HEAD';
    const allowed =
      scopes.includes('*') ||
      (isRead && scopes.includes('read')) ||
      (!isRead && scopes.includes('write'));
    if (!allowed) {
      return c.json({ name: 'Error', message: 'API key lacks permission for this request' }, 403);
    }

    await db.updateApiKeyLastUsed(keyRecord.id);

    c.set('apiKey', keyRecord);
    c.set('identity', {
      scopeType: 'organization',
      scopeId: keyRecord.organizationId,
      organizationId: keyRecord.organizationId,
      apiKeyId: keyRecord.id,
    });

    await next();
  };
}

// Optional auth - doesn't fail if no key provided
export function optionalAuthMiddleware() {
  return async (c: Context<{ Bindings: Env }>, next: Next): Promise<Response | void> => {
    const db = new DatabaseService(c.env.DB);
    const authHeader = c.req.header('Authorization');
    
    if (!authHeader) {
      await next();
      return;
    }

    let apiKey = authHeader;
    if (authHeader.startsWith('Bearer ')) {
      apiKey = authHeader.slice(7);
    }

    if (apiKey) {
      const keyHash = await hashApiKey(apiKey);
      const keyRecord = await db.getApiKeyByHash(keyHash);

      if (keyRecord) {
        await db.updateApiKeyLastUsed(keyRecord.id);
        c.set('apiKey', keyRecord);
        c.set('identity', {
          scopeType: 'organization',
          scopeId: keyRecord.organizationId,
          organizationId: keyRecord.organizationId,
          apiKeyId: keyRecord.id,
        });
      }
    }

    await next();
  };
}

// Helper to get identity from context
export function getIdentity(c: Context): Identity | null {
  return c.get('identity') || null;
}

// Helper to get API key from context
export function getApiKey(c: Context): ApiKey | null {
  return c.get('apiKey') || null;
}

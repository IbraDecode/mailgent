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

// Auth middleware factory
export function authMiddleware(env: Env) {
  const db = new DatabaseService(env.DB);

  return async (c: Context, next: Next): Promise<void> => {
    const authHeader = c.req.header('Authorization');
    
    if (!authHeader) {
      c.status(401);
      await c.json({ name: 'Error', message: 'Authorization header required' });
      return;
    }

    let apiKey = authHeader;
    if (authHeader.startsWith('Bearer ')) {
      apiKey = authHeader.slice(7);
    }

    if (!apiKey) {
      c.status(401);
      await c.json({ name: 'Error', message: 'API key required' });
      return;
    }

    const keyHash = await hashApiKey(apiKey);
    const keyRecord = await db.getApiKeyByHash(keyHash);

    if (!keyRecord) {
      c.status(401);
      await c.json({ name: 'Error', message: 'Invalid API key' });
      return;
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
export function optionalAuthMiddleware(env: Env) {
  const db = new DatabaseService(env.DB);

  return async (c: Context, next: Next): Promise<void> => {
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
          scopeId: 'org_001',
          organizationId: 'org_001',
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

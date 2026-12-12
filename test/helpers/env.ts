// Test helpers: a real-SQLite D1 stub (via @libsql/client) and an in-memory
// object storage stub.
import { createClient } from '@libsql/client';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

// Minimal D1Database implementation backed by an in-memory SQLite database,
// so tests run the real SQL (constraints, triggers) of the app's queries.
export async function createTestD1() {
  const client = createClient({ url: ':memory:' });
  await client.execute('PRAGMA foreign_keys = ON');

  const db = {
    prepare: (query: string) => ({
      bind: (...args: unknown[]) => ({
        first: async () => {
          const res = await client.execute({ sql: query, args: args as never[] });
          return res.rows[0] ?? null;
        },
        all: async () => {
          const res = await client.execute({ sql: query, args: args as never[] });
          return { results: res.rows, success: true, meta: {} };
        },
        run: async () => {
          const res = await client.execute({ sql: query, args: args as never[] });
          return {
            success: true,
            meta: {
              changes: res.rowsAffected,
              last_row_id: Number(res.lastInsertRowid ?? 0),
            },
          };
        },
      }),
    }),
    exec: async (query: string) => {
      await client.executeMultiple(query);
      return { count: 0, duration: 0 };
    },
    _client: client,
  };

  // Apply the project's migrations in order
  const migrationsDir = join(process.cwd(), 'migrations');
  for (const file of readdirSync(migrationsDir).filter((f) => f.endsWith('.sql')).sort()) {
    await client.executeMultiple(readFileSync(join(migrationsDir, file), 'utf8'));
  }

  return db;
}

// In-memory stand-in for the S3 bucket used by StorageService
export function createMemoryStorage() {
  const objects = new Map<string, { body: string; contentType: string }>();
  return {
    objects,
    putMessageBody: async (messageId: string, rawEmail: string) => {
      const key = `messages/${messageId}`;
      objects.set(key, { body: rawEmail, contentType: 'message/rfc822' });
      return key;
    },
    getMessageBody: async (key: string) => objects.get(key)?.body ?? null,
    deleteMessageBody: async (key: string) => {
      objects.delete(key);
    },
    putAttachment: async (messageId: string, attachmentId: string, filename: string, data: ArrayBuffer, contentType: string) => {
      const key = `attachments/${messageId}/${attachmentId}/${filename}`;
      objects.set(key, { body: Buffer.from(data).toString(), contentType });
      return key;
    },
    getAttachment: async (key: string) => {
      const object = objects.get(key);
      return object ? { body: Buffer.from(object.body), contentType: object.contentType } : null;
    },
    generateSignedUrl: async (key: string, expiresIn = 3600) =>
      `https://signed.test/${key}?X-Amz-Expires=${expiresIn}`,
  };
}

// Environment bindings for the app under test
export async function createTestEnv() {
  const db = await createTestD1();
  const storage = createMemoryStorage();
  return {
    DB: db,
    STORAGE: storage,
    S3_ENDPOINT: 'https://s3.test',
    S3_BUCKET: 'test',
    S3_REGION: 'test',
    S3_ACCESS_KEY_ID: 'test',
    S3_SECRET_ACCESS_KEY: 'test',
    // The queue binding is unused by the HTTP paths under test
    WEBHOOK_QUEUE: { send: async () => undefined },
    MGENT_VERSION: '0.1.0',
  };
}

export type TestEnv = Awaited<ReturnType<typeof createTestEnv>>;

// Create an API key directly in the database and return its plaintext value
export async function seedApiKey(env: TestEnv, name = 'test-key', organizationId = 'default') {
  const { hashApiKey } = await import('../../src/middleware/auth');
  const { generateId } = await import('../../src/lib/idempotency');
  const key = `mg_test_${Math.random().toString(16).slice(2)}`;
  const id = generateId('key');
  await env.DB._client.execute({
    sql: 'INSERT INTO api_keys (id, name, key_hash, organization_id, created_at) VALUES (?, ?, ?, ?, ?)',
    args: [id, name, await hashApiKey(key), organizationId, Date.now()],
  });
  return { id, key };
}

export function authHeader(key: string) {
  return { Authorization: `Bearer ${key}` };
}

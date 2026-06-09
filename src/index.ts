// ============================================================================
// MailGent - Cloudflare Workers Entry Point
// ============================================================================

import { Hono } from 'hono';
import { cors } from 'hono/cors';
import type { Env } from './types';

// API Routes
import inboxesRoute from './api/inboxes';
import messagesRoute from './api/messages';
import threadsRoute from './api/threads';
import draftsRoute from './api/drafts';
import webhooksRoute from './api/webhooks';
import authRoute from './api/auth';

// Handlers
import emailInboundHandler from './handlers/email-inbound';
import webhookQueueHandler from './handlers/webhook-queue';

const app = new Hono<{ Bindings: Env }>();

// =============================================================================
// Middleware
// =============================================================================

// CORS for development
app.use('*', cors({
  origin: '*',
  allowMethods: ['GET', 'POST', 'PATCH', 'DELETE', 'OPTIONS'],
  allowHeaders: ['Content-Type', 'Authorization', 'X-API-Key'],
}));

// Request logging
app.use('*', async (c, next) => {
  const start = Date.now();
  await next();
  const ms = Date.now() - start;
  console.log(`${c.req.method} ${c.req.path} - ${c.res.status} (${ms}ms)`);
});

// =============================================================================
// Health Check
// =============================================================================

app.get('/health', (c) => c.json({ status: 'ok', version: '0.1.0' }));

// =============================================================================
// API Routes (v0)
// =============================================================================

// Mount route modules
const v0 = new Hono<{ Bindings: Env }>();

// Auth routes (no inbox prefix)
v0.route('/auth', authRoute);

// Inbox routes
v0.route('/inboxes', inboxesRoute);

// Inbox-specific message routes
v0.route('/inboxes', messagesRoute);

// Inbox-specific thread routes
v0.route('/inboxes', threadsRoute);

// Inbox-specific draft routes
v0.route('/inboxes', draftsRoute);

// Webhook routes
v0.route('/webhooks', webhooksRoute);

// Mount under /v0
app.route('/v0', v0);

// =============================================================================
// Email Inbound Handler (Workers Email Routing)
// =============================================================================

// This would be a separate worker or route in production
// For now, we'll handle it via HTTP endpoint for testing
app.post('/inbound', emailInboundHandler);

// =============================================================================
// Scheduled Tasks
// =============================================================================

// Cron endpoint for scheduled tasks (webhook retries, scheduled sends)
app.post('/scheduled', async (c) => {
  // This would be triggered by Cloudflare Cron
  // For now, just acknowledge
  console.log('Scheduled task triggered');
  return c.json({ success: true });
});

// =============================================================================
// Queue Consumer (for webhook dispatch)
// =============================================================================

// This is typically a separate worker consuming from the queue
// For testing, expose an HTTP endpoint
app.post('/process-webhooks', webhookQueueHandler);

// =============================================================================
// 404 Handler
// =============================================================================

app.notFound((c) => {
  return c.json({ name: 'Error', message: 'Not found' }, 404);
});

// =============================================================================
// Error Handler
// =============================================================================

app.onError((c, err) => {
  console.error('Unhandled error:', err);
  void err;
  return (c as unknown as { json: (body: unknown, status?: number) => Response }).json({ name: 'Error', message: 'Internal server error' }, 500);
});

// =============================================================================
// Export for Cloudflare Workers
// =============================================================================

export default app;
export { emailInboundHandler, webhookQueueHandler };

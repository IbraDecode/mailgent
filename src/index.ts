// ============================================================================
// Mailgent - Cloudflare Workers Entry Point
// ============================================================================

import { Hono } from 'hono';
import { cors } from 'hono/cors';
import type { Env } from './types';

// API Routes
import inboxesRoute from './api/inboxes';
import domainsRoute from './api/domains';
import messagesRoute from './api/messages';
import threadsRoute from './api/threads';
import draftsRoute from './api/drafts';
import webhooksRoute from './api/webhooks';
import searchesRoute from './api/searches';
import authRoute from './api/auth';

// Handlers
import emailInboundHandler, { processInboundEmail } from './handlers/email-inbound';
import { processScheduled } from './handlers/scheduled';
import { rateLimitMiddleware } from './middleware/rate-limit';
import webhookQueueHandler, { processQueueMessage } from './handlers/webhook-queue';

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

// Per-key rate limiting for the whole API
v0.use('*', rateLimitMiddleware);

// Auth routes (no inbox prefix)
v0.route('/auth', authRoute);

// Inbox routes
v0.route('/inboxes', inboxesRoute);

// Domain routes
v0.route('/domains', domainsRoute);

// Inbox-specific message routes
v0.route('/inboxes', messagesRoute);

// Inbox-specific thread routes
v0.route('/inboxes', threadsRoute);

// Inbox-specific draft routes
v0.route('/inboxes', draftsRoute);

// Inbox-specific saved search routes
v0.route('/inboxes', searchesRoute);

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

// Manual trigger for the same work the cron does (deliver due messages and
// drafts); useful from tests and when a cron run needs to be replayed.
app.post('/scheduled', async (c) => {
  const result = await processScheduled(c.env);
  return c.json({ success: true, ...result });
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

app.onError((err, c) => {
  console.error('Unhandled error:', err);
  // A missing or malformed JSON body is the client's mistake, not a crash
  if (err instanceof SyntaxError) {
    return c.json(
      { name: 'ValidationError', errors: [{ field: 'body', message: 'Invalid or missing JSON body' }] },
      400
    );
  }
  return c.json({ name: 'Error', message: 'Internal server error' }, 500);
});

// =============================================================================
// Export for Cloudflare Workers
// =============================================================================

export default {
  fetch: app.fetch,
  async queue(batch: MessageBatch<unknown>, env: Env): Promise<void> {
    for (const message of batch.messages) {
      try {
        const outcome = await processQueueMessage(message.body as ArrayBuffer, env);
        if (outcome.delivered || outcome.skipped) {
          message.ack();
        } else {
          // Exponential backoff, capped at one hour
          message.retry({ delaySeconds: Math.min(30 * 2 ** message.attempts, 3600) });
        }
      } catch (error) {
        console.error('Queue message failed:', error);
        message.retry({ delaySeconds: Math.min(30 * 2 ** message.attempts, 3600) });
      }
    }
  },
  // Cloudflare Email Routing: receive mail for this deployment's domains
  async email(message: ForwardableEmailMessage, env: Env): Promise<void> {
    const rawEmail = await new Response(message.raw).text();
    const result = await processInboundEmail(rawEmail, env);
    if (result.status === 404) {
      message.setReject('Inbox not found');
    } else if (result.status >= 400) {
      console.error('Inbound email failed:', result.body);
    }
  },
  // Cron trigger: deliver scheduled messages and drafts
  async scheduled(_controller: ScheduledController, env: Env): Promise<void> {
    const result = await processScheduled(env);
    console.log('Scheduled run:', result);
  },
} satisfies ExportedHandler<Env>;
export { emailInboundHandler, webhookQueueHandler };

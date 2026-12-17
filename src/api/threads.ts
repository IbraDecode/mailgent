// ============================================================================
// Threads API
// ============================================================================

import { Hono } from 'hono';
import type { Env } from '../types';
import { DatabaseService } from '../services/db';
import { authMiddleware, organizationOf } from '../middleware/auth';
import { parsePagination } from '../lib/idempotency';
import { pageCursorFrom } from '../lib/pagination';

const app = new Hono<{ Bindings: Env }>();

// =============================================================================
// Middleware - Auth
// =============================================================================

app.use('/*', authMiddleware());

// =============================================================================
// List Threads
// GET /v0/inboxes/:id/threads
// =============================================================================

app.get('/:inboxId/threads', async (c) => {
  const db = new DatabaseService(c.env.DB);
  const inboxId = c.req.param('inboxId');
  
  const inbox = await db.getInbox(inboxId, organizationOf(c));
  if (!inbox) return c.json({ name: 'Error', message: 'Inbox not found' }, 404);
  
  const { limit, pageToken, ascending } = parsePagination(c);
  const { cursor, invalid } = pageCursorFrom(pageToken);
  if (invalid) {
    return c.json(
      { name: 'ValidationError', errors: [{ field: 'page_token', message: 'Invalid page token' }] },
      400
    );
  }
  const result = await db.listThreads(inboxId, { limit, ascending, cursor });
  
  return c.json({
    count: result.data.length,
    limit,
    next_page_token: result.nextPageToken,
    data: result.data,
  });
});

// =============================================================================
// Search Threads
// GET /v0/inboxes/:id/threads/search
// =============================================================================

app.get('/:inboxId/threads/search', async (c) => {
  const db = new DatabaseService(c.env.DB);
  const inboxId = c.req.param('inboxId');
  const query = c.req.query('q');
  
  if (!query) return c.json({ name: 'Error', message: 'Query parameter q is required' }, 400);
  
  const inbox = await db.getInbox(inboxId, organizationOf(c));
  if (!inbox) return c.json({ name: 'Error', message: 'Inbox not found' }, 404);
  
  const limit = Math.min(parseInt(c.req.query('limit') || '20', 10), 100);
  const messages = await db.searchMessages(inboxId, query, limit * 2);
  
  const threadIds = [...new Set(messages.data.map(m => m.threadId))].slice(0, limit);
  const threads = await Promise.all(threadIds.map(id => db.getThread(id)));
  
  return c.json({ count: threads.length, data: threads.filter(Boolean) });
});

// =============================================================================
// Get Thread
// GET /v0/inboxes/:id/threads/:threadId
// =============================================================================

app.get('/:inboxId/threads/:threadId', async (c) => {
  const db = new DatabaseService(c.env.DB);
  const { inboxId, threadId } = c.req.param();
  
  const inbox = await db.getInbox(inboxId, organizationOf(c));
  if (!inbox) return c.json({ name: 'Error', message: 'Inbox not found' }, 404);
  
  const thread = await db.getThread(threadId);
  if (!thread || thread.inboxId !== inboxId) {
    return c.json({ name: 'Error', message: 'Thread not found' }, 404);
  }
  
  const messages = await db.getThreadMessages(threadId);
  
  return c.json({ ...thread, messages });
});

// =============================================================================
// Update Thread
// PATCH /v0/inboxes/:id/threads/:threadId
// =============================================================================

app.patch('/:inboxId/threads/:threadId', async (c) => {
  const db = new DatabaseService(c.env.DB);
  const { inboxId, threadId } = c.req.param();
  const body = await c.req.json<{ addLabels?: string[]; removeLabels?: string[] }>();
  
  const inbox = await db.getInbox(inboxId, organizationOf(c));
  if (!inbox) return c.json({ name: 'Error', message: 'Inbox not found' }, 404);
  
  const thread = await db.getThread(threadId);
  if (!thread || thread.inboxId !== inboxId) {
    return c.json({ name: 'Error', message: 'Thread not found' }, 404);
  }
  
  const messages = await db.getThreadMessages(threadId);
  for (const message of messages) {
    await db.updateMessageLabels(message.id, body.addLabels || [], body.removeLabels || []);
  }
  
  return c.json({ success: true });
});

// =============================================================================
// Delete Thread
// DELETE /v0/inboxes/:id/threads/:threadId
// =============================================================================

app.delete('/:inboxId/threads/:threadId', async (c) => {
  const db = new DatabaseService(c.env.DB);
  const { inboxId, threadId } = c.req.param();
  const permanent = c.req.query('permanent') === 'true';
  
  const inbox = await db.getInbox(inboxId, organizationOf(c));
  if (!inbox) return c.json({ name: 'Error', message: 'Inbox not found' }, 404);
  
  const thread = await db.getThread(threadId);
  if (!thread || thread.inboxId !== inboxId) {
    return c.json({ name: 'Error', message: 'Thread not found' }, 404);
  }
  
  const messages = await db.getThreadMessages(threadId);
  for (const message of messages) {
    await db.deleteMessage(message.id);
  }
  
  await db.deleteThread(threadId, permanent);
  
  return c.json({ success: true });
});

// =============================================================================
// Get Thread Attachment
// GET /v0/inboxes/:id/threads/:threadId/attachments/:attachmentId
// =============================================================================

app.get('/:inboxId/threads/:threadId/attachments/:attachmentId', async (c) => {
  const db = new DatabaseService(c.env.DB);
  const { inboxId, threadId, attachmentId } = c.req.param();
  
  const inbox = await db.getInbox(inboxId, organizationOf(c));
  if (!inbox) return c.json({ name: 'Error', message: 'Inbox not found' }, 404);
  
  const thread = await db.getThread(threadId);
  if (!thread || thread.inboxId !== inboxId) {
    return c.json({ name: 'Error', message: 'Thread not found' }, 404);
  }
  
  const messages = await db.getThreadMessages(threadId);
  for (const message of messages) {
    if (message.attachments) {
      const attachment = message.attachments.find(a => a.id === attachmentId);
      if (attachment) {
        return c.json({
          attachment_id: attachment.id,
          filename: attachment.filename,
          content_type: attachment.contentType,
          size: attachment.size,
          inline: attachment.inline,
        });
      }
    }
  }
  
  return c.json({ name: 'Error', message: 'Attachment not found' }, 404);
});

export default app;

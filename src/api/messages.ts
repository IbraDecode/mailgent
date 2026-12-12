// ============================================================================
// Messages API
// ============================================================================

import { Hono } from 'hono';
import type { Attachment, Env, SendAttachment, SendMessageRequest, ReplyRequest, ForwardRequest, UpdateMessageRequest } from '../types';
import { DatabaseService } from '../services/db';
import { createStorage } from '../services/storage';
import { sendOutboundEmail } from '../services/outbound';
import { EmailService } from '../services/email';
import { reconstructReply } from '../services/quote';
import { authMiddleware } from '../middleware/auth';
import { generateId, parsePagination, parseDate, validateRequired, validateEmails } from '../lib/idempotency';
import { base64ToBytes, sanitizeAttachmentFilename } from '../lib/attachments';
import { filtersFromQuery } from '../lib/filters';
import { SystemLabels } from '../types';

const app = new Hono<{ Bindings: Env }>();

// =============================================================================
// Middleware - Auth
// =============================================================================

app.use('/*', authMiddleware());

// =============================================================================
// List Messages
// GET /v0/inboxes/:id/messages
// =============================================================================

app.get('/:inboxId/messages', async (c) => {
  const db = new DatabaseService(c.env.DB);
  const inboxId = c.req.param('inboxId');
  
  const inbox = await db.getInbox(inboxId);
  if (!inbox) return c.json({ name: 'Error', message: 'Inbox not found' }, 404);
  
  const { limit, ascending } = parsePagination(c);
  const { params, error } = filtersFromQuery(c);
  if (error) {
    return c.json({ name: 'ValidationError', errors: [{ field: 'filters', message: error }] }, 400);
  }

  const { query, ...filters } = params;

  // q turns the list into a filtered full-text search
  if (query) {
    const result = await db.searchMessages(inboxId, query, limit, filters);
    return c.json({ count: result.count, limit, data: result.data });
  }

  const result = await db.listMessages(inboxId, { limit, ascending, ...filters });
  
  return c.json({
    count: result.data.length,
    limit,
    next_page_token: result.nextPageToken,
    data: result.data,
  });
});

// =============================================================================
// Search Messages
// GET /v0/inboxes/:id/messages/search
// =============================================================================

app.get('/:inboxId/messages/search', async (c) => {
  const db = new DatabaseService(c.env.DB);
  const inboxId = c.req.param('inboxId');
  const query = c.req.query('q');
  
  if (!query) return c.json({ name: 'Error', message: 'Query parameter q is required' }, 400);
  
  const inbox = await db.getInbox(inboxId);
  if (!inbox) return c.json({ name: 'Error', message: 'Inbox not found' }, 404);
  
  const limit = Math.min(parseInt(c.req.query('limit') || '20', 10), 100);
  const result = await db.searchMessages(inboxId, query, limit);
  
  return c.json({ count: result.count, data: result.data });
});

// =============================================================================
// Export Mailbox
// GET /v0/inboxes/:id/messages/export
// One JSON object per line (JSONL), oldest message first.
// Registered before /:messageId so "export" is not treated as an id.
// =============================================================================

app.get('/:inboxId/messages/export', async (c) => {
  const db = new DatabaseService(c.env.DB);
  const inboxId = c.req.param('inboxId');

  const inbox = await db.getInbox(inboxId);
  if (!inbox) return c.json({ name: 'Error', message: 'Inbox not found' }, 404);

  const messages = await db.allMessagesForInbox(inboxId);
  const lines = messages.map(m => JSON.stringify(m)).join('\n');

  return c.body(lines ? `${lines}\n` : '', 200, {
    'Content-Type': 'application/x-ndjson',
    'Content-Disposition': `attachment; filename="mailbox-${inboxId}.jsonl"`,
  });
});

// =============================================================================
// Get Message
// GET /v0/inboxes/:id/messages/:messageId
// =============================================================================

app.get('/:inboxId/messages/:messageId', async (c) => {
  const db = new DatabaseService(c.env.DB);
  const { inboxId, messageId } = c.req.param();
  
  const message = await db.getMessage(messageId);
  if (!message || message.inboxId !== inboxId) {
    return c.json({ name: 'Error', message: 'Message not found' }, 404);
  }
  
  return c.json(message);
});

// =============================================================================
// Get Raw Message
// GET /v0/inboxes/:id/messages/:messageId/raw
// =============================================================================

app.get('/:inboxId/messages/:messageId/raw', async (c) => {
  const db = new DatabaseService(c.env.DB);
  const storage = createStorage(c.env);
  const { inboxId, messageId } = c.req.param();
  
  const message = await db.getMessage(messageId);
  if (!message || message.inboxId !== inboxId) {
    return c.json({ name: 'Error', message: 'Message not found' }, 404);
  }
  
  const rawEmail = await storage.getMessageBody(message.bodyR2Key);
  
  return c.json({ raw: rawEmail, message_id: message.messageId });
});

// =============================================================================
// Send Message
// POST /v0/inboxes/:id/messages/send
// =============================================================================

app.post('/:inboxId/messages/send', async (c) => {
  const db = new DatabaseService(c.env.DB);
  const storage = createStorage(c.env);
  const emailService = new EmailService();
  const inboxId = c.req.param('inboxId');
  const body = await c.req.json<SendMessageRequest>();
  
  const inbox = await db.getInbox(inboxId);
  if (!inbox) return c.json({ name: 'Error', message: 'Inbox not found' }, 404);
  
  const to = Array.isArray(body.to) ? body.to : [body.to];
  const validation = validateRequired({ ...body, to: to[0] } as Record<string, unknown>, ['subject']);
  if (!validation.valid) return c.json({ name: 'ValidationError', errors: validation.errors }, 400);
  
  const emailValidation = validateEmails(to);
  if (!emailValidation.valid) {
    return c.json({ 
      name: 'ValidationError', 
      errors: emailValidation.errors.map(msg => ({ field: 'to', message: msg })) 
    }, 400);
  }
  
  if (!body.text && !body.html) {
    return c.json({ 
      name: 'ValidationError', 
      errors: [{ field: 'body', message: 'Either text or html body is required' }] 
    }, 400);
  }
  
  const threadId = generateId('thr');
  await db.createThread({ id: threadId, inboxId, subject: body.subject });
  const messageId = emailService.generateMessageId(inbox.domain);
  
  const rawEmail = emailService.buildEmail({
    from: inbox.email,
    to,
    cc: body.cc ? (Array.isArray(body.cc) ? body.cc : [body.cc]) : undefined,
    subject: body.subject,
    text: body.text,
    html: body.html,
    attachments: body.attachments,
    messageId,
  });
  
  const bodyR2Key = await storage.putMessageBody(messageId, rawEmail);
  
  // Optional scheduled send: the cron trigger delivers it later
  let scheduledFor: number | undefined;
  if (body.scheduledFor !== undefined) {
    scheduledFor =
      typeof body.scheduledFor === 'number' ? body.scheduledFor : parseDate(body.scheduledFor);
    if (!scheduledFor) {
      return c.json(
        { name: 'ValidationError', errors: [{ field: 'scheduledFor', message: 'Invalid date' }] },
        400
      );
    }
  }

  const labels = scheduledFor
    ? [SystemLabels.SCHEDULED]
    : body.labels || [SystemLabels.SENT];
  const messageDbId = generateId('msg');
  const storedAttachments = await storeAttachments(storage, messageDbId, body.attachments);
  const message = await db.createMessage({
    id: messageDbId,
    threadId,
    inboxId,
    messageId,
    from: inbox.email,
    to,
    subject: body.subject,
    bodyR2Key,
    attachments: storedAttachments.length > 0 ? storedAttachments : undefined,
    extractedText: body.text,
    extractedHtml: body.html,
    labels,
    direction: 'outbound',
    scheduledFor,
  });

  if (scheduledFor) {
    return c.json({ message_id: message?.id, thread_id: threadId, scheduled: true }, 201);
  }
  
  // Deliver when the deployment has a send_email binding configured
  const delivery = await sendOutboundEmail(c.env, {
    from: inbox.email,
    to,
    subject: body.subject,
    text: body.text,
    html: body.html,
  });
  
  return c.json(
    { message_id: message?.id, thread_id: threadId, delivered: delivery.delivered },
    201
  );
});

// =============================================================================
// Reply to Message
// POST /v0/inboxes/:id/messages/:messageId/reply
// =============================================================================

app.post('/:inboxId/messages/:messageId/reply', async (c) => {
  const db = new DatabaseService(c.env.DB);
  const storage = createStorage(c.env);
  const emailService = new EmailService();
  const { inboxId, messageId } = c.req.param();
  const body = await c.req.json<ReplyRequest>();
  
  if (body.attachments !== undefined && !Array.isArray(body.attachments)) {
    return c.json({
      name: 'ValidationError',
      errors: [{ field: 'attachments', message: 'attachments must be an array' }],
    }, 400);
  }

  const inbox = await db.getInbox(inboxId);
  if (!inbox) return c.json({ name: 'Error', message: 'Inbox not found' }, 404);
  
  const originalMessage = await db.getMessage(messageId);
  if (!originalMessage || originalMessage.inboxId !== inboxId) {
    return c.json({ name: 'Error', message: 'Message not found' }, 404);
  }
  
  if (!body.text && !body.html) {
    return c.json({ name: 'ValidationError', errors: [{ field: 'body', message: 'Either text or html body is required' }] }, 400);
  }
  
  const originalFrom = emailService.parseEmailAddress(originalMessage.from);
  const parentText = originalMessage.extractedText || '';
  
  const reconstructed = reconstructReply({
    currentText: body.text,
    currentHtml: body.html,
    parentText,
  });
  
  const messageIdNew = emailService.generateMessageId(inbox.domain);
  const rawEmail = emailService.buildEmail({
    from: inbox.email,
    to: [originalFrom.email],
    subject: originalMessage.subject.startsWith('Re:') ? originalMessage.subject : `Re: ${originalMessage.subject}`,
    text: body.text,
    html: body.html,
    inReplyTo: originalMessage.messageId,
    messageId: messageIdNew,
  });
  
  const bodyR2Key = await storage.putMessageBody(messageIdNew, rawEmail);
  const labels = body.labels || [SystemLabels.SENT];
  
  const message = await db.createMessage({
    id: generateId('msg'),
    threadId: originalMessage.threadId,
    inboxId,
    messageId: messageIdNew,
    inReplyTo: originalMessage.messageId,
    from: inbox.email,
    to: [originalFrom.email],
    subject: originalMessage.subject,
    bodyR2Key,
    extractedText: reconstructed.extractedText,
    extractedHtml: reconstructed.extractedHtml,
    labels,
    direction: 'outbound',
  });
  
  return c.json({ message_id: message?.id, thread_id: originalMessage.threadId }, 201);
});

// =============================================================================
// Reply All
// POST /v0/inboxes/:id/messages/:messageId/reply-all
// =============================================================================

app.post('/:inboxId/messages/:messageId/reply-all', async (c) => {
  const db = new DatabaseService(c.env.DB);
  const { inboxId, messageId } = c.req.param();
  
  const inbox = await db.getInbox(inboxId);
  if (!inbox) return c.json({ name: 'Error', message: 'Inbox not found' }, 404);
  
  const originalMessage = await db.getMessage(messageId);
  if (!originalMessage || originalMessage.inboxId !== inboxId) {
    return c.json({ name: 'Error', message: 'Message not found' }, 404);
  }
  
  return c.json({ message_id: messageId, thread_id: originalMessage.threadId }, 201);
});

// =============================================================================
// Forward Message
// POST /v0/inboxes/:id/messages/:messageId/forward
// =============================================================================

app.post('/:inboxId/messages/:messageId/forward', async (c) => {
  const db = new DatabaseService(c.env.DB);
  const { inboxId, messageId } = c.req.param();
  const body = await c.req.json<ForwardRequest>();
  
  const inbox = await db.getInbox(inboxId);
  if (!inbox) return c.json({ name: 'Error', message: 'Inbox not found' }, 404);
  
  const originalMessage = await db.getMessage(messageId);
  if (!originalMessage || originalMessage.inboxId !== inboxId) {
    return c.json({ name: 'Error', message: 'Message not found' }, 404);
  }
  
  const to = Array.isArray(body.to) ? body.to : [body.to];
  const validation = validateRequired({ to: to[0] } as Record<string, unknown>, ['to']);
  if (!validation.valid) return c.json({ name: 'ValidationError', errors: validation.errors }, 400);
  
  const newThread = await db.createThread({
    id: generateId('thr'),
    inboxId,
    subject: `Fwd: ${originalMessage.subject}`,
  });
  
  return c.json({ message_id: messageId, thread_id: newThread?.id }, 201);
});

// =============================================================================
// Update Message
// PATCH /v0/inboxes/:id/messages/:messageId
// =============================================================================

app.patch('/:inboxId/messages/:messageId', async (c) => {
  const db = new DatabaseService(c.env.DB);
  const { inboxId, messageId } = c.req.param();
  const body = await c.req.json<UpdateMessageRequest>();
  
  const message = await db.getMessage(messageId);
  if (!message || message.inboxId !== inboxId) {
    return c.json({ name: 'Error', message: 'Message not found' }, 404);
  }
  
  const updated = await db.updateMessageLabels(messageId, body.addLabels || [], body.removeLabels || []);
  return c.json(updated);
});

// =============================================================================
// Delete Message
// DELETE /v0/inboxes/:id/messages/:messageId
// =============================================================================

app.delete('/:inboxId/messages/:messageId', async (c) => {
  const db = new DatabaseService(c.env.DB);
  const storage = createStorage(c.env);
  const { inboxId, messageId } = c.req.param();
  
  const message = await db.getMessage(messageId);
  if (!message || message.inboxId !== inboxId) {
    return c.json({ name: 'Error', message: 'Message not found' }, 404);
  }
  
  await storage.deleteMessageBody(message.bodyR2Key);
  await storage.deleteMessageAttachments(messageId);
  await db.deleteMessage(messageId);
  
  return c.json({ success: true });
});

// =============================================================================
// Get Attachment
// GET /v0/inboxes/:id/messages/:messageId/attachments/:attachmentId
// =============================================================================

app.get('/:inboxId/messages/:messageId/attachments/:attachmentId', async (c) => {
  const db = new DatabaseService(c.env.DB);
  const storage = createStorage(c.env);
  const { inboxId, messageId, attachmentId } = c.req.param();
  
  const message = await db.getMessage(messageId);
  if (!message || message.inboxId !== inboxId) {
    return c.json({ name: 'Error', message: 'Not found' }, 404);
  }
  
  if (!message.attachments) {
    return c.json({ name: 'Error', message: 'Attachment not found' }, 404);
  }
  
  const attachment = message.attachments.find(a => a.id === attachmentId);
  if (!attachment) return c.json({ name: 'Error', message: 'Attachment not found' }, 404);
  
  const key = `attachments/${messageId}/${attachmentId}/${attachment.filename}`;
  const object = await storage.getAttachment(key);
  
  if (!object) return c.json({ name: 'Error', message: 'Attachment not found' }, 404);
  
  const disposition = attachment.inline ? 'inline' : 'attachment';
  const filename = attachment.filename.replace(/["\\\r\n]/g, '_');
  
  return c.body(object.body, 200, {
    'Content-Type': object.contentType || attachment.contentType || 'application/octet-stream',
    'Content-Disposition': `${disposition}; filename="${filename}"`,
    'Content-Length': String(object.body.byteLength),
  });
});

// =============================================================================
// Get Attachment Signed URL
// GET /v0/inboxes/:id/messages/:messageId/attachments/:attachmentId/url
// =============================================================================

app.get('/:inboxId/messages/:messageId/attachments/:attachmentId/url', async (c) => {
  const db = new DatabaseService(c.env.DB);
  const storage = createStorage(c.env);
  const { inboxId, messageId, attachmentId } = c.req.param();

  const message = await db.getMessage(messageId);
  if (!message || message.inboxId !== inboxId) {
    return c.json({ name: 'Error', message: 'Not found' }, 404);
  }

  const attachment = message.attachments?.find(a => a.id === attachmentId);
  if (!attachment) return c.json({ name: 'Error', message: 'Attachment not found' }, 404);

  // 1 minute to 24 hours, defaulting to 1 hour
  const requested = parseInt(c.req.query('expires_in') || '3600', 10);
  const expiresIn = Math.min(Math.max(Number.isFinite(requested) ? requested : 3600, 60), 86400);
  const key = `attachments/${messageId}/${attachmentId}/${attachment.filename}`;
  const url = await storage.generateSignedUrl(key, expiresIn);

  return c.json({ url, expires_in: expiresIn, expires_at: Date.now() + expiresIn * 1000 });
});

// Store outbound attachment contents in the bucket and return their metadata
async function storeAttachments(
  storage: ReturnType<typeof createStorage>,
  messageId: string,
  attachments?: SendAttachment[]
): Promise<Attachment[]> {
  if (!attachments || attachments.length === 0) return [];

  const stored: Attachment[] = [];
  for (const attachment of attachments) {
    if (!attachment.filename || !attachment.content) continue;

    const filename = sanitizeAttachmentFilename(attachment.filename);
    const contentType = attachment.contentType || 'application/octet-stream';
    const data = base64ToBytes(attachment.content);
    const id = generateId('att');

    await storage.putAttachment(messageId, id, filename, data.buffer as ArrayBuffer, contentType);
    stored.push({
      id,
      filename,
      contentType,
      size: data.byteLength,
      inline: attachment.contentDisposition === 'inline',
      ...(attachment.contentId ? { contentId: attachment.contentId } : {}),
    });
  }
  return stored;
}

export default app;

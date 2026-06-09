// ============================================================================
// Drafts API
// ============================================================================

import { Hono } from 'hono';
import type { Env, CreateDraftRequest, UpdateDraftRequest } from '../types';
import { DatabaseService } from '../services/db';
import { EmailService } from '../services/email';
import { hashApiKey } from '../middleware/auth';
import { generateId, parseDate, validateEmails } from '../lib/idempotency';
import { SystemLabels } from '../types';

const app = new Hono<{ Bindings: Env }>();

// =============================================================================
// Middleware - Auth
// =============================================================================

app.use('/*', async (c, next): Promise<void> => {
  const authHeader = c.req.header('Authorization');
  if (!authHeader) {
    c.status(401);
    await c.json({ name: 'Error', message: 'Authorization header required' });
    return;
  }
  
  const apiKey = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : authHeader;
  const db = new DatabaseService(c.env.DB);
  const keyHash = await hashApiKey(apiKey);
  const keyRecord = await db.getApiKeyByHash(keyHash);
  if (!keyRecord) {
    c.status(401);
    await c.json({ name: 'Error', message: 'Invalid API key' });
    return;
  }
  
  await db.updateApiKeyLastUsed(keyRecord.id);
  await next();
});

// =============================================================================
// List Drafts
// GET /v0/inboxes/:id/drafts
// =============================================================================

app.get('/:inboxId/drafts', async (c) => {
  const db = new DatabaseService(c.env.DB);
  const inboxId = c.req.param('inboxId');
  
  const inbox = await db.getInbox(inboxId);
  if (!inbox) return c.json({ name: 'Error', message: 'Inbox not found' }, 404);
  
  const limit = Math.min(parseInt(c.req.query('limit') || '20', 10), 100);
  const result = await db.listDrafts(inboxId, limit);
  
  return c.json({ count: result.count, data: result.data });
});

// =============================================================================
// Get Draft
// GET /v0/inboxes/:id/drafts/:draftId
// =============================================================================

app.get('/:inboxId/drafts/:draftId', async (c) => {
  const db = new DatabaseService(c.env.DB);
  const { inboxId, draftId } = c.req.param();
  
  const inbox = await db.getInbox(inboxId);
  if (!inbox) return c.json({ name: 'Error', message: 'Inbox not found' }, 404);
  
  const draft = await db.getDraft(draftId);
  if (!draft || draft.inboxId !== inboxId) {
    return c.json({ name: 'Error', message: 'Draft not found' }, 404);
  }
  
  return c.json(draft);
});

// =============================================================================
// Create Draft
// POST /v0/inboxes/:id/drafts
// =============================================================================

app.post('/:inboxId/drafts', async (c) => {
  const db = new DatabaseService(c.env.DB);
  const inboxId = c.req.param('inboxId');
  const body = await c.req.json<CreateDraftRequest>();
  
  const inbox = await db.getInbox(inboxId);
  if (!inbox) return c.json({ name: 'Error', message: 'Inbox not found' }, 404);
  
  if (body.to) {
    const to = Array.isArray(body.to) ? body.to : [body.to];
    const validation = validateEmails(to);
    if (!validation.valid) {
      return c.json({ 
        name: 'ValidationError', 
        errors: validation.errors.map(msg => ({ field: 'to', message: msg })) 
      }, 400);
    }
  }
  
  let sendAt: number | undefined;
  if (body.sendAt) {
    sendAt = parseDate(body.sendAt);
    if (!sendAt) {
      return c.json({ name: 'ValidationError', errors: [{ field: 'send_at', message: 'Invalid date format' }] }, 400);
    }
  }
  
  const labels = body.labels || ['draft'];
  if (sendAt) labels.push(SystemLabels.SCHEDULED);
  
  const draft = await db.createDraft({
    id: generateId('dft'),
    inboxId,
    to: body.to ? (Array.isArray(body.to) ? body.to : [body.to]) : undefined,
    cc: body.cc ? (Array.isArray(body.cc) ? body.cc : [body.cc]) : undefined,
    bcc: body.bcc ? (Array.isArray(body.bcc) ? body.bcc : [body.bcc]) : undefined,
    subject: body.subject,
    text: body.text,
    html: body.html,
    attachments: body.attachments,
    headers: body.headers,
    sendAt,
    labels,
  });
  
  return c.json(draft, 201);
});

// =============================================================================
// Update Draft
// PATCH /v0/inboxes/:id/drafts/:draftId
// =============================================================================

app.patch('/:inboxId/drafts/:draftId', async (c) => {
  const db = new DatabaseService(c.env.DB);
  const { inboxId, draftId } = c.req.param();
  const body = await c.req.json<UpdateDraftRequest>();
  
  const draft = await db.getDraft(draftId);
  if (!draft || draft.inboxId !== inboxId) {
    return c.json({ name: 'Error', message: 'Draft not found' }, 404);
  }
  
  let sendAt: number | undefined;
  if (body.sendAt) {
    sendAt = parseDate(body.sendAt);
  }
  
  const updated = await db.updateDraft(draftId, {
    ...body,
    to: body.to ? (Array.isArray(body.to) ? body.to : [body.to]) : undefined,
    cc: body.cc ? (Array.isArray(body.cc) ? body.cc : [body.cc]) : undefined,
    bcc: body.bcc ? (Array.isArray(body.bcc) ? body.bcc : [body.bcc]) : undefined,
    sendAt,
  });
  
  return c.json(updated);
});

// =============================================================================
// Delete Draft
// DELETE /v0/inboxes/:id/drafts/:draftId
// =============================================================================

app.delete('/:inboxId/drafts/:draftId', async (c) => {
  const db = new DatabaseService(c.env.DB);
  const { inboxId, draftId } = c.req.param();
  
  const draft = await db.getDraft(draftId);
  if (!draft || draft.inboxId !== inboxId) {
    return c.json({ name: 'Error', message: 'Draft not found' }, 404);
  }
  
  await db.deleteDraft(draftId);
  
  return c.json({ success: true });
});

// =============================================================================
// Send Draft
// POST /v0/inboxes/:id/drafts/:draftId/send
// =============================================================================

app.post('/:inboxId/drafts/:draftId/send', async (c) => {
  const db = new DatabaseService(c.env.DB);
  const emailService = new EmailService();
  const { inboxId, draftId } = c.req.param();
  const body = await c.req.json<{ to?: string | string[] } | undefined>();
  
  const inbox = await db.getInbox(inboxId);
  if (!inbox) return c.json({ name: 'Error', message: 'Inbox not found' }, 404);
  
  const draft = await db.getDraft(draftId);
  if (!draft || draft.inboxId !== inboxId) {
    return c.json({ name: 'Error', message: 'Draft not found' }, 404);
  }
  
  let to = draft.to;
  if (body?.to) {
    to = Array.isArray(body.to) ? body.to : [body.to];
  }
  
  if (!to || to.length === 0) {
    return c.json({ name: 'ValidationError', errors: [{ field: 'to', message: 'Recipients required' }] }, 400);
  }
  
  const threadId = generateId('thr');
  const messageId = emailService.generateMessageId(inbox.domain);
  
  const rawEmail = emailService.buildEmail({
    from: inbox.email,
    to,
    cc: draft.cc,
    bcc: draft.bcc,
    subject: draft.subject || '',
    text: draft.text,
    html: draft.html,
    attachments: draft.attachments,
    headers: draft.headers,
    messageId,
  });
  
  void rawEmail;
  
  const message = await db.createMessage({
    id: generateId('msg'),
    threadId,
    inboxId,
    messageId,
    from: inbox.email,
    to,
    cc: draft.cc,
    subject: draft.subject || '',
    bodyR2Key: `messages/${messageId}`,
    extractedText: draft.text,
    extractedHtml: draft.html,
    labels: [SystemLabels.SENT],
    direction: 'outbound',
    draftId,
  });
  
  await db.deleteDraft(draftId);
  
  return c.json({ message_id: message?.id, thread_id: threadId }, 201);
});

// =============================================================================
// Get Draft Attachment
// GET /v0/inboxes/:id/drafts/:draftId/attachments/:attachmentId
// =============================================================================

app.get('/:inboxId/drafts/:draftId/attachments/:attachmentId', async (c) => {
  const db = new DatabaseService(c.env.DB);
  const { inboxId, draftId, attachmentId: _attachmentId } = c.req.param();
  
  const draft = await db.getDraft(draftId);
  if (!draft || draft.inboxId !== inboxId) {
    return c.json({ name: 'Error', message: 'Draft not found' }, 404);
  }
  
  if (!draft.attachments) {
    return c.json({ name: 'Error', message: 'Attachment not found' }, 404);
  }
  
  return c.json({ name: 'Error', message: 'Attachment download not implemented yet' }, 501);
});

export default app;

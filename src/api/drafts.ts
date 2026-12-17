// ============================================================================
// Drafts API
// ============================================================================

import { Hono } from 'hono';
import type { Env, CreateDraftRequest, UpdateDraftRequest } from '../types';
import { DatabaseService } from '../services/db';
import { sendDraft } from '../services/sender';
import { authMiddleware, organizationOf } from '../middleware/auth';
import { generateId, parseDate, validateEmails } from '../lib/idempotency';
import {
  assignAttachmentIds,
  base64ToBytes,
  sanitizeAttachmentFilename,
} from '../lib/attachments';
import { SystemLabels } from '../types';

const app = new Hono<{ Bindings: Env }>();

// =============================================================================
// Middleware - Auth
// =============================================================================

app.use('/*', authMiddleware());

// =============================================================================
// List Drafts
// GET /v0/inboxes/:id/drafts
// =============================================================================

app.get('/:inboxId/drafts', async (c) => {
  const db = new DatabaseService(c.env.DB);
  const inboxId = c.req.param('inboxId');
  
  const inbox = await db.getInbox(inboxId, organizationOf(c));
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
  
  const inbox = await db.getInbox(inboxId, organizationOf(c));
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
  
  const inbox = await db.getInbox(inboxId, organizationOf(c));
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
    text: body.text ?? body.body,
    html: body.html,
    attachments: body.attachments ? assignAttachmentIds(body.attachments) : undefined,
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
  
  const inbox = await db.getInbox(inboxId, organizationOf(c));
  if (!inbox) return c.json({ name: 'Error', message: 'Inbox not found' }, 404);
  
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
    text: body.text ?? body.body,
    to: body.to ? (Array.isArray(body.to) ? body.to : [body.to]) : undefined,
    cc: body.cc ? (Array.isArray(body.cc) ? body.cc : [body.cc]) : undefined,
    bcc: body.bcc ? (Array.isArray(body.bcc) ? body.bcc : [body.bcc]) : undefined,
    attachments: body.attachments ? assignAttachmentIds(body.attachments) : undefined,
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
  const inbox = await db.getInbox(inboxId, organizationOf(c));
  if (!inbox) return c.json({ name: 'Error', message: 'Inbox not found' }, 404);
  
  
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
  const { inboxId, draftId } = c.req.param();
  // The body is optional: a draft can be sent as-is
  const body = await c.req.json<{ to?: string | string[] } | undefined>().catch(() => undefined);

  const inbox = await db.getInbox(inboxId, organizationOf(c));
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

  if (!draft.text && !draft.html && !(draft.attachments && draft.attachments.length > 0)) {
    return c.json(
      { name: 'ValidationError', errors: [{ field: 'body', message: 'Draft has no text, html or attachments to send' }] },
      400
    );
  }

  const result = await sendDraft(c.env, db, inbox, draft, to);
  
  return c.json(
    { message_id: result.messageId, thread_id: result.threadId, delivered: result.delivered },
    201
  );
});

// =============================================================================
// Get Draft Attachment
// GET /v0/inboxes/:id/drafts/:draftId/attachments/:attachmentId
// =============================================================================

app.get('/:inboxId/drafts/:draftId/attachments/:attachmentId', async (c) => {
  const db = new DatabaseService(c.env.DB);
  const { inboxId, draftId, attachmentId } = c.req.param();
  const inbox = await db.getInbox(inboxId, organizationOf(c));
  if (!inbox) return c.json({ name: 'Error', message: 'Inbox not found' }, 404);
  
  
  const draft = await db.getDraft(draftId);
  if (!draft || draft.inboxId !== inboxId) {
    return c.json({ name: 'Error', message: 'Draft not found' }, 404);
  }
  
  const attachments = draft.attachments ?? [];
  // Prefer the stable id; fall back to the filename so drafts written before
  // ids existed (or a client that only knows the name) still download.
  const attachment =
    attachments.find((a) => a.id === attachmentId) ??
    attachments.find((a) => a.filename === attachmentId);
  
  if (!attachment || !attachment.content) {
    return c.json({ name: 'Error', message: 'Attachment not found' }, 404);
  }
  
  // Draft attachments are stored inline as base64, so no bucket round-trip:
  // decode and stream the bytes straight back.
  const bytes = base64ToBytes(attachment.content);
  const disposition = attachment.contentDisposition === 'inline' ? 'inline' : 'attachment';
  const filename = sanitizeAttachmentFilename(attachment.filename || 'attachment.bin');
  
  return c.body(bytes, 200, {
    'Content-Type': attachment.contentType || 'application/octet-stream',
    'Content-Disposition': `${disposition}; filename="${filename}"`,
    'Content-Length': String(bytes.byteLength),
  });
});

export default app;

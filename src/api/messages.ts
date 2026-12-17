// ============================================================================
// Messages API
// ============================================================================

import { Hono } from 'hono';
import type { Attachment, Env, Message, SendAttachment, SendMessageRequest, ReplyRequest, ForwardRequest, UpdateMessageRequest } from '../types';
import { DatabaseService } from '../services/db';
import { createStorage } from '../services/storage';
import { sendOutboundEmail } from '../services/outbound';
import { queueMessageSent } from '../services/webhook';
import { EmailService } from '../services/email';
import { reconstructReply, buildForwardedText, buildForwardedHtml } from '../services/quote';
import { authMiddleware, organizationOf } from '../middleware/auth';
import { generateId, parsePagination, parseDate, validateRequired, validateEmails } from '../lib/idempotency';
import { pageCursorFrom } from '../lib/pagination';
import { base64ToBytes, bytesToBase64, sanitizeAttachmentFilename } from '../lib/attachments';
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

  const result = await db.listMessages(inboxId, { limit, ascending, ...filters, cursor });
  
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
  
  const inbox = await db.getInbox(inboxId, organizationOf(c));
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

  const inbox = await db.getInbox(inboxId, organizationOf(c));
  if (!inbox) return c.json({ name: 'Error', message: 'Inbox not found' }, 404);

  const messages = await db.allMessagesForInbox(inboxId);
  const lines = messages.map(m => JSON.stringify(m)).join('\n');

  return c.body(lines ? `${lines}\n` : '', 200, {
    'Content-Type': 'application/x-ndjson',
    'Content-Disposition': `attachment; filename="mailbox-${inboxId}.jsonl"`,
  });
});

// =============================================================================
// Import Mailbox
// POST /v0/inboxes/:id/messages/import
// Accepts the JSONL produced by the export endpoint, one message per line.
// =============================================================================

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function stringArray(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.filter((item): item is string => typeof item === 'string' && item.length > 0);
  }
  if (typeof value === 'string' && value.length > 0) return [value];
  return [];
}

function attachmentList(value: unknown): Attachment[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is Attachment => {
    if (!item || typeof item !== 'object') return false;
    const candidate = item as Partial<Attachment>;
    return typeof candidate.id === 'string' && typeof candidate.filename === 'string';
  });
}

// Rebuild a minimal RFC 822 message when the exported body is no longer in the
// bucket, so the raw endpoint keeps working after an import.
function buildRawMessage(message: {
  from: string;
  to: string[];
  subject: string;
  messageId: string;
  createdAt?: number;
  text?: string;
}): string {
  const headers = [
    `From: ${message.from}`,
    `To: ${message.to.join(', ')}`,
    `Subject: ${message.subject}`,
    `Message-ID: ${message.messageId}`,
    `Date: ${new Date(message.createdAt ?? Date.now()).toUTCString()}`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=utf-8',
  ];
  return `${headers.join('\r\n')}\r\n\r\n${message.text ?? ''}\r\n`;
}

app.post('/:inboxId/messages/import', async (c) => {
  const db = new DatabaseService(c.env.DB);
  const storage = createStorage(c.env);
  const inboxId = c.req.param('inboxId');

  const inbox = await db.getInbox(inboxId, organizationOf(c));
  if (!inbox) return c.json({ name: 'Error', message: 'Inbox not found' }, 404);

  const lines = (await c.req.text())
    .split('\n')
    .map(line => line.trim())
    .filter(Boolean);

  if (lines.length === 0) {
    return c.json({
      name: 'ValidationError',
      errors: [{ field: 'body', message: 'No messages to import' }],
    }, 400);
  }

  const result = {
    imported: 0,
    skipped: 0,
    failed: 0,
    errors: [] as { line: number; message: string }[],
  };
  // Source thread/message ids -> ids created in the target inbox
  const threadIds = new Map<string, string>();
  const messageIds = new Map<string, string>();

  for (const [index, line] of lines.entries()) {
    let entry: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(line);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('not an object');
      }
      entry = parsed as Record<string, unknown>;
    } catch {
      result.failed++;
      result.errors.push({ line: index + 1, message: 'Invalid JSON object' });
      continue;
    }

    const from = optionalString(entry.from);
    const to = stringArray(entry.to);
    if (!from || to.length === 0) {
      result.failed++;
      result.errors.push({ line: index + 1, message: 'from and to are required' });
      continue;
    }

    const originalMessageId = optionalString(entry.messageId) ?? `<${generateId('msg')}@imported>`;
    // Deterministic id used when the original already belongs to another inbox,
    // so importing the same file twice into the same inbox stays idempotent.
    const rewrittenMessageId = `<${originalMessageId.replace(/^<|>$/g, '')}.${inboxId}@imported>`;
    const existing = await db.getMessageByMessageId(originalMessageId);
    const alreadyImported = await db.getMessageByMessageId(rewrittenMessageId);
    if (existing?.inboxId === inboxId || alreadyImported) {
      result.skipped++;
      continue;
    }

    try {
      const subject = optionalString(entry.subject) ?? '(no subject)';
      const createdAt = typeof entry.createdAt === 'number' && Number.isFinite(entry.createdAt)
        ? entry.createdAt
        : undefined;
      const cc = stringArray(entry.cc);
      const bcc = stringArray(entry.bcc);

      const threadKey = optionalString(entry.threadId)
        ?? `message:${optionalString(entry.id) ?? originalMessageId}`;
      let threadId = threadIds.get(threadKey);
      if (!threadId) {
        const thread = await db.createThread({ id: generateId('thr'), inboxId, subject });
        threadId = thread!.id;
        threadIds.set(threadKey, threadId);
      }

      // Keep the original id when it is free; a message stored in another
      // inbox would violate the global message_id uniqueness, so rewrite it.
      const messageId = existing ? rewrittenMessageId : originalMessageId;

      const originalInReplyTo = optionalString(entry.inReplyTo);
      const inReplyTo = originalInReplyTo
        ? messageIds.get(originalInReplyTo)
          ?? (await db.getMessageByMessageId(originalInReplyTo) ? originalInReplyTo : undefined)
        : undefined;

      const newId = generateId('msg');
      const sourceBodyKey = optionalString(entry.bodyR2Key);
      let rawEmail = sourceBodyKey ? await storage.getMessageBody(sourceBodyKey) : null;
      if (!rawEmail) {
        rawEmail = buildRawMessage({
          from,
          to,
          subject,
          messageId,
          createdAt,
          text: optionalString(entry.extractedText) ?? optionalString(entry.extractedHtml),
        });
      }
      const bodyR2Key = await storage.putMessageBody(newId, rawEmail);

      // Copy attachment objects that still exist in the bucket: metadata
      // without a body would only produce broken downloads.
      const sourceId = optionalString(entry.id);
      const attachments: Attachment[] = [];
      for (const attachment of attachmentList(entry.attachments)) {
        if (!sourceId) continue;
        const source = await storage.getAttachment(
          `attachments/${sourceId}/${attachment.id}/${attachment.filename}`
        );
        if (!source) continue;
        const contentType = attachment.contentType || source.contentType;
        await storage.putAttachment(newId, attachment.id, attachment.filename, source.body, contentType);
        attachments.push({ ...attachment, contentType, size: source.body.byteLength });
      }

      await db.createMessage({
        id: newId,
        threadId,
        inboxId,
        messageId,
        inReplyTo,
        from,
        to,
        cc: cc.length > 0 ? cc : undefined,
        bcc: bcc.length > 0 ? bcc : undefined,
        subject,
        bodyR2Key,
        attachments: attachments.length > 0 ? attachments : undefined,
        extractedText: optionalString(entry.extractedText),
        extractedHtml: optionalString(entry.extractedHtml),
        references: stringArray(entry.references).map(ref => messageIds.get(ref) ?? ref),
        labels: stringArray(entry.labels),
        direction: entry.direction === 'outbound' ? 'outbound' : 'inbound',
        createdAt,
      });

      messageIds.set(originalMessageId, messageId);
      result.imported++;
    } catch (error) {
      result.failed++;
      result.errors.push({
        line: index + 1,
        message: error instanceof Error ? error.message : 'Unknown error',
      });
    }
  }

  return c.json(result);
});

// =============================================================================
// Get Message
// GET /v0/inboxes/:id/messages/:messageId
// =============================================================================

app.get('/:inboxId/messages/:messageId', async (c) => {
  const db = new DatabaseService(c.env.DB);
  const { inboxId, messageId } = c.req.param();
  const inbox = await db.getInbox(inboxId, organizationOf(c));
  if (!inbox) return c.json({ name: 'Error', message: 'Inbox not found' }, 404);
  
  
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
  const inbox = await db.getInbox(inboxId, organizationOf(c));
  if (!inbox) return c.json({ name: 'Error', message: 'Inbox not found' }, 404);
  
  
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
  const text = body.text ?? body.body;
  
  const inbox = await db.getInbox(inboxId, organizationOf(c));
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

  const cc = addressArray(body.cc);
  const bcc = addressArray(body.bcc);
  for (const [field, list] of [['cc', cc], ['bcc', bcc]] as const) {
    const validation = validateEmails(list);
    if (!validation.valid) {
      return c.json({
        name: 'ValidationError',
        errors: validation.errors.map(msg => ({ field, message: msg })),
      }, 400);
    }
  }
  
  if (!text && !body.html) {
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
    cc: cc.length > 0 ? cc : undefined,
    subject: body.subject,
    text,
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
    cc: cc.length > 0 ? cc : undefined,
    bcc: bcc.length > 0 ? bcc : undefined,
    subject: body.subject,
    bodyR2Key,
    attachments: storedAttachments.length > 0 ? storedAttachments : undefined,
    extractedText: text,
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
    cc: cc.length > 0 ? cc : undefined,
    bcc: bcc.length > 0 ? bcc : undefined,
    subject: body.subject,
    text,
    html: body.html,
    raw: rawEmail,
  });
  await queueMessageSent(c.env, db, message, delivery.delivered);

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
  const text = body.text ?? body.body;
  
  if (body.attachments !== undefined && !Array.isArray(body.attachments)) {
    return c.json({
      name: 'ValidationError',
      errors: [{ field: 'attachments', message: 'attachments must be an array' }],
    }, 400);
  }

  const inbox = await db.getInbox(inboxId, organizationOf(c));
  if (!inbox) return c.json({ name: 'Error', message: 'Inbox not found' }, 404);
  
  const originalMessage = await db.getMessage(messageId);
  if (!originalMessage || originalMessage.inboxId !== inboxId) {
    return c.json({ name: 'Error', message: 'Message not found' }, 404);
  }
  
  if (!text && !body.html) {
    return c.json({ name: 'ValidationError', errors: [{ field: 'body', message: 'Either text or html body is required' }] }, 400);
  }

  const cc = addressArray(body.cc);
  const ccValidation = validateEmails(cc);
  if (!ccValidation.valid) {
    return c.json({
      name: 'ValidationError',
      errors: ccValidation.errors.map(msg => ({ field: 'cc', message: msg })),
    }, 400);
  }

  const originalFrom = emailService.parseEmailAddress(originalMessage.from);
  const parentText = originalMessage.extractedText || '';
  
  const reconstructed = reconstructReply({
    currentText: text,
    currentHtml: body.html,
    parentText,
  });
  
  const messageIdNew = emailService.generateMessageId(inbox.domain);
  const subject = originalMessage.subject.startsWith('Re:')
    ? originalMessage.subject
    : `Re: ${originalMessage.subject}`;
  const rawEmail = emailService.buildEmail({
    from: inbox.email,
    to: [originalFrom.email],
    cc: cc.length > 0 ? cc : undefined,
    subject,
    text,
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
    cc: cc.length > 0 ? cc : undefined,
    subject: originalMessage.subject,
    bodyR2Key,
    extractedText: reconstructed.extractedText,
    extractedHtml: reconstructed.extractedHtml,
    labels,
    direction: 'outbound',
  });

  const delivery = await sendOutboundEmail(c.env, {
    from: inbox.email,
    to: [originalFrom.email],
    cc: cc.length > 0 ? cc : undefined,
    subject,
    text,
    html: body.html,
    raw: rawEmail,
  });
  await queueMessageSent(c.env, db, message, delivery.delivered);

  return c.json(
    { message_id: message?.id, thread_id: originalMessage.threadId, delivered: delivery.delivered },
    201
  );
});

// =============================================================================
// Reply All
// POST /v0/inboxes/:id/messages/:messageId/reply-all
// =============================================================================

app.post('/:inboxId/messages/:messageId/reply-all', async (c) => {
  const db = new DatabaseService(c.env.DB);
  const storage = createStorage(c.env);
  const emailService = new EmailService();
  const { inboxId, messageId } = c.req.param();
  const body = await c.req.json<ReplyRequest>();
  const text = body.text ?? body.body;

  if (body.attachments !== undefined && !Array.isArray(body.attachments)) {
    return c.json({
      name: 'ValidationError',
      errors: [{ field: 'attachments', message: 'attachments must be an array' }],
    }, 400);
  }

  const inbox = await db.getInbox(inboxId, organizationOf(c));
  if (!inbox) return c.json({ name: 'Error', message: 'Inbox not found' }, 404);

  const originalMessage = await db.getMessage(messageId);
  if (!originalMessage || originalMessage.inboxId !== inboxId) {
    return c.json({ name: 'Error', message: 'Message not found' }, 404);
  }

  if (!text && !body.html) {
    return c.json({ name: 'ValidationError', errors: [{ field: 'body', message: 'Either text or html body is required' }] }, 400);
  }

  const extraCc = addressArray(body.cc);
  const ccValidation = validateEmails(extraCc);
  if (!ccValidation.valid) {
    return c.json({
      name: 'ValidationError',
      errors: ccValidation.errors.map(msg => ({ field: 'cc', message: msg })),
    }, 400);
  }

  // Everyone on the original message except ourselves; a thread that only
  // ever involved this inbox has nobody to answer.
  const recipients = replyAllRecipients(originalMessage, inbox.email, extraCc);
  if (recipients.to.length === 0) {
    return c.json({
      name: 'ValidationError',
      errors: [{ field: 'to', message: 'No recipients to reply to' }],
    }, 400);
  }
  const cc = recipients.cc.length > 0 ? recipients.cc : undefined;

  const reconstructed = reconstructReply({
    currentText: text,
    currentHtml: body.html,
    parentText: originalMessage.extractedText || '',
  });

  const subject = originalMessage.subject.startsWith('Re:')
    ? originalMessage.subject
    : `Re: ${originalMessage.subject}`;
  const references = threadReferences(originalMessage);
  const messageIdNew = emailService.generateMessageId(inbox.domain);

  const rawEmail = emailService.buildEmail({
    from: inbox.email,
    to: recipients.to,
    cc,
    subject,
    text,
    html: body.html,
    attachments: body.attachments,
    inReplyTo: originalMessage.messageId,
    references,
    messageId: messageIdNew,
  });

  const bodyR2Key = await storage.putMessageBody(messageIdNew, rawEmail);
  const labels = body.labels || [SystemLabels.SENT];
  const messageDbId = generateId('msg');
  const storedAttachments = await storeAttachments(storage, messageDbId, body.attachments);

  const message = await db.createMessage({
    id: messageDbId,
    threadId: originalMessage.threadId,
    inboxId,
    messageId: messageIdNew,
    inReplyTo: originalMessage.messageId,
    from: inbox.email,
    to: recipients.to,
    cc,
    subject,
    bodyR2Key,
    attachments: storedAttachments.length > 0 ? storedAttachments : undefined,
    extractedText: reconstructed.extractedText,
    extractedHtml: reconstructed.extractedHtml,
    references,
    labels,
    direction: 'outbound',
  });

  const delivery = await sendOutboundEmail(c.env, {
    from: inbox.email,
    to: recipients.to,
    cc,
    subject,
    text,
    html: body.html,
    raw: rawEmail,
  });
  await queueMessageSent(c.env, db, message, delivery.delivered);

  return c.json(
    { message_id: message?.id, thread_id: originalMessage.threadId, delivered: delivery.delivered },
    201
  );
});

// =============================================================================
// Forward Message
// POST /v0/inboxes/:id/messages/:messageId/forward
// =============================================================================

app.post('/:inboxId/messages/:messageId/forward', async (c) => {
  const db = new DatabaseService(c.env.DB);
  const storage = createStorage(c.env);
  const emailService = new EmailService();
  const { inboxId, messageId } = c.req.param();
  const body = await c.req.json<ForwardRequest>();

  if (body.attachments !== undefined && !Array.isArray(body.attachments)) {
    return c.json({
      name: 'ValidationError',
      errors: [{ field: 'attachments', message: 'attachments must be an array' }],
    }, 400);
  }

  const inbox = await db.getInbox(inboxId, organizationOf(c));
  if (!inbox) return c.json({ name: 'Error', message: 'Inbox not found' }, 404);

  const originalMessage = await db.getMessage(messageId);
  if (!originalMessage || originalMessage.inboxId !== inboxId) {
    return c.json({ name: 'Error', message: 'Message not found' }, 404);
  }

  const to = addressArray(body.to);
  const validation = validateRequired({ to: to[0] } as Record<string, unknown>, ['to']);
  if (!validation.valid) return c.json({ name: 'ValidationError', errors: validation.errors }, 400);

  const emailValidation = validateEmails(to);
  if (!emailValidation.valid) {
    return c.json({
      name: 'ValidationError',
      errors: emailValidation.errors.map(msg => ({ field: 'to', message: msg })),
    }, 400);
  }

  const newThread = await db.createThread({
    id: generateId('thr'),
    inboxId,
    subject: `Fwd: ${originalMessage.subject}`,
  });
  const threadId = newThread!.id;

  const messageDbId = generateId('msg');
  // The original attachments travel with the forwarded copy; the request may
  // add more of its own.
  const copied = await copyAttachments(storage, originalMessage, messageDbId);
  const extra = await storeAttachments(storage, messageDbId, body.attachments);
  const attachments = [...copied.map(part => part.meta), ...extra];

  const text = buildForwardedText(originalMessage, body.text ?? body.body);
  const html = (body.html || originalMessage.extractedHtml)
    ? buildForwardedHtml(originalMessage, body.html)
    : undefined;

  const subject = /^fwd?:/i.test(originalMessage.subject)
    ? originalMessage.subject
    : `Fwd: ${originalMessage.subject}`;
  const messageIdNew = emailService.generateMessageId(inbox.domain);

  const rawEmail = emailService.buildEmail({
    from: inbox.email,
    to,
    subject,
    text,
    html,
    attachments: [...copied.map(part => part.mime), ...sendAttachmentParts(body.attachments)],
    messageId: messageIdNew,
  });

  const bodyR2Key = await storage.putMessageBody(messageIdNew, rawEmail);
  const labels = body.labels || [SystemLabels.SENT];

  const message = await db.createMessage({
    id: messageDbId,
    threadId,
    inboxId,
    messageId: messageIdNew,
    from: inbox.email,
    to,
    subject,
    bodyR2Key,
    attachments: attachments.length > 0 ? attachments : undefined,
    extractedText: text,
    extractedHtml: html,
    labels,
    direction: 'outbound',
  });

  const delivery = await sendOutboundEmail(c.env, {
    from: inbox.email,
    to,
    subject,
    text,
    html,
    raw: rawEmail,
  });
  await queueMessageSent(c.env, db, message, delivery.delivered);

  return c.json(
    { message_id: message?.id, thread_id: threadId, delivered: delivery.delivered },
    201
  );
});

// =============================================================================
// Update Message
// PATCH /v0/inboxes/:id/messages/:messageId
// =============================================================================

app.patch('/:inboxId/messages/:messageId', async (c) => {
  const db = new DatabaseService(c.env.DB);
  const { inboxId, messageId } = c.req.param();
  const body = await c.req.json<UpdateMessageRequest>();
  
  const inbox = await db.getInbox(inboxId, organizationOf(c));
  if (!inbox) return c.json({ name: 'Error', message: 'Inbox not found' }, 404);
  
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
  const inbox = await db.getInbox(inboxId, organizationOf(c));
  if (!inbox) return c.json({ name: 'Error', message: 'Inbox not found' }, 404);
  
  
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
  const inbox = await db.getInbox(inboxId, organizationOf(c));
  if (!inbox) return c.json({ name: 'Error', message: 'Inbox not found' }, 404);
  
  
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
  const inbox = await db.getInbox(inboxId, organizationOf(c));
  if (!inbox) return c.json({ name: 'Error', message: 'Inbox not found' }, 404);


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

// A recipient list that clients may send as one address or as several.
function addressArray(value: string | string[] | undefined): string[] {
  if (!value) return [];
  const list = Array.isArray(value) ? value : [value];
  return list.filter((item): item is string => typeof item === 'string' && item.trim().length > 0);
}

// Recipients of a reply-all: the original sender first, then every original
// recipient, minus this inbox's own address and any duplicates. Addresses the
// caller adds with `cc` join the cc list unless they are already recipients.
function replyAllRecipients(
  original: Message,
  ownAddress: string,
  extraCc: string[] = []
): { to: string[]; cc: string[] } {
  const emailService = new EmailService();
  const seen = new Set<string>([ownAddress.trim().toLowerCase()]);
  const to: string[] = [];
  const cc: string[] = [];

  const add = (list: string[], address: string) => {
    const email = emailService.parseEmailAddress(address).email;
    if (!email || seen.has(email)) return;
    seen.add(email);
    list.push(email);
  };

  add(to, original.from);
  for (const address of original.to) add(to, address);
  for (const address of original.cc ?? []) add(cc, address);
  for (const address of extraCc) add(cc, address);

  // A message this inbox sent to itself leaves To empty; the remaining
  // participants become the primary recipients instead.
  if (to.length === 0 && cc.length > 0) {
    to.push(...cc);
    cc.length = 0;
  }

  return { to, cc };
}

// Threading headers: the parent's References chain plus its own Message-ID.
function threadReferences(original: Message): string[] | undefined {
  const references = [...(original.references ?? [])];
  if (!references.includes(original.messageId)) references.push(original.messageId);
  return references.length > 0 ? references : undefined;
}

// Shape EmailService.buildEmail expects for an attachment part.
type MimeAttachment = {
  filename: string;
  contentType: string;
  content: string;
  contentId?: string;
  inline?: boolean;
};

// MIME parts for the attachments sent with the request, filtered and
// sanitised exactly like the ones storeAttachments writes to the bucket.
function sendAttachmentParts(attachments?: SendAttachment[]): MimeAttachment[] {
  if (!attachments) return [];
  return attachments
    .filter(attachment => attachment.filename && attachment.content)
    .map(attachment => ({
      filename: sanitizeAttachmentFilename(attachment.filename),
      contentType: attachment.contentType || 'application/octet-stream',
      content: attachment.content,
      inline: attachment.contentDisposition === 'inline',
      contentId: attachment.contentId,
    }));
}

// Copies the original message's attachment objects under the new message id
// and returns their metadata together with the bytes for the MIME parts.
// Objects that are no longer in the bucket are skipped: metadata without a
// body would only produce a broken download.
async function copyAttachments(
  storage: ReturnType<typeof createStorage>,
  original: Message,
  newMessageId: string
): Promise<Array<{ meta: Attachment; mime: MimeAttachment }>> {
  const copied: Array<{ meta: Attachment; mime: MimeAttachment }> = [];

  for (const attachment of original.attachments ?? []) {
    const key = `attachments/${original.id}/${attachment.id}/${attachment.filename}`;
    const object = await storage.getAttachment(key);
    if (!object) continue;

    const contentType = attachment.contentType || object.contentType;
    await storage.putAttachment(newMessageId, attachment.id, attachment.filename, object.body, contentType);

    const bytes = new Uint8Array(object.body);
    copied.push({
      meta: { ...attachment, contentType, size: bytes.byteLength },
      mime: {
        filename: attachment.filename,
        contentType,
        content: bytesToBase64(bytes),
        inline: attachment.inline,
        contentId: attachment.contentId,
      },
    });
  }

  return copied;
}

export default app;

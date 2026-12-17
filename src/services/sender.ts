// ============================================================================
// Sender - shared draft sending used by the API and the scheduled handler
// ============================================================================

import type { Env, Inbox, Draft } from '../types';
import { DatabaseService } from './db';
import { EmailService } from './email';
import { createStorage } from './storage';
import { sendOutboundEmail } from './outbound';
import { queueMessageSent } from './webhook';
import { generateId } from '../lib/idempotency';
import { SystemLabels } from '../types';

export interface SendDraftResult {
  messageId?: string;
  threadId: string;
  delivered: boolean;
}

export async function sendDraft(
  env: Env,
  db: DatabaseService,
  inbox: Inbox,
  draft: Draft,
  to: string[]
): Promise<SendDraftResult> {
  const emailService = new EmailService();
  const storage = createStorage(env);

  const threadId = generateId('thr');
  await db.createThread({ id: threadId, inboxId: inbox.id, subject: draft.subject || '' });

  const messageId = emailService.generateMessageId(inbox.domain);
  const rawEmail = emailService.buildEmail({
    from: inbox.email,
    to,
    cc: draft.cc,
    subject: draft.subject || '',
    text: draft.text,
    html: draft.html,
    attachments: draft.attachments,
    headers: draft.headers,
    messageId,
  });
  const bodyR2Key = await storage.putMessageBody(messageId, rawEmail);

  const message = await db.createMessage({
    id: generateId('msg'),
    threadId,
    inboxId: inbox.id,
    messageId,
    from: inbox.email,
    to,
    cc: draft.cc,
    bcc: draft.bcc,
    subject: draft.subject || '',
    bodyR2Key,
    extractedText: draft.text,
    extractedHtml: draft.html,
    labels: [SystemLabels.SENT],
    direction: 'outbound',
    draftId: draft.id,
  });

  await db.deleteDraft(draft.id);

  const delivery = await sendOutboundEmail(env, {
    from: inbox.email,
    to,
    cc: draft.cc,
    bcc: draft.bcc,
    subject: draft.subject || '',
    text: draft.text,
    html: draft.html,
    raw: rawEmail,
  });
  await queueMessageSent(env, db, message, delivery.delivered);

  return { messageId: message?.id, threadId, delivered: delivery.delivered };
}

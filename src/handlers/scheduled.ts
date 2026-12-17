// ============================================================================
// Scheduled handler - runs on the cron trigger
// Sends due scheduled messages and drafts.
// ============================================================================

import type { Env } from '../types';
import { DatabaseService } from '../services/db';
import { sendDraft } from '../services/sender';
import { sendOutboundEmail } from '../services/outbound';
import { queueMessageSent } from '../services/webhook';
import { createStorage } from '../services/storage';

export interface ScheduledResult {
  messages: number;
  drafts: number;
  failed: number;
}

// A failed item is retried on later cron runs with exponential backoff, capped
// at one hour; after the last attempt it is left in scheduled_failures only.
const BACKOFF_BASE_MS = 60_000;
const BACKOFF_MAX_MS = 60 * 60_000;
const MAX_ATTEMPTS = 8;

export function nextRetryDelay(attempts: number): number | undefined {
  if (attempts >= MAX_ATTEMPTS) return undefined;
  return Math.min(BACKOFF_BASE_MS * 2 ** (attempts - 1), BACKOFF_MAX_MS);
}

// Runs one scheduled item and records or clears its failure row.
async function deliver(
  db: DatabaseService,
  itemId: string,
  itemType: 'message' | 'draft',
  send: () => Promise<boolean>
): Promise<'sent' | 'skipped' | 'failed'> {
  try {
    const sent = await send();
    if (!sent) return 'skipped';
    await db.clearScheduledFailure(itemId);
    return 'sent';
  } catch (error) {
    console.error(`Scheduled ${itemType} ${itemId} failed:`, error);
    const previous = (await db.getScheduledFailure(itemId))?.attempts ?? 0;
    const delay = nextRetryDelay(previous + 1);
    await db.recordScheduledFailure({
      itemId,
      itemType,
      error: error instanceof Error ? error.message : 'Unknown error',
      nextAttemptAt: delay === undefined ? undefined : Date.now() + delay,
    });
    return 'failed';
  }
}

export async function processScheduled(env: Env): Promise<ScheduledResult> {
  const db = new DatabaseService(env.DB);
  const storage = createStorage(env);
  const result: ScheduledResult = { messages: 0, drafts: 0, failed: 0 };

  for (const message of await db.getScheduledMessages()) {
    const outcome = await deliver(db, message.id, 'message', async () => {
      const inbox = await db.getInbox(message.inboxId);
      if (!inbox) return false;
      // The raw MIME is only needed to sign with the deployment's own DKIM key
      let raw: string | undefined;
      if (env.DKIM_PRIVATE_KEY) {
        raw = (await storage.getMessageBody(message.bodyR2Key)) ?? undefined;
      }
      const delivery = await sendOutboundEmail(env, {
        from: inbox.email,
        to: message.to,
        cc: message.cc,
        bcc: message.bcc,
        subject: message.subject,
        text: message.extractedText,
        html: message.extractedHtml,
        raw,
      });
      // Without a send_email binding the message is only stored, the same as
      // an immediate send (the API reports delivered=false for those too).
      if (delivery.reason && delivery.reason !== 'send_email binding not configured') {
        throw new Error(delivery.reason);
      }
      await db.markMessageSent(message.id);
      await queueMessageSent(env, db, message, delivery.delivered);
      return true;
    });
    if (outcome === 'sent') result.messages++;
    else if (outcome === 'failed') result.failed++;
  }

  for (const draft of await db.getScheduledDrafts()) {
    const outcome = await deliver(db, draft.id, 'draft', async () => {
      const inbox = await db.getInbox(draft.inboxId);
      const to = draft.to ?? [];
      if (!inbox || to.length === 0) return false;
      await sendDraft(env, db, inbox, draft, to);
      return true;
    });
    if (outcome === 'sent') result.drafts++;
    else if (outcome === 'failed') result.failed++;
  }

  return result;
}

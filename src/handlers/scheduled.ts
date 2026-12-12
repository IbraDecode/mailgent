// ============================================================================
// Scheduled handler - runs on the cron trigger
// Sends due scheduled messages and drafts.
// ============================================================================

import type { Env } from '../types';
import { DatabaseService } from '../services/db';
import { sendDraft } from '../services/sender';
import { sendOutboundEmail } from '../services/outbound';

export interface ScheduledResult {
  messages: number;
  drafts: number;
  failed: number;
}

export async function processScheduled(env: Env): Promise<ScheduledResult> {
  const db = new DatabaseService(env.DB);
  const result: ScheduledResult = { messages: 0, drafts: 0, failed: 0 };

  for (const message of await db.getScheduledMessages()) {
    try {
      const inbox = await db.getInbox(message.inboxId);
      if (inbox) {
        await sendOutboundEmail(env, {
          from: inbox.email,
          to: message.to,
          subject: message.subject,
          text: message.extractedText,
          html: message.extractedHtml,
        });
      }
      await db.markMessageSent(message.id);
      result.messages++;
    } catch (error) {
      console.error(`Scheduled message ${message.id} failed:`, error);
      result.failed++;
    }
  }

  for (const draft of await db.getScheduledDrafts()) {
    try {
      const inbox = await db.getInbox(draft.inboxId);
      const to = draft.to ?? [];
      if (!inbox || to.length === 0) continue;
      await sendDraft(env, db, inbox, draft, to);
      result.drafts++;
    } catch (error) {
      console.error(`Scheduled draft ${draft.id} failed:`, error);
      result.failed++;
    }
  }

  return result;
}

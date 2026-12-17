// ============================================================================
// Webhook Queue Handler
// Processes queued webhook events from Cloudflare Queues
// ============================================================================

import { Context } from 'hono';
import type { Env, WebhookPayload } from '../types';
import { DatabaseService } from '../services/db';
import { dispatchWebhook } from '../services/webhook';

// HTTP endpoint used to process a batch of webhook events (tests/local use).
export default async function webhookQueueHandler(c: Context<{ Bindings: Env }>) {
  try {
    const body = await c.req.json<{
      events: Array<{
        webhookId: string;
        payload: WebhookPayload;
      }>;
    }>();

    const db = new DatabaseService(c.env.DB);
    const results: Array<{ webhookId: string; success: boolean; error?: string }> = [];

    for (const event of body.events ?? []) {
      const webhook = await db.getWebhook(event.webhookId);

      if (!webhook) {
        results.push({
          webhookId: event.webhookId,
          success: false,
          error: 'Webhook not found',
        });
        continue;
      }

      const outcome = await dispatchWebhook(db, webhook, event.payload);
      results.push({
        webhookId: event.webhookId,
        success: outcome.delivered,
        error: outcome.error,
      });
    }

    return c.json({ results });
  } catch (error) {
    console.error('Error processing webhook queue:', error);
    return c.json({ error: 'Internal server error' }, 500);
  }
}

// =============================================================================
// Queue Consumer (for Cloudflare Queues binding)
// =============================================================================

export interface QueueOutcome {
  delivered: boolean;
  // Nothing to retry (webhook missing or disconnected)
  skipped?: boolean;
  error?: string;
}

export async function processQueueMessage(
  message: ArrayBuffer,
  env: Env
): Promise<QueueOutcome> {
  const db = new DatabaseService(env.DB);
  const decoder = new TextDecoder();
  const data = JSON.parse(decoder.decode(message));

  const { webhookId, payload } = data as {
    webhookId: string;
    payload: WebhookPayload;
  };

  const webhook = await db.getWebhook(webhookId);

  if (!webhook) {
    console.log(`Skipping webhook ${webhookId} (not found)`);
    return { delivered: false, skipped: true, error: 'webhook not found' };
  }

  const outcome = await dispatchWebhook(db, webhook, payload);

  if (outcome.skipped) {
    console.log(`Skipping webhook ${webhookId} (disconnected)`);
    return { delivered: false, skipped: true, error: outcome.error };
  }

  if (outcome.delivered) {
    console.log(`Webhook ${webhookId} delivered successfully`);
  }

  return { delivered: outcome.delivered, error: outcome.error };
}

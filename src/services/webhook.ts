// ============================================================================
// Webhook delivery
// Shared by the inbound dispatcher, the queue consumer and the HTTP processing
// endpoint so signing, the delivery log and the failure policy are identical
// on every path.
// ============================================================================

import type { Env, Message, Webhook, WebhookPayload } from '../types';
import type { DatabaseService } from './db';
import { signPayload } from '../lib/signature';
import { generateId } from '../lib/idempotency';

// Consecutive failures after which a webhook is disconnected.
export const MAX_WEBHOOK_FAILURES = 5;

export interface WebhookDeliveryOutcome {
  webhookId: string;
  delivered: boolean;
  // Nothing to retry (webhook missing or disconnected)
  skipped?: boolean;
  error?: string;
}

class WebhookHttpError extends Error {
  constructor(
    readonly status: number,
    detail: string
  ) {
    super(`HTTP ${status}${detail ? `: ${detail}` : ''}`);
    this.name = 'WebhookHttpError';
  }
}

// Deliver one payload to one webhook. A success resets the failure counter; a
// failure is recorded in the delivery log and disconnects the webhook after
// MAX_WEBHOOK_FAILURES consecutive failures.
export async function dispatchWebhook(
  db: DatabaseService,
  webhook: Webhook,
  payload: WebhookPayload
): Promise<WebhookDeliveryOutcome> {
  if (webhook.status === 'disconnected') {
    return {
      webhookId: webhook.id,
      delivered: false,
      skipped: true,
      error: 'Webhook disconnected',
    };
  }

  const body = JSON.stringify(payload);
  // Sign and send the same timestamp so receivers never see a mismatch.
  const timestamp = Math.floor(Date.now() / 1000);

  try {
    const signature = await signPayload(body, webhook.secret, timestamp);

    const response = await fetch(webhook.url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Mgent-Signature': signature,
        'Mgent-Timestamp': timestamp.toString(),
      },
      body,
    });

    if (!response.ok) {
      throw new WebhookHttpError(response.status, await response.text());
    }

    await db.resetWebhookFailures(webhook.id);
    await db.logWebhookDelivery({
      id: generateId('dlv'),
      webhookId: webhook.id,
      eventType: payload.eventType,
      success: true,
      responseStatus: response.status,
    });

    return { webhookId: webhook.id, delivered: true };
  } catch (error) {
    const responseStatus = error instanceof WebhookHttpError ? error.status : undefined;
    const errorMessage = error instanceof Error ? error.message : 'unknown error';
    console.error(`Webhook ${webhook.id} delivery failed:`, error);

    await db.incrementWebhookFailures(webhook.id);
    const updated = await db.getWebhook(webhook.id);
    if (updated && updated.consecutiveFailures >= MAX_WEBHOOK_FAILURES) {
      await db.updateWebhookStatus(webhook.id, 'disconnected');
      console.log(`Webhook ${webhook.id} disconnected after ${MAX_WEBHOOK_FAILURES} failures`);
    }

    await db.logWebhookDelivery({
      id: generateId('dlv'),
      webhookId: webhook.id,
      eventType: payload.eventType,
      success: false,
      responseStatus,
      error: errorMessage,
    });

    return { webhookId: webhook.id, delivered: false, error: errorMessage };
  }
}

// Queue an event for every connected webhook that subscribed to it on this
// inbox. Delivery happens in the queue consumer, so the caller (an API request
// or the cron) never waits for the subscriber's endpoint and inherits the
// queue's retry/backoff and dead-letter policy. Returns how many webhooks got
// the event.
export async function queueInboxEvent(
  env: Env,
  db: DatabaseService,
  inboxId: string,
  payload: WebhookPayload
): Promise<number> {
  const webhooks = await db.getConnectedWebhooks(inboxId);
  let queued = 0;

  for (const webhook of webhooks) {
    if (!webhook.eventTypes.includes(payload.eventType)) continue;
    try {
      await env.WEBHOOK_QUEUE.send({ webhookId: webhook.id, payload });
      queued++;
    } catch (error) {
      // A queue hiccup must never fail the request that produced the event.
      console.error(`Failed to queue ${payload.eventType} for webhook ${webhook.id}:`, error);
    }
  }

  return queued;
}

// `message.sent` for a message that actually left the deployment. The caller
// passes its delivery result, so a message that was only stored (no send_email
// binding) or whose send failed produces no event at all.
export async function queueMessageSent(
  env: Env,
  db: DatabaseService,
  message: Message | null,
  delivered: boolean
): Promise<number> {
  if (!delivered || !message) return 0;

  return queueInboxEvent(env, db, message.inboxId, {
    type: 'event',
    eventType: 'message.sent',
    eventId: generateId('evt'),
    message,
    send: {
      inboxId: message.inboxId,
      threadId: message.threadId,
      messageId: message.id,
      timestamp: new Date().toISOString(),
      // Everyone the envelope addressed, not just the public To header.
      recipients: [...message.to, ...(message.cc ?? []), ...(message.bcc ?? [])],
    },
  });
}

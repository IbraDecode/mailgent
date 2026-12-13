// ============================================================================
// Webhook delivery
// Shared by the inbound dispatcher, the queue consumer and the HTTP processing
// endpoint so signing, the delivery log and the failure policy are identical
// on every path.
// ============================================================================

import type { Webhook, WebhookPayload } from '../types';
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

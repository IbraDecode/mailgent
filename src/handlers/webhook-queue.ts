// ============================================================================
// Webhook Queue Handler
// Processes queued webhook events from Cloudflare Queues
// ============================================================================

import { Context } from 'hono';
import type { Env, WebhookPayload } from '../types';
import { DatabaseService } from '../services/db';
import { signPayload } from '../lib/signature';

// Max failures before disconnecting webhook
const MAX_FAILURES = 5;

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
    
    for (const event of body.events) {
      const webhook = await db.getWebhook(event.webhookId);
      
      if (!webhook) {
        results.push({
          webhookId: event.webhookId,
          success: false,
          error: 'Webhook not found',
        });
        continue;
      }
      
      if (webhook.status === 'disconnected') {
        results.push({
          webhookId: event.webhookId,
          success: false,
          error: 'Webhook disconnected',
        });
        continue;
      }
      
      // Dispatch webhook
      try {
        const timestamp = Math.floor(Date.now() / 1000);
        const payload = JSON.stringify(event.payload);
        const signature = await signPayload(payload, webhook.secret);
        
        const response = await fetch(webhook.url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Mgent-Signature': signature,
            'Mgent-Timestamp': timestamp.toString(),
          },
          body: payload,
        });
        
        if (response.ok) {
          await db.resetWebhookFailures(webhook.id);
          results.push({
            webhookId: event.webhookId,
            success: true,
          });
        } else {
          throw new Error(`HTTP ${response.status}: ${await response.text()}`);
        }
      } catch (error) {
        console.error(`Webhook dispatch failed for ${webhook.url}:`, error);
        await db.incrementWebhookFailures(webhook.id);
        
        // Check if should disconnect
        const updated = await db.getWebhook(event.webhookId);
        if (updated && updated.consecutiveFailures >= MAX_FAILURES) {
          await db.updateWebhookStatus(event.webhookId, 'disconnected');
        }
        
        results.push({
          webhookId: event.webhookId,
          success: false,
          error: error instanceof Error ? error.message : 'Unknown error',
        });
      }
    }
    
    return c.json({ results });
    
  } catch (error) {
    console.error('Error processing webhook queue:', error);
    return c.json({ error: 'Internal server error' }, 500);
  }
}

// =============================================================================
// Queue Consumer (for Cloudflare Queues binding)
// This would be used in a separate worker consuming from the queue
// =============================================================================

export async function processQueueMessage(
  message: ArrayBuffer,
  env: Env
): Promise<void> {
  const db = new DatabaseService(env.DB);
  const decoder = new TextDecoder();
  const data = JSON.parse(decoder.decode(message));
  
  const { webhookId, payload } = data as {
    webhookId: string;
    payload: WebhookPayload;
  };
  
  const webhook = await db.getWebhook(webhookId);
  
  if (!webhook || webhook.status === 'disconnected') {
    console.log(`Skipping webhook ${webhookId} (not found or disconnected)`);
    return;
  }
  
  try {
    const timestamp = Math.floor(Date.now() / 1000);
    const payloadStr = JSON.stringify(payload);
    const signature = await signPayload(payloadStr, webhook.secret);
    
    const response = await fetch(webhook.url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Mgent-Signature': signature,
        'Mgent-Timestamp': timestamp.toString(),
      },
      body: payloadStr,
    });
    
    if (response.ok) {
      await db.resetWebhookFailures(webhookId);
      console.log(`Webhook ${webhookId} delivered successfully`);
    } else {
      throw new Error(`HTTP ${response.status}`);
    }
  } catch (error) {
    console.error(`Webhook ${webhookId} failed:`, error);
    await db.incrementWebhookFailures(webhookId);
    
    const updated = await db.getWebhook(webhookId);
    if (updated && updated.consecutiveFailures >= MAX_FAILURES) {
      await db.updateWebhookStatus(webhookId, 'disconnected');
      console.log(`Webhook ${webhookId} disconnected after ${MAX_FAILURES} failures`);
    }
  }
}

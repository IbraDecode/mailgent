// ============================================================================
// Email Inbound Handler
// Receives emails from Cloudflare Email Routing
// ============================================================================

import { Context } from 'hono';
import type { Env, WebhookPayload } from '../types';
import { DatabaseService } from '../services/db';
import { createStorage } from '../services/storage';
import { EmailService } from '../services/email';
import { reconstructReply } from '../services/quote';
import { generateId } from '../lib/idempotency';
import { SystemLabels } from '../types';

const MAX_FAILURES = 5;

export default async function emailInboundHandler(c: Context<{ Bindings: Env }>) {
  const rawEmail = await c.req.text();
  const result = await processInboundEmail(rawEmail, c.env);
  return c.json(result.body, result.status as 200);
}

// Shared by the HTTP endpoint and the Cloudflare Email Routing email() handler.
export async function processInboundEmail(
  rawEmail: string,
  env: Env
): Promise<{ status: number; body: Record<string, unknown> }> {
  const db = new DatabaseService(env.DB);
  const storage = createStorage(env);
  const emailService = new EmailService();

  try {
    if (!rawEmail) {
      return { status: 400, body: { error: 'No email content provided' } };
    }
    
    const headers = parseHeaders(rawEmail);
    
    const from = headers['from'];
    const to = headers['to'];
    const subject = headers['subject'];
    const messageId = headers['message-id'] || generateId('msg');
    const inReplyTo = headers['in-reply-to'];
    const references = headers['references']?.split(' ').filter(Boolean) || [];
    
    if (!from || !to) {
      return { status: 400, body: { error: 'Missing required headers (From, To)' } };
    }
    
    const toParsed = emailService.parseEmailAddress(to);
    const [toUser, toDomain] = toParsed.email.split('@');
    let inbox = await db.getInboxByEmail(toUser, toDomain || '');
    
    if (!inbox) {
      // A verified domain accepts any recipient: provision the inbox on demand
      const domainRecord = await db.getDomainByName(toDomain || '');
      if (domainRecord?.status === 'verified') {
        inbox = await db.createInbox({ id: generateId('ibx'), username: toUser, domain: toDomain });
      }
    }
    
    if (!inbox) {
      console.log(`Email received for unknown inbox: ${to}`);
      return { status: 404, body: { error: 'Inbox not found' } };
    }
    
    const { text, html, attachments } = parseEmailBody(rawEmail);
    
    let threadId: string;
    
    if (inReplyTo) {
      const parentMessage = await db.getMessageByMessageId(inReplyTo);
      if (parentMessage) {
        threadId = parentMessage.threadId;
      } else {
        const thread = await db.createThread({
          id: generateId('thr'),
          inboxId: inbox.id,
          subject: subject || '(no subject)',
        });
        threadId = thread?.id || generateId('thr');
      }
    } else {
      const thread = await db.createThread({
        id: generateId('thr'),
        inboxId: inbox.id,
        subject: subject || '(no subject)',
      });
      threadId = thread?.id || generateId('thr');
    }
    
    const bodyR2Key = await storage.putMessageBody(messageId, rawEmail);
    
    let extractedText = text || '';
    let extractedHtml = html || '';
    
    if (inReplyTo) {
      const parentMessage = await db.getMessageByMessageId(inReplyTo);
      if (parentMessage) {
        const parentText = parentMessage.extractedText || 
          (await storage.getMessageBody(parentMessage.bodyR2Key)) || '';
        
        const reconstructed = reconstructReply({
          currentText: text,
          currentHtml: html,
          parentText,
        });
        
        extractedText = reconstructed.extractedText;
        extractedHtml = reconstructed.extractedHtml;
      }
    }
    
    const labels = [SystemLabels.RECEIVED];
    
    const message = await db.createMessage({
      id: generateId('msg'),
      threadId,
      inboxId: inbox.id,
      messageId,
      inReplyTo,
      from: emailService.parseEmailAddress(from).email,
      to: [toParsed.email],
      subject: subject || '(no subject)',
      bodyR2Key,
      attachments,
      extractedText,
      extractedHtml,
      references,
      labels,
      direction: 'inbound',
    });
    
    await dispatchWebhooks(env, db, inbox.id, {
      type: 'event',
      eventType: 'message.received',
      eventId: generateId('evt'),
      message: message!,
    });
    
    return { status: 200, body: { success: true, messageId: message?.id } };
    
  } catch (error) {
    console.error('Error processing inbound email:', error);
    return { status: 500, body: { error: 'Internal server error' } };
  }
}

function parseHeaders(rawEmail: string): Record<string, string> {
  const headers: Record<string, string> = {};
  const lines = rawEmail.split(/\r?\n/);
  
  let currentKey = '';
  let currentValue = '';
  
  for (const line of lines) {
    if (line.trim() === '') break;
    
    if (/^[ \t]/.test(line)) {
      currentValue += ' ' + line.trim();
      continue;
    }
    
    if (currentKey) {
      headers[currentKey.toLowerCase()] = currentValue.trim();
    }
    
    const colonIndex = line.indexOf(':');
    if (colonIndex > 0) {
      currentKey = line.slice(0, colonIndex).trim();
      currentValue = line.slice(colonIndex + 1).trim();
    }
  }
  
  if (currentKey) {
    headers[currentKey.toLowerCase()] = currentValue.trim();
  }
  
  return headers;
}

function parseEmailBody(rawEmail: string): {
  text: string | undefined;
  html: string | undefined;
  attachments: import('../types').Attachment[];
} {
  const lines = rawEmail.split(/\r?\n/);
  let bodyStartIndex = 0;
  
  const textParts: string[] = [];
  const htmlParts: string[] = [];
  const attachments: import('../types').Attachment[] = [];
  
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].trim() === '') {
      bodyStartIndex = i + 1;
      break;
    }
  }
  
  const body = lines.slice(bodyStartIndex).join('\n');
  const headers = parseHeaders(rawEmail);
  const contentType = headers['content-type'] || '';
  
  if (contentType.includes('text/plain')) {
    textParts.push(body);
  } else if (contentType.includes('text/html')) {
    htmlParts.push(body);
  } else if (contentType.includes('multipart')) {
    const textMatch = body.match(/Content-Type: text\/plain[\s\S]*?\n\n([\s\S]*?)(?=--\w+--|$)/i);
    const htmlMatch = body.match(/Content-Type: text\/html[\s\S]*?\n\n([\s\S]*?)(?=--\w+--|$)/i);
    
    if (textMatch) textParts.push(textMatch[1].trim());
    if (htmlMatch) htmlParts.push(htmlMatch[1].trim());
    
    const attachmentMatches = body.matchAll(/Content-Disposition: attachment; filename="([^"]*)"[\s\S]*?Content-Type: ([^\n]*)/gi);
    for (const match of attachmentMatches) {
      attachments.push({
        id: generateId('att'),
        filename: match[1],
        contentType: match[2].trim(),
        size: 0,
        inline: false,
      });
    }
  }
  
  return {
    text: textParts[0] || undefined,
    html: htmlParts[0] || undefined,
    attachments,
  };
}

async function dispatchWebhooks(
  _env: Env,
  db: DatabaseService,
  inboxId: string,
  payload: WebhookPayload
) {
  const webhooks = await db.getConnectedWebhooks(inboxId);
  
  for (const webhook of webhooks) {
    if (!webhook.eventTypes.includes(payload.eventType)) continue;
    
    try {
      const response = await fetch(webhook.url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Mgent-Signature': await signPayload(JSON.stringify(payload), webhook.secret),
          'Mgent-Timestamp': Math.floor(Date.now() / 1000).toString(),
        },
        body: JSON.stringify(payload),
      });
      
      if (response.ok) {
        await db.resetWebhookFailures(webhook.id);
      } else {
        throw new Error(`HTTP ${response.status}`);
      }
    } catch (error) {
      console.error(`Webhook dispatch failed for ${webhook.url}:`, error);
      await db.incrementWebhookFailures(webhook.id);
      
      const updated = await db.getWebhook(webhook.id);
      if (updated && updated.consecutiveFailures >= MAX_FAILURES) {
        console.log(`Disconnecting webhook ${webhook.id} after ${MAX_FAILURES} failures`);
      }
    }
  }
}

async function signPayload(payload: string, secret: string): Promise<string> {
  const timestamp = Math.floor(Date.now() / 1000);
  const signatureInput = `${timestamp}.${payload}`;
  
  const encoder = new TextEncoder();
  const keyData = encoder.encode(secret);
  const messageData = encoder.encode(signatureInput);
  
  const cryptoKey = await crypto.subtle.importKey(
    'raw',
    keyData,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  
  const signature = await crypto.subtle.sign('HMAC', cryptoKey, messageData);
  const signatureArray = Array.from(new Uint8Array(signature));
  const signatureHex = signatureArray.map(b => b.toString(16).padStart(2, '0')).join('');
  
  return `t=${timestamp},v1=${signatureHex}`;
}

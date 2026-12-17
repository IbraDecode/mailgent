// ============================================================================
// Outbound Email - delivery through the Cloudflare send_email binding
// ============================================================================

import { EmailMessage } from 'cloudflare:email';
import type { Env } from '../types';
import { signDkim } from './dkim';

export interface OutboundEmail {
  from: string;
  to: string[];
  // Reply-all and reply-with-cc recipients. Both the structured form and the
  // raw (DKIM) form deliver them.
  cc?: string[];
  // Blind copies never appear in the message itself, so they can only be
  // carried by the envelope.
  bcc?: string[];
  subject: string;
  text?: string;
  html?: string;
  // Full RFC 5322 message. When the deployment has its own DKIM key this is
  // signed and sent as-is through the raw EmailMessage form.
  raw?: string;
}

export interface OutboundResult {
  delivered: boolean;
  reason?: string;
}

function domainOf(address: string): string {
  const at = address.lastIndexOf('@');
  return at > -1 ? address.slice(at + 1).toLowerCase() : '';
}

// Recipients of the SMTP envelope. To, Cc and Bcc all receive the message, so
// all three belong here: the raw EmailMessage only carries an envelope, and a
// Cc header inside the signed body does not by itself address anyone. The list
// is deduplicated because the same address in To and Cc would otherwise be
// delivered twice.
function envelopeRecipients(email: OutboundEmail): string[] {
  const seen = new Set<string>();
  const recipients: string[] = [];
  for (const address of [...email.to, ...(email.cc ?? []), ...(email.bcc ?? [])]) {
    const key = address.trim().toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    recipients.push(address);
  }
  return recipients;
}

// Signs the raw message with the deployment's DKIM key. Returns undefined when
// signing is not possible, so delivery falls back to Cloudflare's own DKIM.
async function signRaw(env: Env, email: OutboundEmail): Promise<string | undefined> {
  if (!env.DKIM_PRIVATE_KEY || !email.raw) return undefined;

  try {
    return await signDkim(email.raw, {
      domain: domainOf(email.from),
      selector: env.DKIM_SELECTOR || 'mailgent',
      privateKey: env.DKIM_PRIVATE_KEY,
    });
  } catch (error) {
    console.error('DKIM signing failed, falling back to Cloudflare DKIM:', error);
    return undefined;
  }
}

// Sends through the send_email binding when it is configured; otherwise the
// message is only stored (the caller decides how to report that).
export async function sendOutboundEmail(
  env: Env,
  email: OutboundEmail
): Promise<OutboundResult> {
  const binding = env.SEND_EMAIL;
  if (!binding) {
    return { delivered: false, reason: 'send_email binding not configured' };
  }

  try {
    const signed = await signRaw(env, email);
    if (signed) {
      // The envelope must address every recipient: the signed body's Cc header
      // describes who was copied, it does not deliver to them.
      await binding.send(
        new EmailMessage(email.from, envelopeRecipients(email).join(', '), signed)
      );
      return { delivered: true };
    }

    await binding.send({
      from: email.from,
      to: email.to,
      cc: email.cc,
      bcc: email.bcc,
      subject: email.subject,
      text: email.text,
      html: email.html,
    });
    return { delivered: true };
  } catch (error) {
    console.error('Outbound email failed:', error);
    return {
      delivered: false,
      reason: error instanceof Error ? error.message : 'unknown error',
    };
  }
}

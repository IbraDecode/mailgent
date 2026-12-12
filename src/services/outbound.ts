// ============================================================================
// Outbound Email - delivery through the Cloudflare send_email binding
// ============================================================================

import type { Env } from '../types';

export interface OutboundEmail {
  from: string;
  to: string[];
  subject: string;
  text?: string;
  html?: string;
}

export interface OutboundResult {
  delivered: boolean;
  reason?: string;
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
    await binding.send({
      from: email.from,
      to: email.to,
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

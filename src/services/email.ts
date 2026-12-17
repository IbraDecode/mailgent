// ============================================================================
// Email Service - Cloudflare Email Workers Integration
// ============================================================================

export class EmailService {
  // =============================================================================
  // Build RFC 5322 Email
  // =============================================================================

  buildEmail(options: {
    from: string;
    to: string[];
    cc?: string[];
    // No `bcc` here on purpose: a Bcc header would leak blind copies into the
    // message, so bcc recipients are carried by the SMTP envelope only
    // (see services/outbound.ts).
    subject: string;
    text?: string;
    html?: string;
    replyTo?: string[];
    headers?: Record<string, string>;
    attachments?: Array<{
      filename: string;
      contentType: string;
      content: string; // Base64
      contentId?: string;
      inline?: boolean;
    }>;
    inReplyTo?: string;
    references?: string[];
    messageId?: string;
  }): string {
    const lines: string[] = [];

    // Generate Message-ID if not provided
    const messageId = options.messageId || `<${crypto.randomUUID()}@mailgent>`;

    // Headers
    lines.push(`Message-ID: ${messageId}`);
    lines.push(`From: ${options.from}`);
    lines.push(`To: ${options.to.join(', ')}`);
    
    if (options.cc && options.cc.length > 0) {
      lines.push(`Cc: ${options.cc.join(', ')}`);
    }
    
    lines.push(`Subject: ${options.subject}`);
    
    if (options.replyTo && options.replyTo.length > 0) {
      lines.push(`Reply-To: ${options.replyTo.join(', ')}`);
    }

    if (options.inReplyTo) {
      lines.push(`In-Reply-To: ${options.inReplyTo}`);
    }

    if (options.references && options.references.length > 0) {
      lines.push(`References: ${options.references.join(' ')}`);
    }

    // Custom headers
    if (options.headers) {
      for (const [key, value] of Object.entries(options.headers)) {
        lines.push(`${key}: ${value}`);
      }
    }

    // Date
    lines.push(`Date: ${new Date().toUTCString()}`);

    // MIME-Version
    lines.push('MIME-Version: 1.0');

    // Determine content type and boundary
    const boundary = crypto.randomUUID();
    
    if (options.attachments && options.attachments.length > 0) {
      // Multipart/mixed for attachments
      lines.push(`Content-Type: multipart/mixed; boundary="${boundary}"`);
      lines.push('');
      lines.push(`--${boundary}`);

      // Add body parts
      if (options.text || options.html) {
        lines.push('Content-Type: multipart/alternative; boundary="alt-boundary"');
        lines.push('');
        lines.push('--alt-boundary');

        if (options.text) {
          lines.push('Content-Type: text/plain; charset="UTF-8"');
          lines.push('Content-Transfer-Encoding: 7bit');
          lines.push('');
          lines.push(options.text);
          lines.push('');
          lines.push('--alt-boundary');
        }

        if (options.html) {
          lines.push('Content-Type: text/html; charset="UTF-8"');
          lines.push('Content-Transfer-Encoding: 7bit');
          lines.push('');
          lines.push(options.html);
          lines.push('');
        }

        lines.push('--alt-boundary--');
        lines.push('');
      }

      // Add attachments
      for (const attachment of options.attachments) {
        lines.push(`--${boundary}`);
        lines.push(`Content-Type: ${attachment.contentType}; name="${attachment.filename}"`);
        lines.push('Content-Transfer-Encoding: base64');
        
        if (attachment.inline && attachment.contentId) {
          lines.push(`Content-ID: <${attachment.contentId}>`);
          lines.push(`Content-Disposition: inline; filename="${attachment.filename}"`);
        } else {
          lines.push(`Content-Disposition: attachment; filename="${attachment.filename}"`);
        }
        
        lines.push('');
        
        // Split base64 into lines of 76 chars
        const base64 = attachment.content;
        for (let i = 0; i < base64.length; i += 76) {
          lines.push(base64.slice(i, i + 76));
        }
        lines.push('');
      }

      lines.push(`--${boundary}--`);
    } else if (options.text && options.html) {
      // Multipart/alternative without attachments
      lines.push('Content-Type: multipart/alternative; boundary="alt-boundary"');
      lines.push('');
      lines.push('--alt-boundary');
      
      lines.push('Content-Type: text/plain; charset="UTF-8"');
      lines.push('Content-Transfer-Encoding: 7bit');
      lines.push('');
      lines.push(options.text);
      lines.push('');
      lines.push('--alt-boundary');
      
      lines.push('Content-Type: text/html; charset="UTF-8"');
      lines.push('Content-Transfer-Encoding: 7bit');
      lines.push('');
      lines.push(options.html);
      lines.push('');
      
      lines.push('--alt-boundary--');
    } else if (options.html) {
      lines.push('Content-Type: text/html; charset="UTF-8"');
      lines.push('Content-Transfer-Encoding: 7bit');
      lines.push('');
      lines.push(options.html);
    } else if (options.text) {
      lines.push('Content-Type: text/plain; charset="UTF-8"');
      lines.push('Content-Transfer-Encoding: 7bit');
      lines.push('');
      lines.push(options.text);
    }

    return lines.join('\r\n');
  }

  // =============================================================================
  // Parse Email Address
  // =============================================================================

  parseEmailAddress(input: string): { name?: string; email: string } {
    const angle = input.match(/^(.*?)<([^>]+)>\s*$/);
    if (angle) {
      const name = angle[1].trim().replace(/^"|"$/g, '').trim();
      return { name: name || undefined, email: angle[2].trim().toLowerCase() };
    }
    return { email: input.trim().toLowerCase() };
  }

  // =============================================================================
  // Extract Domain from Email
  // =============================================================================

  extractDomain(email: string): string {
    const atIndex = email.indexOf('@');
    return atIndex > -1 ? email.slice(atIndex + 1).toLowerCase() : '';
  }

  extractUsername(email: string): string {
    const atIndex = email.indexOf('@');
    return atIndex > -1 ? email.slice(0, atIndex).toLowerCase() : '';
  }

  // =============================================================================
  // Validate Email Format
  // =============================================================================

  isValidEmail(email: string): boolean {
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    return emailRegex.test(email);
  }

  // =============================================================================
  // Generate Message-ID
  // =============================================================================

  generateMessageId(domain: string): string {
    return `<${crypto.randomUUID()}-${Date.now()}@${domain}>`;
  }
}

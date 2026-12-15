// ============================================================================
// Quote Service - Reply Extraction
// ============================================================================

import type { Message } from '../types';

/**
 * Strips quoted blocks from email text
 * Handles multiple levels of quoting (>, >>, >>>)
 */
export function stripQuotedBlocks(text: string): string {
  if (!text) return '';

  const lines = text.split('\n');
  const cleanLines: string[] = [];

  for (const line of lines) {
    const trimmed = line.trimStart();
    
    // Check if this line is a quote
    if (trimmed.startsWith('>')) {
      // Continue skipping quoted content
      continue;
    }
    
    // Check for common quote markers in plain text
    // These are often used before quoted content
    if (
      trimmed.startsWith('On ') && trimmed.includes('wrote:') ||
      trimmed.startsWith('On ') && trimmed.includes('said:') ||
      trimmed.startsWith('--') || // Signature separator
      trimmed.match(/^_{3,}$/) || // Multiple underscores
      trimmed.match(/^-{3,}$/)    // Multiple dashes
    ) {
      // Stop processing - we've hit the quote header or signature
      break;
    }

    cleanLines.push(line);
  }

  return cleanLines.join('\n').trim();
}

/**
 * Strips quoted blocks from HTML email
 * Handles blockquote elements and quoted divs
 */
export function stripQuotedHtml(html: string): string {
  if (!html) return '';

  // Remove blockquote elements (most common)
  let result = html.replace(/<blockquote[^>]*>[\s\S]*?<\/blockquote>/gi, '');
  
  // Remove divs/tables with quote indicators
  result = result.replace(/<div[^>]*class="[^"]*quote[^"]*"[^>]*>[\s\S]*?<\/div>/gi, '');
  result = result.replace(/<table[^>]*class="[^"]*quote[^"]*"[^>]*>[\s\S]*?<\/table>/gi, '');
  
  // Remove lines starting with > (inline quotes in preformatted text)
  result = result.replace(/^>\s?/gm, '');
  
  return result.trim();
}

/**
 * Quotes text for inclusion in a reply
 * Prefixes each line with >
 */
export function quoteText(text: string): string {
  if (!text) return '';
  return text.split('\n').map(line => `> ${line}`).join('\n');
}

/**
 * Quotes HTML for inclusion in a reply
 * Wraps in blockquote element
 */
export function quoteHtml(html: string): string {
  if (!html) return '';
  return `<blockquote style="margin: 0 0 0 .8ex; border-left: 2px #ccc solid; padding-left: 1ex;">${html}</blockquote>`;
}

/**
 * Reconstructs a reply with quoted parent content
 */
export function reconstructReply(options: {
  currentText?: string;
  currentHtml?: string;
  parentText?: string;
  parentHtml?: string;
}): { extractedText: string; extractedHtml: string } {
  const { currentText, currentHtml, parentText, parentHtml } = options;
  
  // Clean parent's content (remove any existing quotes)
  const cleanParentText = stripQuotedBlocks(parentText || '');
  const cleanParentHtml = stripQuotedHtml(parentHtml || '');
  
  // Build extracted content (current reply only)
  let extractedText = currentText || '';
  let extractedHtml = currentHtml || '';
  
  // Add quoted parent if exists
  if (cleanParentText) {
    extractedText = extractedText + '\n\n' + quoteText(cleanParentText);
  }
  
  if (cleanParentHtml) {
    extractedHtml = extractedHtml + quoteHtml(cleanParentHtml);
  }
  
  return {
    extractedText: extractedText.trim(),
    extractedHtml: extractedHtml.trim(),
  };
}

/**
 * Extracts just the new reply content (without quoted history)
 * Used for AI agent consumption
 */
export function extractReplyContent(text: string): string {
  return stripQuotedBlocks(text);
}

export function extractReplyContentHtml(html: string): string {
  return stripQuotedHtml(html);
}

/**
 * Generates a preview from email text (first N characters)
 */
export function generatePreview(text: string, maxLength = 100): string {
  const cleaned = text.replace(/\s+/g, ' ').trim();
  if (cleaned.length <= maxLength) {
    return cleaned;
  }
  return cleaned.slice(0, maxLength - 3) + '...';
}

// =============================================================================
// Forward formatting
// =============================================================================

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// The block that introduces a forwarded message, one header per line.
function forwardedHeaderLines(original: Message): string[] {
  const lines = [
    '---------- Forwarded message ----------',
    `From: ${original.from}`,
    `Date: ${new Date(original.createdAt).toUTCString()}`,
    `Subject: ${original.subject}`,
    `To: ${original.to.join(', ')}`,
  ];
  if (original.cc && original.cc.length > 0) {
    lines.push(`Cc: ${original.cc.join(', ')}`);
  }
  return lines;
}

function present(parts: Array<string | undefined>): string[] {
  return parts.filter((part): part is string => Boolean(part && part.trim()));
}

/**
 * Plain-text body of a forward: the sender's own note, the forwarded header
 * block and the original body quoted, so the recipient sees where it came from.
 */
export function buildForwardedText(original: Message, note?: string): string {
  const quoted = original.extractedText ? quoteText(original.extractedText) : '';
  return present([note, forwardedHeaderLines(original).join('\n'), quoted]).join('\n\n');
}

/**
 * HTML counterpart of {@link buildForwardedText}, used when either the sender
 * or the original message carries HTML.
 */
export function buildForwardedHtml(original: Message, noteHtml?: string): string {
  const details = forwardedHeaderLines(original)
    .slice(1)
    .map(escapeHtml)
    .join('<br>');
  const header = `<p>---------- Forwarded message ----------</p>\n<p>${details}</p>`;

  const originalBody = original.extractedHtml
    ? quoteHtml(original.extractedHtml)
    : original.extractedText
      ? quoteHtml(escapeHtml(original.extractedText).replace(/\n/g, '<br>'))
      : '';

  return present([noteHtml, header, originalBody]).join('\n');
}

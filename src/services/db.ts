// ============================================================================
// Database Service - D1 Operations
// ============================================================================

import type { D1Database } from '@cloudflare/workers-types';
import { encodePageToken, type PageCursor } from '../lib/pagination';

// Helper to convert snake_case to camelCase
function toCamelCase<T>(obj: Record<string, unknown>): T {
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(obj)) {
    const camelKey = key.replace(/_([a-z])/g, (_, letter) => letter.toUpperCase());
    result[camelKey] = value;
  }
  return result as T;
}

// Random token for DNS-based domain ownership verification
function generateVerificationToken(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes).map(b => b.toString(16).padStart(2, '0')).join('');
}

export class DatabaseService {
  constructor(private db: D1Database) {}

  // =============================================================================
  // API Keys
  // =============================================================================

  private mapApiKey(row: Record<string, unknown>): import('../types').ApiKey {
    const key = toCamelCase(row) as Record<string, unknown>;
    const scopes = key.scopes ? JSON.parse(String(key.scopes)) : ['*'];
    return {
      ...(key as unknown as import('../types').ApiKey),
      organizationId: (key.organizationId as string) ?? 'default',
      scopes,
    };
  }

  async getApiKeyByHash(keyHash: string) {
    const result = await this.db
      .prepare('SELECT * FROM api_keys WHERE key_hash = ?')
      .bind(keyHash)
      .first();
    
    return result ? this.mapApiKey(result) : null;
  }

  // Pass organizationId to scope the lookup to one tenant; the API does, so a
  // key from one organization can never be read or deleted by another.
  async getApiKey(id: string, organizationId?: string) {
    const query = organizationId
      ? 'SELECT * FROM api_keys WHERE id = ? AND organization_id = ?'
      : 'SELECT * FROM api_keys WHERE id = ?';
    const bindings: string[] = organizationId ? [id, organizationId] : [id];
    const result = await this.db.prepare(query).bind(...bindings).first();

    return result ? this.mapApiKey(result) : null;
  }

  async createApiKey(
    id: string,
    name: string,
    keyHash: string,
    options: { expiresAt?: number; scopes?: string[]; organizationId?: string } = {}
  ) {
    const now = Date.now();
    const scopes = options.scopes ?? ['*'];
    const organizationId = options.organizationId ?? 'default';
    await this.db
      .prepare(`
        INSERT INTO api_keys (id, name, key_hash, expires_at, scopes, organization_id, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `)
      .bind(id, name, keyHash, options.expiresAt ?? null, JSON.stringify(scopes), organizationId, now)
      .run();

    return { id, name, keyHash, scopes, expiresAt: options.expiresAt, organizationId, createdAt: now };
  }

  async updateApiKeyLastUsed(id: string) {
    const now = Date.now();
    await this.db
      .prepare('UPDATE api_keys SET last_used_at = ? WHERE id = ?')
      .bind(now, id)
      .run();
  }

  async listApiKeys(limit = 20, _pageToken?: string, organizationId?: string) {
    let query = 'SELECT id, name, created_at, last_used_at, expires_at, scopes FROM api_keys';
    const bindings: (string | number)[] = [];

    // The bootstrap check (does any key exist yet?) passes no organization and
    // must stay global; every authenticated list is scoped to its tenant.
    if (organizationId) {
      query += ' WHERE organization_id = ?';
      bindings.push(organizationId);
    }

    if (limit) {
      query += ' LIMIT ?';
      bindings.push(limit + 1);
    }

    const results = await this.db.prepare(query).bind(...bindings).all();
    const items = results.results.map(r => this.mapApiKey(r));

    return {
      count: items.length,
      data: items.slice(0, limit || 20),
      nextPageToken: items.length > (limit || 20) ? undefined : undefined,
    };
  }

  async deleteApiKey(id: string) {
    await this.db.prepare('DELETE FROM api_keys WHERE id = ?').bind(id).run();
  }

  // =============================================================================
  // Inboxes
  // =============================================================================

  async createInbox(data: {
    id: string;
    username: string;
    domain: string;
    displayName?: string;
    clientId?: string;
    organizationId?: string;
  }) {
    // Check for idempotency via client_id (not implemented in this simple version)
    const now = Date.now();
    
    await this.db
      .prepare(`
        INSERT INTO inboxes (id, username, domain, display_name, organization_id, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `)
      .bind(
        data.id,
        data.username,
        data.domain,
        data.displayName || null,
        data.organizationId ?? 'default',
        now,
        now
      )
      .run();

    return this.getInbox(data.id);
  }

  // Pass organizationId to scope the lookup to one tenant; internal callers
  // (the cron, inbound mail) omit it because they resolve the resource
  // themselves rather than addressing it from an API key.
  async getInbox(id: string, organizationId?: string) {
    const query = organizationId
      ? 'SELECT * FROM inboxes WHERE id = ? AND organization_id = ?'
      : 'SELECT * FROM inboxes WHERE id = ?';
    const bindings: string[] = organizationId ? [id, organizationId] : [id];
    const result = await this.db.prepare(query).bind(...bindings).first();
    
    if (!result) return null;
    
    const inbox = toCamelCase(result) as Record<string, unknown>;
    return {
      ...inbox,
      email: `${inbox.username}@${inbox.domain}`,
    } as import('../types').Inbox;
  }

  async getInboxByEmail(username: string, domain: string) {
    const result = await this.db
      .prepare('SELECT * FROM inboxes WHERE username = ? AND domain = ?')
      .bind(username, domain)
      .first();
    
    if (!result) return null;
    
    const inbox = toCamelCase(result) as Record<string, unknown>;
    return {
      ...inbox,
      email: `${inbox.username}@${inbox.domain}`,
    } as import('../types').Inbox;
  }

  async listInboxes(
    limit = 20,
    ascending = false,
    organizationId = 'default',
    cursor?: PageCursor
  ) {
    const order = ascending ? 'ASC' : 'DESC';
    const cmp = ascending ? '>' : '<';
    // Keyset continuation: rows strictly after the cursor in sort order,
    // ties on created_at broken by id so no row is skipped or repeated.
    const continuation = cursor
      ? ` AND (created_at ${cmp} ? OR (created_at = ? AND id ${cmp} ?))`
      : '';
    const continuationBindings = cursor ? [cursor.key, cursor.key, cursor.id] : [];

    const results = await this.db
      .prepare(`SELECT * FROM inboxes WHERE organization_id = ?${continuation} ORDER BY created_at ${order}, id ${order} LIMIT ?`)
      .bind(organizationId, ...continuationBindings, limit + 1)
      .all();

    const items = results.results.map(r => {
      const inbox = toCamelCase(r) as Record<string, unknown>;
      return {
        ...inbox,
        email: `${inbox.username}@${inbox.domain}`,
      };
    });

    const data = items.slice(0, limit) as import('../types').Inbox[];
    const last = data[data.length - 1];

    return {
      count: data.length,
      data,
      nextPageToken:
        items.length > limit && last
          ? encodePageToken({ key: last.createdAt, id: last.id })
          : undefined,
    };
  }

  async updateInbox(id: string, data: { displayName?: string; metadata?: Record<string, string> }) {
    const now = Date.now();
    const updates: string[] = ['updated_at = ?'];
    const bindings: (string | number | null)[] = [now];

    if (data.displayName !== undefined) {
      updates.push('display_name = ?');
      bindings.push(data.displayName);
    }

    bindings.push(id);

    await this.db
      .prepare(`UPDATE inboxes SET ${updates.join(', ')} WHERE id = ?`)
      .bind(...bindings)
      .run();

    return this.getInbox(id);
  }

  async deleteInbox(id: string) {
    await this.db.prepare('DELETE FROM inboxes WHERE id = ?').bind(id).run();
  }

  // =============================================================================
  // Domains
  // =============================================================================

  async createDomain(data: { id: string; name: string; organizationId?: string; dkimPublicKey?: string }) {
    const now = Date.now();
    await this.db
      .prepare(`
        INSERT INTO domains (id, name, status, dkim_public_key, verification_token, organization_id, created_at, updated_at)
        VALUES (?, ?, 'pending', ?, ?, ?, ?, ?)
      `)
      .bind(data.id, data.name, data.dkimPublicKey || null, generateVerificationToken(), data.organizationId ?? 'default', now, now)
      .run();

    return this.getDomain(data.id);
  }

  // Pass organizationId to scope the lookup to one tenant; the API paths do,
  // while internal callers (create/update returns) resolve by id alone.
  async getDomain(id: string, organizationId?: string) {
    const query = organizationId
      ? 'SELECT * FROM domains WHERE id = ? AND organization_id = ?'
      : 'SELECT * FROM domains WHERE id = ?';
    const bindings: string[] = organizationId ? [id, organizationId] : [id];
    const result = await this.db.prepare(query).bind(...bindings).first();

    return result ? (toCamelCase(result) as import('../types').Domain) : null;
  }

  // organizationId is optional so the inbound mail handler can resolve a
  // domain regardless of which tenant owns it - the address, not the caller,
  // decides where the mail goes.
  async getDomainByName(name: string, organizationId?: string) {
    const query = organizationId
      ? 'SELECT * FROM domains WHERE name = ? AND organization_id = ?'
      : 'SELECT * FROM domains WHERE name = ?';
    const bindings: string[] = organizationId ? [name, organizationId] : [name];
    const result = await this.db.prepare(query).bind(...bindings).first();

    return result ? (toCamelCase(result) as import('../types').Domain) : null;
  }

  async listDomains(limit = 20, ascending = false, organizationId = 'default') {
    const order = ascending ? 'ASC' : 'DESC';
    const results = await this.db
      .prepare(`SELECT * FROM domains WHERE organization_id = ? ORDER BY created_at ${order} LIMIT ?`)
      .bind(organizationId, limit)
      .all();

    return results.results.map(r => toCamelCase(r) as import('../types').Domain);
  }

  async updateDomain(
    id: string,
    data: { status?: import('../types').DomainStatus; dkimPublicKey?: string }
  ) {
    const now = Date.now();
    const updates: string[] = ['updated_at = ?'];
    const bindings: (string | number | null)[] = [now];

    if (data.status !== undefined) {
      updates.push('status = ?');
      bindings.push(data.status);
      if (data.status === 'verified') {
        updates.push('verified_at = ?');
        bindings.push(now);
      }
    }
    if (data.dkimPublicKey !== undefined) {
      updates.push('dkim_public_key = ?');
      bindings.push(data.dkimPublicKey);
    }

    bindings.push(id);

    await this.db
      .prepare(`UPDATE domains SET ${updates.join(', ')} WHERE id = ?`)
      .bind(...bindings)
      .run();

    return this.getDomain(id);
  }

  async deleteDomain(id: string) {
    await this.db.prepare('DELETE FROM domains WHERE id = ?').bind(id).run();
  }

  async setDomainVerificationToken(id: string, token: string) {
    await this.db
      .prepare('UPDATE domains SET verification_token = ?, updated_at = ? WHERE id = ?')
      .bind(token, Date.now(), id)
      .run();

    return this.getDomain(id);
  }

  // Returns the domain, generating its verification token on first use
  async ensureDomainVerificationToken(id: string) {
    const domain = await this.getDomain(id);
    if (!domain || domain.verificationToken) return domain;
    return this.setDomainVerificationToken(id, generateVerificationToken());
  }

  async countInboxesForDomain(domain: string) {
    const result = await this.db
      .prepare('SELECT COUNT(*) AS count FROM inboxes WHERE domain = ?')
      .bind(domain)
      .first();

    return Number((result as { count?: number } | null)?.count ?? 0);
  }

  // Ids of every inbox on a domain, used to scope domain-level webhook events
  // to the webhooks pinned to that domain's inboxes.
  async listInboxIdsForDomain(domain: string) {
    const results = await this.db
      .prepare('SELECT id FROM inboxes WHERE domain = ?')
      .bind(domain)
      .all();

    return results.results.map((r) => r.id as string);
  }

  // =============================================================================
  // Threads
  // =============================================================================

  async createThread(data: { id: string; inboxId: string; subject: string }) {
    const now = Date.now();
    await this.db
      .prepare(`
        INSERT INTO threads (id, inbox_id, subject, last_message_at, created_at)
        VALUES (?, ?, ?, ?, ?)
      `)
      .bind(data.id, data.inboxId, data.subject, now, now)
      .run();

    return this.getThread(data.id);
  }

  async getThread(id: string) {
    const result = await this.db
      .prepare('SELECT * FROM threads WHERE id = ?')
      .bind(id)
      .first();
    
    return result ? toCamelCase(result) as import('../types').Thread : null;
  }

  async listThreads(
    inboxId: string,
    options: {
      limit?: number;
      labels?: string[];
      before?: string;
      after?: string;
      senders?: string[];
      recipients?: string[];
      subject?: string[];
      ascending?: boolean;
      cursor?: PageCursor;
    } = {}
  ) {
    const { limit = 20, ascending = false, cursor } = options;
    const order = ascending ? 'ASC' : 'DESC';
    const cmp = ascending ? '>' : '<';
    const continuation = cursor
      ? ` AND (last_message_at ${cmp} ? OR (last_message_at = ? AND id ${cmp} ?))`
      : '';
    const continuationBindings = cursor ? [cursor.key, cursor.key, cursor.id] : [];

    const results = await this.db
      .prepare(`SELECT * FROM threads WHERE inbox_id = ?${continuation} ORDER BY last_message_at ${order}, id ${order} LIMIT ?`)
      .bind(inboxId, ...continuationBindings, limit + 1)
      .all();

    const items = results.results.map(r => toCamelCase(r) as import('../types').Thread);
    const data = items.slice(0, limit);
    const last = data[data.length - 1];

    return {
      count: data.length,
      data,
      nextPageToken:
        items.length > limit && last
          ? encodePageToken({ key: last.lastMessageAt, id: last.id })
          : undefined,
    };
  }

  async updateThreadLastMessage(threadId: string) {
    const now = Date.now();
    await this.db
      .prepare('UPDATE threads SET last_message_at = ? WHERE id = ?')
      .bind(now, threadId)
      .run();
  }

  async deleteThread(id: string, permanent = false) {
    if (permanent) {
      await this.db.prepare('DELETE FROM threads WHERE id = ?').bind(id).run();
    } else {
      // Soft delete - add trash label to all messages (handled in message update)
      await this.db.prepare('DELETE FROM threads WHERE id = ?').bind(id).run();
    }
  }

  // =============================================================================
  // Messages
  // =============================================================================

  async createMessage(data: {
    id: string;
    threadId: string;
    inboxId: string;
    messageId: string;
    inReplyTo?: string;
    from: string;
    to: string[];
    cc?: string[];
    bcc?: string[];
    subject: string;
    bodyR2Key: string;
    attachments?: import('../types').Attachment[];
    extractedText?: string;
    extractedHtml?: string;
    references?: string[];
    labels: string[];
    direction: 'inbound' | 'outbound';
    scheduledFor?: number;
    draftId?: string;
    // Original timestamp when importing an old message; defaults to now
    createdAt?: number;
  }) {
    const now = Date.now();
    const createdAt = data.createdAt ?? now;
    
    await this.db
      .prepare(`
        INSERT INTO messages (
          id, thread_id, inbox_id, message_id, in_reply_to,
          from_, to_, cc, bcc, subject,
          body_r2_key, attachments,
          extracted_text, extracted_html,
          "references", labels, direction,
          scheduled_for, draft_id,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .bind(
        data.id,
        data.threadId,
        data.inboxId,
        data.messageId,
        data.inReplyTo || null,
        data.from,
        JSON.stringify(data.to),
        data.cc ? JSON.stringify(data.cc) : null,
        data.bcc ? JSON.stringify(data.bcc) : null,
        data.subject,
        data.bodyR2Key,
        data.attachments ? JSON.stringify(data.attachments) : null,
        data.extractedText || null,
        data.extractedHtml || null,
        data.references ? JSON.stringify(data.references) : null,
        JSON.stringify(data.labels),
        data.direction,
        data.scheduledFor || null,
        data.draftId || null,
        createdAt,
        now
      )
      .run();

    // Update thread's last_message_at
    await this.updateThreadLastMessage(data.threadId);

    return this.getMessage(data.id);
  }

  async getMessage(id: string) {
    const result = await this.db
      .prepare('SELECT * FROM messages WHERE id = ?')
      .bind(id)
      .first();
    
    if (!result) return null;
    return this.mapMessage(result);
  }

  async getMessageByMessageId(messageId: string) {
    const result = await this.db
      .prepare('SELECT * FROM messages WHERE message_id = ?')
      .bind(messageId)
      .first();
    
    if (!result) return null;
    return this.mapMessage(result);
  }

  // WHERE clauses shared by message listing and full-text search.
  private messageFilters(options: {
    labels?: string[];
    before?: number;
    after?: number;
    from?: string[];
    to?: string[];
    subject?: string[];
    threadId?: string;
  }): { where: string[]; bindings: (string | number)[] } {
    const where: string[] = [];
    const bindings: (string | number)[] = [];

    if (options.threadId) {
      where.push('m.thread_id = ?');
      bindings.push(options.threadId);
    }

    // Every requested label must be present (AND semantics)
    for (const label of options.labels ?? []) {
      where.push('EXISTS (SELECT 1 FROM json_each(m.labels) WHERE json_each.value = ?)');
      bindings.push(label);
    }

    if (options.before !== undefined) {
      where.push('m.created_at < ?');
      bindings.push(options.before);
    }
    if (options.after !== undefined) {
      where.push('m.created_at > ?');
      bindings.push(options.after);
    }

    for (const value of options.from ?? []) {
      where.push('LOWER(m.from_) LIKE ?');
      bindings.push(`%${value.toLowerCase()}%`);
    }
    for (const value of options.to ?? []) {
      where.push('LOWER(m.to_) LIKE ?');
      bindings.push(`%${value.toLowerCase()}%`);
    }
    for (const value of options.subject ?? []) {
      where.push('LOWER(m.subject) LIKE ?');
      bindings.push(`%${value.toLowerCase()}%`);
    }

    return { where, bindings };
  }

  // Every message of an inbox, oldest first (used by the mailbox export)
  async allMessagesForInbox(inboxId: string) {
    const results = await this.db
      .prepare('SELECT * FROM messages WHERE inbox_id = ? ORDER BY created_at ASC')
      .bind(inboxId)
      .all();

    return results.results.map(r => this.mapMessage(r));
  }
  async listMessages(    inboxId: string,
    options: {
      limit?: number;
      labels?: string[];
      before?: number;
      after?: number;
      from?: string[];
      to?: string[];
      subject?: string[];
      threadId?: string;
      ascending?: boolean;
      cursor?: PageCursor;
    } = {}
  ) {
    const { limit = 20, ascending = false, cursor } = options;
    const order = ascending ? 'ASC' : 'DESC';
    const cmp = ascending ? '>' : '<';
    const { where, bindings } = this.messageFilters(options);
    const filters = where.map(w => ` AND ${w}`).join('');
    const continuation = cursor
      ? ` AND (m.created_at ${cmp} ? OR (m.created_at = ? AND m.id ${cmp} ?))`
      : '';
    const continuationBindings = cursor ? [cursor.key, cursor.key, cursor.id] : [];

    const results = await this.db
      .prepare(`
        SELECT m.* FROM messages m
        WHERE m.inbox_id = ?${filters}${continuation}
        ORDER BY m.created_at ${order}, m.id ${order}
        LIMIT ?
      `)
      .bind(inboxId, ...bindings, ...continuationBindings, limit + 1)
      .all();

    const items = await Promise.all(results.results.map(async (r) => {
      const msg = await this.mapMessageToListItem(r);
      return msg;
    }));

    const data = items.slice(0, limit) as import('../types').MessageListItem[];
    const last = data[data.length - 1];

    return {
      count: data.length,
      data,
      nextPageToken:
        items.length > limit && last
          ? encodePageToken({ key: last.createdAt, id: last.id })
          : undefined,
    };
  }

  async searchMessages(
    inboxId: string,
    query: string,
    limit = 20,
    options: {
      labels?: string[];
      before?: number;
      after?: number;
      from?: string[];
      to?: string[];
      subject?: string[];
      threadId?: string;
    } = {}
  ) {
    const { where, bindings } = this.messageFilters(options);
    const filters = where.map(w => ` AND ${w}`).join('');

    const results = await this.db
      .prepare(`
        SELECT m.* FROM messages m
        JOIN messages_fts fts ON m.rowid = fts.rowid
        WHERE m.inbox_id = ? AND messages_fts MATCH ?${filters}
        ORDER BY rank
        LIMIT ?
      `)
      .bind(inboxId, query, ...bindings, limit)
      .all();

    const items = await Promise.all(results.results.map(async (r) => {
      return this.mapMessageToListItem(r);
    }));

    return {
      count: items.length,
      data: items as import('../types').MessageListItem[],
    };
  }

  async updateMessageLabels(id: string, addLabels: string[], removeLabels: string[]) {
    const message = await this.getMessage(id);
    if (!message) return null;

    const labels = new Set(message.labels);
    addLabels.forEach(l => labels.add(l));
    removeLabels.forEach(l => labels.delete(l));

    const now = Date.now();
    await this.db
      .prepare('UPDATE messages SET labels = ?, updated_at = ? WHERE id = ?')
      .bind(JSON.stringify([...labels]), now, id)
      .run();

    return this.getMessage(id);
  }

  async deleteMessage(id: string) {
    await this.db.prepare('DELETE FROM messages WHERE id = ?').bind(id).run();
  }

  private mapMessage(row: Record<string, unknown>): import('../types').Message {
    const msg = toCamelCase(row) as Record<string, unknown>;
    const r2Key = String(msg.bodyR2Key ?? '');
    return {
      id: String(msg.id),
      threadId: String(msg.threadId),
      inboxId: String(msg.inboxId),
      messageId: String(msg.messageId),
      inReplyTo: msg.inReplyTo ? String(msg.inReplyTo) : undefined,
      from: String(msg.from_),
      to: JSON.parse(String(msg.to_)),
      cc: msg.cc ? JSON.parse(String(msg.cc)) : undefined,
      bcc: msg.bcc ? JSON.parse(String(msg.bcc)) : undefined,
      subject: String(msg.subject),
      bodyR2Key: r2Key,
      attachments: msg.attachments ? JSON.parse(String(msg.attachments)) : undefined,
      extractedText: msg.extractedText ? String(msg.extractedText) : undefined,
      extractedHtml: msg.extractedHtml ? String(msg.extractedHtml) : undefined,
      references: msg.references ? JSON.parse(String(msg.references)) : undefined,
      labels: JSON.parse(String(msg.labels)),
      direction: msg.direction as 'inbound' | 'outbound',
      scheduledFor: msg.scheduledFor as number | undefined,
      createdAt: msg.createdAt as number,
      updatedAt: msg.updatedAt as number,
    };
  }

  private async mapMessageToListItem(row: Record<string, unknown>): Promise<import('../types').MessageListItem> {
    const msg = this.mapMessage(row);
    // Extract preview from text (first 100 chars)
    const preview = msg.extractedText?.slice(0, 100) || msg.extractedText?.slice(0, 100);
    const { bodyR2Key: _bodyR2Key, attachments: _attachments, extractedText: _extractedText, extractedHtml: _extractedHtml, ...rest } = msg;
    return {
      ...rest,
      preview,
    };
  }

  // =============================================================================
  // Drafts
  // =============================================================================

  async createDraft(data: {
    id: string;
    inboxId: string;
    to?: string[];
    cc?: string[];
    bcc?: string[];
    subject?: string;
    text?: string;
    html?: string;
    attachments?: import('../types').SendAttachment[];
    headers?: Record<string, string>;
    sendAt?: number;
    labels?: string[];
  }) {
    const now = Date.now();
    const labels = data.labels || ['draft'];
    
    await this.db
      .prepare(`
        INSERT INTO drafts (
          id, inbox_id, to_, cc, bcc, subject, text, html,
          attachments, headers, send_at, labels,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .bind(
        data.id,
        data.inboxId,
        data.to ? JSON.stringify(data.to) : null,
        data.cc ? JSON.stringify(data.cc) : null,
        data.bcc ? JSON.stringify(data.bcc) : null,
        data.subject || null,
        data.text || null,
        data.html || null,
        data.attachments ? JSON.stringify(data.attachments) : null,
        data.headers ? JSON.stringify(data.headers) : null,
        data.sendAt || null,
        JSON.stringify(labels),
        now,
        now
      )
      .run();

    return this.getDraft(data.id);
  }

  async getDraft(id: string) {
    const result = await this.db
      .prepare('SELECT * FROM drafts WHERE id = ?')
      .bind(id)
      .first();
    
    if (!result) return null;
    return this.mapDraft(result);
  }

  async listDrafts(inboxId: string, limit = 20) {
    const results = await this.db
      .prepare('SELECT * FROM drafts WHERE inbox_id = ? ORDER BY created_at DESC LIMIT ?')
      .bind(inboxId, limit)
      .all();

    return {
      count: results.results.length,
      data: results.results.map(r => this.mapDraft(r)),
    };
  }

  async updateDraft(id: string, data: Partial<{
    to: string[];
    cc: string[];
    bcc: string[];
    subject: string;
    text: string;
    html: string;
    attachments: import('../types').SendAttachment[];
    headers: Record<string, string>;
    sendAt: number;
    labels: string[];
  }>) {
    const updates: string[] = ['updated_at = ?'];
    const bindings: (string | number | null)[] = [Date.now()];

    if (data.to !== undefined) {
      updates.push('to_ = ?');
      bindings.push(JSON.stringify(data.to));
    }
    if (data.cc !== undefined) {
      updates.push('cc = ?');
      bindings.push(JSON.stringify(data.cc));
    }
    if (data.bcc !== undefined) {
      updates.push('bcc = ?');
      bindings.push(JSON.stringify(data.bcc));
    }
    if (data.subject !== undefined) {
      updates.push('subject = ?');
      bindings.push(data.subject);
    }
    if (data.text !== undefined) {
      updates.push('text = ?');
      bindings.push(data.text);
    }
    if (data.html !== undefined) {
      updates.push('html = ?');
      bindings.push(data.html);
    }
    if (data.attachments !== undefined) {
      updates.push('attachments = ?');
      bindings.push(JSON.stringify(data.attachments));
    }
    if (data.headers !== undefined) {
      updates.push('headers = ?');
      bindings.push(JSON.stringify(data.headers));
    }
    if (data.sendAt !== undefined) {
      updates.push('send_at = ?');
      bindings.push(data.sendAt);
    }
    if (data.labels !== undefined) {
      updates.push('labels = ?');
      bindings.push(JSON.stringify(data.labels));
    }

    bindings.push(id);

    await this.db
      .prepare(`UPDATE drafts SET ${updates.join(', ')} WHERE id = ?`)
      .bind(...bindings)
      .run();

    return this.getDraft(id);
  }

  async deleteDraft(id: string) {
    await this.db.prepare('DELETE FROM drafts WHERE id = ?').bind(id).run();
  }

  // =============================================================================
  // Saved searches
  // =============================================================================

  async createSavedSearch(data: {
    id: string;
    inboxId: string;
    name: string;
    params: import('../types').SavedSearchParams;
  }) {
    const now = Date.now();
    await this.db
      .prepare(`
        INSERT INTO saved_searches (id, inbox_id, name, params, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `)
      .bind(data.id, data.inboxId, data.name, JSON.stringify(data.params), now, now)
      .run();

    return this.getSavedSearch(data.id);
  }

  async getSavedSearch(id: string) {
    const result = await this.db
      .prepare('SELECT * FROM saved_searches WHERE id = ?')
      .bind(id)
      .first();

    return result ? this.mapSavedSearch(result) : null;
  }

  async listSavedSearches(inboxId: string) {
    const results = await this.db
      .prepare('SELECT * FROM saved_searches WHERE inbox_id = ? ORDER BY created_at DESC')
      .bind(inboxId)
      .all();

    return results.results.map(r => this.mapSavedSearch(r));
  }

  async deleteSavedSearch(id: string) {
    await this.db.prepare('DELETE FROM saved_searches WHERE id = ?').bind(id).run();
  }

  private mapSavedSearch(row: Record<string, unknown>): import('../types').SavedSearch {
    const search = toCamelCase(row) as Record<string, unknown>;
    return {
      id: search.id as string,
      inboxId: search.inboxId as string,
      name: search.name as string,
      params: JSON.parse(String(search.params ?? '{}')),
      createdAt: search.createdAt as number,
      updatedAt: search.updatedAt as number,
    };
  }

  // =============================================================================
  // Scheduled messages
  // =============================================================================

  // Scheduled items whose retry backoff has not elapsed (or that gave up) are
  // skipped, so a failing item is not retried on every cron run.
  private async retryableIds(itemType: 'message' | 'draft'): Promise<string[]> {
    const rows = await this.db
      .prepare(
        `SELECT item_id FROM scheduled_failures
         WHERE item_type = ? AND (next_attempt_at IS NULL OR next_attempt_at > ?)`
      )
      .bind(itemType, Date.now())
      .all();

    return rows.results.map(r => String((r as { item_id: string }).item_id));
  }

  async getScheduledMessages() {
    const now = Date.now();
    const results = await this.db
      .prepare(
        `SELECT * FROM messages
         WHERE scheduled_for IS NOT NULL AND scheduled_for <= ? AND direction = 'outbound'`
      )
      .bind(now)
      .all();

    const waiting = new Set(await this.retryableIds('message'));
    return results.results.map(r => this.mapMessage(r)).filter(m => !waiting.has(m.id));
  }

  // Clears the schedule and marks the message as sent
  async markMessageSent(id: string) {
    const row = await this.db
      .prepare('SELECT labels FROM messages WHERE id = ?')
      .bind(id)
      .first();

    const labels: string[] = row ? JSON.parse(String((row as { labels: string }).labels)) : [];
    const updated = Array.from(new Set(labels.filter(l => l !== 'scheduled').concat('sent')));

    await this.db
      .prepare('UPDATE messages SET scheduled_for = NULL, labels = ?, updated_at = ? WHERE id = ?')
      .bind(JSON.stringify(updated), Date.now(), id)
      .run();
  }

  async getScheduledDrafts() {
    const now = Date.now();
    const results = await this.db
      .prepare('SELECT * FROM drafts WHERE send_at <= ? AND send_at IS NOT NULL')
      .bind(now)
      .all();

    const waiting = new Set(await this.retryableIds('draft'));
    return results.results.map(r => this.mapDraft(r)).filter(d => !waiting.has(d.id));
  }

  // Records a failed delivery attempt (or bumps the attempt count) and sets
  // when the cron may retry it next.
  async recordScheduledFailure(data: {
    itemId: string;
    itemType: 'message' | 'draft';
    error?: string;
    nextAttemptAt?: number;
  }) {
    const now = Date.now();
    await this.db
      .prepare(
        `INSERT INTO scheduled_failures (item_id, item_type, attempts, error, next_attempt_at, created_at, updated_at)
         VALUES (?, ?, 1, ?, ?, ?, ?)
         ON CONFLICT(item_id) DO UPDATE SET
           attempts = attempts + 1,
           error = excluded.error,
           next_attempt_at = excluded.next_attempt_at,
           updated_at = excluded.updated_at`
      )
      .bind(
        data.itemId,
        data.itemType,
        data.error ?? null,
        data.nextAttemptAt ?? null,
        now,
        now
      )
      .run();
  }

  async clearScheduledFailure(itemId: string) {
    await this.db.prepare('DELETE FROM scheduled_failures WHERE item_id = ?').bind(itemId).run();
  }

  async getScheduledFailure(itemId: string) {
    const row = await this.db
      .prepare('SELECT * FROM scheduled_failures WHERE item_id = ?')
      .bind(itemId)
      .first();

    return row ? (toCamelCase(row) as { attempts: number; nextAttemptAt?: number }) : null;
  }

  async listScheduledFailures() {
    const results = await this.db
      .prepare('SELECT * FROM scheduled_failures ORDER BY updated_at DESC')
      .all();

    return results.results.map(r => toCamelCase(r));
  }

  // =============================================================================
  // Webhook deliveries (audit log)
  // =============================================================================

  async logWebhookDelivery(data: {
    id: string;
    webhookId: string;
    eventType?: string;
    success: boolean;
    responseStatus?: number;
    error?: string;
  }) {
    await this.db
      .prepare(`
        INSERT INTO webhook_deliveries (id, webhook_id, event_type, success, response_status, error, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `)
      .bind(
        data.id,
        data.webhookId,
        data.eventType ?? null,
        data.success ? 1 : 0,
        data.responseStatus ?? null,
        data.error ?? null,
        Date.now()
      )
      .run();
  }

  async listWebhookDeliveries(webhookId: string, limit = 50) {
    const results = await this.db
      .prepare('SELECT * FROM webhook_deliveries WHERE webhook_id = ? ORDER BY created_at DESC LIMIT ?')
      .bind(webhookId, limit)
      .all();

    return results.results.map(r => toCamelCase(r));
  }

  private mapDraft(row: Record<string, unknown>): import('../types').Draft {
    const draft = toCamelCase(row) as Record<string, unknown>;
    // "to_" has no letter after the underscore, so toCamelCase keeps it as-is
    const to = draft.to ?? draft.to_;
    return {
      id: draft.id as string,
      inboxId: draft.inboxId as string,
      to: to ? JSON.parse(to as string) : undefined,
      cc: draft.cc ? JSON.parse(draft.cc as string) : undefined,
      bcc: draft.bcc ? JSON.parse(draft.bcc as string) : undefined,
      subject: draft.subject as string | undefined,
      text: draft.text as string | undefined,
      html: draft.html as string | undefined,
      attachments: draft.attachments ? JSON.parse(draft.attachments as string) : undefined,
      headers: draft.headers ? JSON.parse(draft.headers as string) : undefined,
      sendAt: draft.sendAt as number | undefined,
      labels: JSON.parse(draft.labels as string),
      createdAt: draft.createdAt as number,
      updatedAt: draft.updatedAt as number,
    };
  }

  // =============================================================================
  // Webhooks
  // =============================================================================

  async createWebhook(data: {
    id: string;
    url: string;
    eventTypes: import('../types').EventType[];
    inboxIds?: string[];
    secret: string;
    clientId?: string;
    organizationId?: string;
  }) {
    const now = Date.now();
    
    await this.db
      .prepare(`
        INSERT INTO webhooks (id, url, event_types, inbox_ids, secret, client_id, organization_id, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .bind(
        data.id,
        data.url,
        JSON.stringify(data.eventTypes),
        data.inboxIds ? JSON.stringify(data.inboxIds) : null,
        data.secret,
        data.clientId || null,
        data.organizationId ?? 'default',
        now,
        now
      )
      .run();

    return this.getWebhook(data.id);
  }

  async getWebhook(id: string, organizationId?: string) {
    const query = organizationId
      ? 'SELECT * FROM webhooks WHERE id = ? AND organization_id = ?'
      : 'SELECT * FROM webhooks WHERE id = ?';
    const bindings: string[] = organizationId ? [id, organizationId] : [id];
    const result = await this.db.prepare(query).bind(...bindings).first();
    
    return result ? this.mapWebhook(result) : null;
  }

  async getWebhookByUrl(url: string) {
    // Global on purpose: webhooks.url carries a table-level UNIQUE constraint,
    // so the pre-check must stay global or a cross-tenant duplicate would slip
    // past it and fail the INSERT instead.
    const result = await this.db
      .prepare('SELECT * FROM webhooks WHERE url = ?')
      .bind(url)
      .first();
    
    return result ? this.mapWebhook(result) : null;
  }

  async listWebhooks(limit = 20, organizationId = 'default') {
    const results = await this.db
      .prepare('SELECT * FROM webhooks WHERE organization_id = ? ORDER BY created_at DESC LIMIT ?')
      .bind(organizationId, limit)
      .all();

    return {
      count: results.results.length,
      data: results.results.map(r => this.mapWebhook(r)),
    };
  }

  // Webhooks that should hear about an inbox's events: they belong to the
  // inbox's own organization - a webhook scoped to no inbox still only hears
  // its own tenant - and are either unscoped or pinned to that inbox.
  async getConnectedWebhooksForInbox(inboxId: string) {
    const results = await this.db
      .prepare(
        `SELECT * FROM webhooks
         WHERE status = ?
           AND organization_id = (SELECT organization_id FROM inboxes WHERE id = ?)
           AND (inbox_ids IS NULL OR inbox_ids = ? OR inbox_ids LIKE ?)`
      )
      .bind('connected', inboxId, inboxId, `%${inboxId}%`)
      .all();

    return results.results.map(r => this.mapWebhook(r));
  }

  // Connected webhooks of one organization, for events that belong to no
  // particular inbox (domain.verified).
  async getConnectedWebhooks(organizationId: string) {
    const results = await this.db
      .prepare('SELECT * FROM webhooks WHERE status = ? AND organization_id = ?')
      .bind('connected', organizationId)
      .all();

    return results.results.map(r => this.mapWebhook(r));
  }

  async updateWebhook(id: string, data: {
    addInboxIds?: string[];
    removeInboxIds?: string[];
    eventTypes?: import('../types').EventType[];
  }) {
    const webhook = await this.getWebhook(id);
    if (!webhook) return null;

    let inboxIds = webhook.inboxIds || [];
    
    if (data.addInboxIds) {
      inboxIds = [...new Set([...inboxIds, ...data.addInboxIds])];
    }
    if (data.removeInboxIds) {
      inboxIds = inboxIds.filter(id => !data.removeInboxIds!.includes(id));
    }

    const updates: string[] = ['updated_at = ?'];
    const bindings: (string | number | null)[] = [Date.now()];

    if (data.eventTypes !== undefined) {
      updates.push('event_types = ?');
      bindings.push(JSON.stringify(data.eventTypes));
    }

    updates.push('inbox_ids = ?');
    bindings.push(JSON.stringify(inboxIds));

    bindings.push(id);

    await this.db
      .prepare(`UPDATE webhooks SET ${updates.join(', ')} WHERE id = ?`)
      .bind(...bindings)
      .run();

    return this.getWebhook(id);
  }

  async updateWebhookStatus(id: string, status: 'connected' | 'disconnected') {
    const now = Date.now();
    await this.db
      .prepare('UPDATE webhooks SET status = ?, updated_at = ? WHERE id = ?')
      .bind(status, now, id)
      .run();
  }

  async incrementWebhookFailures(id: string) {
    const now = Date.now();
    await this.db
      .prepare(`
        UPDATE webhooks
        SET consecutive_failures = consecutive_failures + 1,
            last_failure_at = ?,
            updated_at = ?
        WHERE id = ?
      `)
      .bind(now, now, id)
      .run();
  }

  async resetWebhookFailures(id: string) {
    const now = Date.now();
    await this.db
      .prepare('UPDATE webhooks SET consecutive_failures = 0, updated_at = ? WHERE id = ?')
      .bind(now, id)
      .run();
  }

  async deleteWebhook(id: string) {
    await this.db.prepare('DELETE FROM webhooks WHERE id = ?').bind(id).run();
  }

  private mapWebhook(row: Record<string, unknown>): import('../types').Webhook {
    const webhook = toCamelCase(row) as Record<string, unknown>;
    return {
      id: webhook.id as string,
      url: webhook.url as string,
      eventTypes: JSON.parse(webhook.eventTypes as string),
      inboxIds: webhook.inboxIds ? JSON.parse(webhook.inboxIds as string) : undefined,
      secret: webhook.secret as string,
      status: webhook.status as 'connected' | 'disconnected',
      consecutiveFailures: webhook.consecutiveFailures as number,
      lastFailureAt: webhook.lastFailureAt as number | undefined,
      clientId: webhook.clientId as string | undefined,
      organizationId: webhook.organizationId as string | undefined,
      createdAt: webhook.createdAt as number,
      updatedAt: webhook.updatedAt as number,
    };
  }

  // =============================================================================
  // Helpers
  // =============================================================================

  async getThreadMessages(threadId: string) {
    const results = await this.db
      .prepare('SELECT * FROM messages WHERE thread_id = ? ORDER BY created_at ASC')
      .bind(threadId)
      .all();

    return Promise.all(results.results.map(r => this.mapMessage(r)));
  }
}

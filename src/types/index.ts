// ============================================================================
// Core Types for Mailgent
// ============================================================================

// Environment bindings
export interface Env {
  DB: D1Database;
  WEBHOOK_QUEUE: Queue;
  // Optional: Cloudflare Email Routing send binding for outbound delivery
  SEND_EMAIL?: SendEmail;
  // Optional: requests per minute per API key (default 120)
  RATE_LIMIT_PER_MINUTE?: string;
  // Optional: when set, POST /inbound requires a valid Mgent-Signature
  // (HMAC-SHA256 over "<timestamp>.<body>") made with this secret.
  INBOUND_SIGNING_SECRET?: string;
  // Optional: own DKIM signing key (PKCS#8 PEM) and DNS selector. When set,
  // raw outbound messages are signed and sent through the raw EmailMessage.
  DKIM_PRIVATE_KEY?: string;
  DKIM_SELECTOR?: string;
  // S3-compatible object storage
  S3_ENDPOINT: string;
  S3_BUCKET: string;
  S3_REGION: string;
  S3_ACCESS_KEY_ID: string;
  S3_SECRET_ACCESS_KEY: string;
}

// =============================================================================
// API Key
// =============================================================================

export interface ApiKey {
  id: string;
  name: string;
  keyHash: string;
  organizationId: string;
  createdAt: number;
  lastUsedAt?: number;
  expiresAt?: number;
  // "*" = full access, otherwise any of "read" (GET/HEAD) and "write"
  scopes: string[];
}

// =============================================================================
// Inbox
// =============================================================================

export interface Inbox {
  id: string;
  username: string;
  domain: string;
  email: string;
  displayName?: string;
  status: 'active' | 'suspended';
  organizationId?: string;
  createdAt: number;
  updatedAt: number;
}

// =============================================================================
// Domain
// =============================================================================

export type DomainStatus = 'pending' | 'verified' | 'disabled';

export interface Domain {
  id: string;
  name: string;
  status: DomainStatus;
  dkimPublicKey?: string;
  verificationToken?: string;
  organizationId?: string;
  createdAt: number;
  verifiedAt?: number;
  updatedAt: number;
}

export interface CreateDomainRequest {
  name: string;
}

export interface UpdateDomainRequest {
  status?: DomainStatus;
  // Base64 SubjectPublicKeyInfo for the deployment's own DKIM key
  dkimPublicKey?: string;
}

export interface CreateInboxRequest {
  username: string;
  domain?: string;
  displayName?: string;
  clientId?: string;
}

export interface UpdateInboxRequest {
  displayName?: string;
  metadata?: Record<string, string>;
}

// =============================================================================
// Thread
// =============================================================================

export interface Thread {
  id: string;
  inboxId: string;
  subject: string;
  lastMessageAt: number;
  createdAt: number;
}

export interface ThreadWithMessages extends Thread {
  messages: Message[];
}

export interface UpdateThreadRequest {
  addLabels?: string[];
  removeLabels?: string[];
}

// =============================================================================
// Message
// =============================================================================

export interface Message {
  id: string;
  threadId: string;
  inboxId: string;
  
  // RFC 5322 identifiers
  messageId: string;
  inReplyTo?: string;
  
  // Headers
  from: string;
  to: string[];
  cc?: string[];
  bcc?: string[];
  subject: string;
  
  // R2 storage
  bodyR2Key: string;
  attachments?: Attachment[];
  
  // AI-friendly content
  extractedText?: string;
  extractedHtml?: string;
  
  // Threading
  references?: string[];
  
  // Status
  labels: string[];
  direction: 'inbound' | 'outbound';
  
  // Scheduling
  scheduledFor?: number;
  
  // Timestamps
  createdAt: number;
  updatedAt: number;
}

export interface MessageListItem extends Omit<Message, 'bodyR2Key' | 'attachments' | 'extractedText' | 'extractedHtml'> {
  preview?: string; // First 100 chars of text
}

export interface SendMessageRequest {
  to: string | string[];
  // Alias for text, for clients that send {"body": "..."}
  body?: string;
  cc?: string | string[];
  bcc?: string | string[];
  subject: string;
  text?: string;
  html?: string;
  replyTo?: string | string[];
  attachments?: SendAttachment[];
  headers?: Record<string, string>;
  labels?: string[];
  // ISO 8601 string or epoch milliseconds; the message is sent by the cron
  scheduledFor?: string | number;
}

export interface ReplyRequest {
  text?: string;
  // Alias for text
  body?: string;
  html?: string;
  cc?: string | string[];
  attachments?: SendAttachment[];
  labels?: string[];
}

export interface ForwardRequest {
  to: string | string[];
  text?: string;
  // Alias for text
  body?: string;
  html?: string;
  attachments?: SendAttachment[];
  labels?: string[];
}

export interface UpdateMessageRequest {
  addLabels?: string[];
  removeLabels?: string[];
}

export interface SendMessageResponse {
  messageId: string;
  threadId: string;
}

// =============================================================================
// Attachment
// =============================================================================

export interface Attachment {
  id: string;
  filename: string;
  contentType: string;
  size: number;
  inline: boolean;
  contentId?: string; // For inline images
}

export interface SendAttachment {
  // Stable handle so a client can address one attachment of a draft; assigned
  // by the server when a draft is created or updated. Message sends ignore it
  // and mint their own ids for the bucket.
  id?: string;
  filename: string;
  contentType: string;
  contentDisposition?: 'inline' | 'attachment';
  contentId?: string;
  content: string; // Base64
  url?: string;
}

// =============================================================================
// Draft
// =============================================================================

export interface Draft {
  id: string;
  inboxId: string;
  to?: string[];
  cc?: string[];
  bcc?: string[];
  subject?: string;
  text?: string;
  html?: string;
  attachments?: SendAttachment[];
  headers?: Record<string, string>;
  sendAt?: number;
  labels: string[];
  createdAt: number;
  updatedAt: number;
}

export interface CreateDraftRequest {
  to?: string | string[];
  // Alias for text
  body?: string;
  cc?: string | string[];
  bcc?: string | string[];
  subject?: string;
  text?: string;
  html?: string;
  attachments?: SendAttachment[];
  headers?: Record<string, string>;
  sendAt?: string; // ISO 8601
  labels?: string[];
}

export interface UpdateDraftRequest extends Partial<CreateDraftRequest> {}

// =============================================================================
// Saved Searches
// =============================================================================

// Filters stored with a saved search. Timestamps are epoch milliseconds.
export interface SavedSearchParams {
  query?: string;
  labels?: string[];
  before?: number;
  after?: number;
  from?: string[];
  to?: string[];
  subject?: string[];
  threadId?: string;
}

export interface SavedSearch {
  id: string;
  inboxId: string;
  name: string;
  params: SavedSearchParams;
  createdAt: number;
  updatedAt: number;
}

// Dates may be epoch milliseconds or ISO 8601 strings on the way in.
export interface CreateSavedSearchRequest {
  name: string;
  query?: string;
  labels?: string[];
  before?: string | number;
  after?: string | number;
  from?: string | string[];
  to?: string | string[];
  subject?: string | string[];
  threadId?: string;
}

// =============================================================================
// Webhook
// =============================================================================

export type EventType = 
  | 'message.received'
  | 'message.received.spam'
  | 'message.received.blocked'
  | 'message.received.unauthenticated'
  | 'message.sent'
  | 'message.delivered'
  | 'message.bounced'
  | 'message.complained'
  | 'message.rejected'
  | 'domain.verified';

export interface Webhook {
  id: string;
  url: string;
  eventTypes: EventType[];
  inboxIds?: string[];
  secret: string;
  status: 'connected' | 'disconnected';
  consecutiveFailures: number;
  lastFailureAt?: number;
  clientId?: string;
  organizationId?: string;
  createdAt: number;
  updatedAt: number;
}

export interface CreateWebhookRequest {
  url: string;
  eventTypes: EventType[];
  inboxIds?: string[];
  clientId?: string;
}

export interface UpdateWebhookRequest {
  addInboxIds?: string[];
  removeInboxIds?: string[];
  eventTypes?: EventType[]; // Non-empty replaces entire list
}

// =============================================================================
// Webhook Event Payload
// =============================================================================

export interface WebhookPayload {
  type: 'event';
  eventType: EventType;
  eventId: string;
  message?: Message;
  send?: {
    inboxId: string;
    threadId: string;
    messageId: string;
    timestamp: string;
    recipients: string[];
  };
  delivery?: {
    inboxId: string;
    threadId: string;
    messageId: string;
    timestamp: string;
    recipients: string[];
  };
  bounce?: {
    inboxId: string;
    threadId: string;
    messageId: string;
    timestamp: string;
    type: string;
    subType: string;
    recipients: { address: string; status: string }[];
  };
  reject?: {
    inboxId: string;
    threadId: string;
    messageId: string;
    timestamp: string;
    reason: string;
  };
  domain?: {
    domain: string;
    domainId: string;
    status: string;
    verifiedAt: number;
    // How control over the domain was proven: the ownership TXT record, the
    // Cloudflare Email Routing MX, or an operator setting the status directly.
    method: 'txt' | 'mx' | 'manual';
  };
}

// =============================================================================
// Auth
// =============================================================================

export interface Identity {
  scopeType: 'organization' | 'pod' | 'inbox';
  scopeId: string;
  organizationId: string;
  apiKeyId?: string;
}

// =============================================================================
// API Responses
// =============================================================================

export interface ListResponse<T> {
  count: number;
  limit: number;
  nextPageToken?: string;
  data: T[];
}

export interface ErrorResponse {
  name: string;
  message: string;
}

export interface ValidationErrorResponse {
  name: 'ValidationError';
  errors: { field: string; message: string }[];
}

// =============================================================================
// Query Parameters
// =============================================================================

export interface PaginationParams {
  limit?: number;
  pageToken?: string;
  ascending?: boolean;
}

export interface MessageFilterParams extends PaginationParams {
  labels?: string[];
  before?: string;
  after?: string;
  from?: string[];
  to?: string[];
  subject?: string[];
  includeSpam?: boolean;
  includeBlocked?: boolean;
  includeUnauthenticated?: boolean;
  includeTrash?: boolean;
}

export interface ThreadFilterParams extends PaginationParams {
  labels?: string[];
  before?: string;
  after?: string;
  senders?: string[];
  recipients?: string[];
  subject?: string[];
  includeSpam?: boolean;
  includeBlocked?: boolean;
  includeUnauthenticated?: boolean;
  includeTrash?: boolean;
}

// =============================================================================
// System Labels
// =============================================================================

export const SystemLabels = {
  RECEIVED: 'received',
  SENT: 'sent',
  DRAFT: 'draft',
  SCHEDULED: 'scheduled',
  SPAM: 'spam',
  BLOCKED: 'blocked',
  UNAUTHENTICATED: 'unauthenticated',
  TRASH: 'trash',
  REPLIED: 'replied',
  UNREPLIED: 'unreplied',
} as const;

export type SystemLabel = typeof SystemLabels[keyof typeof SystemLabels];

-- MailGent Database Schema
-- Migration: 001_initial

-- =============================================================================
-- API Keys
-- =============================================================================

CREATE TABLE IF NOT EXISTS api_keys (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  key_hash TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL,
  last_used_at INTEGER
);

-- Index for key lookup during auth
CREATE INDEX IF NOT EXISTS idx_api_keys_hash ON api_keys(key_hash);

-- =============================================================================
-- Inboxes
-- =============================================================================

CREATE TABLE IF NOT EXISTS inboxes (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL,
  domain TEXT NOT NULL,
  display_name TEXT,
  status TEXT DEFAULT 'active' CHECK(status IN ('active', 'suspended')),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  
  -- Unique constraint on email address
  UNIQUE(domain, username)
);

-- Index for listing and lookups
CREATE INDEX IF NOT EXISTS idx_inboxes_domain ON inboxes(domain);
CREATE INDEX IF NOT EXISTS idx_inboxes_status ON inboxes(status);

-- =============================================================================
-- Threads
-- =============================================================================

CREATE TABLE IF NOT EXISTS threads (
  id TEXT PRIMARY KEY,
  inbox_id TEXT NOT NULL REFERENCES inboxes(id) ON DELETE CASCADE,
  subject TEXT NOT NULL,
  last_message_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_threads_inbox ON threads(inbox_id);
CREATE INDEX IF NOT EXISTS idx_threads_last_message ON threads(last_message_at DESC);

-- =============================================================================
-- Messages
-- =============================================================================

CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  inbox_id TEXT NOT NULL REFERENCES inboxes(id) ON DELETE CASCADE,
  
  -- RFC 5322 identifiers
  message_id TEXT NOT NULL UNIQUE,
  in_reply_to TEXT,
  
  -- Headers (stored as JSON arrays)
  from_ TEXT NOT NULL,
  to_ TEXT NOT NULL,
  cc TEXT,
  bcc TEXT,
  subject TEXT NOT NULL,
  
  -- R2 storage
  body_r2_key TEXT NOT NULL,
  attachments TEXT, -- JSON array of attachment metadata
  
  -- AI-friendly content
  extracted_text TEXT,
  extracted_html TEXT,
  
  -- Threading
  references TEXT, -- JSON array of Message-IDs
  
  -- Status
  labels TEXT NOT NULL DEFAULT '[]',
  direction TEXT NOT NULL CHECK(direction IN ('inbound', 'outbound')),
  
  -- Scheduling
  scheduled_for INTEGER,
  draft_id TEXT,
  
  -- Webhook tracking
  webhook_delivered INTEGER DEFAULT 0,
  
  -- Timestamps
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  
  -- Foreign key for reply threading
  FOREIGN KEY (in_reply_to) REFERENCES messages(message_id)
);

CREATE INDEX IF NOT EXISTS idx_messages_thread ON messages(thread_id);
CREATE INDEX IF NOT EXISTS idx_messages_inbox ON messages(inbox_id);
CREATE INDEX IF NOT EXISTS idx_messages_created ON messages(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_messages_labels ON messages(labels);
CREATE INDEX IF NOT EXISTS idx_messages_from ON messages(from_);
CREATE INDEX IF NOT EXISTS idx_messages_message_id ON messages(message_id);
CREATE INDEX IF NOT EXISTS idx_messages_scheduled ON messages(scheduled_for) WHERE scheduled_for IS NOT NULL;

-- =============================================================================
-- Drafts
-- =============================================================================

CREATE TABLE IF NOT EXISTS drafts (
  id TEXT PRIMARY KEY,
  inbox_id TEXT NOT NULL REFERENCES inboxes(id) ON DELETE CASCADE,
  to_ TEXT,
  cc TEXT,
  bcc TEXT,
  subject TEXT,
  text TEXT,
  html TEXT,
  attachments TEXT, -- JSON array
  headers TEXT, -- JSON object
  send_at INTEGER, -- Unix timestamp, NULL = send immediately
  labels TEXT DEFAULT '["draft"]',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_drafts_inbox ON drafts(inbox_id);
CREATE INDEX IF NOT EXISTS idx_drafts_send_at ON drafts(send_at) WHERE send_at IS NOT NULL;

-- =============================================================================
-- Webhooks
-- =============================================================================

CREATE TABLE IF NOT EXISTS webhooks (
  id TEXT PRIMARY KEY,
  url TEXT NOT NULL UNIQUE,
  event_types TEXT NOT NULL, -- JSON array of EventType
  inbox_ids TEXT, -- JSON array, NULL = all inboxes
  secret TEXT NOT NULL, -- For signature verification
  status TEXT DEFAULT 'connected' CHECK(status IN ('connected', 'disconnected')),
  consecutive_failures INTEGER DEFAULT 0,
  last_failure_at INTEGER,
  client_id TEXT, -- Idempotency key
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_webhooks_status ON webhooks(status);
CREATE INDEX IF NOT EXISTS idx_webhooks_url ON webhooks(url);
CREATE INDEX IF NOT EXISTS idx_webhooks_client_id ON webhooks(client_id) WHERE client_id IS NOT NULL;

-- =============================================================================
-- Webhook Events (for idempotency and audit)
// =============================================================================

CREATE TABLE IF NOT EXISTS webhook_events (
  id TEXT PRIMARY KEY,
  webhook_id TEXT NOT NULL REFERENCES webhooks(id) ON DELETE CASCADE,
  event_type TEXT NOT NULL,
  message_id TEXT,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_webhook_events_webhook ON webhook_events(webhook_id);
CREATE INDEX IF NOT EXISTS idx_webhook_events_message ON webhook_events(message_id);

-- =============================================================================
-- Full-text search support (using SQLite FTS5)
// =============================================================================

CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
  subject,
  from_,
  to_,
  text,
  extracted_text,
  content='messages',
  content_rowid='rowid'
);

-- Triggers to keep FTS in sync
CREATE TRIGGER IF NOT EXISTS messages_ai AFTER INSERT ON messages BEGIN
  INSERT INTO messages_fts(rowid, subject, from_, to_, text, extracted_text)
  VALUES (NEW.rowid, NEW.subject, NEW.from_, NEW.to_, NEW.text, NEW.extracted_text);
END;

CREATE TRIGGER IF NOT EXISTS messages_ad AFTER DELETE ON messages BEGIN
  INSERT INTO messages_fts(messages_fts, rowid, subject, from_, to_, text, extracted_text)
  VALUES ('delete', OLD.rowid, OLD.subject, OLD.from_, OLD.to_, OLD.text, OLD.extracted_text);
END;

CREATE TRIGGER IF NOT EXISTS messages_au AFTER UPDATE ON messages BEGIN
  INSERT INTO messages_fts(messages_fts, rowid, subject, from_, to_, text, extracted_text)
  VALUES ('delete', OLD.rowid, OLD.subject, OLD.from_, OLD.to_, OLD.text, OLD.extracted_text);
  INSERT INTO messages_fts(rowid, subject, from_, to_, text, extracted_text)
  VALUES (NEW.rowid, NEW.subject, NEW.from_, NEW.to_, NEW.text, NEW.extracted_text);
END;

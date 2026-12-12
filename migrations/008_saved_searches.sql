-- Saved searches: named sets of message filters per inbox.

CREATE TABLE IF NOT EXISTS saved_searches (
  id TEXT PRIMARY KEY,
  inbox_id TEXT NOT NULL REFERENCES inboxes(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  -- JSON object: query, labels, from, to, subject, before, after, threadId
  params TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_saved_searches_inbox ON saved_searches(inbox_id, created_at DESC);

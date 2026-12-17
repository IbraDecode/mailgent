-- Failed delivery attempts for scheduled messages and drafts.
-- A row is kept when the cron run could not send a scheduled item, so the
-- failure is visible instead of only being logged; it is removed once the
-- item is delivered.

CREATE TABLE IF NOT EXISTS scheduled_failures (
  -- The message or draft that failed
  item_id TEXT PRIMARY KEY,
  item_type TEXT NOT NULL CHECK(item_type IN ('message', 'draft')),
  attempts INTEGER NOT NULL DEFAULT 1,
  error TEXT,
  -- When the cron should try again (NULL = no retry)
  next_attempt_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_scheduled_failures_retry ON scheduled_failures(next_attempt_at);

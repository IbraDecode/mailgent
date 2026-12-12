-- Organizations: tenant boundary for API keys and resources.

CREATE TABLE IF NOT EXISTS organizations (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

INSERT INTO organizations (id, name, created_at)
SELECT 'default', 'Default', CAST(strftime('%s', 'now') AS INTEGER) * 1000
WHERE NOT EXISTS (SELECT 1 FROM organizations WHERE id = 'default');

-- Keys belong to an organization; resources are scoped by it.
ALTER TABLE api_keys ADD COLUMN organization_id TEXT NOT NULL DEFAULT 'default';
ALTER TABLE domains ADD COLUMN organization_id TEXT NOT NULL DEFAULT 'default';

CREATE INDEX IF NOT EXISTS idx_domains_org ON domains(organization_id);
CREATE INDEX IF NOT EXISTS idx_api_keys_org ON api_keys(organization_id);

-- Tenant isolation: the roadmap promises domains AND inboxes are isolated per
-- organization, but only domains ever carried organization_id. Without it any
-- API key could list and read every tenant's inbox, and a connected webhook
-- heard every tenant's mail.

ALTER TABLE inboxes ADD COLUMN organization_id TEXT NOT NULL DEFAULT 'default';
ALTER TABLE webhooks ADD COLUMN organization_id TEXT NOT NULL DEFAULT 'default';

CREATE INDEX IF NOT EXISTS idx_inboxes_org ON inboxes(organization_id);
CREATE INDEX IF NOT EXISTS idx_webhooks_org ON webhooks(organization_id);

-- Existing inboxes belong to the organization that owns their domain; inboxes
-- on unregistered domains (mailgent.local) stay with the default organization.
-- Webhooks created before this migration have no owner to inherit and keep the
-- default organization, which is also where their events keep flowing.
UPDATE inboxes
SET organization_id = COALESCE(
  (SELECT d.organization_id FROM domains d WHERE d.name = inboxes.domain),
  'default'
);

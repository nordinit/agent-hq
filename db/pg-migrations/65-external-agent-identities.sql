ALTER TABLE agents.agents
  ADD COLUMN agent_kind text NOT NULL DEFAULT 'managed' CHECK (agent_kind IN ('managed', 'external')),
  ADD COLUMN oauth_selectable boolean NOT NULL DEFAULT false,
  ALTER COLUMN runtime_type DROP NOT NULL,
  ALTER COLUMN preferred_provider DROP NOT NULL;

-- Preserve the existing consent list and IDs, including disabled identities.
UPDATE agents.agents SET agent_kind = 'external', oauth_selectable = true
WHERE role = 'Remote MCP client';

-- The legacy service login is an integration with an empty workspace.
UPDATE agents.agents SET agent_kind = 'external'
WHERE role = 'Service login' AND workspace_path = '' AND openclaw_agent_id IS NULL;

UPDATE agents.agents SET runtime_type = NULL, preferred_provider = NULL, model = NULL
WHERE agent_kind = 'external' AND runtime_type = 'openclaw' AND workspace_path = ''
  AND preferred_provider = 'anthropic' AND (model IS NULL OR model = 'anthropic/claude-sonnet-4-6')
  AND openclaw_agent_id IS NULL AND runtime_config IS NULL AND provider_connection_id IS NULL;

ALTER TABLE agents.agents ADD CONSTRAINT external_oauth_identity
  CHECK (NOT oauth_selectable OR agent_kind = 'external');

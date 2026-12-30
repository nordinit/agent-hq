-- One identity per client. Existing OAuth grants, MCP keys and audit IDs stay intact.
ALTER TABLE agents.agents DROP CONSTRAINT agents_agent_kind_check,
 DROP CONSTRAINT external_oauth_identity,
 ADD CONSTRAINT agents_agent_kind_check CHECK (agent_kind IN ('managed','external','integration')),
 ADD CONSTRAINT external_oauth_identity CHECK (NOT oauth_selectable OR agent_kind IN ('external','integration')),
 ADD COLUMN event_settings jsonb NOT NULL DEFAULT '{}',
 ADD COLUMN event_revision integer NOT NULL DEFAULT 1;
CREATE UNIQUE INDEX integration_slug ON agents.agents(tenant_id,slug)
 WHERE agent_kind='integration' AND deleted_at IS NULL;
CREATE VIEW core.integrations AS SELECT id,tenant_id,name,slug,enabled=1 AS enabled,
 project_id,oauth_selectable,role,event_settings AS settings,event_revision AS revision
 FROM agents.agents WHERE agent_kind='integration' AND deleted_at IS NULL;
CREATE TABLE core.integration_deliveries (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
 tenant_id bigint NOT NULL, integration_id bigint NOT NULL, revision integer NOT NULL,
 task_id bigint NOT NULL, event_name text NOT NULL, payload jsonb NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(), due_at timestamptz NOT NULL DEFAULT now(),
 state text NOT NULL DEFAULT 'queued', attempts integer NOT NULL DEFAULT 0, last_error text,
 delivered_at timestamptz,
 FOREIGN KEY(tenant_id,integration_id) REFERENCES agents.agents(tenant_id,id)
);
CREATE INDEX integration_due ON core.integration_deliveries(due_at,id) WHERE state IN ('queued','sending');
CREATE INDEX integration_sequence ON core.integration_deliveries(integration_id,task_id,id);

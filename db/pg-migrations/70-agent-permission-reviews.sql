CREATE TABLE access.permission_review_items (
  agent_id bigint NOT NULL REFERENCES agents.agents(id) ON DELETE CASCADE,
  tenant_id bigint NOT NULL REFERENCES core.tenants(id) ON DELETE CASCADE,
  item_key text NOT NULL,
  occurrences bigint NOT NULL DEFAULT 0,
  last_seen timestamptz NOT NULL DEFAULT now(),
  server_ids bigint[] NOT NULL DEFAULT '{}',
  instance_id bigint,
  task_id bigint,
  requested boolean NOT NULL DEFAULT false,
  dismissed_revision text,
  resolved boolean NOT NULL DEFAULT false,
  PRIMARY KEY (agent_id, item_key)
);
CREATE INDEX permission_review_by_tenant ON access.permission_review_items(tenant_id,agent_id);
-- Older audit events have no reliable run or server attribution.
INSERT INTO access.permission_review_items(tenant_id,agent_id,item_key,occurrences,last_seen)
SELECT e.tenant_id,e.agent_id,k.key,count(*),max(e.created_at)
FROM access.execution_audit e
JOIN agents.agents a ON a.id=e.agent_id AND a.tenant_id=e.tenant_id
CROSS JOIN LATERAL jsonb_array_elements_text(
  CASE WHEN jsonb_typeof(e.details->'missing_capabilities')='array'
       THEN e.details->'missing_capabilities' ELSE '[]'::jsonb END) k(key)
WHERE e.action='authorization' AND e.decision='denied' AND e.created_at >= now()-interval '7 days'
GROUP BY e.tenant_id,e.agent_id,k.key;

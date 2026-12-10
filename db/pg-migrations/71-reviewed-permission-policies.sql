-- Store both credential profiles. A scoped key and an admin key can have different defaults.
CREATE TABLE access.agent_permission_baselines (
  agent_id bigint PRIMARY KEY REFERENCES agents.agents(id) ON DELETE CASCADE,
  policy jsonb NOT NULL,
  source text NOT NULL,
  reviewer text,
  reviewed_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE access.permission_default_overrides (
  agent_id bigint NOT NULL REFERENCES agents.agents(id) ON DELETE CASCADE,
  capability_key text NOT NULL,
  enabled bigint NOT NULL CHECK(enabled IN (0,1)),
  PRIMARY KEY(agent_id,capability_key)
);
-- Explicit grants used by host and tool checks include individually approved default-policy exceptions.
CREATE VIEW access.execution_capability_grants AS
SELECT p.agent_id,p.capability_key,
  CASE WHEN jsonb_exists(b.policy->'scoped_runtime',p.capability_key) AND jsonb_exists(b.policy->'trusted_admin',p.capability_key) THEN p.enabled ELSE 0 END AS enabled
FROM agents.agent_mcp_capability_policies p JOIN access.agent_permission_baselines b ON b.agent_id=p.agent_id
UNION ALL
SELECT o.agent_id,o.capability_key,
  CASE WHEN jsonb_exists(b.policy->'scoped_runtime',o.capability_key) AND jsonb_exists(b.policy->'trusted_admin',o.capability_key) THEN o.enabled ELSE 0 END
FROM access.permission_default_overrides o JOIN access.agent_permission_baselines b ON b.agent_id=o.agent_id
WHERE NOT EXISTS(SELECT 1 FROM agents.agent_mcp_capability_policies p WHERE p.agent_id=o.agent_id);
CREATE FUNCTION access.initial_permission_review() RETURNS jsonb LANGUAGE sql IMMUTABLE AS
  $$ SELECT '{"mode":"default","scoped_runtime":["discovery.read_catalog","external.write_task_events","projects.manage_active_files","projects.read_active_project","recurring_task_series.read_project_scope","tasks.read_active_context","tasks.write_active_custom_fields","tasks.write_active_lifecycle","workflow.read_active_configuration","workflows.read_active_workflow"],"trusted_admin":["admin.full_access","agents.manage_project_agents","discovery.read_catalog","external.manage_project_task_events","external.write_task_events","mcp_capability_policies.read","mcp_capability_policies.write","projects.manage_active_files","projects.read_active_project","projects.read_project_board","recurring_task_series.manage_project_scope","recurring_task_series.read_project_scope","routing_rules.manage_project_scope","routing_rules.read_project_scope","routing_transitions.manage_project_scope","tasks.create","tasks.manage_project_tasks","tasks.read_active_context","tasks.read_project_context","tasks.search_project_tasks","tasks.write_active_custom_fields","tasks.write_active_lifecycle","tasks.write_project_lifecycle","tasks.write_project_notes","telemetry.export","telemetry.manage_metrics","telemetry.manage_reports","telemetry.query","telemetry.read","transition_requirements.manage_project_scope","workflow.analyze_routing_graph","workflow.edit_routing_config","workflow.read_active_configuration","workflow_definitions.manage_project_scope","workflow_definitions.read_project_scope","workflows.complete_active_workflow","workflows.pause_active_workflow","workflows.read_active_workflow"]}'::jsonb $$;
INSERT INTO access.agent_permission_baselines(agent_id,policy,source)
SELECT a.id, CASE WHEN count(p.id)=0 THEN access.initial_permission_review() ELSE jsonb_build_object(
  'mode','explicit','scoped_runtime',coalesce(jsonb_agg(p.capability_key ORDER BY p.capability_key) FILTER(WHERE p.enabled=1),'[]'),
  'trusted_admin',coalesce(jsonb_agg(p.capability_key ORDER BY p.capability_key) FILTER(WHERE p.enabled=1),'[]')) END,'imported'
FROM agents.agents a LEFT JOIN agents.agent_mcp_capability_policies p ON p.agent_id=a.id GROUP BY a.id;
CREATE FUNCTION access.initialize_agent_permission_review() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO access.agent_permission_baselines(agent_id,policy,source) VALUES(NEW.id,access.initial_permission_review(),'initial');
  RETURN NEW;
END $$;
CREATE TRIGGER initialize_agent_permission_review AFTER INSERT ON agents.agents FOR EACH ROW EXECUTE FUNCTION access.initialize_agent_permission_review();

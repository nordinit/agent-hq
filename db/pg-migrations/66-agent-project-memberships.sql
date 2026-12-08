-- Keep the original primary assignment for older clients and taskless jobs.
-- Additional assignments carry no independent identities or credentials.
ALTER TABLE agents.agents ADD UNIQUE (tenant_id, id);
CREATE TABLE agents.agent_additional_projects (
  tenant_id bigint NOT NULL,
  agent_id bigint NOT NULL,
  project_id bigint NOT NULL,
  PRIMARY KEY (agent_id, project_id),
  FOREIGN KEY (tenant_id, agent_id) REFERENCES agents.agents (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, project_id) REFERENCES core.projects (tenant_id, id) ON DELETE CASCADE
);
CREATE INDEX agent_additional_projects_roster ON agents.agent_additional_projects (tenant_id, project_id);

CREATE VIEW agents.agent_project_memberships AS
SELECT a.tenant_id, a.id AS agent_id, a.project_id
FROM agents.agents a JOIN core.projects p ON p.id = a.project_id AND p.tenant_id = a.tenant_id
UNION
SELECT tenant_id, agent_id, project_id FROM agents.agent_additional_projects;

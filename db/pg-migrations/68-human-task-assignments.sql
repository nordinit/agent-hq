ALTER TABLE tasks.tasks ADD COLUMN assigned_person_id bigint,
  ADD FOREIGN KEY (tenant_id,assigned_person_id) REFERENCES access.people(tenant_id,id) ON DELETE SET NULL (assigned_person_id),
  ADD CHECK (assigned_person_id IS NULL OR (assigned_agent_id IS NULL AND active_instance_id IS NULL));
CREATE INDEX tasks_person_queue ON tasks.tasks(tenant_id,assigned_person_id,workflow_id) WHERE assigned_person_id IS NOT NULL;

-- A human handoff owns one workflow stage. All writers, including outcome callbacks, release it on exit.
CREATE FUNCTION tasks.release_human_handoff() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.assigned_person_id IS NOT NULL AND NEW.assigned_person_id = OLD.assigned_person_id
     AND (NEW.status IS DISTINCT FROM OLD.status OR NEW.workflow_id IS DISTINCT FROM OLD.workflow_id
          OR NEW.project_id IS DISTINCT FROM OLD.project_id OR NEW.assigned_agent_id IS NOT NULL) THEN
    NEW.assigned_person_id := NULL;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER release_human_handoff BEFORE UPDATE ON tasks.tasks
  FOR EACH ROW WHEN (OLD.assigned_person_id IS NOT NULL) EXECUTE FUNCTION tasks.release_human_handoff();

ALTER TABLE workflow.workflow_task_routing_rules ADD COLUMN person_id bigint,
  ADD FOREIGN KEY (tenant_id,person_id) REFERENCES access.people(tenant_id,id) ON DELETE CASCADE,
  ADD CHECK (person_id IS NULL OR agent_id IS NULL);
DROP INDEX workflow.idx_workflow_task_routing_rules_candidate_unique;
CREATE UNIQUE INDEX idx_workflow_task_routing_rules_candidate_unique ON workflow.workflow_task_routing_rules
 (project_id,workflow_type,COALESCE(workflow_id,-1),COALESCE(task_type,''),status,COALESCE(agent_id,-1),COALESCE(person_id,-1),priority)
 WHERE project_id IS NOT NULL AND workflow_type IS NOT NULL;

CREATE FUNCTION access.person_can_work_task(person_key bigint, tenant_key bigint, project_key bigint, workflow_key bigint)
RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT EXISTS (SELECT 1 FROM access.people p WHERE p.id=person_key AND p.tenant_id=tenant_key AND p.password_hash IS NOT NULL AND NOT p.disabled AND (p.owner OR EXISTS (
      SELECT 1 FROM access.person_role_assignments g JOIN access.person_roles r ON r.id=g.role_id AND r.tenant_id=g.tenant_id
      WHERE g.person_id=p.id AND 'tasks.edit'=ANY(r.permissions)
      AND (g.project_id IS NULL OR g.project_id=project_key) AND (g.workflow_id IS NULL OR g.workflow_id=workflow_key))));
$$;

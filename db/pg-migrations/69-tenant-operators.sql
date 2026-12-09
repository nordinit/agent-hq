ALTER TABLE access.people ADD COLUMN tenant_operator boolean NOT NULL DEFAULT false;

CREATE OR REPLACE FUNCTION access.person_can_work_task(person_key bigint, tenant_key bigint, project_key bigint, workflow_key bigint)
RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT EXISTS (SELECT 1 FROM access.people p WHERE p.id=person_key AND p.tenant_id=tenant_key AND p.password_hash IS NOT NULL AND NOT p.disabled AND (p.owner OR p.tenant_operator OR EXISTS (
      SELECT 1 FROM access.person_role_assignments g JOIN access.person_roles r ON r.id=g.role_id AND r.tenant_id=g.tenant_id
      WHERE g.person_id=p.id AND 'tasks.edit'=ANY(r.permissions)
      AND (g.project_id IS NULL OR g.project_id=project_key) AND (g.workflow_id IS NULL OR g.workflow_id=workflow_key))));
$$;

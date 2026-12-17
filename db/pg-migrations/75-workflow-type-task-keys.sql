-- One rule per definition. The existing unique index remains instance-scoped.
-- Never choose between different rules or silently merge conflicting tasks.
LOCK TABLE workflow.workflow_types, workflow.workflows, workflow.workflow_type_task_types,
  workflow.task_field_schemas, tasks.recurring_task_series IN SHARE MODE;
LOCK TABLE tasks.tasks IN SHARE ROW EXCLUSIVE MODE;
LOCK TABLE workflow.task_uniqueness_rules IN ACCESS EXCLUSIVE MODE;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM workflow.task_uniqueness_rules
      GROUP BY tenant_id, workflow_type, task_type
      HAVING count(DISTINCT (key_fields,check_fields)) > 1) THEN
    RAISE EXCEPTION 'Conflicting task uniqueness rules. Reconcile rules for each workflow type before upgrading.';
  END IF;
END $$;

ALTER TABLE workflow.task_uniqueness_rules RENAME TO task_type_uniqueness_rules;
DELETE FROM workflow.task_type_uniqueness_rules r USING workflow.task_type_uniqueness_rules other
  WHERE (r.tenant_id,r.workflow_type,r.task_type)=(other.tenant_id,other.workflow_type,other.task_type)
    AND r.workflow_id > other.workflow_id;
ALTER TABLE workflow.task_type_uniqueness_rules
  DROP COLUMN workflow_id, DROP COLUMN project_id,
  ADD PRIMARY KEY (tenant_id,workflow_type,task_type),
  ADD FOREIGN KEY (tenant_id,workflow_type) REFERENCES workflow.workflow_types(tenant_id,key);

-- Resolve the rule for each workflow at read time, including future workflows.
-- Existing task writers, the reuse lookup and recurring guards use this view.
CREATE VIEW workflow.task_uniqueness_rules AS
SELECT w.id AS workflow_id, r.task_type, r.tenant_id, w.project_id, r.workflow_type, r.key_fields, r.check_fields
FROM workflow.task_type_uniqueness_rules r
JOIN workflow.workflows w ON w.tenant_id=r.tenant_id AND w.workflow_type=r.workflow_type;

CREATE OR REPLACE FUNCTION workflow.check_task_key_fields() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  rule workflow.task_type_uniqueness_rules%ROWTYPE;
  spec jsonb;
  field jsonb;
BEGIN
  FOR rule IN SELECT * FROM workflow.task_type_uniqueness_rules r
    WHERE (r.tenant_id, r.workflow_type) IN
      ((OLD.tenant_id, OLD.workflow_type_key), (NEW.tenant_id, NEW.workflow_type_key))
  LOOP
    IF NOT EXISTS (SELECT 1 FROM workflow.workflow_type_task_types t
      WHERE (t.tenant_id,t.workflow_type_key,t.task_type)=(rule.tenant_id,rule.workflow_type,rule.task_type)) THEN
      RAISE EXCEPTION 'Disable task uniqueness for workflow type % before removing task type %', rule.workflow_type, rule.task_type USING ERRCODE = 'AU002';
    END IF;
    FOR spec IN SELECT value FROM jsonb_array_elements(rule.key_fields || rule.check_fields) LOOP
      SELECT f INTO field FROM workflow.task_field_schemas s,
        LATERAL jsonb_array_elements(s.schema_json::jsonb->'fields') f
        WHERE s.tenant_id=rule.tenant_id AND s.workflow_type_key=rule.workflow_type
          AND (s.task_type=rule.task_type OR s.task_type IS NULL) AND f->>'key'=spec->>'key'
        ORDER BY s.task_type NULLS LAST, s.updated_at DESC, s.id DESC LIMIT 1;
      IF field IS NULL OR coalesce(field->>'type','text') <> spec->>'type'
        OR (field->'options') IS DISTINCT FROM (spec->'options')
        OR (field->'minimum') IS DISTINCT FROM (spec->'minimum')
        OR coalesce((field->>'integer')::boolean,false) <> coalesce((spec->>'integer')::boolean,false) THEN
        RAISE EXCEPTION 'Disable task uniqueness for workflow type % before changing field %', rule.workflow_type, spec->>'key' USING ERRCODE = 'AU002';
      END IF;
    END LOOP;
  END LOOP;
  RETURN NULL;
END $$;

CREATE OR REPLACE FUNCTION workflow.check_task_key_scope() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (OLD.tenant_id,OLD.project_id,OLD.workflow_type) IS DISTINCT FROM
     (NEW.tenant_id,NEW.project_id,NEW.workflow_type)
     AND EXISTS (SELECT 1 FROM workflow.task_type_uniqueness_rules r
       WHERE (r.tenant_id,r.workflow_type) IN ((OLD.tenant_id,OLD.workflow_type),(NEW.tenant_id,NEW.workflow_type))
       AND (EXISTS (SELECT 1 FROM tasks.tasks t WHERE t.workflow_id=OLD.id AND t.task_type=r.task_type)
         OR EXISTS (SELECT 1 FROM tasks.recurring_task_series s
           WHERE s.workflow_id=OLD.id AND s.task_type=r.task_type AND s.enabled=1))) THEN
    RAISE EXCEPTION 'Move affected tasks and schedules or disable uniqueness before changing workflow scope' USING ERRCODE = 'AU002';
  END IF;
  RETURN NEW;
END $$;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM tasks.recurring_task_series s
    JOIN workflow.task_uniqueness_rules r USING(workflow_id,task_type) WHERE s.enabled=1) THEN
    RAISE EXCEPTION 'An enabled recurring series would inherit a task key. Resolve it before upgrading.';
  END IF;
END $$;

-- The existing BEFORE trigger derives keys. A missing or duplicate key rolls
-- back this whole migration. Already protected tasks require no update.
UPDATE tasks.tasks t SET task_key=NULL
FROM workflow.task_uniqueness_rules r
WHERE r.workflow_id=t.workflow_id AND r.task_type=t.task_type AND t.task_key IS NULL;

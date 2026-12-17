-- Opt-in identity per workflow instance. No application-specific field names.
CREATE TABLE workflow.task_uniqueness_rules (
  workflow_id bigint NOT NULL REFERENCES workflow.workflows(id) ON DELETE CASCADE,
  task_type text NOT NULL,
  tenant_id bigint NOT NULL,
  project_id bigint NOT NULL,
  workflow_type text NOT NULL,
  key_fields jsonb NOT NULL CHECK (jsonb_array_length(key_fields) > 0),
  check_fields jsonb NOT NULL,
  PRIMARY KEY (workflow_id, task_type)
);

ALTER TABLE tasks.tasks ADD COLUMN task_key jsonb;
CREATE UNIQUE INDEX uq_tasks_configured_key ON tasks.tasks
  (tenant_id, project_id, workflow_id, task_type, task_key)
  WHERE task_key IS NOT NULL;

-- A SQL NULL marks invalid input in both preview and writes. JSON arrays
-- preserve component boundaries, case, leading zeroes and scalar types.
CREATE FUNCTION tasks.identity_parts(specs jsonb, raw_fields text)
RETURNS jsonb LANGUAGE plpgsql IMMUTABLE STRICT AS $$
DECLARE
  fields jsonb;
  spec jsonb;
  v jsonb;
  parts jsonb := '[]';
BEGIN
  BEGIN
    fields := raw_fields::jsonb;
  EXCEPTION WHEN invalid_text_representation OR numeric_value_out_of_range OR untranslatable_character THEN
    RETURN NULL;
  END;
  FOR spec IN SELECT value FROM jsonb_array_elements(specs) LOOP
    v := fields -> (spec->>'key');
    IF v IS NULL OR v = 'null'::jsonb THEN RETURN NULL; END IF;
    CASE spec->>'type'
      WHEN 'text', 'select' THEN
        IF jsonb_typeof(v) <> 'string' OR (v #>> '{}') ~ '^[[:space:]]*$' THEN RETURN NULL; END IF;
        IF spec->>'type' = 'select' AND NOT (spec->'options' @> jsonb_build_array(v)) THEN RETURN NULL; END IF;
      WHEN 'number' THEN
        IF jsonb_typeof(v) <> 'number' THEN RETURN NULL; END IF;
        IF ((spec->>'integer')::boolean AND trunc(v::numeric) <> v::numeric)
           OR v::numeric < (spec->>'minimum')::numeric THEN RETURN NULL; END IF;
      WHEN 'checkbox' THEN
        IF jsonb_typeof(v) <> 'boolean' THEN RETURN NULL; END IF;
      ELSE RETURN NULL;
    END CASE;
    parts := parts || jsonb_build_array(jsonb_build_array(spec->>'key', v));
  END LOOP;
  IF pg_column_size(parts) > 1536 THEN RETURN NULL; END IF;
  RETURN parts;
END $$;

CREATE FUNCTION tasks.derive_task_key() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  rule workflow.task_uniqueness_rules%ROWTYPE;
  checks jsonb;
BEGIN
  SELECT * INTO rule FROM workflow.task_uniqueness_rules
    WHERE workflow_id = NEW.workflow_id AND task_type = NEW.task_type;
  IF NOT FOUND THEN
    NEW.task_key := NULL;
    RETURN NEW;
  END IF;
  IF NEW.tenant_id IS DISTINCT FROM rule.tenant_id OR NEW.project_id IS DISTINCT FROM rule.project_id THEN
    RAISE EXCEPTION 'Invalid task uniqueness scope' USING ERRCODE = 'AU001';
  END IF;
  NEW.task_key := tasks.identity_parts(rule.key_fields, NEW.custom_fields_json);
  checks := tasks.identity_parts(rule.check_fields, NEW.custom_fields_json);
  IF NEW.task_key IS NULL OR checks IS NULL THEN
    RAISE EXCEPTION 'Task identity fields are missing, invalid or too large' USING ERRCODE = 'AU001';
  END IF;
  IF TG_OP = 'UPDATE' AND OLD.workflow_id = NEW.workflow_id AND OLD.task_type = NEW.task_type
     AND OLD.task_key IS NOT NULL AND
       (OLD.task_key <> NEW.task_key OR checks IS DISTINCT FROM tasks.identity_parts(rule.check_fields, OLD.custom_fields_json)) THEN
    RAISE EXCEPTION 'Task identity fields cannot change while the rule is enabled' USING ERRCODE = 'AU002';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER derive_task_key BEFORE INSERT OR UPDATE OF
  tenant_id, project_id, workflow_id, task_type, custom_fields_json, task_key
  ON tasks.tasks FOR EACH ROW EXECUTE FUNCTION tasks.derive_task_key();

-- Task type lists are replaced by delete/insert in one transaction. Validate
-- their final state and resolve type-specific overrides before defaults.
CREATE FUNCTION workflow.check_task_key_fields() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  rule workflow.task_uniqueness_rules%ROWTYPE;
  spec jsonb;
  field jsonb;
BEGIN
  FOR rule IN SELECT * FROM workflow.task_uniqueness_rules r
    WHERE (r.tenant_id, r.workflow_type) IN
      ((OLD.tenant_id, OLD.workflow_type_key), (NEW.tenant_id, NEW.workflow_type_key))
  LOOP
    IF NOT EXISTS (SELECT 1 FROM workflow.workflow_type_task_types t
      WHERE (t.tenant_id,t.workflow_type_key,t.task_type)=(rule.tenant_id,rule.workflow_type,rule.task_type)) THEN
      RAISE EXCEPTION 'Disable task uniqueness for workflow % before removing task type %', rule.workflow_id, rule.task_type USING ERRCODE = 'AU002';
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
        RAISE EXCEPTION 'Disable task uniqueness for workflow % before changing field %', rule.workflow_id, spec->>'key' USING ERRCODE = 'AU002';
      END IF;
    END LOOP;
  END LOOP;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER guard_task_key_fields AFTER INSERT OR UPDATE OR DELETE
  ON workflow.task_field_schemas DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION workflow.check_task_key_fields();
CREATE CONSTRAINT TRIGGER guard_task_key_types AFTER UPDATE OR DELETE
  ON workflow.workflow_type_task_types DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION workflow.check_task_key_fields();

CREATE FUNCTION workflow.check_task_key_scope() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM workflow.task_uniqueness_rules r WHERE r.workflow_id=NEW.id
    AND (r.tenant_id,r.project_id,r.workflow_type) IS DISTINCT FROM (NEW.tenant_id,NEW.project_id,NEW.workflow_type)) THEN
    RAISE EXCEPTION 'Disable task uniqueness before changing workflow scope' USING ERRCODE = 'AU002';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER guard_task_key_scope BEFORE UPDATE OF workflow_type, project_id, tenant_id
  ON workflow.workflows FOR EACH ROW EXECUTE FUNCTION workflow.check_task_key_scope();

-- Templates have no per-occurrence custom field values. Keep those task
-- types separate until the scheduler can supply a fresh identity.
CREATE FUNCTION tasks.check_series_key() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.enabled=1 AND EXISTS (SELECT 1 FROM workflow.task_uniqueness_rules
      WHERE workflow_id=NEW.workflow_id AND task_type=NEW.task_type) THEN
    RAISE EXCEPTION 'Recurring series cannot supply unique task fields. Choose another task type.' USING ERRCODE = 'AU002';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER guard_series_key BEFORE INSERT OR UPDATE OF enabled, workflow_id, task_type
  ON tasks.recurring_task_series FOR EACH ROW EXECUTE FUNCTION tasks.check_series_key();

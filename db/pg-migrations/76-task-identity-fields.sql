-- A SQL NULL marks invalid input in both preview and writes. JSON arrays
-- preserve component boundaries, case, leading zeroes and scalar types.
CREATE FUNCTION tasks.identity_values(specs jsonb, raw_fields text)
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
      WHEN 'text', 'textarea', 'url', 'select' THEN
        IF jsonb_typeof(v) <> 'string' OR (v #>> '{}') ~ '^[[:space:]]*$' THEN RETURN NULL; END IF;
        IF spec->>'type' = 'select' AND NOT (spec->'options' @> jsonb_build_array(v)) THEN RETURN NULL; END IF;
      WHEN 'number' THEN
        IF jsonb_typeof(v) <> 'number' THEN RETURN NULL; END IF;
        IF ((spec->>'integer')::boolean AND trunc(v::numeric) <> v::numeric)
           OR v::numeric < (spec->>'minimum')::numeric THEN RETURN NULL; END IF;
        -- Equal numbers must also serialize identically for large keys.
        v := to_jsonb(trim_scale(v::numeric));
      WHEN 'checkbox' THEN
        IF jsonb_typeof(v) <> 'boolean' THEN RETURN NULL; END IF;
      ELSE RETURN NULL;
    END CASE;
    parts := parts || jsonb_build_array(jsonb_build_array(spec->>'key', v));
  END LOOP;
  RETURN parts;
END $$;

-- Keep existing array keys intact. Use a JSON string for larger keys so the
-- bounded index entry cannot equal an inline array. Reuse and edits compare
-- the complete values even when the index uses a digest.
CREATE OR REPLACE FUNCTION tasks.identity_parts(specs jsonb, raw_fields text)
RETURNS jsonb LANGUAGE plpgsql IMMUTABLE STRICT AS $$
DECLARE
  parts jsonb := tasks.identity_values(specs, raw_fields);
BEGIN
  IF pg_column_size(parts) > 1536 THEN
    RETURN to_jsonb(encode(sha256(convert_to(parts::text, 'UTF8')), 'hex'));
  END IF;
  RETURN parts;
END $$;

CREATE OR REPLACE FUNCTION tasks.derive_task_key() RETURNS trigger LANGUAGE plpgsql AS $$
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
  checks := tasks.identity_values(rule.check_fields, NEW.custom_fields_json);
  IF NEW.task_key IS NULL OR checks IS NULL THEN
    RAISE EXCEPTION 'Task identity fields are missing or invalid' USING ERRCODE = 'AU001';
  END IF;
  IF TG_OP = 'UPDATE' AND OLD.workflow_id = NEW.workflow_id AND OLD.task_type = NEW.task_type
     AND OLD.task_key IS NOT NULL AND
       (OLD.task_key <> NEW.task_key
        OR (jsonb_typeof(NEW.task_key) = 'string' AND
            tasks.identity_values(rule.key_fields, OLD.custom_fields_json) IS DISTINCT FROM
            tasks.identity_values(rule.key_fields, NEW.custom_fields_json))
        OR checks IS DISTINCT FROM tasks.identity_values(rule.check_fields, OLD.custom_fields_json)) THEN
    RAISE EXCEPTION 'Task identity fields cannot change while the rule is enabled' USING ERRCODE = 'AU002';
  END IF;
  RETURN NEW;
END $$;

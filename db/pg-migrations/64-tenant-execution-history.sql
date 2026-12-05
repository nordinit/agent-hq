-- A security event records the tenant ID at the time of the action. Its lifetime
-- can exceed the workspace's. Keep the append-only trigger on the event itself.
ALTER TABLE access.execution_audit DROP CONSTRAINT execution_audit_tenant_id_fkey;
CREATE INDEX execution_audit_tenant_id_idx ON access.execution_audit (tenant_id);

CREATE FUNCTION access.require_audit_tenant() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM id FROM core.tenants WHERE id = NEW.tenant_id FOR KEY SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Execution audit requires a live tenant' USING ERRCODE = '23503';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER execution_audit_live_tenant BEFORE INSERT ON access.execution_audit
  FOR EACH ROW EXECUTE FUNCTION access.require_audit_tenant();

-- Prevent an explicit ID import from inheriting a retired tenant's audit trail.
CREATE FUNCTION core.guard_audited_tenant_id() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.id = OLD.id THEN RETURN NEW; END IF;
  IF EXISTS (SELECT 1 FROM access.execution_audit WHERE tenant_id = NEW.id) THEN
    RAISE EXCEPTION 'Tenant ID already owns execution history' USING ERRCODE = '23505';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER guard_audited_tenant_id AFTER INSERT OR UPDATE OF id ON core.tenants
  FOR EACH ROW EXECUTE FUNCTION core.guard_audited_tenant_id();

-- Revisions and private secret values are immutable during the tenant's life.
-- Erase them on tenant deletion, including any credentials stored in them.
ALTER TABLE access.executable_revisions DROP CONSTRAINT executable_revisions_tenant_id_fkey,
  ADD FOREIGN KEY (tenant_id) REFERENCES core.tenants(id) ON DELETE CASCADE;
ALTER TABLE access.executable_secret_values DROP CONSTRAINT executable_secret_values_tenant_id_fkey,
  ADD FOREIGN KEY (tenant_id) REFERENCES core.tenants(id) ON DELETE CASCADE;

CREATE FUNCTION access.guard_live_executable_delete() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM core.tenants WHERE id = OLD.tenant_id) THEN
    RAISE EXCEPTION 'Executable records are immutable while the tenant exists' USING ERRCODE = '55000';
  END IF;
  RETURN OLD;
END $$;
DROP TRIGGER executable_revision_immutable ON access.executable_revisions;
CREATE TRIGGER executable_revision_immutable BEFORE UPDATE ON access.executable_revisions
  FOR EACH ROW EXECUTE FUNCTION access.protect_executable_revision();
CREATE TRIGGER executable_revision_delete BEFORE DELETE ON access.executable_revisions
  FOR EACH ROW EXECUTE FUNCTION access.guard_live_executable_delete();
DROP TRIGGER executable_secret_values_immutable ON access.executable_secret_values;
CREATE TRIGGER executable_secret_values_immutable BEFORE UPDATE ON access.executable_secret_values
  FOR EACH ROW EXECUTE FUNCTION access.protect_execution_audit();
CREATE TRIGGER executable_secret_values_delete BEFORE DELETE ON access.executable_secret_values
  FOR EACH ROW EXECUTE FUNCTION access.guard_live_executable_delete();

-- The task row is the dispatch mutex. Existing workflows require human review
-- until an operator explicitly identifies stages safe for outcome-only retries.
ALTER TABLE tasks.tasks ADD COLUMN dispatch_retry jsonb;
ALTER TABLE workflow.workflows ADD COLUMN safe_outcome_retry_statuses text[] NOT NULL DEFAULT '{}';

-- Even an A -> B -> A visit through an external event starts a fresh streak.
-- A task-wide budget hold survives routing, as does the audit log.
CREATE FUNCTION tasks.reset_dispatch_streak() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.workflow_id IS DISTINCT FROM OLD.workflow_id OR NEW.status IS DISTINCT FROM OLD.status THEN
    NEW.retry_count := 0;
    IF OLD.dispatch_retry->>'hold' IS DISTINCT FROM 'daily_limit' THEN
      NEW.dispatch_retry := NULL;
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER reset_dispatch_streak BEFORE UPDATE OF status, workflow_id ON tasks.tasks
FOR EACH ROW EXECUTE FUNCTION tasks.reset_dispatch_streak();

CREATE INDEX task_dispatch_failure_window ON tasks.task_history (tenant_id, task_id, created_at)
  WHERE field = 'dispatch_failure';
CREATE INDEX agent_dispatch_failure_window ON tasks.task_history (tenant_id, new_value, created_at)
  WHERE field = 'dispatch_agent_failure';

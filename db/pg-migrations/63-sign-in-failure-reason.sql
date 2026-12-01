-- Runtimes now report why a run failed (api/src/runtimes/runtimeFailure.ts), and the run keeps
-- that code. Until now the failure reason was worked out only from the wording of the recorded
-- error, so a reworded CLI message silently changed a run's reason.
--
--   job_instances.failure_code  the cause the runtime reported: sign_in_required, provider_limit
--                               or timeout. NULL when the runtime named no cause, and on every
--                               run recorded before this migration.
--
-- A new failure reason comes with it:
--   sign_in_required  the runtime CLI's login is missing, expired or rejected; an operator has to
--                     sign it back in on the host. These runs used to be split between
--                     setup_failed (the launch check found the profile signed out) and
--                     runtime_error (the CLI started and its token was refused).
--
-- runs.run_failure_reason takes the reported code first and falls back to the error text, so runs
-- without a code (older runs, and runtimes that cannot name the cause) are still classified, and
-- past sign-in failures are reclassified without a backfill.
ALTER TABLE runs.job_instances ADD COLUMN failure_code text;

CREATE OR REPLACE FUNCTION runs.run_failure_reason(
  status text, error text, runtime_end_error text, lifecycle_handoff_status text, runtime_end_source text,
  failure_code text
) RETURNS text
    LANGUAGE sql IMMUTABLE
    AS $$
  SELECT CASE
    WHEN status IS NULL OR status NOT IN ('failed', 'stopped') THEN NULL
    WHEN failure_code IN ('sign_in_required', 'provider_limit', 'timeout') THEN failure_code
    WHEN detail ~* '(provider limit|usage limit|rate[ _-]?limit|out_of_credits|insufficient_quota|quota exceeded)' THEN 'provider_limit'
    WHEN detail ~* '(ENOSPC|no space left on device|interrupted system call|could not open file|no longer present on)' THEN 'host_error'
    WHEN detail ~* '(not authenticated|failed to authenticate|authentication failed|oauth (session|token) (has )?expired|not logged in|invalid api key|invalid bearer token)' THEN 'sign_in_required'
    WHEN detail ~* '(executable assignment overrides|no active grant|execution profile changed|requires explicit host\.execute|execution grant denied)' THEN 'not_authorized'
    WHEN detail ~* '(credential preparation failed|failed preflight|startup probe failed|workspace creation failed|materialized mcp servers|dispatch preparation|runtime routing overrides|refused to start)' THEN 'setup_failed'
    WHEN detail ~* '(^|\s)watchdog:' OR detail ~* 'timed? ?out' THEN 'timeout'
    WHEN lifecycle_handoff_status = 'missing' OR detail ~* 'without required lifecycle outcome' THEN 'no_outcome'
    WHEN status = 'stopped' OR runtime_end_source = 'manual_stop' OR detail ~* 'run stopped' THEN 'stopped'
    ELSE 'runtime_error'
  END
  FROM (SELECT concat_ws(' ', runtime_end_error, error) AS detail) AS d
$$;

-- The five-argument form stays for callers that have no code to pass.
CREATE OR REPLACE FUNCTION runs.run_failure_reason(
  status text, error text, runtime_end_error text, lifecycle_handoff_status text, runtime_end_source text
) RETURNS text
    LANGUAGE sql IMMUTABLE
    AS $$
  SELECT runs.run_failure_reason(status, error, runtime_end_error, lifecycle_handoff_status, runtime_end_source, NULL)
$$;

-- Run snapshots pass the reported code, and carry it as failure_code.
CREATE OR REPLACE FUNCTION telemetry.telemetry_run_snapshot(row_data jsonb) RETURNS jsonb
    LANGUAGE plpgsql STABLE
    AS $$
DECLARE result jsonb; agent_snapshot jsonb; run_runtime text; input bigint; cached bigint;
BEGIN
  result := telemetry_pick(row_data, ARRAY['id','agent_id','task_id','status','created_at','dispatched_at',
    'completed_at','started_at','task_outcome','token_input','token_output','token_total',
    'effective_model','effective_thinking_level','effective_fast_mode','failure_class','failure_stage',
    'runtime_ended_at','runtime_end_success','runtime_end_source','lifecycle_outcome_posted_at',
    'runtime_completed_at','lifecycle_handoff_status','semantic_outcome_missing','token_usage_status',
    'failure_code']);
  result := result || jsonb_build_object('failure_reason', runs.run_failure_reason(row_data->>'status', row_data->>'error',
    row_data->>'runtime_end_error', row_data->>'lifecycle_handoff_status', row_data->>'runtime_end_source',
    row_data->>'failure_code'));
  input := (row_data->>'token_input')::bigint;
  cached := (row_data->>'token_cached_input')::bigint;
  IF input IS NOT NULL OR cached IS NOT NULL THEN
    SELECT r.runtime_type INTO run_runtime FROM runtime_executions r
      WHERE r.tenant_id = (row_data->>'tenant_id')::bigint AND r.instance_id = (row_data->>'id')::bigint;
  END IF;
  result := result || jsonb_build_object(
    'tokens_cached_in', cached,
    'tokens_fresh_in', CASE WHEN input IS NULL THEN NULL
      WHEN run_runtime = 'codex' THEN GREATEST(input - COALESCE(cached, 0), 0) ELSE input END);
  SELECT jsonb_build_object('instructions_version',a.instructions_version,
    'instructions_fingerprint',md5(a.job_instructions),'runtime_type',a.runtime_type)
    INTO agent_snapshot FROM agents a
    WHERE a.id = (row_data->>'agent_id')::bigint AND a.tenant_id = (row_data->>'tenant_id')::bigint;
  RETURN result || jsonb_build_object('agent_config_at_observation',agent_snapshot);
END $$;

-- Operator plans contain only opaque session references and fingerprints.
-- Paths, content and encryption keys stay on the host.
CREATE TABLE core.storage_archive_plans (
  id uuid PRIMARY KEY,
  host text NOT NULL,
  revision integer NOT NULL,
  actor text NOT NULL CHECK (actor='operator'),
  items jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL DEFAULT now()+interval '30 minutes',
  claimed_at timestamptz,
  finished_at timestamptz
);

-- Commit a verified record before moving the first source file. An interruption
-- leaves either the original or a discoverable, independently restorable copy.
CREATE TABLE core.storage_session_archives (
  id uuid PRIMARY KEY,
  plan_id uuid NOT NULL REFERENCES core.storage_archive_plans(id),
  host text NOT NULL,
  session_key text NOT NULL,
  runtime_type text NOT NULL,
  source_id text NOT NULL,
  tenant_id bigint NOT NULL,
  agent_id bigint NOT NULL,
  instance_id bigint NOT NULL,
  source_bytes bigint NOT NULL CHECK (source_bytes > 0),
  archive_bytes bigint NOT NULL CHECK (archive_bytes > 0),
  digest text NOT NULL,
  state text NOT NULL CHECK (state IN ('verified','archived','restored')),
  verified_at timestamptz NOT NULL DEFAULT now(),
  archived_at timestamptz,
  restored_at timestamptz,
  UNIQUE (host,session_key)
);
CREATE INDEX storage_archive_instance ON core.storage_session_archives(host,instance_id);
CREATE INDEX job_instances_session_key ON runs.job_instances(session_key) WHERE session_key IS NOT NULL;
CREATE INDEX runtime_executions_session_id ON runs.runtime_executions(runtime_type,session_id)
  WHERE session_id IS NOT NULL;

-- Operator-only snapshots, independent of workflow state. No source paths,
-- transcript bodies, or credentials belong in these tables.
CREATE TABLE core.storage_policies (
  host text NOT NULL,
  revision integer NOT NULL CHECK (revision > 0),
  policy jsonb NOT NULL,
  actor text NOT NULL CHECK (actor = 'operator'),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (host, revision)
);

CREATE TABLE core.storage_jobs (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  host text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('scan', 'preview')),
  revision integer NOT NULL,
  actor text NOT NULL CHECK (actor IN ('operator','schedule')),
  scheduled_date date,
  draft jsonb CHECK (draft IS NULL OR (kind='preview' AND actor='operator')),
  status text NOT NULL DEFAULT 'running'
    CHECK (status IN ('running','completed','cancelled','failed','interrupted')),
  cancel_requested boolean NOT NULL DEFAULT false,
  started_at timestamptz NOT NULL DEFAULT now(),
  claimed_at timestamptz,
  heartbeat_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  summary jsonb,
  error text,
  UNIQUE(host,scheduled_date)
);
CREATE UNIQUE INDEX storage_one_worker ON core.storage_jobs(host) WHERE status='running';
CREATE INDEX storage_jobs_history ON core.storage_jobs(host,id DESC);

-- Retain only the two most recent detailed inventories per host.
CREATE TABLE core.storage_items (
  job_id bigint NOT NULL REFERENCES core.storage_jobs(id) ON DELETE CASCADE,
  ordinal integer NOT NULL,
  item jsonb NOT NULL,
  PRIMARY KEY (job_id, ordinal)
);

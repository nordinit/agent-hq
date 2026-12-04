-- Hosted MCP servers. A server is either a local command spoken to over stdio, or a URL spoken to
-- over Streamable HTTP or SSE. Either way the agent's runtime launches Agent HQ's tool gateway,
-- which connects to the server and enforces the approved tool allowlist on every call.
--   url                   the hosted server's endpoint (http or https)
--   headers               request headers sent with every call (values are masked like env)
--   forward_run_identity  1 sends the run's x-agent-hq-instance-id and x-agent-hq-durable-run-id
ALTER TABLE agents.mcp_servers ALTER COLUMN command DROP NOT NULL;
ALTER TABLE agents.mcp_servers ADD COLUMN url text;
ALTER TABLE agents.mcp_servers ADD COLUMN headers text DEFAULT '{}'::text NOT NULL;
ALTER TABLE agents.mcp_servers ADD COLUMN forward_run_identity bigint DEFAULT 0 NOT NULL;
ALTER TABLE agents.mcp_servers DROP CONSTRAINT mcp_servers_transport_check;
ALTER TABLE agents.mcp_servers ADD CONSTRAINT mcp_servers_transport_check
  CHECK ((transport = ANY (ARRAY['stdio'::text, 'streamable-http'::text, 'sse'::text])));
ALTER TABLE agents.mcp_servers ADD CONSTRAINT mcp_servers_launch_target_check
  CHECK (((transport = 'stdio'::text AND command IS NOT NULL AND url IS NULL)
       OR (transport <> 'stdio'::text AND url IS NOT NULL AND btrim(url) <> ''::text)));

-- A credential for one subject (agent or team) on one MCP server: request headers whose values
-- are sealed secret references, e.g. {"Authorization": {"$secret_ref": ..., "digest": ...}}.
-- It belongs to the binding because only an approval writes a binding: the operator sets it, and
-- re-binding a new revision of the server keeps it.
ALTER TABLE access.execution_bindings ADD COLUMN credential jsonb;

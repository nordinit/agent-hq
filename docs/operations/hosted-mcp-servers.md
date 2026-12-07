# Hosted MCP servers

An MCP server in Agent HQ is reached one of two ways:

| Transport | What Agent HQ stores | How a run reaches it |
|---|---|---|
| `stdio` | `command`, `args`, `env`, `cwd` | the tool gateway spawns the command |
| `streamable-http`, `sse` | `url`, `headers`, `forward_run_identity` | the tool gateway connects to the URL |

Either way the agent's runtime (Claude Code, Codex, OpenClaw, Hermes) launches only Agent HQ's
tool gateway (`api/src/bin/mcp-tool-gateway.ts`) over stdio. The gateway authorizes the launch and
every call with the execution broker and exposes only the tools on the assignment's allowlist, so
allowlists, approvals and revocation work the same for hosted and local servers. No runtime
config file ever contains a hosted server's URL or headers.

## Registering a hosted server

Capabilities → MCP servers → New, transport **Streamable HTTP** (or **SSE** for older servers):

- **URL**: an `http` or `https` endpoint, for example `http://127.0.0.1:3640/api/mcp`. A URL
  with a username, password or a credential-like query parameter (`token`, `key`, `secret`,
  `auth`, …) is refused; send credentials as headers.
- **Headers**: sent by every agent. Values are masked when read back; leave a masked value as it
  is to keep it.
- **Send run identity**: adds `x-agent-hq-instance-id` and `x-agent-hq-durable-run-id` to every
  request, so the server can link its records to the run. Off by default.

The same fields are on `POST/PUT /api/v1/mcp-servers` and the `agent_hq_create_mcp_server` /
`agent_hq_update_mcp_server` tools.

## Per-agent credentials

When each agent must authenticate as itself (its own API key), assign the server, approve it, then
set the agent's credential on the agent page (MCP servers → Hosted server credentials), or:

```
PUT    /api/v1/agents/:id/mcp-servers/:serverId/credential   {"headers": {"Authorization": "Bearer <key>"}}
DELETE /api/v1/agents/:id/mcp-servers/:serverId/credential
```

Only the operator token can set or clear a credential, and doing so approves it. Values are sealed
as secret references on the agent's binding (`access.execution_bindings.credential`) and are never
returned; reads show only the header names. At launch the credential headers are added to the
server's shared headers and win over a header of the same name. Approving a new revision of the
server keeps each agent's credential.

## Approval

A hosted server's revision covers its `name`, `slug`, `transport`, `url`, `headers` (sealed) and
`forward_run_identity`. Changing any of them needs a new approval, which an operator edit makes
itself. Stdio revisions cover the same fields as before (`command`, `args`, `env`, `cwd`), so
adding hosted servers left every stdio approval valid. Hosted servers have no dependency pins:
what the remote server runs is outside Agent HQ's view.

## Reachability

A run reaches the URL from the Agent HQ host. For a server on the same machine use a loopback URL
(`127.0.0.1`); the server is then reachable only from that machine as far as Agent HQ is concerned,
but it still has to authenticate every request itself if its port is open to the network.

## Agent HQ's own server over HTTP

Agent HQ serves its own tools over Streamable HTTP at `/mcp` on the API. For the `agent-hq`
server assignment, select **Streamable HTTP** and use `http://127.0.0.1:3501/mcp` on the API host,
substituting your configured API port. The `dev-environment-lease-manager` server also supports hosted assignments.

For these two slugs Agent HQ authenticates the gateway itself, as it does for the stdio server:

- It sends `Authorization: Bearer <key>` with the key it issued the agent, and keeps reusing that
  key across runs. A header with that name, or `x-api-key`, set on the server or as an agent
  credential is replaced.
- It always sends the run identity, whatever **Send run identity** says. `/mcp` passes it to the
  API, so calls count as the run's activity and run-scoped permissions apply.

`/mcp` limits each MCP key to `AGENT_HQ_MCP_HTTP_RATE_LIMIT_RPM` requests a minute (default 120).
Requests that carry a run identity get a separate budget for that run.

Switching transport is an operator edit, so it publishes a new revision and moves every agent bound
to the old one. A run that is already going keeps the old revision's gateway, and the broker
refuses that revision once the agent is bound to the new one. So move agents while they have no
live run: publish the new revision, then bind each agent to it when it is idle. To roll back, bind
the agents to the previous revision again (or edit the server back to stdio).

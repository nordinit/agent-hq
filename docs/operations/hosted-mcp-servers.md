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

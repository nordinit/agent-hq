# Agent HQ documentation

Start with the [project README](../README.md). The documents below describe the current system.
When a document and the code disagree, the code is right; please open an issue or a PR.

## Install and operate

- [Getting Started](getting-started.md) — follow a first task and find the operator guides for each part of the in-app tutorial.
- [SELF_HOSTING.md](SELF_HOSTING.md) — Docker Compose and native installs, configuration, authentication, upgrades, and troubleshooting.
- [../cli/README.md](../cli/README.md) — the `agent-hq` CLI launcher: modes, commands, and the operator token.
- [../SECURITY.md](../SECURITY.md) — security model and how to report a vulnerability.
- [BACKUP_RESTORE.md](BACKUP_RESTORE.md) — PostgreSQL logical backups, restore checks, and file volumes.
- [database-migration-runbook.md](database-migration-runbook.md) — schema install, migration, and status commands, and upgrade order.
- [Repository scripts](../scripts/README.md) — when to use the backup, database verification, provisioning, and release tools.
- [Agent and team capability maps](agent-capability-map.md) — inspect effective permissions and grant an agent access to its runtime.
- [Execution permissions](operations/execution-authority-cutover.md#authority-model) — publish a tool revision, bind it to an agent, and grant permission to run it.
- [Context page](context-page.md) — inspect the context supplied to an agent run and edit its sources.
- [operations/workflow-environment-setup.md](operations/workflow-environment-setup.md) — per-workflow dependency preparation and cleanup for task workspaces.
- [operations/hosted-mcp-servers.md](operations/hosted-mcp-servers.md) — MCP servers reached by URL (Streamable HTTP or SSE), per-agent credentials, and how they are approved.

## Architecture

- [ARCHITECTURE_OVERVIEW.md](ARCHITECTURE_OVERVIEW.md) — components, runtimes, workflow model, and the main data flow.
- [INFRASTRUCTURE.md](INFRASTRUCTURE.md) — processes, background loops, routes, data model, dispatch, and the watchdog.
- [architecture/agent-runtime-boundary-v1.md](architecture/agent-runtime-boundary-v1.md) — the run contract and acceptance gates for local CLI runtimes (Claude Code, Codex).
- [architecture/backend-domain-architecture.md](architecture/backend-domain-architecture.md) — where backend business logic lives.
- [architecture/frontend-ui-folder-architecture.md](architecture/frontend-ui-folder-architecture.md) — frontend folder ownership boundaries.
- [agent-teams-plan.md](agent-teams-plan.md) — how agent teams work: membership, capability defaults, and routing templates.

## Runtimes and integrations

- [hermes-runtime.md](hermes-runtime.md) — running agents on the Hermes CLI.
- [github-identity-runtime-support.md](github-identity-runtime-support.md) — which GitHub identity delivery paths reach each runtime.
- [agent-hq-mcp.md](agent-hq-mcp.md) — connect to the Agent HQ MCP server over Streamable HTTP and configure tool permissions and OAuth for connectors.
- [external-task-events.md](external-task-events.md) — the workflow events API for trusted external systems.
- [openapi.md](openapi.md) — the published OpenAPI document, tenants, and how to document new routes.
- [../plugins/openclaw-capability-tools/README.md](../plugins/openclaw-capability-tools/README.md) — the OpenClaw plugin that exposes an agent's assigned tools.
- [cli-onboarding.md](cli-onboarding.md) — design contract for guided first-install setup (`agent-hq init`); not all of it is implemented.

## Metrics and dashboards

- [dashboard-pages.md](dashboard-pages.md) — configurable dashboard pages: editing, data behavior, storage, and API.
- [metrics-analysis-and-dashboards.md](metrics-analysis-and-dashboards.md) — analyzing a metric, saved views, and adding views to dashboards.
- [metrics-title-regex.md](metrics-title-regex.md) — filtering metrics by task title.
- [metrics-capture-inventory.md](metrics-capture-inventory.md) — how observations are captured, identified, and retained.
- [metrics-performance.md](metrics-performance.md) — the metrics benchmark tool and its last recorded results.
- [metrics-legacy-consumers.md](metrics-legacy-consumers.md) — removal of the v1 telemetry API and the tables it left behind.

## Upgrade history

- [Migration 32](workflow-terminology-migration.md) renamed workflow tables, API fields, and MCP capabilities. The current schema baseline includes this change.

## Operating workflows

- [Workflow creation and human decisions](workflow-creation.md)
- [Webhook workers](remote-workers.md)

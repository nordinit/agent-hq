# Changelog

All notable changes to Agent HQ are recorded here.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and Agent HQ uses
[Semantic Versioning](https://semver.org/spec/v2.0.0.html). Before 1.0.0, a minor release may
change the API, the database schema, or configuration; when it does, its entry says so under
**Changed** or **Removed** with what to do.

## [Unreleased]

### Added

- [Storage & Maintenance](docs/STORAGE_MAINTENANCE.md) shows backup, session and workspace usage. One retention period covers failed sessions across all runtimes. Operators can also keep daily, weekly and monthly database recovery points. Update the scheduler to use the new `scripts/backup-pg.sh --verify` with Python 3.7+.
- An opt-in host command previews and archives verified local Claude Code, Codex, Hermes and OpenClaw files. Chat preserves history, and Claude Code and Codex restore files before resuming. Webhook and remote history stay in place. Apply migrations 83 and 84 before starting the API.

### Fixed

- PostgreSQL backups run with `--verify` now check restored tables by schema and retain older dumps if the restore check fails.

- A successful process exit without a required workflow result now fails the run with `missing_required_outcome`. Repeated completions and stale callbacks cannot spend the retry budget twice or change a newer run.

### Changed

- Back up PostgreSQL and apply migration 82 before starting the updated API. Automatic dispatch now uses [bounded retries and review holds](docs/INFRASTRUCTURE.md#dispatch-retries). Existing workflows require review for missing results unless a stage is explicitly approved for recovery. Task details show the affected runs and offer **Retry once** for eligible holds.

## [0.3.0] - 2026-12-28

### Added

- [Task questions](docs/workflow-creation.md#task-questions) for people and agents. Both Pending and Resolved totals stay visible as you switch tabs. Choose what context an agent receives, follow the run in Chat, and optionally wait for an answer before the next run.
- [Workflow validation and creation](docs/workflow-creation.md) for operators, plus task usage details and partial Codex usage reporting for interrupted runs.

### Changed

- Before updating from 0.2.2, back up PostgreSQL and apply the included migrations 76, 77, 79, 80 and 81 in order.
- Updated Hono to 4.13.26 and tightened webhook acknowledgement handling for external workers.
- All task field types, including URLs and multiline text, can be used for **Unique key** and **Check on reuse**. Migration 76 supports long values and keeps existing rules intact. Apply it before updating the API.

## [0.2.2] - 2026-12-17

**Back up PostgreSQL before upgrading from 0.2.1.** This release applies migrations 72–75.
Docker runs them in `agent-hq-migrate`. For a native installation, run `npm run db:migrate`
in the built API directory before starting the new API. Upgrade the API and metrics workers
before the UI. Rolling back the schema requires restoring the backup.

### Added

- [Unique task fields](docs/task-uniqueness-plan.md) in the Task Fields table. Define rules per workflow type and task type. Each workflow enforces them independently. REST and MCP support create-or-reuse.
- The `workflow.manage_model_routing` permission lets agents manage model routing rules for their assigned project. It is off by default.
- Project files now share a folder tree with a folder for each workflow. Migration 73 assigns new IDs to former workflow files and preserves their version history.

### Changed

- [Dashboards](docs/dashboard-pages.md) show available cards while slower calculations run in the background. Recent verified values remain visible during refresh, and you can retry a failed card independently.
- Each workflow type has its own agent contract. On first start, the API imports existing contract files into PostgreSQL.
- Task comments use the signed-in author's identity and show profile names in both task views.
- Dispatch skips agents waiting for a provider limit to reset and tries the next eligible route.
- Task uniqueness configuration uses the workflow type key. Migration 75 checks existing rules for conflicts before applying them across workflows.

### Fixed

- Updated the remaining development dependencies on `semver` 6.3.1 to 6.3.2.

## [0.2.1] - 2026-12-11

**Back up your database before upgrading from 0.2.0.** Starting 0.2.1 applies migrations 64–71
before the API serves (the `agent-hq-migrate` step in Docker, `db:install` in a native install),
and there is no way back to 0.2.0 afterwards. They add people, roles, tenant operators, external
agents, shared project memberships and permission reviews. Migration 65 turns existing agents with
the role "Remote MCP client", or "Service login" with no workspace, into external identities.

### Added

- **Named accounts, roles and the People page.** Invite people with an email login, give them
  roles you configure, scoped to a project or a workflow, and manage them in **Settings → People**
  or through the People API and MCP tools. Signed-in people share the operator's navigation and see
  the projects and workflows their roles cover.
- **Tasks for people.** A routing rule can send a workflow task to a person instead of an agent. It
  shows on the shared board and their dashboards, and they move it on from there.
- **Tenant operators.** A named account can administer its tenant: projects, workflows, tasks,
  routing, teams, people, Workspaces and Chat. Host execution approvals, runtime provisioning and
  installation settings stay with the installation operator (the token sign-in).
- **External agents and shared project memberships.** An agent can be an identity for a client
  that connects over MCP (OAuth or an API key) without a runtime Agent HQ runs, and an agent can
  belong to several projects.
- **Permission reviews.** A call an agent was refused can be reviewed on **Approvals** and its
  permission granted; agent permission policies are versioned. Approvals also flags assigned tools
  and MCP servers an agent can't execute, approves assigned MCP servers in place, and opens
  `tools.execute` reviews from the agent grid. Agent details has a focused MCP permission editor.
- **Getting Started tours** walk a new operator through approvals and a first task run, and an
  Advanced track covers routing, permissions, context publishing and run diagnostics.
- **Recurring Tasks can delete a series** from its actions. Tasks it already created stay on the
  board; disable a series to pause it instead.
- **Blank tenants.** A tenant can start empty (with the core capabilities). Deleting a tenant
  removes its dispatch history and keeps its execution audit records.
- Scoped services can list and upload the project files assigned to them.
- The **All projects** task board shows custom workflow columns.

### Changed

- **Tenant operators edit an agent's runtime settings.** The Edit Agent form now offers them the
  provider, runtime credential, model, effort, max turns and budget, timeouts, skills and Remote
  Gateway URL. Settings that decide what runs on the host (binaries, working directories,
  credential homes, sandbox and permission settings, raw runtime JSON) stay with the installation
  operator, greyed out in the form and refused by the API. Such an edit waits on **Approvals**
  until the installation operator approves it, and the page says so.
- **Model Routing** offers only the selected project's workflow types, and a rule can name the
  provider of a runtime connection, such as `anthropic` for Claude Code agents.
- **Runs record the thinking level they get from the agent's own setting**, not only one set by a
  model-routing rule.
- **Agent editing is reorganized:** runtime settings are grouped, the provider is greyed out when
  the runtime allows only one, and the Remote Gateway URL is in the form (OpenClaw only). The light
  theme has more contrast.
- **Metrics say what they count.** Dashboard cards read "Based on 37 tasks" and ratios "12 of 40";
  the details panel is "What's counted", with an All / Counted / Left out filter.
- Codex profiles are registered in Settings, and assigning an agent reuses a registered profile's
  directory.
- The MCP docs describe Streamable HTTP as the way to connect to Agent HQ.

- **Approvals lists blocked operations apart from permissions to review.** A call Agent HQ refused
  because it fell outside an agent's access has nothing to approve, so it now has its own "Blocked
  operations" section and no longer counts the agent as needing attention. Its review panel says
  what to fix and what dismissing does.

- **The UI runs on Next.js 16.5.1** (was 15.5.29). `ui/middleware.ts` is now `ui/proxy.ts`, Next 16's
  name for it, and the UI builds with Turbopack. React stays on 18 for now; Next 16 accepts it but
  warns that Next 17 will require React 19.

### Fixed

- **Routed tasks use the agent's saved runtime credential.** A task dispatched through a routing
  rule started without the agent's provider connection, so a Codex agent could run under the
  wrong profile.
- **Claude Code agents without a runtime connection can be saved again.** Edit Agent refused them
  with "Select a connected provider", because their provider comes from the runtime's own sign-in.
- **Agents can read the gate requirements of the task they are working on without naming its
  workflow and project.** `agent_hq_list_transition_requirements` takes a `task_id`, and an agent key
  that names the task, only its workflow type, or one of the two ids now gets the active task's
  workflow and project filled in. Such calls used to be refused (and listed on Approvals as
  blocked operations). Ambiguous or out-of-scope requests are still refused, with a message that
  says what to pass.
- **The back arrow on an archived project returns to Archived projects**, not the active projects
  list, where the project isn't shown.
- **Approvals no longer lists agents of archived projects as needing attention.** The permission
  reviews added in this release counted every enabled agent, so archiving a project left its agents
  asking for tool access. They now leave the list with their project, as they leave the agents list,
  and return if a live project takes them on.
- **Dashboards no longer fail with "Metrics request failed (500)" on slow connections.** Next.js
  15.5's middleware did not wait for the request body it had copied, so a POST whose body arrived
  in pieces (common on phones) failed in the UI's API proxy. Next 16 waits for it.
- **Codex agents outside a repo start again.** A Codex run that starts in the agent's own folder
  (no task checkout and no custom working directory) now skips Codex's Git repository check
  automatically. Agent folders are not Git repositories, so a new Codex agent without the
  "Skip Git repository check" setting used to fail every run. Runs in a task checkout or a custom
  working directory still follow the setting.

## [0.2.0]

**Upgrading from a 0.1.x preview requires a fresh PostgreSQL 17 database.** Keep the old data
volume before starting 0.2.0. This release uses a consolidated schema and has no in-place
migration from the preview database.

### Added

- **Workflows you configure, not code.** Projects, workflows, task types, custom fields, statuses,
  outcomes, assignment rules, transitions, and gates are all set up in the UI or through the API.
- **Deterministic assignment.** Tasks go to agents by workflow, task type, and status.
- **Outcome-driven transitions.** An outcome an agent posts maps to the task's next status.
- **Evidence gates.** An outcome can require specific fields, or matching values, before it moves
  a task forward.
- **Workflow events.** Runtime, deployment, and integration events can change a status or post an
  outcome.
- **Runtimes.** Dispatch to Claude Code, Codex, Hermes, OpenClaw, or webhook agents.
- **MCP server.** Agents and MCP clients call back into Agent HQ to start runs, check in, record
  evidence, post notes, and submit outcomes.
- **Worktree-backed execution.** Code workflows get an isolated git worktree or clone per task.
- **Teams.** Group agents under a shared goal, with shared tool and MCP grants and a routing
  template for the workflows the team owns.
- **Model routing.** Rules pick the model and thinking level from a task's project, workflow,
  and story points.
- **Configurable metrics.** Versioned metrics, saved views, reports, and dashboard pages on the
  Metrics page (`/api/v1/metrics`), with a drill-down into the records behind every number.
- **Project export and import.** Move a project's workflows, agents, routing, and model routing
  between installs as a JSON manifest, with a preview before import.
- **CLI.** Docker installs use images matching the installed CLI. CI boots the packaged launcher on Linux amd64 and arm64 before publication. `npx @nordinit/agent-hq@latest start` runs Agent HQ with Docker Compose and PostgreSQL 17, or
  natively with `--no-docker`.
- **Guided onboarding.** The setup wizard and `agent-hq onboard` create a project, workflows,
  starter agents, and routing from a template. Starter agents run on Claude Code (recommended),
  Codex, or OpenClaw; Claude Code and Codex agents use the CLI's own login on this machine.

### Changed

- Agent Info shows the runtime and explains the sandbox and reasoning effort for Codex agents. Codex cards also show both settings.
- Chats can be filtered by project and agent. The Chat button on an agent’s detail page opens its direct conversation with both filters set.

### Security

- The CLI opens the dashboard at a credential-free URL. Operators sign in through the form using the token from `agent-hq token`.

- Every API request needs the operator token or an agent's MCP key, and an agent key is limited to
  the capabilities granted to that agent.
- The API and UI listen on `127.0.0.1` by default and refuse cross-origin browser requests unless
  the origin is allowed.
- Agent HQ launches an agent only when the agent has an explicit `host.execute` grant and its
  runtime profile is a published revision bound to that agent. Edits made with the operator token
  publish and bind the new revision as they save; edits made with an agent's MCP key wait for
  review. Onboarding grants `host.execute` to the starter agents it creates and says so first.
- A task Agent HQ refuses to start says why: the board shows **Can't start**, the task page gives the
  reason, and **Approvals** shows every agent against each check Agent HQ makes before it starts
  one (allowed to run, agent setup, workflow setups), explains them, and lets the operator review
  each waiting change next to the approved setup and approve it.
- Updated the locked versions of `cross-spawn` and `ws` to address dependency advisories. CI audits the API and UI lockfiles on each run.

[Unreleased]: https://github.com/nordinit/agent-hq/compare/v0.3.0...HEAD
[0.3.0]: https://github.com/nordinit/agent-hq/releases/tag/v0.3.0
[0.2.2]: https://github.com/nordinit/agent-hq/releases/tag/v0.2.2
[0.2.1]: https://github.com/nordinit/agent-hq/releases/tag/v0.2.1
[0.2.0]: https://github.com/nordinit/agent-hq/releases/tag/v0.2.0

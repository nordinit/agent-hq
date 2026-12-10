# Changelog

All notable changes to Agent HQ are recorded here.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and Agent HQ uses
[Semantic Versioning](https://semver.org/spec/v2.0.0.html). Before 1.0.0, a minor release may
change the API, the database schema, or configuration; when it does, its entry says so under
**Changed** or **Removed** with what to do.

## [Unreleased]

### Changed

- **Approvals lists blocked operations apart from permissions to review.** A call Agent HQ refused
  because it fell outside an agent's access has nothing to approve, so it now has its own "Blocked
  operations" section and no longer counts the agent as needing attention. Its review panel says
  what to fix and what dismissing does.

- **The UI runs on Next.js 16.5.1** (was 15.5.29). `ui/middleware.ts` is now `ui/proxy.ts`, Next 16's
  name for it, and the UI builds with Turbopack. React stays on 18 for now; Next 16 accepts it but
  warns that Next 17 will require React 19.

### Fixed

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

[Unreleased]: https://github.com/nordinit/agent-hq/compare/v0.2.0...HEAD
[0.2.0]: https://github.com/nordinit/agent-hq/releases/tag/v0.2.0

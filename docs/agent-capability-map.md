# Agent and team capability maps

Open **Capability map** on an agent's detail page, or the tab with the same name on a team. The workflow graph's assignment inspector also links to an agent's map.

## Letting an agent run

Agent HQ starts an agent's runtime only when two things are true:

- **The agent may run on this machine.** It has the `host.execute` permission (**Launch approved host processes**). To grant it here, tick that permission, then **Preview tool access** and **Save policy**. Don't use the **executor** preset for this: a preset replaces the whole draft, including the task permissions the agent already has. Onboarding grants `host.execute` to the starter agents it creates and says so before you apply. An agent you add later starts without it.
- **Its setup is approved.** Agent HQ records an approved revision of everything that decides what the agent runs: model, provider, runtime settings, workspace, instructions, skills (including team skills), webhook and credential references. It also records the setup of each workflow the agent works in, and each tool and MCP server it uses. Before every launch it compares the agent's current setup with the approved one and refuses to start if they differ.

Changes you make in the UI, or with the operator token from the CLI or API, are approved when you save them: creating or editing an agent, its skills, a skill it uses, its team, its credentials, a workflow's repository or environment setup, a routing rule, or a tool or MCP server assignment. Changes made with an agent's MCP key are never approved this way and wait for review. A save approves only what was already approved before it: if something else changed the agent since its last approval, your edit leaves that change waiting for review rather than approving it on your behalf.

### When a task can't start

When Agent HQ refuses to start an agent, no run exists, so the reason goes on the task instead. The task card shows **Can't start**, and the task page says why: the agent isn't allowed to run on this machine, its setup was never approved, or its setup (or the workflow's setup) changed after it was approved. The task also gets one note saying so, and another only if the reason changes. Agent HQ keeps trying about every 12 seconds and starts the task on the first check after the problem is fixed.

**Review and approve** on the task opens **Approvals** in the sidebar with that agent's row open. **How approvals work** explains the permission and setup checks and their colours.

The grid has one row per agent and one column per check:

| Column | What it checks |
| --- | --- |
| Allowed to run | The agent has `host.execute`, so Agent HQ may start it on this machine at all. |
| Tool access | The agent has `tools.execute` to use its enabled registry tools and MCP servers. This includes team assignments and respects agent opt-outs. |
| Agent setup | Its instructions, skills, model, runtime settings and credentials match what you approved. |
| Workflow setups | For each workflow a routing rule sends the agent work in, that workflow's repository and setup commands are approved for this agent. |
| Tasks | Tasks that can't start right now because a check failed. |

Red means a task is waiting on that check now. Amber means a permission or setup needs review. Green passes. Grey marks a check that is unused or unavailable. Approval is per agent and per workflow, so an agent can work in one workflow while another needs approval.

A missing **Tool access** permission appears in **Needs attention** even before the agent receives a task. Choose **Review** under **Tool access** or beside **Invoke approved tools** in the expanded agent row. The same review opens from **Permissions to review**. Check the agent, projects and credential roles, then choose **Approve** to grant `tools.execute`.

**Needs attention** (the default) shows agents with a red or amber check; **All agents** shows the rest too, and **Project** narrows either view. Select a row to see each check with a plain reason and what you can do:

- **Review** opens the check beside the grid: what it is, why it is listed, and for a setup the approved value next to the current one (secrets and credentials show only that they changed), or everything you would approve if it was never approved.
- For an agent without `host.execute`, reviewing **Allowed to run on this machine** offers **Allow it to run**, and reviewing a setup offers **Also allow it to run on this machine**. Both add the permission to the agent's current permissions; they never replace them.
- **Stop routing it here** opens the routing page's rules for that agent and workflow. Turn them off there if the agent shouldn't work in that workflow.

Every setting in the drawer says what it is, why it needs your approval, and where it is changed, with a link there. Settings saved as code read in words first, with the exact value a click away; for example an environment setup of `{"mode": "off"}` reads "Off: nothing runs before the agent starts". A workflow's setup is set on the workflow, so it is the same for every agent in it, but each agent is approved separately; the drawer names the agents it is already approved for. The drawer also says when approving one check won't start the agent's tasks on its own, and names what else is still needed.

**Approve** approves exactly what the drawer showed you. If the setup changes again before you select it, nothing is approved and the page asks you to review the new change. Only the operator can approve here; an agent's key can't.

An assigned MCP server appears in **Needs attention** when the agent has no active grant for a published revision. The check includes enabled team assignments and respects agent opt-outs. Choose **Review** beside the named server. Check the server configuration and choose **Approve**. Agent HQ publishes that exact revision and grants the selected agent access in one transaction. If the configuration changes during review, reload the review before approving.

**Review and approve executable revisions** on this page still works on one revision at a time, by kind and ID, for tools and MCP servers as well.

## Agent resolution

The graph shows configured registry tools, MCP servers, skills and Agent HQ MCP permissions. Select a node to inspect every contributing source, the winning grant, overridden team grants, explicit agent opt-outs and globally disabled resources. Search and category filters keep larger configurations readable; graph nodes support keyboard selection.

Resolution shares the dispatch tool/server candidate loaders and precedence functions. It does not duplicate the grant rules in the browser. Skills retain their existing union semantics. Team context uses the existing dispatch resolver: workflow owner membership, sole enabled team, unique primary team, then none. Selecting a workflow is restricted to the agent's tenant and project and loads the same routing graph used by the routing page. Assignment rows are eligible rules, not a guarantee that the agent wins every task-type/priority contest.

Findings explain ambiguous context, disabled agents, explicit policies replacing default permissions, excluded resources, missing workflow-team membership, and routing references without MCP lifecycle write permission. They do not infer capability requirements from arbitrary task prose.

Permission defaults reflect the strongest live key role used by the existing policy snapshot. The preview identifies its selected live key role. Configured grants do not prove a runtime can execute a tool: credentials, external server allowlists, runtime support and call-time scope checks still apply. Model display is the configured agent model, not a prediction of task-specific model routing.

## Editing and historical context

Select a permission and change its draft checkbox, then **Preview tool access** before **Save policy**. Saving creates an explicit policy. A policy fingerprint and a transaction lock reject stale edits rather than overwrite another operator's policy. Existing permission authorization and escalation restrictions remain enforced.

The team matrix compares effective grants across enabled memberships. **Edit shared skills** previews each member's gains and losses using the real resolver inside a transaction that is always rolled back. Direct grants and other teams can retain a removed skill. Saving checks the team's context version. Preview requests never dispatch or materialize runtime files.

**Inspect an actual run** opens the existing captured-context viewer, including prompt segments, runtime boundary and differences from the preceding captured run of that task. This is historical evidence; it does not regenerate an old run using today's entire dispatch configuration.

Tool/server assignments, team membership, models and charters remain editable through their existing forms, linked from the source inspector. Shared tool/server mutation previews and complete historical-versus-current dispatch replay are not implemented by this change. No columns or configuration layers are removed.

## API and access

- `GET /api/v1/agents/:id/resolution?workflow_id=...`
- `GET /api/v1/teams/:id/resolution`
- `POST /api/v1/teams/:id/resolution/preview`, with `skill_names: string[]`
- Existing agent permission writes accept optional `expected_revision`.
- Existing team patches accept optional `expected_context_version`.

`agent_hq_analyze_agent_capabilities` exposes the agent resolution snapshot through MCP. Scoped callers need both `agents.manage_project_agents` and either permission-policy read or write access; the target must belong to their assigned project. Team endpoints retain the existing operator/admin access boundary. Resolution projections omit tool implementation bodies, launch commands, environment values and credential overrides.

No database migration is required. Deploy the API and UI together; running services are not restarted by this source change.

### Reviewing permission changes and blocked operations

Open **Approvals → Permissions to review**. Agent HQ groups blocked attempts by agent and permission. Open **Review** to see the grant scope, affected credential roles, assigned servers and available task or run evidence. A task in one project can expose a missing permission shared by every project assigned to that agent. **Approve** applies the displayed change. An installation operator can review execution permissions. Named tenant operators can decide only the capabilities their role can delegate.

Agent HQ imports the installation’s current permissions as its initial baseline. A human permission save records a reviewed revision. A delegated policy edit proposes additions for human review and enforces removals immediately. **Acknowledge removal** records the restricted state. **Deny** suppresses repeated requests for the same reviewed state. Scope and connection errors offer diagnostics and **Dismiss**. Review decisions are audited, and a concurrent policy change requires a fresh review.

The operator API lists these items with `GET /api/v1/execution/permission-reviews`. Send the item’s `agent_id`, `key`, `revision` and `decision` to `POST /api/v1/execution/permission-reviews`. Decisions are `approve`, `deny` and `dismiss`. Successful decisions leave previous runs in history. Recent denials imported from older installations carry only the evidence the original audit recorded.

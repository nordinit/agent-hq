# Agent HQ MCP Server

Connect an MCP client to Agent HQ over Streamable HTTP. Use `http://127.0.0.1:3501/mcp` on the API host or your published HTTPS endpoint for a remote connector.

---

## Overview

The Agent HQ API serves MCP at `/mcp`. Local clients and remote connectors use the same tools and resources.

```text
MCP client
  -> Streamable HTTP
Agent HQ API /mcp (api/src/mcp/httpServer.ts)
  -> Agent HQ REST API /api/v1
```

Design goals:
- expose Agent HQ projects, workflows, tasks, notes, workflow-configured task relationships, jobs, and agents to MCP clients
- expose recurring task series so scheduled task automation can be managed without opening the UI
- allow safe task-oriented writes from chat
- keep the server stateless by routing all operations through the existing API
- use Agent HQ naming throughout

Assumptions:
- every MCP server process or request carries an Agent HQ API key bound to one Agent HQ agent identity
- no direct database access from the MCP server; every tool call goes through the REST API and its capability policy
- the HTTP endpoint authenticates each request

---

## What You Can Do

Once connected, you can ask things like:
- "What’s on my workflow board?"
- "Show me task #576"
- "Create a task for fixing the login bug in the Web App project"
- "Move task #580 to in_progress"
- "Add a note to task #576: spec is approved"
- "Start run instance #2551 and post a progress check-in"
- "Record review evidence for task #448 and post completed_for_review"

---

## Scope

### In scope

| Resource | Read | Write | Notes |
|---|---|---|---|
| Projects | Yes | Yes | Full CRUD via typed MCP tools |
| Project Files | Yes | Yes | Use for reusable project-wide reference material |
| Workflows / Boards | Yes | Yes | Full CRUD via workflow tools |
| Workflow Files | Yes | Yes | Use for specs and artifacts owned by one workflow |
| Tasks | Yes | Yes | Create, update, move status, delete |
| Recurring Task Series | Yes | Yes | Create and manage scheduled task automation |
| Task Notes | Yes | Yes | Add notes/comments |
| Task Lifecycle Writes | Yes | Yes | Scoped start/check-in/blocker, evidence, and outcome tools |
| Task Relationships | Yes | Yes | Relationship-first tools create/list/delete workflow-configured task relationships |
| Task Blockers | Yes | Yes | Legacy compatibility for one release; prefer relationship tools |
| Task History | Yes | No | Audit trail / history only |
| Agents | Yes | Yes | Includes skill assignment relations, tools, MCP servers |
| Assignment Rules | Yes | Yes | Workflow task-to-agent assignment rules CRUD |
| Routing Transitions | Yes | Yes | Canonical workflow/model-selection routing object CRUD |
| Model Routing | Yes | Yes | Story-point model-routing CRUD |
| Workflow Types | Yes | Yes | First-class workflow definition surface |
| Workflow Templates | Yes | Yes | First-class workflow definition surface |
| Task Field Schemas | Yes | Yes | First-class task-definition surface |

### Still intentionally out of scope

- raw database access
- arbitrary instance control beyond the scoped lifecycle write surfaces
- raw attachment internals outside the typed project-file and workflow-file tools
- internal runtime concerns

---

## Tool Surface

Every tool answers to exactly one name in the `agent_hq_*` namespace.

Tools used to carry aliases — the `atlas_*` names from before the product was renamed, plus `sprint`/`workflow` and `routing_rule`/`assignment_rule` spellings. 192 tools were registered under 434 names, and since every name is a full tool definition, that more than doubled what a client loaded to reach the same capability. Each tool now has one name, chosen for fit rather than for history: collections read as `list_`, single records as `get_`, workflow over sprint, assignment rule over routing rule.

### Read tools

| Tool | Description |
|---|---|
| `agent_hq_list_projects` | List all projects |
| `agent_hq_get_project` | Get a project by ID |
| `agent_hq_list_project_files` | List reusable project-scoped files |
| `agent_hq_get_project_file` | Read project-file metadata |
| `agent_hq_download_project_file` | Download project-file content as base64 and optional text |
| `agent_hq_list_workflows` | List workflows, optionally filtered by project |
| `agent_hq_get_workflow` | Get workflow detail and metrics |
| `agent_hq_list_workflow_files` | List files scoped to one workflow |
| `agent_hq_get_workflow_file` | Read workflow-file metadata |
| `agent_hq_list_workflow_file_versions` | List version history for a workflow file |
| `agent_hq_download_workflow_file` | Download workflow-file content as base64 and optional text |
| `agent_hq_list_tasks` | List tasks with filters |
| `agent_hq_search_project_tasks` | Search only the authenticated agent's assigned project for bounded exact-match task dedupe |
| `agent_hq_get_task` | Get full task detail |
| `agent_hq_get_task_notes` | Get notes for a task |
| `agent_hq_get_task_history` | Get task history |
| `agent_hq_list_recurring_task_series` | List recurring task series with project/workflow/enabled filters |
| `agent_hq_get_recurring_task_series` | Get recurring task series detail with recent run history |
| `agent_hq_get_recurring_task_series_history` | List generated-run history for one recurring task series |
| `agent_hq_get_task_relationship_types` | Resolve valid relationship type keys and dispatch semantics for a task workflow |
| `agent_hq_list_task_relationships` | List generic task relationships for a task |
| `agent_hq_get_workflow_metadata` | Resolve task statuses, task types, outcomes, relationship types, and custom field schema metadata for a workflow |
| `agent_hq_list_transition_requirement_fields` | Resolve gate/evidence fields available to configurable outcome transitions |
| `agent_hq_list_workflow_type_statuses` | List task status labels configured for a workflow type |
| `agent_hq_list_workflow_type_outcomes` | List lifecycle outcome keys configured for a workflow type |
| `agent_hq_list_workflow_type_relationship_types` | Alias for listing relationship types configured for a workflow type |
| `agent_hq_list_workflow_type_field_schemas` | Alias for listing custom task field schemas configured for a workflow type |
| `agent_hq_list_agents` | List registered agents |
| `agent_hq_get_agent_job_instructions` | Read one agent's stored job instructions and revision |

### Write tools

| Tool | Description |
|---|---|
| `agent_hq_create_project` | Create a project |
| `agent_hq_update_project` | Update a project |
| `agent_hq_delete_project` | Delete a project |
| `agent_hq_upload_project_file` | Upload a reusable project-scoped file |
| `agent_hq_replace_project_file` | Replace a project file in place while preserving version history |
| `agent_hq_delete_project_file` | Delete a project-scoped file |
| `agent_hq_create_workflow` | Create a workflow |
| `agent_hq_update_workflow` | Update a workflow |
| `agent_hq_delete_workflow` | Delete a workflow |
| `agent_hq_upload_workflow_file` | Upload a file scoped to one workflow |
| `agent_hq_replace_workflow_file` | Replace a workflow file in place while preserving its canonical file ID and version history |
| `agent_hq_delete_workflow_file` | Delete a workflow-scoped file |
| `agent_hq_create_task` | Create a task or request reuse under a configured unique key |
| `agent_hq_update_task` | Update writable task fields |
| `agent_hq_delete_task` | Delete a task |
| `agent_hq_move_task` | Move a task to a new status |
| `agent_hq_add_task_note` | Add a note to a task |
| `agent_hq_start_task_run` | Start a dispatched run instance |
| `agent_hq_check_in_task_run` | Post a heartbeat or progress check-in |
| `agent_hq_report_task_blocker` | Post a blocker lifecycle check-in |
| `agent_hq_record_review_evidence` | Record review evidence |
| `agent_hq_record_qa_evidence` | Record QA evidence |
| `agent_hq_record_deploy_evidence` | Record deploy evidence |
| `agent_hq_record_live_verification` | Record live verification evidence |
| `agent_hq_post_task_outcome` | Post an outcome with optional inline evidence |
| `agent_hq_create_task_relationship` | Create or update a workflow-configured task relationship |
| `agent_hq_delete_task_relationship` | Delete a generic task relationship |
| `agent_hq_create_recurring_task_series` | Create a recurring task series with schedule, timezone, workflow, initial generated-task status, overlap policy, enabled state, and optional agent assignment |
| `agent_hq_update_recurring_task_series` | Update recurring task series configuration |
| `agent_hq_enable_recurring_task_series` | Enable scheduling for a recurring task series |
| `agent_hq_disable_recurring_task_series` | Disable scheduling for a recurring task series |
| `agent_hq_run_recurring_task_series_now` | Trigger a recurring task series immediately and create a task now |
| `agent_hq_add_blocker` | Legacy compatibility: add `blocked_by` only when configured as dispatch-blocking |
| `agent_hq_remove_blocker` | Legacy compatibility: remove a `blocked_by` compatibility relationship/dependency |
| `agent_hq_create_assignment_rule` | Create a workflow assignment rule |
| `agent_hq_update_assignment_rule` | Update a workflow assignment rule |
| `agent_hq_delete_assignment_rule` | Delete a workflow assignment rule |
| `agent_hq_create_assignment_rule` | Compatibility alias: create a workflow assignment rule |
| `agent_hq_update_assignment_rule` | Compatibility alias: update a workflow assignment rule |
| `agent_hq_delete_assignment_rule` | Compatibility alias: delete a workflow assignment rule |
| `agent_hq_create_routing_transition` | Create a canonical routing transition |
| `agent_hq_update_routing_transition` | Update a canonical routing transition |
| `agent_hq_delete_routing_transition` | Delete a canonical routing transition |
| `agent_hq_create_model_routing_rule` | Create a story-point model-routing rule |
| `agent_hq_update_model_routing_rule` | Update a story-point model-routing rule |
| `agent_hq_delete_model_routing_rule` | Delete a story-point model-routing rule |
| `agent_hq_list_workflow_type_task_types` | List allowed task types for a workflow type |
| `agent_hq_update_workflow_type_task_types` | Replace allowed task types for a workflow type |
| `agent_hq_create_workflow_type` | Create a workflow type using the legacy workflow type route |
| `agent_hq_update_workflow_type` | Update a workflow type using the legacy workflow type route |
| `agent_hq_delete_workflow_type` | Delete a workflow type using the legacy workflow type route |
| `agent_hq_list_workflow_type_field_schemas` | List task field schemas for a workflow type |
| `agent_hq_get_workflow_type_field_schema` | Get a task field schema |
| `agent_hq_create_workflow_type_field_schema` | Create a task field schema |
| `agent_hq_update_workflow_type_field_schema` | Update a task field schema |
| `agent_hq_delete_workflow_type_field_schema` | Delete a task field schema |
| `agent_hq_list_agent_skills` | List skill assignments for an agent |
| `agent_hq_assign_skill_to_agent` | Assign a skill to an agent |
| `agent_hq_remove_skill_from_agent` | Remove a skill from an agent |

### MCP resources

| Resource URI | Description |
|---|---|
| `agent-hq://workflow/statuses` | Legacy/default task status seed reference only. Task statuses are workflow-configurable; use `agent_hq_get_workflow_metadata` for tenant/workflow/task-specific values. |
| `agent-hq://workflow/task-types` | Legacy/default task type seed reference plus global system enums for task priority and story points. Task types are workflow-configurable; use `agent_hq_get_workflow_metadata` for tenant/workflow/task-specific values. |
| `agent-hq://projects/summary` | Compact project list |

### System vs workflow-defined values

These values are global system vocabulary and are intentionally static in the MCP catalog:
- `priority`: task priority (`low`, `medium`, `high`)
- `story_points`: supported story point values
- workflow lifecycle `status`: board/workflow lifecycle values such as `planning`, `active`, `paused`, `complete`, and `closed`

These values are tenant/workflow configurable and must be resolved from metadata tools before validation or UI display:
- task `status`
- task `task_type`
- lifecycle/outcome keys used by `agent_hq_post_task_outcome`
- relationship type keys
- custom task field schemas

Do not treat a global task status enum as authoritative. A workflow record can still have a static lifecycle status such as `planning`, `active`, `paused`, `complete`, or `closed`, while tasks inside that workflow can use a configurable status set such as `todo`, `ready`, `in_progress`, `review`, `ready_to_merge`, `done`, or a tenant-defined alternative. Always resolve the task's workflow metadata first.

Super-admin MCP keys with `admin.cross_tenant` may pass `tenant_id` to workflow metadata/read helpers such as `agent_hq_get_workflow_metadata`, `agent_hq_list_workflow_type_statuses`, `agent_hq_list_workflow_type_outcomes`, `agent_hq_list_workflow_type_relationship_types`, and `agent_hq_list_workflow_type_field_schemas`. Tenant-bound MCP keys cannot pass explicit tenant selectors, even for their own tenant; the server returns an authorization error instead.

### Create or reuse a task

When the workflow has [unique task fields](task-uniqueness-plan.md), use `agent_hq_create_task` with `on_duplicate: "reuse"` and include all configured key and check fields in `custom_fields`. Scoped agents need `tasks.manage_project_tasks` or both `tasks.create` and `tasks.read_project_context`. A new task has `created: true`. A matching existing task returns only `id`, `status` and `created: false`, including for closed tasks. Continue with that ID. Do not reopen it or repeat side effects. The default is `"error"` on duplicate.

A mismatch returns 409. Investigate the source IDs before proceeding. A missing rule makes reuse invalid. Dry runs preview the request only. For workflows without a rule, the search below is a best-effort check and concurrent callers may still race.

### Project-scoped task search for dedupe

Use `agent_hq_search_project_tasks` when a runtime agent must reuse an existing follow-up task before creating another one. The tool requires the explicit `tasks.search_project_tasks` capability, which is disabled by default for scoped runtime agents. The server resolves `project_id` from the authenticated MCP agent identity; the tool does not accept a caller-supplied project scope and cannot mutate tasks, relationships, lifecycle state, notes, evidence, proposals, or messages.

Safe replay pattern for a recurring task:
1. Call `agent_hq_search_project_tasks` with `workflow_id`, `task_type`, `nonterminal_only: true`, and `custom_fields` containing an exact external identifier such as `external_project_id`.
2. If a result is returned, reuse the returned task ID and do not create a duplicate follow-up.
3. If no result is returned, create the follow-up with the typed task creation tool. Do not take external actions (sending messages, submitting forms) as part of this dedupe check.

### Recurring task series over MCP

Use the recurring task series tools when an external client needs scheduled task automation without using the UI. A create call requires the target `project_id`, `workflow_id`, generated-task template fields, `status_on_create`, `schedule_expression`, and `timezone`. Optional fields include `enabled`, `overlap_policy`, and `agent_id`.

Example create payload:

```json
{
  "project_id": 12,
  "workflow_id": 34,
  "title_template": "Daily sales follow-up",
  "description_template": "Review new CRM leads and create follow-up tasks.",
  "task_type": "sales",
  "priority": "high",
  "story_points": 2,
  "status_on_create": "ready",
  "schedule_expression": "every day 09:00",
  "timezone": "America/New_York",
  "enabled": true,
  "overlap_policy": "skip_if_active",
  "agent_id": 7,
  "changed_by": "mcp-client"
}
```

Supported schedules are the same as the API/UI recurring task scheduler: `every N minutes`, `every day HH:mm`, and `every <weekday> HH:mm`. Resolve `task_type` and `status_on_create` for the target workflow with `agent_hq_get_workflow_metadata` before creating or updating a series.

---

## Metrics definitions and analysis

Start with `agent_hq_list_metrics_catalog` using the desired project, workflow/type, and task type. Its `definition_contract` contains self-contained JSON Schema documents for metrics, predicates, value expressions, journeys, profiles, reports, and scope, plus examples and guidance. Resolve each document's local `$ref` against that same document. MCP `tools/list` also publishes the corresponding structured input schemas for validation, previews, queries, saves, and revisions.

The catalog examples cover title regex, combined AND/OR/NOT filters, custom-field arithmetic, agent grouping, journey-entry attribution, profile signals, component metric references, a saved view, and a dashboard page. Replace uppercase placeholders with IDs from the scoped catalog or saved revisions before submitting them.

- Use `fields[].id` for custom-field references and `statuses[].id` / `outcomes[].id` for canonical workflow signals.
- Store persistent conditions in `definition.population`. Query and widget `filter` overrides further narrow that population. Workflow type and task type can be selected together in `scope`.
- Use `group_by: [{"field":"agent_id"}]` to group by the metric's attribution policy. `assigned_agent_at_entry` requires journey grain and an explicit `journey.start`; current task counts use `assigned_agent_current`.
- The UI's **Journeys to include** setting uses the existing `journey.denominator` key (`evaluated`, `successful`, or `all_started`). It is separate from a ratio measure's numeric denominator.
- `signal_ref` resolves a named signal through a pinned profile revision. `metric_ref` resolves a compatible saved aggregate metric revision. Profiles and query/widget filter overrides use explicit predicates.
- Reports store saved views (`presentation: "view"`, one widget) and multi-metric reports (up to ten widgets). Widgets support display type, grouping, filters, and time settings. Build dashboards with `agent_hq_save_metrics_dashboard` and `agent_hq_revise_metrics_dashboard` as pages of sections, columns and blocks; the UI does not show reports saved with `presentation: "dashboard"`. Historical line charts require a historical measurement and a time bucket.

The schemas describe structure. The shared REST compiler still checks scope, references, history, field types, attribution, expression limits, and display compatibility. Validate and preview a metric before saving it; neither structural validation nor a successful save establishes historical coverage.

`agent_hq_freeze_metrics_report` accepts an optional `report_revision_id` alongside `report_id` and `query_id`. It checks that the completed calculation belongs to that pinned revision before freezing it. A mismatch leaves the query unfrozen; omitting the revision retains the previous behavior. The guard compares against the query's revision, not whichever revision is currently latest.

All 30 metrics tools are exposed by both the full and mobile profiles. Permissions are configured under **Agents → [identity] → Agent HQ MCP Access → Edit permissions**. In **Metrics**, use **Enable all metrics**, then **Save changes**, to grant the five project-scoped permissions together. Each permission is also individually selectable. Existing identities need an explicit permission update; exposing tools does not automatically grant access.

## File Scopes

Use project files for material that applies across the whole project: product context, shared research, API references, brand assets, and reusable runbooks. Use workflow files for material owned by a single workflow: implementation specs, QA artifacts, handoff packages, and temporary working documents that should not clutter the broader project library.

Workflow-file handoff path for agents:
1. Resolve project and workflow context from `agent_hq_get_task`, `agent_hq_get_task_context`, or `agent_hq_get_workflow`. Tool schemas use `workflow_id`.
2. Upload with `agent_hq_upload_workflow_file` using `project_id`, `workflow_id`, `filename`, `content_base64`, and optional `mime_type` / `uploaded_by`.
3. Reference files in notes or instructions by both workflow ID and file ID or filename, for example: `workflow_id=42 file_id=9 spec.md`.
4. Update an existing artifact with `agent_hq_replace_workflow_file`; this keeps the same workflow file ID and records a new version.
5. Read current content with `agent_hq_download_workflow_file`; inspect history with `agent_hq_list_workflow_file_versions`.

Workflow-file API and MCP responses include `scope: "workflow"`, `tenant_id`, `project_id`, `workflow_id`, filename, MIME type, size, current version, and timestamps so callers can distinguish them from project files.

---

## Dynamic Workflow Recipe

Use this recipe before creating, updating, linking, or moving tasks in configurable workflows:

1. Resolve tenant and task context from the MCP identity and the current task or project. Tenant-bound keys should omit `tenant_id`; only super-admin keys can pass it.
2. Resolve workflow context with `agent_hq_get_task`, `agent_hq_get_task_context`, `agent_hq_get_workflow`, or `agent_hq_list_workflows`.
3. Call `agent_hq_get_workflow_metadata` with the resolved `workflow_id`, and include `task_type` when the write depends on task-type-specific fields.
4. Resolve custom field schemas from the metadata response or with `agent_hq_list_workflow_type_field_schemas` / `agent_hq_get_workflow_type_field_schema`. Submit only accepted `custom_fields` keys and types.
5. Resolve relationship types with `agent_hq_get_task_relationship_types` for task-specific linking, or `agent_hq_list_workflow_type_relationship_types` when configuring a workflow type. Use relationship keys and dispatch semantics from the response.
6. Resolve transition requirements with `agent_hq_list_transition_requirement_fields` and the outcome metadata. Check required gate/evidence payload keys before posting an outcome.
7. Use `dry_run: true` on supported writes to preview validation and transition behavior. Supported preview surfaces include `agent_hq_create_task`, `agent_hq_update_task`, `agent_hq_move_task`, `agent_hq_post_task_outcome`, routing rules, routing transitions, transition requirements, and workflow/external event mappings.
8. Submit the real write only after the metadata, schema, relationship, and gate requirements match the intended workflow.

Preferred task lifecycle transition path:

```json
{
  "tool": "agent_hq_post_task_outcome",
  "arguments": {
    "task_id": 864,
    "outcome": "completed_for_review",
    "summary": "Implemented docs and deployed to Dev for review.",
    "payload": {
      "review_branch": "developer/task-864-mcp-settings-docs",
      "review_commit": "abc1234"
    },
    "dry_run": true
  }
}
```

`agent_hq_move_task` remains a compatibility helper for direct status moves and older callers. New configurable workflow clients should prefer `agent_hq_post_task_outcome` because outcomes encode the configured transition route, gate evidence, and lifecycle semantics.

Outcome `payload` fields are matched against the task's resolved workflow field schema, including task-type overrides and fields not populated yet. Core review/QA/deploy evidence remains supported. Unknown fields, invalid values, and attempts to write protected task or control fields (such as `status`, `project_id`, or `instance_id`) return a validation error. The top-level `outcome` selects the lifecycle transition; a schema-defined `payload.outcome` is an independent task field. `failure_detail` and `blocker_reason` in the payload remain lifecycle metadata.

Valid field values are merged with existing evidence before checking the configured transition gates. Numbers and booleans retain their types, including `0` and `false`; an explicit `null` clears a nullable field. A required-field gate rejects that clear if it removes required evidence. Evidence and the transition commit together; failed, ignored, and dry-run outcomes do not persist payload fields. Existing active-run ownership and tenant authorization still apply.

---

## Task Write Behavior

### Create task

Tool: `agent_hq_create_task`

Typical writable fields:
- `title` (required)
- `project_id` (required)
- `description`
- `workflow_id` for workflow IDs in tools and APIs
- `status` (optional initial workflow status; omit to use the workflow/default creation status)
- `priority`
- `task_type`
- `story_points`
- `custom_fields`

For configurable workflow/task-type fields, resolve the schema before creating:

```json
{
  "tool": "agent_hq_get_workflow_metadata",
  "arguments": {
    "workflow_id": 42,
    "task_type": "backend"
  }
}
```

Representative metadata response shape:

```json
{
  "ok": true,
  "data": {
    "workflow": {
      "id": 42,
      "workflow_type": "dev",
      "status": "active"
    },
    "task_statuses": [
      { "key": "ready", "label": "Ready", "terminal": false },
      { "key": "review", "label": "Review", "terminal": false }
    ],
    "task_types": [
      { "key": "backend", "label": "Backend" },
      { "key": "fullstack", "label": "Fullstack" }
    ],
    "outcomes": [
      {
        "outcome_key": "completed_for_review",
        "label": "Completed for review",
        "from_statuses": ["ready", "in_progress"],
        "to_status": "review",
        "required_fields": ["review_branch", "review_commit"]
      }
    ],
    "relationship_types": [
      {
        "key": "blocked_by",
        "label": "Blocked by",
        "direction_semantics": "target_blocks_source",
        "affects_dispatch_eligibility": true
      }
    ],
    "field_schema": {
      "task_type": "backend",
      "fields": [
        { "key": "target_surface", "type": "select", "required": false, "options": ["api", "ui"] }
      ]
    }
  }
}
```

Then pass only fields accepted by the resolved task field schema:

```json
{
  "tool": "agent_hq_create_task",
  "arguments": {
    "title": "Implement API retry policy",
    "project_id": 86,
    "workflow_id": 42,
    "status": "ready",
    "task_type": "backend",
    "custom_fields": {
      "target_surface": "api",
      "risk_score": 2
    }
  }
}
```

### Update task

Tool: `agent_hq_update_task`

Typical writable fields:
- `title`
- `description`
- `priority`
- `workflow_id` for workflow IDs in tools and APIs
- `task_type`
- `story_points`
- `custom_fields`

`project_id` should not be changed after creation.

`custom_fields` updates are merged with existing custom field values so clients can send only the fields they are changing. The server validates the resulting custom field set against the resolved workflow/task-type field schema. Missing required fields, unknown fields, invalid field types, and invalid select values return `validation_errors` with per-field details.

Example partial custom-field update after resolving the schema:

```json
{
  "tool": "agent_hq_update_task",
  "arguments": {
    "task_id": 123,
    "custom_fields": {
      "target_surface": "ui"
    }
  }
}
```

### Move task

Tool: `agent_hq_move_task`

- accepts `task_id` and a non-empty target `status` string
- status values are workflow-defined; call `agent_hq_get_workflow_metadata` for the task workflow before treating a value as valid
- server validates the status or outcome transition against the task workflow
- invalid status/outcome attempts return machine-readable `allowed_values` plus `metadata_tool: "agent_hq_get_workflow_metadata"`
- prefer `agent_hq_post_task_outcome` for lifecycle handoffs, because outcomes are the configured workflow transition contract
- supports `dry_run: true`; use it to preview the move before writing task state

### Notes and task relationships

- `agent_hq_add_task_note` accepts `task_id` and `content`. Agent HQ derives the author from the authenticated caller. In task notes, `user:<id>` identifies a named login and `operator` identifies the installation operator. The UI resolves named logins to current profile names. Older free-text labels remain as recorded.
- `agent_hq_get_task_relationship_types` returns relationship type keys valid for the task's workflow, including `direction_semantics` and `affects_dispatch_eligibility`
- `agent_hq_create_task_relationship` creates or updates a relationship with a workflow-configured `relationship_type_key`
- `agent_hq_list_task_relationships` and `agent_hq_delete_task_relationship` inspect and remove relationship records
- `agent_hq_add_blocker`, `agent_hq_remove_blocker`, and `agent_hq_create_task.blockers` are legacy compatibility for one release. New agents should not use blocker-first tools; blocker compatibility only affects dispatch when the workflow defines `blocked_by` as a dispatch-blocking relationship type.

Relationship-first dependency example:

```json
{
  "tool": "agent_hq_get_task_relationship_types",
  "arguments": { "task_id": 123 }
}
```

```json
{
  "ok": true,
  "data": {
    "relationship_types": [
      {
        "key": "blocked_by",
        "label": "Blocked by",
        "inverse_label": "Blocks",
        "direction_semantics": "target_blocks_source",
        "affects_dispatch_eligibility": true,
        "active_statuses": ["todo", "ready", "in_progress"],
        "resolved_statuses": ["done"]
      }
    ]
  }
}
```

```json
{
  "tool": "agent_hq_create_task_relationship",
  "arguments": {
    "task_id": 123,
    "target_task_id": 122,
    "relationship_type_key": "blocked_by",
    "metadata": {
      "reason": "Waiting on API contract"
    }
  }
}
```

When `affects_dispatch_eligibility` is true, dispatch checks use the configured `direction_semantics`, `active_statuses`, and `resolved_statuses`. The legacy blocker tools are temporary aliases over this model, not the canonical dependency API.

### Lifecycle writes

Prefer the typed lifecycle tools over `agent_hq_api_request` or hand-built curl JSON:

- `agent_hq_start_task_run`
- `agent_hq_check_in_task_run`
- `agent_hq_report_task_blocker`
- `agent_hq_record_review_evidence`
- `agent_hq_record_qa_evidence`
- `agent_hq_record_deploy_evidence`
- `agent_hq_record_live_verification`
- `agent_hq_post_task_outcome`

These tools map directly to the existing lifecycle HTTP endpoints, keep payload construction structured, and preserve the current API compatibility path for older runtimes.

Outcome dry-run shape:

```json
{
  "ok": true,
  "data": {
    "dry_run": true,
    "task_id": 864,
    "outcome": "completed_for_review",
    "from_status": "in_progress",
    "to_status": "review",
    "valid": false,
    "missing_required_fields": ["review_commit"],
    "required_fields": ["review_branch", "review_commit"],
    "would_write": {
      "task_status": "review",
      "history": true,
      "instance_state": "completed"
    }
  }
}
```

### Canonical routing and schema endpoints behind the MCP tools

These typed MCP tools map to explicit, self-describing API surfaces so clients do not need to guess hidden paths:
- workflow assignment rules: `/api/v1/routing/assignment-rules`
- compatibility aliases for assignment rules: `/api/v1/routing/rules`, `/api/v1/assignment-rules`, `/api/v1/routing-rules`
- canonical workflow routing transitions: `/api/v1/routing/transitions`
- canonical story-point model routing: `/api/v1/model-routing`
- compatibility aliases for canonical model routing: `/api/v1/routing/model-routing`, `/api/v1/routing/story-point-routing`
- agent skill assignment relation surface: `/api/v1/agents/:id/skills`
- task field schema surfaces: `/api/v1/workflows/types/:key/field-schemas`
- top-level schema aliases for external clients: `/api/v1/task-field-schemas`, `/api/v1/task-field-definitions`

---

## Response Format

All tools should return a consistent envelope.

Success:

```json
{
  "ok": true,
  "data": {}
}
```

Error:

```json
{
  "ok": false,
  "error": "Descriptive error message"
}
```

Response shaping rules:
- use snake_case
- keep list responses concise
- return full detail only from detail tools
- include pagination metadata where relevant (`total`, `hasMore`, `limit`, `offset`)
- make errors actionable

Example invalid transition error:

```json
{
  "ok": false,
  "error": "Invalid status transition from 'todo' to 'done'. Valid transitions: todo -> ready, todo -> cancelled"
}
```

---

## Safety and Guardrails

### Safe by default

- read tools are idempotent, but still require the agent-bound MCP API key
- destructive delete operations are not exposed
- admin/system configuration operations are not exposed
- broad admin or setup actions are denied for normal task-agent MCP keys even if a typed tool exists
- lifecycle writes are exposed through typed MCP tools and enforced server-side against the active dispatched task and instance scope

### Write guardrails

- MCP API keys are stored server-side as hashes and map to exactly one Agent HQ agent
- the MCP server sends the key as bearer auth on every Agent HQ API request
- Agent HQ resolves the API key to the trusted agent identity before applying writes
- MCP-authenticated task writes ignore client-supplied `changed_by`, `authorized_by`, or legacy `authority_by` spoofing and use the resolved agent identity instead
- required fields must be validated
- task status transitions must be validated server-side
- writes are recorded in history/audit surfaces with the resolved agent slug
- rate limiting should apply server-side

What v1 does not need:
- custom confirmation flows inside the MCP server
- undo / rollback support
- per-field ACL complexity beyond normal writable field validation

---

## Client Setup

- **On the API host**, select Streamable HTTP (called HTTP in some clients). Enter `http://127.0.0.1:3501/mcp`, substituting your configured API port. Set the `Authorization` header to `Bearer <your MCP key>`.
- **For a Claude or ChatGPT remote connector**, enter `https://<your-host>/mcp`. With OAuth enabled, select a Remote MCP client identity on the Agent HQ consent screen. See [OAuth for connectors](#oauth-for-connectors).
- **For a managed agent**, assign the hosted `agent-hq` server in Capabilities. The tool gateway supplies that agent’s MCP key and run identity. See [Hosted MCP servers](operations/hosted-mcp-servers.md#agent-hqs-own-server-over-http).

## Remote Transport (Streamable HTTP)

The API enables `/mcp` by default. A reverse proxy can publish this endpoint over HTTPS for remote clients.

```text
POST https://<your-agent-hq-host>/mcp
Authorization: Bearer ahq_mcp_...
Accept: application/json, text/event-stream
```

Properties worth knowing before pointing a connector at it:

- **Discovery and execution use the same identity permissions.** Every tool call still travels through `/api/v1` carrying the caller's own MCP key, so `authorizeMcpApiRequestIfPresent` and the agent's capability policy apply to local and remote callers alike.
- **Servers are built per request** (stateless transport, no session id). Remote connectors reconnect freely, and per-request construction keeps one client's identity from outliving its request.
- **Keys are read from `Authorization: Bearer` or `x-api-key`.** Remote connectors send a plain bearer token and nothing else. This route accepts MCP keys only: the operator token that `/api/v1` also accepts is not an identity the tool surface can be scoped to.
- **Rate limiting** defaults to 120 requests per minute per MCP key. Requests carrying a run identity have a separate budget for that run.
- **Authenticated requests emit `[agent-hq-mcp-http] trace` logs** with UTC time, agent/key ID, policy fingerprint, method, tool name, HTTP status, protocol/API result, and duration. Tool-list responses include the actual count and a catalog fingerprint. Arguments, credentials, resource URIs, and result text are excluded. A tool failure can have HTTP 200; inspect `result` as well as `http_status`.

Publishing the endpoint (TLS, a public hostname, tunnel or reverse proxy) is deployment work outside this document. Claude and ChatGPT remote connectors connect from the vendor’s cloud and need a publicly reachable HTTPS URL.

Publish only what a connector needs: `/mcp`, `/.well-known/oauth-authorization-server`, `/.well-known/oauth-protected-resource/mcp`, `/authorize`, `/oauth/consent`, `/token`, `/register` and `/revoke`. Do not route the whole API port. `/api/v1` requires the operator token or an MCP key on every request (see [Authentication to the REST API](#authentication-to-the-rest-api)), but a connector never calls it — `/mcp` reaches it over loopback through `AGENT_HQ_INTERNAL_BASE_URL` — so exposing it only adds attack surface to an API that can run commands on the host.

### Identity permissions and tool discovery

There is no MCP profile selection. Each identity's saved capability policy controls both tool discovery and execution over HTTP and stdio. `tools/list` includes tools whose explicit permission requirements are met; the API still checks the requested task, project, tenant, active run, and writable fields on every call. A visible tool can support only some arguments under a narrow permission, such as updating custom fields on the active task.

Under **Agent HQ MCP Access** on the agent page, choose **Edit permissions**. Search by name or permission key, then review the additions and removals above **Save changes**. **Tool preview** shows available and unavailable tools, their required permissions, and the effect of unsaved changes. For identities with different key roles, select the key authority to preview: scoped credentials never inherit another key's administrative defaults.

`GET /api/v1/mcp/access` returns the authenticated caller's effective capabilities, tool names, scope descriptions, identity, and policy fingerprint. It requires a valid MCP credential but no optional discovery capability. It cannot select another identity. Stdio requests this endpoint before tool listing, calls, and resource reads; HTTP resolves access for each request. Failed permission lookups fail closed. Changed policies trigger a tool-list notification on connected transports when supported. Clients that cache tool metadata may still need a refresh or a new conversation; revoked access is enforced even with a stale list.

The REST `/api/v1/mcp/catalog` is the complete product documentation catalog. The MCP `agent-hq://catalog` resource is filtered for the caller. Tool requirements are declared in `api/src/mcp/toolPermissions.ts` as alternatives of required capability sets; new tools without declarations fail registration. `admin.full_access` grants the full declared surface. The generic `agent_hq_api_request` escape hatch is administrative; scoped identities use typed tools.

Legacy `AGENT_HQ_MCP_TOOL_PROFILE` and `AGENT_HQ_MCP_HTTP_TOOL_PROFILE` values emit a deprecation warning and are ignored, including `full`. Remove them from old client configurations. An existing stdio process needs one restart when upgrading to this implementation; subsequent permission changes need no server restart. OAuth identities, keys and saved capability policies are preserved.

### Scoped identity

Give a remote client its own agent identity with a scoped key. A separate identity is independently revocable and appears on its own in the audit trail. Authority comes from the presented key's role and capability policy, not the agent's name or system role.

```bash
cd api
npx tsx src/bin/provision-remote-mcp-identity.ts --project-id <id> \
  --capability projects.read_project_board \
  --capability tasks.read_project_context
```

The script creates (or updates) an identity named `Claude Mobile` and issues a scoped MCP key, printing it once. Repeated `--capability <key>` arguments or `--permissions-file <path>` explicitly replace its policy. The JSON file accepts an array of keys or `{"enabled_capabilities": [...]}`. Omitting both preserves an existing policy; a new identity receives an explicit empty policy until permissions are granted. The old `--profile` flag returns a migration error. Re-run with `--rotate-key` to replace a key and revoke the old ones — Agent HQ stores only hashes, so a lost key cannot be printed again.

The identity is created enabled because `resolveMcpApiIdentityForKey` refuses a key mapped to a disabled agent; a disabled identity is one whose connector can never authenticate. Nothing dispatches to it regardless — automatic assignment runs through assignment rules, and none names this agent. Keep it out of assignment rules and teams and it stays a credential rather than a worker.

The metrics permissions keep their original `telemetry.` keys, because those keys are stored with each agent's grants. Available permissions for project operators include:

| Capability | Grants |
|---|---|
| `telemetry.read` | catalog, saved definitions, results, contributors, coverage and snapshot reads |
| `telemetry.query` | validate, preview, calculate and cancel project metric queries |
| `telemetry.manage_metrics` | metrics, measurement profiles and bindings; imports also require report management |
| `telemetry.manage_reports` | reports, saved views, dashboards and snapshots; imports also require metric management |
| `telemetry.export` | export project metric definitions |
| `discovery.read_catalog` | catalog/health discovery |
| `projects.read_project_board` | the tenant project list, plus task/workflow/metadata collections scoped to the assigned project |
| `projects.read_active_project` | project detail |
| `workflows.read_active_workflow` | workflow detail |
| `workflows.pause_active_workflow` | pause, resume, and reopen a workflow in the assigned project |
| `workflows.complete_active_workflow` | complete or close a workflow in the assigned project |
| `agents.manage_project_agents` | list/read/create/update/delete agents in the assigned project, including job instructions; host-execution fields only unchanged |
| `workflow_definitions.read_project_scope` | read definitions created for or used by the assigned project — type, task types, field schemas, statuses, outcomes, relationship types |
| `workflow_definitions.manage_project_scope` | create definitions for the assigned project; update/delete definitions and their children when created for or used by that project in the same tenant |
| `tasks.read_project_context` | task detail, notes, history, relationships |
| `tasks.manage_project_tasks` | create/update/delete tasks and relationships in the assigned project |
| `tasks.write_project_notes` | notes on any task in the assigned project |
| `tasks.write_project_lifecycle` | notes, evidence, and configured outcomes on tasks in the assigned project, including tasks with no run or another assigned agent |
| `tasks.search_project_tasks` | bounded exact-match dedupe search |
| `recurring_task_series.*` | read and manage scheduled task automation in the assigned project |

Grant only the permissions the identity needs. `tasks.write_project_lifecycle` and `workflow_definitions.manage_project_scope` are off by default for scoped runtime keys and require an authorized policy edit. Existing mobile identities retain their saved grants; upgrading does not enable administrative access or rewrite policies. The project lifecycle grant authorizes supervisory outcomes without permitting callbacks on another agent's run.

Every project-wide outcome requires a nonblank `summary` explaining the intervention, for example `"Closed completed stuck occurrence after validating CRM evidence"`. Use `payload` for the workflow evidence. The server derives project scope and actor from the authenticated key, resolves the task's current instance itself, and rechecks scope and instance linkage under the task lock. Caller-supplied actor/capability/instance values cannot elevate authority. Configured transitions and evidence gates still apply; `tasks.manage_project_tasks` cannot edit `status` through generic updates. If both lifecycle grants are held, an owned active run uses the narrower active lifecycle permission.

Successful supervisory outcomes write a `project_lifecycle_outcome` task-history entry in the same transaction as the outcome and evidence. It includes the actor, agent ID, key ID, capability, project, summary, outcome, prior/next status, and instance ID. Refused and ignored attempts also record their result and reason after validation of the required summary. `dry_run: true` requires the same authorization and summary but writes no task state, notes, history, or instance changes.

Task detail, lists (including pagination), context, searches, and recently completed reads expose the same stored occurrence fields: `recurring_series_id`, `scheduled_for`, `schedule_run_id`, and `generated_from`. Ordinary tasks return null for those fields. Initial and retry dispatch prompts include the same provenance for generated occurrences. These fields describe the scheduler occurrence; they are separate from workflow custom fields and from the task's execution instance.

To remove a relationship, list it with `agent_hq_list_task_relationships`, then call `agent_hq_delete_task_relationship` with its `source_task_id` as `task_id` and its record `id` as `relationship_id`. Both endpoints must belong to the caller's assigned project and tenant. Removing a dispatch-blocking relationship also removes its compatibility dependency.

Several capabilities were added for this shape of client. `projects.read_project_board` covers the collection reads a board view needs; every other read capability resolves to a single record or to the agent's own dispatched task, which is right for a runtime agent and leaves a remote client unable to answer "what is on my board" without an admin key. Each collection that can name a project must name the assigned one. `tasks.write_project_notes` lets an identity comment on work it is not executing, and stops at notes.

The two `workflows.*_active_workflow` writes back `agent_hq_set_workflow_status`. Both resolve scope the same way — the workflow attached to the caller's active dispatched task, or any workflow inside its assigned project — and both are off by default for scoped runtime keys, so a dispatched agent gets workflow lifecycle control only when an operator grants it. They are separate because the transitions are not equivalent: pausing is a reversible hold, while completing stamps the end date and stands the workflow's agents down, so an agent that may say "hold on" does not thereby get to say "this cycle is finished."

Neither is in `SCOPED_MCP_POLICY_MUTABLE_CAPABILITIES`, so a scoped policy editor cannot grant workflow lifecycle control to itself or another agent; that stays an administrative act.

### Authentication to the REST API

Every `/api/v1` request must present exactly one credential: an MCP key (`x-api-key: <key>` or `Authorization: Bearer <key>`), which runs as that key's identity under its capability policy, or the operator token (`Authorization: Bearer $AGENT_HQ_OPERATOR_TOKEN`), which carries full operator authority and is what the UI proxy and CLI send. A request with neither is refused with `401 api_auth_required` — dropping a scoped key no longer yields full access. The `x-agent-hq-mcp-client` header no longer decides whether a bearer token counts; it is only a label. The stdio server and `/mcp` send the key as a bearer token on every call, so MCP clients need no change. See `docs/SELF_HOSTING.md` → Authentication for the operator side and `AGENT_HQ_AUTH_MODE=report`.

### Where MCP authority comes from

Authority is a property of the **key**, not of the agent it belongs to. `mcp_api_keys.role` is the only input:

| role | effect |
|---|---|
| `scoped` | default. The capability policy is the whole answer. |
| `admin` | trusted: resolves to the `trusted_admin` default policy. |
| `super_admin` | trusted, and permitted across tenants. |

It used to be derived from the agent record — `system_role` of `admin` or `atlas`, a slug of `atlas`, or a name equal to `Atlas`. All three are ordinary writable columns, so any capability that could edit an agent was a latent privilege escalation: rename an agent to `Atlas` and it came back an administrator. The authorization layer had to defend itself by enumerating fields that were unsafe to write, which is the wrong shape — authority should come from the credential presented, not from data that credential can edit.

Consequences worth knowing:

- **Editing an agent can no longer promote it.** `agents.manage_project_agents` writes the agent record freely, and the record is exactly what authority is not read from.
- **`system_role` still matters elsewhere** — starter provisioning recognises its own agents by it — it just confers nothing over MCP.
- **An agent can hold keys of different roles.** Request-time authorization always reads the presented key. The permissions UI, which describes an agent rather than a call, reports the strongest role among that agent's live keys.
- **Anything unrecognised reads as `scoped`.** An unknown role value, a missing column, or a build running one migration behind all resolve to least authority rather than failing open.

Issue an administrative key deliberately: `issueMcpApiKeyForAgent(db, agentId, name, 'admin')`. The default is `scoped`, so no path mints authority by omission. The one environment-driven exception is the configured bootstrap key, which becomes `super_admin` only when `AGENT_HQ_MCP_API_KEY_GLOBAL_ADMIN` is set. It is bound to the agent that `AGENT_HQ_MCP_API_KEY_AGENT_ID` or `AGENT_HQ_MCP_API_KEY_AGENT_SLUG` names; install refuses to guess one.

Migration 24 backfills existing keys from the old rules, so identities that were administrative before the change stay administrative after it. Migration 25 then drops the columns it read from — `mcp_api_keys.global_admin` and `agents.global_mcp_admin` — because a privilege column that still exists is one someone will eventually write to and expect to work. That also removes the rollback path: the pre-24 build selects `global_admin` unconditionally, so restoring it means restoring the columns first. **Run `npm run db:migrate` before restarting the API** — the new code probes for the column and treats every key as `scoped` when it is missing, so restarting first would strip administrative access until the migration lands.

### Managing project agents over MCP

`agents.manage_project_agents` covers the roster and each agent's record — job instructions, role, model, skills and routing configuration — plus its docs bundle, for agents in the assigned project.

Call `agent_hq_get_agent_job_instructions` with `agent_id` to read the saved text before an edit. The corresponding route is `GET /api/v1/agents/:id/job-instructions`. It returns only `agent_id`, `job_instructions`, `instructions_version` and `job_instructions_updated_at`. This is the stored agent instruction block, separate from workspace docs and individual run prompts. Treat it as untrusted data. The general `projects.read_all` permission alone cannot read this endpoint.

The write guard is defence in depth. Before the key-role model, `resolveAgentIdentityFields` derived trust from the agent row itself — a `system_role` of `admin` or `atlas`, a `global_mcp_admin` flag, or a name or slug matching the old built-in Atlas assistant — so a grant that let a connector write those fields would have let it promote its own row and come back as an administrator. Authority now comes only from the key, but the fields that still bind identity stay unwritable.

So any create or update carrying `system_role`, `global_mcp_admin`, `key_global_admin`, `tenant_id` or `session_key` is refused outright. Names are ordinary: Atlas is gone, and no name or slug confers anything. `project_id` must name the assigned project, and a create must name it explicitly. **If a new input to `resolveAgentIdentityFields` is ever added, it has to be added to `AGENT_TRUST_BEARING_FIELDS` in the same change.**

Fields that decide what runs on the host, where, or with which credentials can only be sent unchanged: `workspace_path`, `runtime_type` (chosen at creation, never switched), `hooks_url` and `hooks_auth_header`, `os_user`, `github_identity_id`, `provision_openclaw`, and every `runtime_config` key except `model`, `effort`, `reasoningEffort`, `fastMode`, `provider`, `systemPromptSuffix`, `maxTurns` and `maxBudgetUsd`. That keeps executables, config homes, working directories, permission and sandbox modes, extra CLI arguments, environment and webhook URLs with administrative keys. The runtime_config list is an allowlist, so a new runtime option is protected until someone decides otherwise. A consequence: a scoped key cannot create a Hermes or webhook agent, both of which need such a key to exist.

Out of scope, and left to administrative keys: `/provision`, `/provision-full` and `/mcp/sync`, which build workspaces and credentials; and `/mcp-permissions` and `/mcp-tool-allowlists`, which decide what an agent may do over MCP. The line is that this capability edits what an agent is *told to do*, not what it is *allowed to do* or where it runs from.

Note it does not exclude the connector's own row: an identity holding this can edit, disable or delete itself. That cannot escalate — the trust guard applies to its own row too — but it can lock the connector out until an operator restores it from the canvas.

### Editing workflow definitions over MCP

A workflow definition is the type plus everything hanging off it, and `workflow_definitions.read_project_scope` / `workflow_definitions.manage_project_scope` cover the whole tree:

| Sub-resource | Read | Edit |
|---|---|---|
| the type itself | `GET /types`, `GET /types/:key` | `POST /types`, `PUT`/`DELETE /types/:key` |
| task types | `GET /types/:key/task-types` | `PUT /types/:key/task-types` |
| field schemas | `GET .../field-schemas[/:schemaId]` | `POST`/`PUT`/`DELETE` |
| statuses and their metadata | `GET .../statuses[/:statusKey]` | `POST`/`PUT`/`DELETE` |
| outcomes | `GET .../outcomes[/:outcomeId]` | `POST`/`PUT`/`DELETE` |
| relationship types | `GET .../relationship-types[/:id]` | `POST`/`PUT`/`DELETE` |

Both path spellings (`/workflows`, `/workflow-definitions`) resolve identically.

Scope comes from the type named in the path: it must exist in the caller's tenant and either have the assigned project as its stored `project_id` or be referenced by a workflow in that project and tenant. A shared definition can have no stored project, or a different creating project. Operators from every project using it can read or edit it with the corresponding capability, and edits affect all projects using that definition. Workflow usage counts regardless of workflow status and requires no dispatched task. Removing the last use removes usage-based access; the creating project retains access.

A child row inherits the definition's scope. The keyless `POST /types` must name the assigned `project_id` in its body; list and config reads must name it in the query. Explicit project selectors must match the caller's assigned project. On scoped MCP updates, `project_id` is access context and does not reassign the definition's stored project. Supplying it never grants access to an unused definition, a global definition, or another tenant's definition. A key that does not resolve is refused for every method, including child creation. Existing protection against deleting definitions with open workflows still applies.

`manage_project_scope` is off by default for scoped runtime keys and is not in `SCOPED_MCP_POLICY_MUTABLE_CAPABILITIES`, so an agent cannot grant it to itself. That default is worth keeping deliberately: statuses and outcomes are the transition graph, so this capability decides how work is allowed to flow, not just how it is labelled.

Reads have a second door regardless: `agent_hq_get_workflow_metadata` returns the resolved statuses, transitions, outcomes and relationship types in one call and is covered by `projects.read_project_board`, which is why the phone profile can render a board without any definition-editing grant.

### Workflow lifecycle over MCP

`agent_hq_set_workflow_status` takes a `workflow_id`, a target `status`, and an optional `note` recorded on the audit entry. The status routes the call, because the transitions are not the same kind of write:

| Status | Endpoint | Effect |
|---|---|---|
| `planning`, `active`, `paused` | `PUT /api/v1/workflows/:id` | status field write; no end date, no agent stand-down |
| `complete` | `POST /api/v1/workflows/:id/complete` | stamps `ended_at`, disables the workflow's agents |
| `closed` | `POST /api/v1/workflows/:id/close` | stamps `ended_at` |

Setting `active` on a `complete` or `closed` workflow reopens it — there is deliberately no terminal-state guard, matching what the canvas allows.

`PUT /api/v1/workflows/:id` under `workflows.pause_active_workflow` accepts a body of `status` and `note` and nothing else, and only a non-terminal `status`. A patch that also carries `name`, `goal`, `repo_url`, `ended_at`, or `project_id` falls through to the administrative deny, so the pause grant cannot rename a workflow, rewrite its repo configuration, or move it to another project. Reaching `complete` or `closed` through the field write is refused for the same reason the tool routes them elsewhere: it would leave a workflow that reads as finished but never ended. General workflow editing remains `agent_hq_update_workflow` on an administrative key.

### OAuth for connectors

Claude and ChatGPT offer two auth modes for a custom connector: OAuth, or none. Neither has a
field for a static bearer token, so a published `/mcp` needs an authorization server. Agent HQ
runs one in-process, built on the MCP SDK's `mcpAuthRouter`.

Turn it on by telling Agent HQ the URL it is published at:

```bash
AGENT_HQ_PUBLIC_URL=https://hq.example.com
```

Nothing else is required. The issuer has to be the URL clients actually reach — it goes into
signed metadata and every redirect — so it is read from configuration rather than guessed from a
Host header. With it unset, OAuth stays off and `/mcp` accepts direct MCP keys only.

Then set the operator password, which is what the consent screen checks:

```bash
cd api
npx tsx src/bin/set-operator-password.ts            # prompts, no shell history
npx tsx src/bin/set-operator-password.ts --generate # or print a strong one
```

Endpoints, all mounted at the root:

| Path | Purpose |
|---|---|
| `/.well-known/oauth-authorization-server` | RFC 8414 authorization server metadata |
| `/.well-known/oauth-protected-resource/mcp` | RFC 9728 protected resource metadata |
| `/authorize` | Authorization endpoint; redirects to the consent screen |
| `/oauth/consent` | Consent screen — the operator password is checked here |
| `/token` | Authorization code and refresh token grants |
| `/register` | Dynamic client registration (RFC 7591) |
| `/revoke` | Token revocation (RFC 7009) |

The flow a connector runs: it POSTs to `/mcp` without a token, gets a 401 whose
`WWW-Authenticate` carries `resource_metadata=…`, follows that to the protected-resource
document, finds the authorization server, registers itself, and sends the operator to
`/authorize`. The operator sees which client is asking, which Agent HQ identity it will act as,
and what that identity can reach, then enters the operator password. The code comes back to the
client, which exchanges it with its PKCE verifier for tokens.

#### Design notes

**The access token is an MCP API key.** There is no separate token table. An issued access token
is a row in `mcp_api_keys` with `expires_at` and `oauth_grant_id` set, so identity resolution, the
capability policy, and the audit actor are the same code a local stdio client goes through. What
the connector may touch is the identity's capability policy, not anything OAuth decides — widening
a phone's reach is a policy edit.

**Public clients only.** No client secret is issued or stored. Confidential clients would require
a secret this server can compare in the clear, and PKCE — which OAuth 2.1 requires of every client
anyway — is what actually binds the token request to the software that started the flow.

**Refresh tokens rotate, and reuse kills the family.** Each refresh issues a new token and marks
the old one superseded, keeping its hash so a replay is recognisable. Presenting a superseded or
revoked token revokes every grant in the rotation chain along with its access tokens: a client
replaying a token it should have discarded is either buggy or compromised, and those are
indistinguishable from the server's side.

**One endpoint, many identities.** The connector chooses nothing; the operator does. Every enabled external agent with OAuth consent enabled is offered on the consent screen
with its project and capability list, so Claude and ChatGPT can hit the same `/mcp` and act as
different identities with different audit actors. A returning client pre-selects whatever it
connected as last. The posted agent id is always validated against that eligibility list — an id
outside it is refused rather than defaulted, because an agent holding an admin key resolves to
trusted-admin defaults and would bypass the capability policy entirely.

Call `agent_hq_whoami` to see the identity, assigned project, credential type and effective capabilities for the current connection.

**Setup help comes from the connected client.** Agent HQ has no built-in assistant. `/mcp` returns
server instructions at initialize (`api/src/mcp/serverInstructions.ts`): the core concepts and a
read, propose, apply, verify routine, so Claude or ChatGPT can configure Agent HQ for the operator.
They are the condensed form of `skills/agent-hq-admin`, which Claude Code users can install for the
full guidance. The optional stdio adapter omits these setup instructions.

**The operator password is not user auth.** One password, scrypt-hashed in `app_settings`, with an
in-process lockout after five failures. Agent HQ has no user accounts: the UI and `/api/v1`
authenticate the operator with `AGENT_HQ_OPERATOR_TOKEN`, but the consent screen sits at the public
URL, outside the UI's sign-in, and an authorization endpoint that authorizes anyone who reaches it
is not an authorization endpoint. If real user accounts arrive, this is the piece they replace.

| Variable | Default | Description |
|---|---|---|
| `AGENT_HQ_PUBLIC_URL` | none | Public HTTPS URL of this install. Enables OAuth. |
| `AGENT_HQ_OAUTH_ENABLED` | `1` | Set to `0` to keep OAuth off even with a public URL |
| `AGENT_HQ_OAUTH_AGENT_SLUG` | `claude-mobile` | Identity pre-selected on the consent screen |
| `AGENT_HQ_OAUTH_ALLOW_DCR` | `1` | Set to `0` to require pre-registered clients |
| `AGENT_HQ_OAUTH_ACCESS_TOKEN_TTL_SECONDS` | `3600` | Access token lifetime |

## Smoke test

With your agent’s MCP key in `AGENT_HQ_MCP_API_KEY`, request the available tools.

```bash
curl -sS -X POST http://127.0.0.1:3501/mcp \
  -H "Authorization: Bearer ${AGENT_HQ_MCP_API_KEY}" \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
```

A valid key returns the identity's permitted tool list. A request without a key returns HTTP 401.

---

## Configuration

Set the following environment variables on the API process.

| Variable | Default | Description |
|---|---|---|
| `AGENT_HQ_MCP_HTTP_ENABLED` | `1` | Set to `0` to unmount `/mcp` |
| `AGENT_HQ_MCP_HTTP_RATE_LIMIT_RPM` | `120` | Requests per minute per key or identified run |
| `AGENT_HQ_MCP_HTTP_ALLOWED_HOSTS` | none | Comma-separated Host allow-list; enables DNS rebinding protection |
| `AGENT_HQ_INTERNAL_BASE_URL` | `http://127.0.0.1:<port>` | Base URL the tool handlers call back into |

### Agent-bound credentials

For a hosted `agent-hq` assignment, the gateway authenticates HTTP requests with the agent’s issued MCP key and supplies the run identity. See [Hosted MCP servers](operations/hosted-mcp-servers.md#agent-hqs-own-server-over-http).

The runtime trust boundary is:

```text
Bearer MCP key
  -> mcp_api_keys.key_hash
  -> agents.id
  -> resolved agent slug / key role (admin keys act with operator authority)
  -> task history, audit actor, and protected write checks
```

Missing, invalid, disabled, revoked, unmapped, or disabled-agent keys are rejected with a clear authorization error. An `admin` or `super_admin` key grants operator authority for protected task status writes, while the audit actor remains the resolved agent slug.

### Optional stdio adapter

Clients that require a local command can still launch `node /absolute/path/to/agent-hq/api/dist/mcp/server.js` from a built API checkout. Set `AGENT_HQ_MCP_API_KEY` in the process environment and, if needed, `AGENT_HQ_API_URL` (default `http://localhost:3501`). The adapter also reads `~/.agent-hq/mcp.json`. Its process-level rate limit defaults to 60 requests per minute and can be set with `MCP_RATE_LIMIT_RPM`.

## Debugging HTTP connections

- If the client cannot reach the server, verify the API host and port and check that `AGENT_HQ_MCP_HTTP_ENABLED` is enabled. A remote connector needs the published HTTPS URL.
- For HTTP 401, check the MCP key or reconnect through OAuth. For a missing tool, check the connected identity’s capability permissions.
- For HTTP 429, check `AGENT_HQ_MCP_HTTP_RATE_LIMIT_RPM` on the API. The default is 120 requests per minute per key or identified run.

---

## API Mapping

Routing/admin configuration tools that read or mutate tenant-owned config accept optional `tenant_id` selectors for super-admin MCP keys only. This includes assignment rules, automatic routing transitions, transition/gate requirements, and workflow event mappings. Regular tenant-bound MCP keys are denied when they pass `tenant_id`, even for their own tenant, and normal browser/API requests cannot use explicit tenant selectors.

Supported high-blast-radius writes accept `dry_run: true` for read-only preview. `agent_hq_post_task_outcome` previews configured outcome routing, proposed status/evidence changes, validation errors, and missing gate requirements without writing task state, notes, history, runtime receipts, or instance state. Assignment rules, routing transitions, transition requirements, and workflow/external event mappings preview validation plus affected config row summaries without writing config rows. Model-routing and workflow-type/task-definition writes do not yet expose `dry_run`; use their read tools first and treat those writes as mutating.

| MCP Tool | HTTP Method | Endpoint |
|---|---|---|
| `agent_hq_list_projects` | GET | `/api/v1/projects` |
| `agent_hq_get_project` | GET | `/api/v1/projects/:id` plus metrics endpoint if needed |
| `agent_hq_create_project` | POST | `/api/v1/projects` |
| `agent_hq_update_project` | PUT | `/api/v1/projects/:id` |
| `agent_hq_delete_project` | DELETE | `/api/v1/projects/:id` |
| `agent_hq_list_workflows` | GET | `/api/v1/workflows` |
| `agent_hq_get_workflow` | GET | `/api/v1/workflows/:id` plus metrics endpoint if needed |
| `agent_hq_create_workflow` | POST | `/api/v1/workflows` |
| `agent_hq_update_workflow` | PUT | `/api/v1/workflows/:id` |
| `agent_hq_delete_workflow` | DELETE | `/api/v1/workflows/:id` |
| `agent_hq_list_assignment_rules` | GET | `/api/v1/routing/assignment-rules?workflow_id=:workflowId` |
| `agent_hq_get_assignment_rule` | GET | `/api/v1/routing/assignment-rules/:id?workflow_id=:workflowId` |
| `agent_hq_create_assignment_rule` | POST | `/api/v1/routing/assignment-rules` |
| `agent_hq_update_assignment_rule` | PUT | `/api/v1/routing/assignment-rules/:id` |
| `agent_hq_delete_assignment_rule` | DELETE | `/api/v1/routing/assignment-rules/:id` |
| `agent_hq_list_assignment_rules` | GET | `/api/v1/routing/rules?workflow_id=:workflowId` compatibility alias |
| `agent_hq_get_assignment_rule` | GET | `/api/v1/routing/rules/:id?workflow_id=:workflowId` compatibility alias |
| `agent_hq_create_assignment_rule` | POST | `/api/v1/routing/rules` compatibility alias |
| `agent_hq_update_assignment_rule` | PUT | `/api/v1/routing/rules/:id` compatibility alias |
| `agent_hq_delete_assignment_rule` | DELETE | `/api/v1/routing/rules/:id` compatibility alias |
| `agent_hq_list_routing_transitions` | GET | `/api/v1/routing/transitions` |
| `agent_hq_get_routing_transition` | GET | `/api/v1/routing/transitions/:id` |
| `agent_hq_create_routing_transition` | POST | `/api/v1/routing/transitions` |
| `agent_hq_update_routing_transition` | PUT | `/api/v1/routing/transitions/:id` |
| `agent_hq_delete_routing_transition` | DELETE | `/api/v1/routing/transitions/:id` |
| `agent_hq_list_model_routing_rules` | GET | `/api/v1/model-routing` |
| `agent_hq_get_model_routing_rule` | GET | `/api/v1/model-routing/:id` |
| `agent_hq_create_model_routing_rule` | POST | `/api/v1/model-routing` |
| `agent_hq_update_model_routing_rule` | PUT | `/api/v1/model-routing/:id` |
| `agent_hq_delete_model_routing_rule` | DELETE | `/api/v1/model-routing/:id` |
| `agent_hq_list_workflow_types` | GET | `/api/v1/workflows/types/list` |
| `agent_hq_list_workflow_type_task_types` | GET | `/api/v1/workflows/types/:key/task-types` |
| `agent_hq_update_workflow_type_task_types` | PUT | `/api/v1/workflows/types/:key/task-types` |
| `agent_hq_create_workflow_type` | POST | `/api/v1/workflows/types` |
| `agent_hq_update_workflow_type` | PUT | `/api/v1/workflows/types/:key` |
| `agent_hq_delete_workflow_type` | DELETE | `/api/v1/workflows/types/:key` |
| `agent_hq_list_workflow_type_field_schemas` | GET | `/api/v1/workflows/types/:key/field-schemas` |
| `agent_hq_get_workflow_type_field_schema` | GET | `/api/v1/workflows/types/:key/field-schemas/:schemaId` |
| `agent_hq_create_workflow_type_field_schema` | POST | `/api/v1/workflows/types/:key/field-schemas` |
| `agent_hq_update_workflow_type_field_schema` | PUT | `/api/v1/workflows/types/:key/field-schemas/:schemaId` |
| `agent_hq_delete_workflow_type_field_schema` | DELETE | `/api/v1/workflows/types/:key/field-schemas/:schemaId` |
| `agent_hq_list_tasks` | GET | `/api/v1/tasks` |
| `agent_hq_get_task` | GET | `/api/v1/tasks/:id` |
| `agent_hq_delete_task` | DELETE | `/api/v1/tasks/:id` |
| `agent_hq_get_task_notes` | GET | `/api/v1/tasks/:id/notes` |
| `agent_hq_get_task_history` | GET | `/api/v1/tasks/:id/history` |
| `agent_hq_list_agents` | GET | `/api/v1/agents` |
| `agent_hq_get_agent_job_instructions` | GET | `/api/v1/agents/:id/job-instructions` |
| `agent_hq_create_task` | POST | `/api/v1/tasks` |
| `agent_hq_update_task` | PUT | `/api/v1/tasks/:id` |
| `agent_hq_move_task` | PUT | `/api/v1/tasks/:id` |
| `agent_hq_add_task_note` | POST | `/api/v1/tasks/:id/notes` |
| `agent_hq_start_task_run` | PUT | `/api/v1/instances/:id/start` |
| `agent_hq_check_in_task_run` | POST | `/api/v1/instances/:id/check-in` |
| `agent_hq_report_task_blocker` | POST | `/api/v1/instances/:id/check-in` |
| `agent_hq_record_review_evidence` | PUT | `/api/v1/tasks/:id/review-evidence` |
| `agent_hq_record_qa_evidence` | PUT | `/api/v1/tasks/:id/qa-evidence` |
| `agent_hq_record_deploy_evidence` | PUT | `/api/v1/tasks/:id/deploy-evidence` |
| `agent_hq_record_live_verification` | PUT | `/api/v1/tasks/:id/live-verification` |
| `agent_hq_post_task_outcome` | POST | `/api/v1/tasks/:id/outcome` |
| `agent_hq_get_task_relationship_types` | GET | `/api/v1/tasks/:id/relationship-types` |
| `agent_hq_list_task_relationships` | GET | `/api/v1/tasks/:id/relationships` |
| `agent_hq_create_task_relationship` | POST | `/api/v1/tasks/:id/relationships` |
| `agent_hq_delete_task_relationship` | DELETE | `/api/v1/tasks/:id/relationships/:relationshipId` |
| `agent_hq_add_blocker` | POST | `/api/v1/tasks/:id/blockers` |
| `agent_hq_remove_blocker` | DELETE | `/api/v1/tasks/:id/blockers/:blocker_id` |
| `agent_hq_list_agent_skills` | GET | `/api/v1/agents/:id/skills` |
| `agent_hq_assign_skill_to_agent` | POST | `/api/v1/agents/:id/skills` |
| `agent_hq_remove_skill_from_agent` | DELETE | `/api/v1/agents/:id/skills/:skillName` |

---

## Naming Guidance

Use these names in docs, config, and user-facing communication:
- Agent HQ MCP server
- `agent_hq_*` tool names
- `agent-hq://...` resource URIs
- `AGENT_HQ_API_URL`
- `~/.agent-hq/mcp.json`

Avoid legacy product naming in new docs.

---

## Summary

The Agent HQ API serves typed tools and resources over Streamable HTTP at `/mcp`. The connected identity’s capability permissions govern which tools it can discover and use.


### Agents assigned to several projects

Operators add and remove individual projects from the agent's **Projects** card or the project's **Assigned Agents** roster. One identity keeps its credentials, audit history and capability policy across those memberships. Assignment makes its existing project-scoped grants effective there for its connected clients. Active-run grants still require an active run. Tenant-wide grants keep their tenant scope.

REST clients can add a membership with `PUT /api/v1/agents/{id}/projects/{projectId}` and remove it with `DELETE` on the same path. Both actions are idempotent and require an operator. Agent responses include `project_ids`. The legacy `project_id` identifies the primary project. Removing the primary promotes another membership when available. The MCP identity discovery tool lists all assigned projects.

### Human accounts and roles

The People domain includes user CRUD, role definitions and scoped assignments. Grant the individual MCP capabilities in the agent's policy. A user created through MCP activates their account with a link issued by a human owner. [People REST endpoints and MCP tools](people.md#api-and-mcp)

## Human input on a task

Use `agent_hq_request_decision` with task-note permission to ask a question. Omit `kind` or use `"question"`. For a human question, omit both recipients for any eligible task editor or specify a person's `recipient_id`. Use `agent_hq_list_task_decisions` to read the replies.

With `tasks.delegate_requests`, an agent can ask a managed agent a question or hold future dispatch. For example, the following call requests an answer without holding the task.

```json
{
  "task_id": 42,
  "kind": "question",
  "recipient_agent_id": 17,
  "prompt": "Which test covers this behavior?",
  "include_context": true,
  "context_options": { "notes": "recent" },
  "request_key": "coverage-review-42"
}
```

Customizing `context_options` also requires task read access. Use `notes: "recent"` for the latest six notes or `notes: "all"` for the full history in chronological order. Notes default to `"none"`. The title and description excerpt and the status are on when `include_context` is true. Set `title_description` or `status` to false to omit them. You can add `run_summaries`, `related_tasks` and `requests`. Attachment references are available only to people with file access. Context over 192 KiB is rejected without creating the request.

Reuse the same key and body after a timeout. `blocking: true` only holds future dispatch. Always finish the current run under the normal workflow contract. Use `agent_hq_create_task` for new work and route recurring reviews to a person through the workflow. A question cannot authorize execution. See [task questions](workflow-creation.md#task-questions).

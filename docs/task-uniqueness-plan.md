# Unique task fields

Use a rule when different callers can create the same logical task. A search can miss a concurrent insert. The database enforces a single task for the configured key, even when callers race or a client retries after losing the response.

Rules start disabled. Configure one rule per tenant, workflow type and task type. Every existing and future workflow of that type inherits it. **Each workflow enforces the key independently.** For example, two Support workflows can each have a ticket numbered 500. A retry for ticket 500 in one workflow can only reuse a task from that workflow.

| Workflow | Task type | Unique key | Check on reuse |
|---|---|---|---|
| Support | ticket | provider + ticket_number | account |
| Agency Lead Generation | proposal | proposal_id | crm_lead_id |
| Operations | recurring check | Disabled | None |

## Edit fields in the table

Go to **Workflow Definitions → Task Fields**. Default fields apply to every task type. A task-type schema can add fields or override a default by using the same code. Select the pencil beside a scope to edit all of its fields in the table. Filters pause until you save or cancel.

Each row shows the field code, label, type, required and system flags, options or limits, and help text. For a select field, enter one option per line. Commas inside an option are preserved. For a number field you can set a minimum and require whole numbers. **Save schema** saves all rows in that scope. Removing a row takes effect on save.

Use the **Uniqueness** dropdown beside a saved field in its task type’s rows. Choose **Unused**, **Unique key** or **Check on reuse**. A default field appears as **Inherited** in each type that uses it. Set its role on those rows independently. **By rule** marks a field that becomes required through the rule. The preview and apply controls appear when you change a role.

## Configure and review

1. Back up PostgreSQL. Apply migrations through 76 using the migration service or `npm run db:migrate` from the built API. Migration 75 converts matching instance rules into one definition and backfills any newly covered workflows. Conflicting definitions, invalid identities, collisions inside one workflow or incompatible enabled schedules abort the upgrade without merging tasks. Resolve them with the previous release before retrying. Migration 76 adds URL and multiline text support and removes the previous size limit on key and check values.
2. In **Workflow Definitions**, select the workflow type and open **Task Fields**. Use the row for the intended task type. Every custom field type works in either role, including URL and multiline text (textarea).
3. Choose up to eight **Unique key** fields. Together they identify one task. Choose up to eight *other* fields for **Check on reuse**. Use stable values. Each selected field becomes mandatory on creation and immutable in this scope. A wrong account for a known ticket, for example, must produce a conflict.
4. Select **Preview changes**. Review invalid records, duplicate groups, groups with inconsistent check values and up to twelve example task IDs. Closed tasks count. Resolve conflicts explicitly. Agent HQ never merges, reopens or deletes history during activation.
5. Select **Apply rule**. Agent HQ briefly blocks task writes while it rechecks the preview and backfills the derived keys in one transaction. A changed selection, schema, rule or set of matching identities requires a fresh preview. Lock acquisition times out after three seconds. Retry during quieter traffic if necessary.
6. Confirm the saved key, then enable reuse in each writer. Keep recovery schedules on their own task type. Recurring templates cannot supply a fresh custom ID per occurrence, so an enabled template and a unique rule cannot share the same workflow type and task type.

Text, multiline text and URLs must match exactly, including case, spaces, line breaks and leading zeroes. A trailing slash or a different query parameter order changes a URL’s value. With a URL as the only key, that creates a different task. With a URL as a check, it blocks reuse of a matching key. Use a consistent URL format across writers.

Blank values are invalid. Numbers compare numerically. Booleans use JSON true or false. Select values must match an allowed option. Long keys and checks are supported within the usual task request limits.

## API and MCP

Workflow configuration requires operator access or the applicable project workflow-definition read or manage permission. The resource is `/api/v1/workflows/types/{key}/task-uniqueness/{taskType}`. Use the workflow type key in place of the former instance ID. For definitions spanning multiple projects, preview and apply require operator access.

- **GET** returns all resolved fields and current `key_fields` and `check_fields`. Omit the final task type segment to list all saved rules for the definition.
- **POST** to the resource with `/preview` appended accepts `{"key_fields":["provider","ticket_number"],"check_fields":["account"]}`. Inspect `can_apply`, `workflow_count`, `task_count`, `invalid_count`, `duplicate_groups`, `inconsistent_groups` and `example_ids`.
- **PUT** to the resource accepts the same arrays plus the returned `preview_token`. A conflict or stale token returns 409. Refresh before retrying.

For `POST /api/v1/tasks` or `agent_hq_create_task`, send a normal valid create request. For example, with the Support rule above, send the following data using your own project and workflow IDs.

```json
{
  "project_id": 7,
  "workflow_id": 42,
  "task_type": "ticket",
  "title": "Investigate delivery delay",
  "custom_fields": { "provider": "partner", "ticket_number": "001", "account": "north" },
  "on_duplicate": "reuse"
}
```

| HTTP | Meaning |
|---|---|
| 201 | New task with `created: true`. Only the winner creates history and relationships and can trigger dispatch. |
| 200 | Existing task with matching check fields. The response contains only `id`, `status` and `created: false`. Treat it as success even after closure. |
| 400 | Invalid input, missing identity or reuse requested without a rule. |
| 403 | Insufficient permissions. Scoped reuse requires task creation and project task read access or project task CRUD. |
| 409 | Duplicate with the default `on_duplicate: "error"`, conflicting check values or an attempt to change a protected value. Investigate before retrying. |

Reuse ignores differences in title, description, status, assignment, blockers and other ordinary data. It never changes the existing task or authorizes an external action. MCP dry runs only show the request. A client with an uncertain response can repeat the same valid reuse request. Keep a fallback for requests that never reach Agent HQ.

## Changes and rollback

Closing or archiving a task preserves its key. Hard deletion releases it. A workflow or type move derives the destination key in the same write. A collision aborts the move. Moving to an unconfigured type clears the key. Disable the affected rules before removing a task type, changing a protected field's validation or moving the workflow to another project or definition.

To disable enforcement, switch writers back to ordinary creation with a preflight search first. Mark all fields **Unused**, preview, then select **Disable rule**. The API equivalent uses two empty arrays. This clears derived keys and leaves tasks intact. Keep the migration installed. To change a key, preview the replacement and apply it atomically.

For the Agency example, the drafters request immediate review after verifying each CRM draft. The hourly recovery sweep uses the same key and check field. Keep approval and submission separate. Track created, reused, conflicting and recovered handoffs plus the time from draft to review task. The rule prevents duplicates but cannot guarantee delivery after an upstream outage.

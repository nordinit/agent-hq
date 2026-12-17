# Unique task fields

Use a rule when different callers can create the same logical task. A search can miss a concurrent insert. The database enforces a single task for the configured key, even when callers race or a client retries after losing the response.

Rules start disabled. Each applies to one tenant, project, workflow **instance** and task type. Two workflows that share a definition can have different rules. The following examples are operator choices.

| Workflow | Task type | Unique key | Check on reuse |
|---|---|---|---|
| Support | ticket | provider + ticket_number | account |
| Agency Lead Generation | proposal | proposal_id | crm_lead_id |
| Operations | recurring check | Disabled | None |

## Edit fields in the table

Go to **Workflow Definitions → Task Fields**. Default fields apply to every task type. A task-type schema can add fields or override a default by using the same code. Select the pencil beside a scope to edit all of its fields in the table. Filters pause until you save or cancel.

Each row shows the field code, label, type, required and system flags, options or limits, and help text. For a select field, enter one option per line. Commas inside an option are preserved. For a number field you can set a minimum and require whole numbers. **Save schema** saves all rows in that scope. Removing a row takes effect on save.

Choose a workflow and task type above the table to see their combined schema. Use the **Uniqueness** dropdown beside each saved field code to select **Unused**, **Unique key** or **Check on reuse**. The dropdown also works while editing the schema. Save new fields before assigning roles. Choose **All task types** to return to the full schema list. The scope column shows which definition supplies each field. **By rule** in the Required column means a field is optional in the shared schema and required by your selected rule. Preview and apply the rule separately.

## Configure and review

1. Back up the database before upgrading. Apply migration 74 through the standard migration service or run `npm run db:migrate` from the built API. Deploy the matching API and UI. No rules or business fields are seeded.
2. In **Workflow Definitions → Task Fields**, select the workflow by project and ID, then its task type. The selector includes text, select, checkbox and number fields from the default schema and any task-type overrides.
3. Choose up to eight **Unique key** fields. Together they identify one task. Choose up to eight *other* fields for **Check on reuse**. Use stable values. Each selected field becomes mandatory on creation and immutable in this scope. A wrong account for a known ticket, for example, must produce a conflict.
4. Select **Preview changes**. Review invalid records, duplicate groups, groups with inconsistent check values and up to twelve example task IDs. Closed tasks count. Resolve conflicts explicitly. Agent HQ never merges, reopens or deletes history during activation.
5. Select **Apply rule**. Agent HQ briefly blocks task writes while it rechecks the preview and backfills the derived keys in one transaction. A changed selection, schema, rule or set of matching identities requires a fresh preview. Lock acquisition times out after three seconds. Retry during quieter traffic if necessary.
6. Confirm the saved key, then enable reuse in each writer. Keep recovery schedules on their own task type. Recurring templates cannot supply a fresh custom ID per occurrence, so an enabled template and a unique rule cannot share the same workflow and task type.

Text comparisons preserve case, spaces and leading zeroes. Blank values are invalid. Numbers compare numerically. Booleans use JSON true or false. Select values must match an allowed option. Keys and check values each have a 1,536-byte limit in PostgreSQL's encoded JSONB representation, including field names and array overhead.

## API and MCP

Workflow configuration requires operator access or the applicable project workflow-definition read or manage permission. The resource is `/api/v1/workflows/{id}/task-uniqueness/{taskType}`.

- **GET** returns eligible fields and current `key_fields` and `check_fields`.
- **POST** to the resource with `/preview` appended accepts `{"key_fields":["provider","ticket_number"],"check_fields":["account"]}`. Inspect `can_apply`, `task_count`, `invalid_count`, `duplicate_groups`, `inconsistent_groups` and `example_ids`.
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

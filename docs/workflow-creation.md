# Workflow creation and human decisions

## Validate a workflow before creating it

An authenticated operator can use `POST /api/v1/workflow-definitions/validate` with a single definition. The first stage is the entry point. All stages must be reachable and have a path to a terminal stage. Omit an agent ID for manual work.

```json
{
  "project_id": 7,
  "name": "Brief review",
  "goal": "Review a client brief",
  "workflow_type": "brief_review",
  "task_type": "brief",
  "stages": [{"key":"review","name":"Review"},{"key":"done","name":"Done","terminal":true}],
  "transitions": [{"from":"review","outcome":"accepted","to":"done","evidence":["summary_url"]}]
}
```

Inspect the returned `normalized` definition, sample paths, warnings and assignments. No worker runs. After approval, send `POST /api/v1/workflows/planning` with `definition` set to that normalized object, the returned `fingerprint` and a new `idempotency_key` of 1–120 characters. Use the same key and body for retries. A successful response gives the original workflow ID and its initial planning status. Activation is a separate action.

A changed definition or assignment requires another review. Reusing a key for different input or creating an existing workflow type returns HTTP 409. Callers without operator access cannot create workflows through this endpoint.

## Ask for human input

On a task, choose **Request input**, select a question, approval or handoff, and optionally select an eligible reviewer. Use **Pending** to respond and **Resolved** to see the history. Task readers can see the request and response. The task notes preserve both. Responses do not launch workers, change status, release holds or satisfy evidence requirements.

- `GET /api/v1/decisions` lists the decisions the signed-in person or operator may see. Use `recipient=me` for a personal account and `status=pending` or `status=resolved` to narrow the results.
- `GET /api/v1/decisions/task/{taskId}` reads one task. Use POST on the same path to request input with `kind`, `prompt`, optional `recipient_id` and a stable `request_key` for retries.
- `POST /api/v1/decisions/{id}/resolve` accepts an authorized human response. If another person has already resolved it, refresh the task before continuing.

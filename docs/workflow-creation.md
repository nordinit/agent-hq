# Workflow creation and task requests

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

## Task requests

Open **Requests → New request** on a task. Task readers can see the request and reply. A named recipient limits who can respond, not who can read it.

| Request | Delivery | What closes it |
| --- | --- | --- |
| Question for a person | Choose an eligible person or any task editor. | An authorized person answers on the task. |
| Question for an agent | A separate managed Codex or Claude Code run uses the agent's published configuration and normal tools. It has no parent task ownership or direct chat history. | The dispatcher records the successful run's final text, up to 4,000 characters. |
| Work | A linked task starts in the source workflow's configured entry state and inherits its task type. Choose a person or an agent routed to that step. | A terminal status on the linked task returns the status and latest note. Check the status to distinguish success from other terminal outcomes. |
| Approval | A human reviews the prompt. | Approve, decline or request changes. This does not authorize execution or satisfy a workflow evidence requirement. |

**Include task context** adds the source title, status and up to 4,000 characters of description. Linked work always identifies its source task. Agent questions may incur usage. They ask the agent to answer without acting and do not change its underlying tool permissions.

**Wait for a response** holds future automatic dispatch on the source task. Running work continues. All blocking requests must close before the next normal dispatch. Workflow state, manual pauses, other dependencies, published profiles and routing still apply. There is no automatic status transition or forced restart. Failed questions remain pending with an error. Cancel and ask again to retry. Cancelling removes the request hold and keeps the linked task or existing run intact.

The dispatcher checks pending requests on its regular pass. Questions for busy agents wait for availability and an active workflow. The next routed task prompt includes up to eight recent requests and responses, with older entries abbreviated. The request history preserves the full stored replies. Existing handoffs retain their complete and decline actions.

### API and permissions

- `GET /api/v1/decisions` lists visible requests. Filter by `recipient=me`, `status=pending` or `status=resolved`.
- `GET /api/v1/decisions/task/{taskId}` reads one task. Signed-in users can add `include_options=1` for eligible agents, available actions and a link to the source of delegated work.
- `POST /api/v1/decisions/task/{taskId}` accepts `kind`, `prompt`, optional `recipient_id` (person) or `recipient_agent_id`, and an optional stable `request_key`. Both `include_context` and `blocking` default to false. Work requires exactly one recipient. The legacy `handoff` kind is still accepted.
- `POST /api/v1/decisions/{id}/resolve` accepts human actions. Only the linked run or task can supply an agent answer or work result. A requester with note access, eligible editor or owner can cancel a question or work request with `{"action":"cancelled"}`.
- People need note permission to ask, assignment permission to target an agent, creation and assignment permissions for work, and edit permission to hold dispatch. Named human replies require the named editor or an owner/operator.
- MCP agents need task-note access. The additional `tasks.delegate_requests` capability enables agent targets, holds and delegation. Work also requires task creation or project task management. Agents cannot resolve requests through the human endpoint.

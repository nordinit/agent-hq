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
| Question for an agent | A separate managed Codex or Claude Code run uses the agent's published configuration and normal tools. The agent uses its configured working directory or agent workspace. Use **View in Chat** on the request to open the recorded run. The source task keeps its current owner. | The dispatcher records the successful run's final text, up to 4,000 characters. |
| Work | A linked task starts in the source workflow's configured entry state and inherits its task type. Choose a person or an agent routed to that step. | A terminal status on the linked task returns the status and latest note. Check the status to distinguish success from other terminal outcomes. |
| Approval | A human reviews the prompt. | Approve, decline or request changes. This does not authorize execution or satisfy a workflow evidence requirement. |

### Run history in Chat

Chat labels assigned work **Task**, an agent question **Request**, and a conversation with the agent **Direct**. Select a request to see its question, source task, status and recorded transcript. If launch failed before any output, the run shows a failure notice. The source task links to the run and the run links back.

The dispatcher records the question prompt using the same context format as task runs. The agent receives the question and the selected snapshot, without taking a task assignment or resuming a direct chat. Its final answer goes back to the request. The transcript is read-only. Ask a follow-up from the source task to choose what to share again. A human approval or reply has no agent run. Linked work follows the normal task route.

**Include task context** starts on when you select a recipient for linked work or ask an agent a question. By default it shares the task ID, title (up to 500 characters), description (up to 4,000 characters) and status. Notes start off. Choose **Customize** to change the fields.

| Task notes | What gets shared |
| --- | --- |
| None | No notes. Use this when the question is self-contained. |
| Recent (last 6) | The newest six notes, oldest first. Useful for a quick update. |
| All notes | Every note on the source task in chronological order, including system and request notes. Useful for tracing earlier decisions. |

You can also select previous run summaries, attachment references (name, type, size and ID only), related tasks in the same workflow, and prior requests and replies. Run summaries require run history access. Attachment references require file access. Request notes can repeat information selected under previous requests.

Open **Preview context** to check the fields and size before sending. If selected content changes, review the refreshed preview and send again. The snapshot is fixed at send time. The request form rejects selections larger than 192 KiB and lets you choose fewer fields. Long histories can increase agent usage.

Linked work always identifies its source task. The snapshot becomes part of the linked task description and is visible to its readers. For an agent question the snapshot goes into the separate run. The question asks the agent to answer without acting and leaves its tool permissions unchanged.

**Wait for a response** holds future automatic dispatch on the source task. Running work continues. All blocking requests must close before the next normal dispatch. Workflow state, manual pauses, other dependencies, published profiles and routing still apply. There is no automatic status transition or forced restart. Failed questions remain pending with an error. Cancel and ask again to retry. Cancelling removes the request hold and keeps the linked task or existing run intact.

Agent questions require active execution approvals for the workflow and the agent runtime, plus a configured working directory or workspace. Agent HQ checks these before saving the request and rechecks them at launch. A project membership alone does not grant execution approval.

The dispatcher checks pending requests on its regular pass. Questions for busy agents wait for availability and an active workflow. The next routed task prompt includes up to eight recent requests and responses, with older entries abbreviated. The request history preserves the full stored replies. Existing handoffs retain their complete and decline actions.

### API and permissions

- `GET /api/v1/decisions` lists visible requests. Filter by `recipient=me`, `status=pending` or `status=resolved`.
- `GET /api/v1/decisions/task/{taskId}` reads one task. Signed-in users can add `include_options=1` for eligible agents, available actions and a link to the source of delegated work.
- `POST /api/v1/decisions/task/{taskId}` accepts `kind`, `prompt`, optional `recipient_id` (person) or `recipient_agent_id`, and an optional stable `request_key`. Both `include_context` and `blocking` default to false. Work requires exactly one recipient. The legacy `handoff` kind is still accepted.
- With `include_context: true`, the optional `context_options` object accepts `title_description` and `status` (default true), `notes` (`none`, `recent` or `all`), and `run_summaries`, `attachments`, `related_tasks` and `requests` (default false). Select at least one field. Omitting `context_options` keeps the original excerpt.
- People with assignment and note permissions can POST the options object directly to `/api/v1/decisions/task/{taskId}/context-preview`. It returns `context`, `bytes` and `digest` without writing a request. Pass the digest as `context_digest` on creation to detect changes (HTTP 409). Oversize selections return HTTP 413.
- `POST /api/v1/decisions/{id}/resolve` accepts human actions. Only the linked run or task can supply an agent answer or work result. A requester with note access, eligible editor or owner can cancel a question or work request with `{"action":"cancelled"}`.
- People need note permission to ask, assignment permission to target an agent, creation and assignment permissions for work, and edit permission to hold dispatch. Named human replies require the named editor or an owner/operator.
- MCP agents need task-note access. The additional `tasks.delegate_requests` capability enables agent targets, holds and delegation. Work also requires task creation or project task management. Agents cannot resolve requests through the human endpoint.

# Workflow creation and task questions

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

<a id="task-requests"></a>

## Task questions

The **Questions** section shows both Pending and Resolved totals across all pages. Cancelled questions appear under Resolved.

On a task, open **Questions → Ask a question**. Choose a person, any task editor, or an eligible agent. Task readers can see the question and answer. Naming a recipient limits who can respond.

- **Ask a person** when you need a one-off decision. An authorized person replies on the task.
- **Ask an agent** for information. A managed Codex or Claude Code run uses the agent’s published configuration, normal tools and configured working directory or workspace. The task keeps its current owner. The dispatcher records the successful run’s final answer, up to 4,000 characters.
- **Create a task** for separate work. Use the normal task form or `agent_hq_create_task`.
- **Route recurring reviews through the workflow**. For example, add an Awaiting review status and a rule assigning that task type and status to a person. A reply to a question cannot grant execution permission or satisfy workflow evidence requirements.

Existing approvals, handoffs and work requests keep their original labels, links and resolution actions. A linked task can still return its final status and latest note. New requests are limited to questions.

### Run history in Chat

Chat labels assigned work **Task**, an agent question **Question**, and a conversation with the agent **Direct**. Use **View in Chat** on a question to see its source task, run status and recorded transcript. If launch failed before any output, the run shows a failure notice. A question answered by a person has no agent run.

The dispatcher uses the same context format as task runs. The agent receives the question and the selected snapshot without taking ownership of the task or resuming a direct chat. The transcript is read-only. Ask a follow-up on the source task to choose what to share again.

### Context and timing

**Include task context** starts on when you ask an agent. By default it shares the task ID, title (up to 500 characters), description (up to 4,000 characters) and status. Notes start off. Choose **Customize** to change the fields.

| Task notes | What gets shared |
| --- | --- |
| None | No notes. Use this when the question is self-contained. |
| Recent (last 6) | The newest six notes, oldest first. Useful for a quick update. |
| All notes | Every note on the source task in chronological order, including system and request notes. Useful for tracing earlier decisions. |

You can also select previous run summaries, attachment references (name, type, size and ID only), related tasks in the same workflow, and prior requests and replies. Run summaries require run history access. Attachment references require file access. Request notes can repeat information selected under previous requests.

Open **Preview context** to check the fields and size before sending. If selected content changes, review the refreshed preview and send again. The snapshot is fixed at send time. The question form rejects selections larger than 192 KiB and lets you choose fewer fields. Long histories can increase agent usage.

The question asks the agent to answer without acting and leaves its tool permissions unchanged.

**Wait for an answer before the next run** holds future automatic dispatch on the source task. Running work continues. All blocking requests must close before the next normal dispatch. Workflow state, manual pauses, other dependencies, published profiles and routing still apply. There is no automatic status transition or forced restart. Failed questions remain pending with an error. Cancel and ask again to retry. Cancelling releases the hold. An agent run already in progress continues.

Agent questions require active execution approvals for the workflow and the agent runtime, plus a configured working directory or workspace. Agent HQ checks these before saving the request and rechecks them at launch. A project membership alone does not grant execution approval.

The dispatcher checks pending requests on its regular pass. Questions for busy agents wait for availability and an active workflow. The next routed task prompt includes up to eight recent requests and responses, with older entries abbreviated. The task history preserves the full stored replies.

### API and permissions

- `GET /api/v1/decisions` lists visible requests. Filter by `recipient=me`, `status=pending` or `status=resolved`. Add `include_options=1` for both status counts across the tasks you can see.
- `GET /api/v1/decisions/task/{taskId}` reads one task. Signed-in users can add `include_options=1` for eligible agents, context access, wait permissions and `counts.pending` and `counts.resolved`. Both counts respect the recipient filter. `total` applies to the selected status.
- `POST /api/v1/decisions/task/{taskId}` accepts `prompt`, optional `recipient_id` (person) or `recipient_agent_id`, and an optional stable `request_key`. Omit `kind` or send `"question"`. Other kinds return HTTP 400. Both `include_context` and `blocking` default to false. Only questions for agents can include a context snapshot.
- With `include_context: true`, the optional `context_options` object accepts `title_description` and `status` (default true), `notes` (`none`, `recent` or `all`), and `run_summaries`, `attachments`, `related_tasks` and `requests` (default false). Select at least one field. Omitting `context_options` keeps the original excerpt.
- People with assignment and note permissions can POST the options object directly to `/api/v1/decisions/task/{taskId}/context-preview`. It returns `context`, `bytes` and `digest` without writing a request. Pass the digest as `context_digest` on creation to detect changes (HTTP 409). Oversize selections return HTTP 413.
- `POST /api/v1/decisions/{id}/resolve` accepts human actions. Only the linked agent run can supply its answer. A requester with note access, an eligible editor or an owner can cancel a question with `{"action":"cancelled"}`.
- People need note permission to ask, assignment permission to target an agent, and edit permission to hold dispatch. Named human replies require the named editor or an owner/operator.
- MCP agents need task-note access. The additional `tasks.delegate_requests` capability enables agent targets and holds. Agents cannot resolve requests through the human endpoint.

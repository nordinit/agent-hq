# Integration events

Open Settings → Integrations and choose New integration for an event-only identity. External agents remain available through Agents. An integration uses a distinct identity kind in the same tenant identity store. Existing client IDs, OAuth grants and MCP policies survive an in-place type conversion. The Integrations directory and its credentials page expose client access separately from event access. Integration identities are ineligible for dispatch and recurring assignments.

## Configuration

Install an independent random key of at least 32 bytes encoded as hex on both hosts. Agent HQ reads the trimmed text from ~/.config/agent-hq/integration-keys/TENANT-SLUG.key or a directory selected by AGENT_HQ_INTEGRATION_KEYS. Limit file access to the service account. Never put keys in a webhook URL. Use HTTPS remotely or HTTP on a local loopback port. In the integration editor, set the direction, project and workflow, task types, event names and permitted evidence. The options are from the integration's perspective. An empty scope grants no events. A whole project includes future workflows.

## Delivery

Agent HQ stores selected applied outcomes and cancellation events in the same transaction as the task change. Each POST has an event_id, version, occurrence time, tenant, project, workflow, task, previous and current statuses, outcome, task type, authoritative run identity when available and filtered evidence. Verify X-HQ-Signature as the hexadecimal HMAC-SHA256 over the UTF-8 prefix `out.TIMESTAMP.` followed by the exact body. TIMESTAMP is X-HQ-Time in Unix seconds. Reject timestamps outside five minutes. Deduplicate by sender and event_id. Persist results before returning 2xx. A delivery failure never moves a task. The delivery worker retries up to ten attempts with exponential delays. View failures and retry under Event activity. A settings revision invalidates earlier pending deliveries. Review failed deliveries before changing settings.

## Incoming events

POST JSON to /integration-events/TENANT/SLUG using the same headers and the prefix `in.TIMESTAMP.`. Supply source equal to the integration slug, event, event_id, task_id and message. The lease service uses its deployment envelope with environment_id, queue_id, lease_id and revision instead of event_id. Only allowed events for matching tasks enter workflow event mappings. The existing MCP route remains for legacy senders. Event authentication grants no general API key. Keep the active-owner check for dev deploy tools under the calling agent's identity.

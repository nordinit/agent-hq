import { tenantPaths, tenantGrants } from '../../extensions/policy';
import type { Request } from 'express';
import { getDb } from '../../db/client';
import { knownOperation } from '../access/operations';
import { stable } from '../execution/authority';

// These handlers resolve the tenant from the authenticated person. Global switches, host
// files, provisioning, credential issuance and executable approvals use separate authority.
const tenantResources = [
  ...tenantPaths,
  /^\/(?:workflow-definitions\/validate|workflows\/planning)$/,
  /^\/artifacts\/(?:tree|file|mkdir|rename|raw)$/,
  /^\/chat\/(?:config|canonical-session\/\d+|sessions(?:\/\d+\/messages)?|agents\/\d+\/(?:send|runtime-transcript|chat-session\/rotate)|instances\/\d+\/(?:send|abort)|attachments(?:\/\d+\/download)?)$/,
  /^\/sessions\/import\/instance\/\d+$/,
  /^\/projects(?:\/\d+(?:\/(?:archive|unarchive|cascade-check|context|jobs|metrics|audit))?)?$/,
  /^\/projects\/\d+(?:\/workflows\/\d+)?\/files(?:\/(?:folders|\d+(?:\/(?:versions|download))?))?$/,
  /^\/workflows(?:\/\d+(?:\/(?:close|complete|metrics|jobs(?:\/\d+)?|team(?:\/apply)?))?)?$/,
  /^\/(?:workflows|workflow-definitions)\/(?:config|workflow-metadata|types(?:\/[\w-]+)*)$/,
  /^\/(?:workflow-types|task-field-definitions|task-field-schemas)(?:\/[\w-]+)*$/,
  /^\/tasks(?:\/(?:search|board|completed-recent|field-schema\/resolve|\d+(?:\/(?:active-owner|context|relationships|relationship-types|notes|blockers|attachments|history|trace|instances|cancel|stop|pause|unpause|reopen|outcome|admin-outcome|review-evidence|qa-evidence|deploy-evidence|live-verification)(?:\/\d+(?:\/download)?)?)?))?$/,
  /^\/context\/publish$/,
  /^\/recurring-task-series(?:\/(?:preview|\d+(?:\/(?:history|preview|enable|disable|run-now))?))?$/,
  /^\/teams(?:\/\d+(?:\/(?:members|tools|mcp-servers|routing-rules|resolution|context-preview)(?:\/(?:\d+|preview))?)?)?$/,
  /^\/agents\/\d+\/(?:projects\/\d+|routing-config|resolution|teams|effective-capabilities|instances|tools|mcp-servers)(?:\/\d+)?$/,
  /^\/(?:routing\/)?(?:model-routing|model-routes|story-point-routing|model-routing-rules)(?:\/\d+)?$/,
  /^\/(?:assignment-rules|routing-rules)(?:\/\d+)?$/,
  /^\/routing\/(?:rules|assignment-rules|config|statuses|transitions|transition-requirements|transition-requirement-fields|graph|trace|audit|preview|workflow-event-mappings|external-event-mappings|agent-contract)(?:\/[\w-]+)?$/,
  /^\/metrics\/(?:catalog|metrics|profiles|reports|dashboards|bindings|snapshots|queries|coverage|settings|backfills|definitions|export|import)(?:\/[\w-]+)*$/,
  /^\/(?:skills(?:\/[\w-]+(?:\/file\/[\w./-]+)?)?|tools(?:\/\d+)?|mcp-servers(?:\/\d+)?)$/,
];

const tenantReads = [
  /^\/sessions(?:\/\d+\/messages)?$/,
  /^\/instances\/\d+\/(?:session-key|activity)$/,
  /^\/(?:stats|logs(?:\/instances)?|providers|provider-connections(?:\/registry)?|instances|execution\/(?:approvals|readiness|presets|operations)|mcp\/catalog)$/,
  /^\/agents(?:\/\d+(?:\/(?:skills|mcp-permissions|mcp-tool-allowlists))?)?$/,
  /^\/context\/(?:runs(?:\/\d+\/mcp-tools)?|(?:agents|tasks)\/\d+)$/,
];

// Capabilities which a named operator can delegate to an agent within its tenant.
export const tenantDelegableCapabilities = new Set([
  'people.read', 'people.manage', 'people.roles_manage', 'projects.read_all', 'tools.read',
  'tools.register', 'tools.assign', 'discovery.read_catalog', 'telemetry.read', 'telemetry.query',
  'telemetry.manage_metrics', 'telemetry.manage_reports', 'telemetry.export',
  'tasks.read_active_context', 'tasks.read_project_context', 'tasks.search_project_tasks',
  'tasks.write_active_custom_fields', 'tasks.write_active_lifecycle', 'tasks.write_project_lifecycle',
  'tasks.create', 'tasks.manage_project_tasks', 'tasks.write_project_notes',
  'routing_rules.read_project_scope', 'routing_rules.manage_project_scope', 'routing_transitions.manage_project_scope',
  'projects.read_active_project', 'projects.read_project_board', 'projects.list_upload_assigned_files', 'projects.manage_active_files',
  'workflows.read_active_workflow', 'workflows.pause_active_workflow', 'workflows.complete_active_workflow',
  ...tenantGrants, 'workflow.read_active_configuration', 'workflow.analyze_routing_graph', 'workflow.edit_routing_config',
  'workflow.manage_model_routing', 'workflow_definitions.read_project_scope', 'workflow_definitions.manage_project_scope',
  'recurring_task_series.read_project_scope', 'recurring_task_series.manage_project_scope',
  'transition_requirements.manage_project_scope', 'external.write_task_events', 'external.manage_project_task_events',
  'mcp_capability_policies.read',
]);

// Agent fields a named operator may change. Runtime type, workspace path, session key, OS user,
// GitHub identity and the gateway's auth header stay with the installation operator. Every
// profile field here still holds the agent at Approvals until the installation operator approves.
export const tenantEditableAgentFields = new Set([
  'name', 'role', 'enabled', 'status', 'project_id', 'model', 'job_instructions', 'skill_names',
  'preferred_provider', 'provider_connection_id', 'hooks_url',
  'timeout_seconds', 'startup_grace_seconds', 'heartbeat_stale_seconds', 'runtime_config',
]);

// runtime_config keys a named operator may change. Every other key (binaries, working
// directories, credential homes, sandbox, approval and permission settings, env, extra
// arguments) decides what runs on the host and must stay as stored.
export const tenantEditableRuntimeConfigKeys = new Set([
  'model', 'effort', 'reasoningEffort', 'maxTurns', 'maxBudgetUsd', 'fastMode', 'systemPromptSuffix',
]);

function configObject(value: unknown): Record<string, unknown> | null {
  let parsed = value;
  if (typeof value === 'string') {
    try { parsed = JSON.parse(value); } catch { return null; }
  }
  if (parsed == null) return {};
  return typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
}

/** True when `next` changes only the runtime_config keys a named operator may change. */
export async function tenantRuntimeConfigEditAllowed(agentId: number, tenantId: number, next: unknown): Promise<boolean> {
  if (next === undefined) return true;
  const row = await getDb().get('SELECT runtime_config FROM agents WHERE id = ? AND tenant_id = ?', agentId, tenantId) as
    { runtime_config: unknown } | undefined;
  if (!row) return false;
  const before = configObject(row.runtime_config), after = configObject(next);
  if (!before || !after) return false;
  return [...new Set([...Object.keys(before), ...Object.keys(after)])].every(key =>
    tenantEditableRuntimeConfigKeys.has(key) || stable(before[key] ?? null) === stable(after[key] ?? null));
}

export async function tenantOperatorAllowed(req: Request): Promise<boolean> {
  if (!req.person?.tenant_operator) return false;
  const tenantId = req.person.tenant_id;
  const body = req.body ?? {};
  const selectors = [req.get('x-tenant-id'), req.get('x-agent-hq-tenant-id'), req.query.tenant_id,
    req.query.company_id, body.tenant_id, body.company_id];
  if (selectors.some(value => value !== undefined && String(value) !== String(tenantId))) return false;

  const path = req.path.replace(/\/+$/, '');
  if (!knownOperation(req.method, path)) return false;
  const read = req.method === 'GET' || req.method === 'HEAD';
  let allowed = tenantResources.some(pattern => pattern.test(path)) || (read && tenantReads.some(pattern => pattern.test(path)));
  if (path === '/execution/permission-reviews' && ['GET','POST'].includes(req.method)) allowed = true;
  if (path === '/agents' && req.method === 'POST') {
    const fields = ['name', 'role', 'agent_kind', 'enabled', 'project_id', 'model', 'job_instructions', 'runtime_type'];
    allowed = Object.keys(body).every(key => fields.includes(key));
  }
  if (/^\/agents\/\d+$/.test(path) && req.method === 'DELETE') allowed = true;
  if (/^\/agents\/\d+$/.test(path) && req.method === 'PUT') {
    allowed = Object.keys(body).every(key => tenantEditableAgentFields.has(key))
      && await tenantRuntimeConfigEditAllowed(Number(path.split('/')[2]), tenantId, body.runtime_config);
  }
  if (/^\/agents\/\d+\/mcp-permissions(?:\/preview)?$/.test(path) && ['POST','PUT'].includes(req.method)) allowed = true;
  if (/^\/instances\/\d+\/stop$/.test(path) && req.method === 'PUT') allowed = body.behavior === 'stop';
  if (!allowed) return false;
  // Legacy handlers also accept these IDs as secondary inputs. Validate those independently
  // of the primary resource so a local record cannot reference a different workspace.
  const db = getDb();
  const references = [['project_id', 'projects'], ['workflow_id', 'workflows'], ['agent_id', 'agents'],
    ['job_id', 'agents'], ['task_id', 'tasks'], ['team_id', 'teams']] as const;
  for (const [key, table] of references) {
    for (const value of new Set([req.query[key], body[key]])) {
      if (value == null || value === '') continue;
      if (!Number.isSafeInteger(Number(value)) || !await db.get(`SELECT id FROM ${table} WHERE id=? AND tenant_id=?`, Number(value), tenantId)) return false;
    }
  }
  return true;
}

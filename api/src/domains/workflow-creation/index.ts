import { stable } from '../execution/authority';
import { createHash } from 'node:crypto';
import type { Db } from '../../db/adapter/types';
import { attachAuditActor, auditedRoutingWrite } from '../routing/audit';
import { createTransitionRequirement } from '../routing/requirements';
import { createRoutingRule } from '../routing/rules';
import { withStatus } from '../routing/scope';
import { createRoutingTransition } from '../routing/transitions';
import { OUTCOME_PAYLOAD_METADATA_KEYS, protectedOutcomeKeys } from '../tasks/outcomeEvidence';
import { parseFieldSchema } from '../workflow-definitions/config';
import { createWorkflow } from '../workflows/admin';
import { workflowDefinitionSchema, type WorkflowDefinition } from './schema';
import { simulateDefinition } from './simulation';

export { workflowDefinitionSchema, type WorkflowDefinition };

function evidenceKeys(definition: WorkflowDefinition) {
  return [...new Set(definition.transitions.flatMap(edge => edge.evidence ?? []))];
}

function typeConflict(key: string) {
  return withStatus(`Workflow type "${key}" already exists. Choose an unused workflow type key.`, 409);
}

async function inspect(db: Db, tenantId: number, input: unknown, lock: boolean) {
  const parsed = workflowDefinitionSchema.safeParse(input);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw withStatus(`${issue.path.join('.') || 'Definition'}: ${issue.message}`, 400);
  }
  const definition = parsed.data;
  const paths = simulateDefinition(definition);
  const { project_id, workflow_type, stages } = definition;
  const project = await db.get<{ name: string }>(
    `SELECT name FROM projects WHERE tenant_id = ? AND id = ? AND archived_at IS NULL${lock ? ' FOR SHARE' : ''}`,
    tenantId, project_id,
  );
  if (!project) throw withStatus('Choose an active project in this workspace.', 404);
  if (await db.get('SELECT 1 FROM workflow_types WHERE tenant_id = ? AND key = ?', tenantId, workflow_type)) {
    throw typeConflict(workflow_type);
  }

  const keys = evidenceKeys(definition);
  if (keys.length) {
    const protectedKeys = await protectedOutcomeKeys(db);
    for (const key of keys) {
      if (protectedKeys.has(key) || OUTCOME_PAYLOAD_METADATA_KEYS.has(key)) {
        throw withStatus(`"${key}" is reserved. Choose a different evidence field.`, 400);
      }
    }
  }
  const ids = [...new Set(stages.flatMap(stage => stage.agent_id ? [stage.agent_id] : []))];
  const agents = ids.length ? await db.all<{ id: number; name: string }>(`
    SELECT a.id, a.name FROM agents a
    JOIN agent_project_memberships m ON m.agent_id = a.id AND m.tenant_id = a.tenant_id
    WHERE a.tenant_id = ? AND m.project_id = ? AND a.id = ANY(?::bigint[])
      AND a.agent_kind = 'managed' AND a.deleted_at IS NULL AND a.enabled = 1
    ORDER BY a.id${lock ? ' FOR SHARE OF a' : ''}
  `, tenantId, project_id, ids) : [];
  const unavailable = stages.find(stage => stage.agent_id && !agents.some(agent => agent.id === stage.agent_id));
  if (unavailable) throw withStatus(`Choose an enabled managed agent in this project for "${unavailable.name}" or leave it manual.`, 400);
  const warnings = stages.filter(stage => !stage.agent_id && !stage.terminal)
    .map(stage => `"${stage.name}" has no agent. A person must advance this stage.`);
  if (paths.some(path => new Set(path.statuses).size !== path.statuses.length)) {
    warnings.push('A task can revisit a stage. Review rework loops before activation.');
  }
  const preview = { normalized: definition, project_name: project.name, agents, paths, warnings };
  const fingerprint = createHash('sha256').update(JSON.stringify([tenantId, preview])).digest('hex');
  return { ...preview, fingerprint };
}

export function validateDefinition(db: Db, tenantId: number, input: unknown) {
  return inspect(db, tenantId, input, false);
}

async function insertDefinition(db: Db, tenantId: number, definition: WorkflowDefinition) {
  const { project_id, workflow_type, name, goal, task_type, stages, transitions } = definition;
  const inserted = await db.run(`
    INSERT INTO workflow_types (tenant_id, project_id, key, name, description, is_system)
    VALUES (?, ?, ?, ?, ?, 0) ON CONFLICT (tenant_id, key) DO NOTHING
  `, tenantId, project_id, workflow_type, name, goal);
  if (!inserted.changes) throw typeConflict(workflow_type);
  await db.run(`
    INSERT INTO workflow_type_task_types (tenant_id, workflow_type_key, task_type, is_system)
    VALUES (?, ?, ?, 0)
  `, tenantId, workflow_type, task_type);
  for (const [index, stage] of stages.entries()) {
    const targets = [...new Set(transitions.filter(edge => edge.from === stage.key).map(edge => edge.to))];
    await db.run(`
      INSERT INTO workflow_type_task_statuses
        (tenant_id, workflow_type_key, status_key, label, terminal, allowed_transitions_json, stage_order, is_default_entry, color)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `, tenantId, workflow_type, stage.key, stage.name, Number(!!stage.terminal), JSON.stringify(targets), index,
      Number(index === 0), stage.terminal ? 'green' : stage.agent_id ? 'blue' : 'amber');
  }
  const outcomes = new Map(transitions.map(edge => [edge.outcome, edge.evidence ?? []]));
  for (const [index, outcome] of [...outcomes.keys()].entries()) {
    await db.run(`
      INSERT INTO workflow_type_outcomes (tenant_id, workflow_type_key, outcome_key, label, stage_order, is_system)
      VALUES (?, ?, ?, ?, ?, 0)
    `, tenantId, workflow_type, outcome, label(outcome), index);
  }
  const keys = evidenceKeys(definition);
  if (keys.length) {
    // These fields are required at the gate, never on initial task creation.
    const schema = parseFieldSchema({ fields: keys.map(key => ({ key, label: label(key), type: 'text' })) });
    await db.run(`
      INSERT INTO task_field_schemas (tenant_id, workflow_type_key, task_type, schema_json, is_system)
      VALUES (?, ?, ?, ?, 0)
    `, tenantId, workflow_type, task_type, JSON.stringify(schema));
  }
  return outcomes;
}

function label(key: string) {
  return key.charAt(0).toUpperCase() + key.slice(1).replace(/_/g, ' ');
}

/** Caller must authenticate the approving human. No change to runtime permissions or launch approvals. */
export async function createPlanningWorkflow(
  db: Db, tenantId: number, input: { definition: unknown; fingerprint: string; idempotency_key: string }, actor: string,
) {
  return db.withTransaction(async tx => {
    // Serialize retries before the workflow type uniqueness check. No receipt survives a rollback.
    const scopeKey = [tenantId, actor, input.idempotency_key] as const;
    const hash = createHash('sha256').update(stable([input.definition, input.fingerprint])).digest('hex');
    await tx.get('SELECT pg_advisory_xact_lock(hashtextextended(?, 0))', JSON.stringify(scopeKey));
    const receipt = await tx.get<{ payload_hash: string; workflow_id: number }>(
      'SELECT payload_hash, workflow_id FROM workflow.workflow_creation_receipts WHERE tenant_id=? AND actor=? AND request_key=?',
      ...scopeKey);
    if (receipt) {
      if (receipt.payload_hash !== hash) throw withStatus('This request key is already in use for different input.', 409);
      return { workflow_id: receipt.workflow_id, status: 'planning' as const };
    }
    const { normalized: definition, fingerprint } = await inspect(tx, tenantId, input.definition, true);
    if (input.fingerprint !== fingerprint) throw withStatus('The definition has changed. Preview it again before creating it.', 409);
    const outcomes = await insertDefinition(tx, tenantId, definition);
    const { project_id, workflow_type, name, goal, task_type, stages, transitions } = definition;
    const workflow = await createWorkflow(tx, { tenant_id: tenantId, project_id, workflow_type, name, goal, status: 'planning' }, actor);
    if (!workflow) throw new Error('Workflow creation failed');
    const workflow_id = Number(workflow.id);
    const scope = attachAuditActor({ tenant_id: tenantId, project_id, workflow_type, workflow_id, task_type }, { actor, actorKind: 'user' });
    for (const { key, agent_id } of stages) {
      if (!agent_id) continue;
      const rule = { ...scope, status: key, agent_id };
      await auditedRoutingWrite(tx, { table: 'workflow_task_routing_rules', action: 'created', input: rule },
        t => createRoutingRule(t, rule));
    }
    for (const { from, to, outcome } of transitions) {
      const route = { ...scope, from_status: from, to_status: to, outcome };
      await auditedRoutingWrite(tx, { table: 'workflow_task_transitions', action: 'created', input: route },
        t => createRoutingTransition(t, route));
    }
    for (const [outcome, fields] of outcomes) {
      for (const field_name of fields) {
        const gate = { ...scope, outcome, field_name, message: `${label(outcome)} requires ${label(field_name)}.` };
        await auditedRoutingWrite(tx, { table: 'workflow_task_transition_requirements', action: 'created', input: gate },
          t => createTransitionRequirement(t, gate));
      }
    }
    await tx.run(
      'INSERT INTO workflow.workflow_creation_receipts (tenant_id,actor,request_key,payload_hash,fingerprint,workflow_id) VALUES (?,?,?,?,?,?)',
      ...scopeKey, hash, fingerprint, workflow_id);
    return { workflow_id, status: 'planning' as const };
  });
}

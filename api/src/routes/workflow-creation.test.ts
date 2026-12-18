import express from 'express';
import type { Server } from 'node:http';
import { setupTestDb, teardownTestDb } from '../db/testDb';
import { getDb } from '../db/client';
import {
  loadWorkflowTaskTransitionRequirements,
  listWorkflowTaskStatuses,
  resolveWorkflowTaskRoutingAssignment,
  resolveWorkflowTaskTransition,
} from '../domains/routing/policy/statuses';
import { extractTaskOutcomeEvidence } from '../domains/tasks/outcomeEvidence';
import { validateInlineEvidenceForOutcome } from '../lib/evidenceValidation';
import { createPlanningWorkflow, type WorkflowDefinition } from '../domains/workflow-creation';
import * as requirements from '../domains/routing/requirements';
import router from './workflow-creation';

const definition: WorkflowDefinition = {
  project_id: 1, name: 'Review a lead', goal: 'Qualify leads', workflow_type: 'lead_check', task_type: 'lead',
  stages: [
    { key: 'research', name: 'Research', agent_id: 7 },
    { key: 'review', name: 'Human review' },
    { key: 'done', name: 'Accepted', terminal: true },
  ],
  transitions: [
    { from: 'research', outcome: 'submit', to: 'review', evidence: ['research_notes'] },
    { from: 'review', outcome: 'accept', to: 'done' },
    { from: 'review', outcome: 'revise', to: 'research' },
  ],
};

let server: Server;
let base: string;
beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    if (req.header('test-credential') === 'operator') req.apiCredential = 'operator';
    if (req.header('test-credential') === 'mcp') req.apiCredential = 'mcp_key';
    next();
  });
  app.use('/api/v1', router);
  server = await new Promise<Server>(resolve => {
    const instance = app.listen(0, '127.0.0.1', () => resolve(instance));
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No address');
  base = `http://127.0.0.1:${address.port}/api/v1`;
});
beforeEach(async () => {
  const db = await setupTestDb();
  await db.run("INSERT INTO tenants (id, name, slug, is_default) VALUES (1, 'Default', 'default', 1), (2, 'Other', 'other', 0)");
  await db.run("INSERT INTO app_settings (key, value) VALUES ('default_tenant_id', '1'), ('active_tenant_id', '1')");
  await db.run("INSERT INTO projects (id, tenant_id, name) VALUES (1, 1, 'Agency'), (2, 2, 'Elsewhere'), (3, 1, 'Second')");
  await db.run(`
    INSERT INTO agents (id, tenant_id, name, role, session_key, project_id, enabled, agent_kind) VALUES
      (7, 1, 'Researcher', 'research', 'agent:research:main', 1, 1, 'managed'),
      (8, 1, 'Assistant', 'assistant', 'agent:assistant:main', 1, 1, 'external'),
      (9, 2, 'Other', 'other', 'agent:other:main', 2, 1, 'managed'),
      (10, 1, 'Offline', 'offline', 'agent:offline:main', 1, 0, 'managed')
  `);
});
afterEach(teardownTestDb);
afterAll(async () => {
  await new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
});

async function post(path: string, body: unknown, credential = 'operator') {
  const response = await fetch(base + '/' + path, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'test-credential': credential },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() as any };
}

test('preview covers both approval and rework without mutating, then installs audited routes and real evidence gates', async () => {
  const db = getDb();
  const preview = await post('workflow-definitions/validate', definition);
  expect(preview).toMatchObject({ status: 200, body: {
    project_name: 'Agency', agents: [{ id: 7, name: 'Researcher' }],
    paths: [
      { statuses: ['research', 'review', 'done'], outcomes: ['submit', 'accept'] },
      { statuses: ['research', 'review', 'research', 'review', 'done'], outcomes: ['submit', 'revise', 'submit', 'accept'] },
    ],
  } });
  expect(await db.value('SELECT COUNT(*) FROM workflow_types')).toBe(0);
  const { fingerprint } = preview.body;
  const applied = await post('workflows/planning', { definition, fingerprint, idempotency_key: 'test-create' });
  expect(applied).toMatchObject({ status: 201, body: { workflow_id: expect.any(Number) } });
  const id = applied.body.workflow_id;
  expect(await db.get('SELECT status, workflow_type FROM workflows WHERE id = ?', id)).toEqual({ status: 'planning', workflow_type: 'lead_check' });
  expect(await db.value('SELECT COUNT(*) FROM tasks')).toBe(0);
  expect(await db.value('SELECT COUNT(*) FROM routing_config_audit_log WHERE workflow_id = ? AND actor = ?', id, 'operator')).toBe(5);
  const statuses = await listWorkflowTaskStatuses(db, id);
  expect(statuses[0]).toMatchObject({ name: 'research', is_default_entry: true });
  expect(statuses[2]).toMatchObject({ name: 'done', terminal: true });
  expect(await resolveWorkflowTaskRoutingAssignment(db, id, 'lead', 'research')).toMatchObject({ agent_id: 7 });
  expect(await resolveWorkflowTaskRoutingAssignment(db, id, 'lead', 'review')).toMatchObject({ agent_id: null });
  for (const { from, outcome, to } of definition.transitions) {
    expect(await resolveWorkflowTaskTransition(db, id, from, outcome, 'lead')).toMatchObject({ to_status: to });
  }
  const gates = await loadWorkflowTaskTransitionRequirements(db, id, 'submit', 'lead');
  expect(validateInlineEvidenceForOutcome('submit', {}, {}, gates).valid).toBe(false);
  const evidence = await extractTaskOutcomeEvidence(db, { workflow_id: id, task_type: 'lead' }, { research_notes: 'Valid customer' });
  expect(validateInlineEvidenceForOutcome('submit', evidence, {}, gates).valid).toBe(true);
  expect(await post('workflows/planning', { definition, fingerprint, idempotency_key: 'test-create' })).toEqual(applied);
  expect((await post('workflows/planning', { definition, fingerprint, idempotency_key: 'different' })).status).toBe(409);
  expect((await post('workflows/planning', { definition: { ...definition, goal: 'Changed' }, fingerprint, idempotency_key: 'test-create' })).status).toBe(409);
});

test('validates all graph edges, protected fields, tenant, project and agent eligibility', async () => {
  const { stages, transitions } = definition;
  for (const update of [
    { stages: [...stages, { key: 'skipped', name: 'Skipped', terminal: true }] },
    { transitions: [transitions[0], { from: 'research', outcome: 'end', to: 'done' }, { from: 'review', outcome: 'wait', to: 'review' }] },
    { transitions: [...transitions, transitions[0]] },
    { transitions: [...transitions, { from: 'review', outcome: 'submit', to: 'research' }] },
    { transitions: [...transitions, { from: 'done', outcome: 'retry', to: 'review' }] },
    { transitions: [...transitions, { from: 'review', outcome: 'retry', to: 'bad' }] },
    { transitions: [{ ...transitions[0], evidence: ['status'] }, transitions[1]] },
    { stages: [stages[0], stages[1], { ...stages[2], agent_id: 7 }] },
    { project_id: 3 },
    { status: 'active' },
    ...[8, 9, 10].map(agent_id => ({ stages: [{ ...stages[0], agent_id }, ...stages.slice(1)] })),
  ]) {
    expect((await post('workflow-definitions/validate', { ...definition, ...update })).status).toBe(400);
  }
  expect((await post('workflow-definitions/validate', { ...definition, project_id: 2 })).status).toBe(404);
  await getDb().run('INSERT INTO agent_additional_projects (tenant_id, agent_id, project_id) VALUES (1, 7, 3)');
  expect((await post('workflow-definitions/validate', { ...definition, project_id: 3 })).status).toBe(200);
});

test('both endpoints require human authority, apply revalidates inputs and agent changes', async () => {
  const { fingerprint } = (await post('workflow-definitions/validate', definition)).body;
  for (const credential of ['mcp', 'unauthenticated']) {
    expect((await post('workflow-definitions/validate', definition, credential)).status).toBe(403);
    expect((await post('workflows/planning', { definition, fingerprint, idempotency_key: 'test-create' }, credential)).status).toBe(403);
  }
  expect((await post('workflows/planning', { definition })).status).toBe(400);
  expect((await post('workflows/planning', { definition: { ...definition, goal: 'New' }, fingerprint, idempotency_key: 'edited' })).status).toBe(409);
  await getDb().run("UPDATE agents SET name = 'Changed' WHERE id = 7");
  expect((await post('workflows/planning', { definition, fingerprint, idempotency_key: 'test-create' })).status).toBe(409);
  await getDb().run('UPDATE agents SET enabled = 0 WHERE id = 7');
  expect((await post('workflows/planning', { definition, fingerprint, idempotency_key: 'test-create' })).status).toBe(400);
  expect(await getDb().value('SELECT COUNT(*) FROM workflow_types')).toBe(0);
});

test('a failure on the final gate rolls back the definition, workflow, routing and audit together', async () => {
  const db = getDb();
  const { fingerprint } = (await post('workflow-definitions/validate', definition)).body;
  const gate = jest.spyOn(requirements, 'createTransitionRequirement').mockRejectedValueOnce(new Error('Gate write failed'));
  try {
    await expect(createPlanningWorkflow(db, 1, { definition, fingerprint, idempotency_key: 'test-create' }, 'operator')).rejects.toThrow('Gate write failed');
  } finally {
    gate.mockRestore();
  }
  for (const table of ['workflow_types', 'workflows', 'workflow_task_routing_rules', 'workflow_task_transitions', 'routing_config_audit_log']) {
    expect(await db.value(`SELECT COUNT(*) FROM ${table}`)).toBe(0);
  }
});

test('concurrent approvals of a manual workflow create one planning workflow and no agent assignments', async () => {
  const manual = { ...definition, stages: definition.stages.map(({ agent_id: _id, ...stage }) => stage) };
  const { fingerprint } = (await post('workflow-definitions/validate', manual)).body;
  const requests = [1, 2].map(i => post('workflows/planning', { definition: manual, fingerprint, idempotency_key: 'concurrent-' + i }));
  expect((await Promise.all(requests)).map(result => result.status).sort()).toEqual([201, 409]);
  expect(await getDb().value('SELECT COUNT(*) FROM workflows')).toBe(1);
  expect(await getDb().value('SELECT COUNT(*) FROM workflow_task_routing_rules')).toBe(0);
});

test('two retries of one approval return one workflow and one receipt', async () => {
  const preview = await post('workflow-definitions/validate', definition);
  const body = { definition: preview.body.normalized, fingerprint: preview.body.fingerprint, idempotency_key: 'same' };
  expect((await post('workflows/planning', { definition, fingerprint: preview.body.fingerprint })).status).toBe(400);
  const results = await Promise.all([post('workflows/planning', body), post('workflows/planning', body)]);
  expect(results[0]).toEqual(results[1]);
  expect(results[0]).toMatchObject({ status: 201, body: { status: 'planning' } });
  expect((await post('workflows/planning', body, 'mcp')).status).toBe(403);
  expect(await getDb().value('SELECT count(*) FROM workflow.workflow_creation_receipts')).toBe(1);
  expect(await getDb().value('SELECT count(*) FROM workflows')).toBe(1);
});

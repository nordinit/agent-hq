import { setupTestDb, teardownTestDb } from '../db/testDb';
import { configureTestWorkflowStatuses, RELEASE_STATUSES_FOR_TESTS } from '../db/testWorkflowStatuses';
import express from 'express';
import type { Server } from 'http';
import fs from 'fs';
import os from 'os';
import path from 'path';

jest.mock('../lib/taskNotifications', () => ({
  notifyTaskStatusChange: jest.fn(),
}));

jest.mock('../domains/runs/instanceClose', () => {
  const actual = jest.requireActual('../domains/runs/instanceClose') as typeof import('../domains/runs/instanceClose');
  return {
    ...actual,
    closeInstance: jest.fn(async () => ({ closed: true })),
  };
});

jest.mock('../lib/taskLifecycle', () => {
  const actual = jest.requireActual('../lib/taskLifecycle') as typeof import('../lib/taskLifecycle');
  return {
    ...actual,
    cleanupTaskExecutionLinkage: jest.fn(),
  };
});

import { getDb } from '../db/client';
import externalTaskEventsRouter, { DEV_ENV_LEASE_MANAGER_SOURCE } from './external-task-events';
import {
  authorizeMcpApiRequestIfPresent,
  issueMcpApiKeyForAgent,
  replaceAgentMcpPermissionPolicy,
} from '../lib/mcpApiAuth';
// Requests authenticate as the operator unless they carry an MCP key of their own.
import { authenticateTestApiRequest, operatorFetch as fetch } from '../lib/testApiAuth';
import { DEV_ENV_DEPLOY_FAILURE_EVENTS, seedDefaultExternalEventMappings } from '../domains/routing/externalEventMappings';
import { cleanupTaskExecutionLinkage } from '../lib/taskLifecycle';

let tempDir: string;

async function resetDb(): Promise<void> {
  await setupTestDb();
  fs.rmSync(tempDir, { recursive: true, force: true });
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'external-task-events-'));

  const db = getDb();

  await db.run(`INSERT INTO tenants (id, name, slug, is_default) VALUES (1, 'Default Tenant', 'default', 1)`);
  await db.run(`INSERT INTO app_settings (key, value) VALUES ('default_tenant_id', '1'), ('active_tenant_id', '1')`);
  await db.run(`INSERT INTO projects (id, tenant_id, name) VALUES (1, 1, 'Agent HQ')`);
  await db.run(`INSERT INTO workflow_types (tenant_id, key, name, is_system) VALUES (1, 'generic', 'Generic', 1)`);
  await db.run(`INSERT INTO workflows (id, tenant_id, project_id, name, workflow_type) VALUES (10, 1, 1, 'Enhancements', 'generic')`);
  await configureTestWorkflowStatuses(db, 10, { extra: RELEASE_STATUSES_FOR_TESTS });
  await db.run(`INSERT INTO agents (id, tenant_id, project_id, name, session_key, slug, openclaw_agent_id, job_title, enabled) VALUES (7, 1, 1, 'Lease Manager', 'agent:lease-manager:main', ?, ?, 'Service', 1)`, DEV_ENV_LEASE_MANAGER_SOURCE, DEV_ENV_LEASE_MANAGER_SOURCE);
  await db.run(`INSERT INTO agents (id, tenant_id, project_id, name, session_key, slug, job_title, enabled) VALUES (42, 1, 1, 'Cinder', 'agent:cinder:main', 'cinder-backend', 'Backend Engineer', 1)`);
  await db.run(`INSERT INTO agents (id, tenant_id, project_id, name, session_key, slug, job_title, enabled) VALUES (43, 1, 1, 'Scoped No Access', 'agent:scoped-no-access:main', 'scoped-no-access', 'Backend Engineer', 1)`);
  await db.run(`
    INSERT INTO tasks (
      id, tenant_id, title, status, task_type, workflow_id, project_id, agent_id, active_instance_id, review_owner_agent_id, updated_at
    ) VALUES (449, 1, 'External task event callback', 'in_progress', 'backend', 10, 1, 42, NULL, 42, CURRENT_TIMESTAMP)
  `);
  await db.run(`
    INSERT INTO job_instances (
      id, tenant_id, task_id, agent_id, status, session_key, dispatched_at
    ) VALUES (1784, 1, 449, 42, 'running', 'run:1784', CURRENT_TIMESTAMP)
  `);
  await db.run(`INSERT INTO task_outcome_metrics (tenant_id, task_id, spawned_defects, updated_at) VALUES (1, 449, 0, CURRENT_TIMESTAMP)`);
  await db.run(`UPDATE tasks SET active_instance_id = 1784 WHERE id = 449`);
  await seedDefaultExternalEventMappings(db);
  await db.run(`
    INSERT INTO workflow_task_transitions (tenant_id, workflow_id, project_id, workflow_type, task_type, from_status, outcome, to_status)
    VALUES
      (1, 10, 1, 'generic', 'backend', 'in_progress', 'completed_for_review', 'review'),
      (1, 10, 1, 'generic', 'backend', 'in_progress', 'dev_deploy_queued', 'dev_deploy_queued'),
      (1, 10, 1, 'generic', 'backend', 'dev_deploy_queued', 'dev_deploy_queued', 'dev_deploy_queued'),
      (1, 10, 1, 'generic', 'backend', 'dev_deploy_queued', 'completed_for_review', 'review'),
      (1, 10, 1, 'generic', 'backend', 'dev_deploy_queued', 'blocked', 'stalled'),
      (1, 10, 1, 'generic', 'backend', 'dev_deploying', 'completed_for_review', 'review'),
      (1, 10, 1, 'generic', 'backend', 'dev_deploying', 'blocked', 'stalled'),
      (1, 10, 1, 'generic', 'backend', 'in_progress', 'blocked', 'stalled'),
      (1, 10, 1, 'generic', 'backend', 'dev_deploy_queued', 'env_blocked', 'stalled'),
      (1, 10, 1, 'generic', 'backend', 'dev_deploying', 'env_blocked', 'stalled'),
      (1, 10, 1, 'generic', 'backend', 'in_progress', 'env_blocked', 'stalled')
  `);
  // Every outcome is routed by its own transition, and blocker handling comes from configuration.
  await db.run(`
    INSERT INTO workflow_type_outcomes (tenant_id, workflow_type_key, task_type, outcome_key, label, description, enabled, behavior, badge_variant, stage_order, is_system, metadata_json)
    VALUES
      (1, 'generic', NULL, 'completed_for_review', 'Completed for review', '', 1, 'base', 'review', 1, 0, '{}'),
      (1, 'generic', NULL, 'dev_deploy_queued', 'Deploy queued', '', 1, 'base', 'workspace', 2, 0, '{}'),
      (1, 'generic', NULL, 'blocked', 'Blocked', '', 1, 'base', 'stalled', 3, 0, '{"blocked_like":true}'),
      (1, 'generic', NULL, 'env_blocked', 'Environment blocked', '', 1, 'base', 'stalled', 4, 0, '{"blocked_like":true}')
  `);
  await db.run(`
    INSERT INTO workflow_task_transition_requirements (tenant_id, workflow_id, project_id, workflow_type, task_type, outcome, field_name, message)
    VALUES
      (1, 10, 1, 'generic', 'backend', 'completed_for_review', 'review_branch', 'review_branch required'),
      (1, 10, 1, 'generic', 'backend', 'completed_for_review', 'review_commit', 'review_commit required')
  `);
}

async function startTestServer(): Promise<{ server: Server; baseUrl: string }> {
  const app = express();
  app.use(express.json());
  app.use('/api/v1', authenticateTestApiRequest());
  app.use('/api/v1', authorizeMcpApiRequestIfPresent);
  app.use('/api/v1/external', externalTaskEventsRouter);
  const server = await new Promise<Server>((resolve) => {
    const bound = app.listen(0, '127.0.0.1', () => resolve(bound));
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Failed to bind test server');
  return { server, baseUrl: `http://127.0.0.1:${address.port}` };
}

async function stopTestServer(server: Server): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()));
  });
}

async function issueLeaseManagerApiKey(): Promise<string> {
  return (await issueMcpApiKeyForAgent(getDb(), 7, 'lease manager test key')).apiKey;
}

async function issueScopedApiKey(agentId: number, capabilities: string[]): Promise<string> {
  const db = getDb();
  await replaceAgentMcpPermissionPolicy(db, agentId, capabilities);
  return (await issueMcpApiKeyForAgent(db, agentId, 'scoped test key')).apiKey;
}

async function issueCinderApiKey(capabilities: string[]): Promise<string> {
  return await issueScopedApiKey(42, capabilities);
}

describe('external task events route', () => {
  beforeEach(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'external-task-events-'));
    await resetDb();
  });

  afterEach(async () => {
    await teardownTestDb();
    if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('resolves deployed_for_qa through a configurable mapping row', async () => {
    const db = getDb();
    await db.run(`DELETE FROM external_event_mappings`);
    await db.run(`
      INSERT INTO external_event_mappings (
        tenant_id, project_id, source, event_name, task_type, status_includes_json, status_excludes_json,
        action_kind, action_target, apply_review_evidence, apply_failure_detail, enabled, priority
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `, 1, null, null, 'deployed_for_qa', 'backend', JSON.stringify(['in_progress']), JSON.stringify([]), 'outcome', 'completed_for_review', 1, 0, 1, 900);

    const apiKey = await issueLeaseManagerApiKey();
    const { server, baseUrl } = await startTestServer();

    try {
      const response = await fetch(`${baseUrl}/api/v1/external/task-events`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': apiKey,
        },
        body: JSON.stringify({
          source: DEV_ENV_LEASE_MANAGER_SOURCE,
          event: 'deployed_for_qa',
          task_id: 449,
          environment_id: 'agent-hq-dev',
          queue_id: 'queue-qa-configured',
          lease_id: 'lease-qa-configured',
          branch: 'feature/config-driven-review',
          commit_sha: 'abc123def456',
          review_url: 'http://127.0.0.1:3510',
          message: 'Config-driven handoff to review',
        }),
      });

      expect(response.status).toBe(200);
      const payload = await response.json() as Record<string, unknown>;
      expect(payload.mapping_id).toBeTruthy();
      expect(payload.action_kind).toBe('outcome');
      expect(payload.outcome).toBe('completed_for_review');
      expect(payload.next_status).toBe('review');

      const task = await db.get(`SELECT status, custom_fields_json FROM tasks WHERE id = 449`) as {
        status: string;
        custom_fields_json: string | null;
      };
      const customFields = JSON.parse(task.custom_fields_json ?? '{}') as Record<string, unknown>;
      expect(task.status).toBe('review');
      expect(customFields.review_branch).toBe('feature/config-driven-review');
      expect(customFields.review_commit).toBe('abc123def456');
      expect(customFields.review_url).toBe('http://127.0.0.1:3510');
    } finally {
      await stopTestServer(server);
    }
  });

  it('allows scoped non-admin agents to list and get external task-event receipts for their assigned project', async () => {
    const leaseManagerKey = await issueLeaseManagerApiKey();
    const cinderKey = await issueCinderApiKey([
          'discovery.read_catalog',
          'external.manage_project_task_events',
        ]);
    const { server, baseUrl } = await startTestServer();

    try {
      const callback = await fetch(`${baseUrl}/api/v1/external/task-events`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': leaseManagerKey,
        },
        body: JSON.stringify({
          source: DEV_ENV_LEASE_MANAGER_SOURCE,
          event: 'dev_deploy_queued',
          task_id: 449,
          environment_id: 'agent-hq-dev',
          queue_id: 'queue-scoped-list',
          lease_id: 'lease-scoped-list',
          branch: 'cinder-backend/task-990',
          commit_sha: 'abc123',
          review_url: 'http://127.0.0.1:3510',
          message: 'Queued for scoped receipt management test.',
        }),
      });
      expect(callback.status).toBe(200);
      const callbackBody = await callback.json() as { receipt_id: number };

      const list = await fetch(`${baseUrl}/api/v1/external/task-events/receipts?task_id=449`, {
        headers: { 'x-api-key': cinderKey },
      });
      expect(list.status).toBe(200);
      const listBody = await list.json() as { receipts: Array<Record<string, unknown>>; operations: string[] };
      expect(listBody.operations).toEqual(['list_project_receipts', 'get_project_receipt']);
      expect(listBody.receipts).toEqual([
        expect.objectContaining({
          id: callbackBody.receipt_id,
          task_id: 449,
          source: DEV_ENV_LEASE_MANAGER_SOURCE,
          event: 'dev_deploy_queued',
          processing_state: 'processed',
        }),
      ]);

      const get = await fetch(`${baseUrl}/api/v1/external/task-events/receipts/${callbackBody.receipt_id}`, {
        headers: { 'x-api-key': cinderKey },
      });
      expect(get.status).toBe(200);
      await expect(get.json()).resolves.toMatchObject({
        ok: true,
        receipt: {
          id: callbackBody.receipt_id,
          task_id: 449,
          payload: {
            taskId: 449,
            source: DEV_ENV_LEASE_MANAGER_SOURCE,
          },
        },
      });
    } finally {
      await stopTestServer(server);
    }
  });

  it('denies scoped external task-event management without capability and across project boundaries', async () => {
    const db = getDb();
    await db.run(`INSERT INTO projects (id, tenant_id, name) VALUES (2, 1, 'Other Project')`);
    await db.run(`INSERT INTO workflows (id, tenant_id, project_id, name, workflow_type) VALUES (20, 1, 2, 'Other Project Workflow', 'generic')`);
    await configureTestWorkflowStatuses(db, 20, { extra: RELEASE_STATUSES_FOR_TESTS });
    await db.run(`
      INSERT INTO tasks (
        id, tenant_id, title, status, task_type, workflow_id, project_id, agent_id, active_instance_id, review_owner_agent_id, updated_at
      ) VALUES (450, 1, 'Other project event', 'in_progress', 'backend', 20, 2, 42, NULL, 42, CURRENT_TIMESTAMP)
    `);
    const payload = {
      source: DEV_ENV_LEASE_MANAGER_SOURCE,
      event: 'dev_deploy_queued',
      taskId: 450,
      environmentId: 'agent-hq-dev',
      queueId: 'queue-other-project',
      leaseId: 'lease-other-project',
      branch: 'other/project',
      commitSha: 'def456',
      reviewUrl: 'http://127.0.0.1:3510',
      failureClass: null,
      phase: null,
      error: null,
      message: 'Other project receipt.',
    };
    const otherReceipt = (await db.run(`
      INSERT INTO external_task_event_receipts (
        fingerprint, source, event, task_id, environment_id, queue_id, lease_id,
        branch, commit_sha, review_url, message, payload_json, received_by, processing_state
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `, 'other-project-fingerprint', DEV_ENV_LEASE_MANAGER_SOURCE, 'dev_deploy_queued', 450, 'agent-hq-dev', 'queue-other-project', 'lease-other-project', 'other/project', 'def456', 'http://127.0.0.1:3510', 'Other project receipt.', JSON.stringify(payload), DEV_ENV_LEASE_MANAGER_SOURCE, 'processed')).lastInsertId;

    const missingCapabilityKey = await issueScopedApiKey(43, ['discovery.read_catalog']);
    const scopedKey = await issueCinderApiKey([
          'discovery.read_catalog',
          'external.manage_project_task_events',
        ]);
    const { server, baseUrl } = await startTestServer();

    try {
      const denied = await fetch(`${baseUrl}/api/v1/external/task-events/receipts`, {
        headers: { 'x-api-key': missingCapabilityKey },
      });
      expect(denied.status).toBe(403);
      await expect(denied.json()).resolves.toMatchObject({
        code: 'mcp_scope_denied',
        details: { required_capability: 'external.manage_project_task_events' },
      });

      const list = await fetch(`${baseUrl}/api/v1/external/task-events/receipts`, {
        headers: { 'x-api-key': scopedKey },
      });
      expect(list.status).toBe(200);
      const listBody = await list.json() as { receipts: Array<{ id: number }> };
      expect(listBody.receipts.map((receipt) => receipt.id)).not.toContain(Number(otherReceipt));

      const crossProject = await fetch(`${baseUrl}/api/v1/external/task-events/receipts/${otherReceipt}`, {
        headers: { 'x-api-key': scopedKey },
      });
      expect(crossProject.status).toBe(403);
      await expect(crossProject.json()).resolves.toMatchObject({
        code: 'mcp_scope_denied',
        details: {
          receipt_id: Number(otherReceipt),
          required_capability: 'external.manage_project_task_events',
        },
      });
    } finally {
      await stopTestServer(server);
    }
  });

  it('resolves deploy_failed through a configurable failure mapping row', async () => {
    const db = getDb();
    await db.run(`DELETE FROM external_event_mappings`);
    await db.run(`
      INSERT INTO external_event_mappings (
        tenant_id, project_id, source, event_name, task_type, status_includes_json, status_excludes_json,
        action_kind, action_target, apply_review_evidence, apply_failure_detail, enabled, priority
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `, 1, null, DEV_ENV_LEASE_MANAGER_SOURCE, 'deploy_failed', 'backend', JSON.stringify(['in_progress']), JSON.stringify([]), 'outcome', 'blocked', 0, 1, 1, 900);

    const apiKey = await issueLeaseManagerApiKey();
    const { server, baseUrl } = await startTestServer();

    try {
      const response = await fetch(`${baseUrl}/api/v1/external/task-events`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': apiKey,
        },
        body: JSON.stringify({
          source: DEV_ENV_LEASE_MANAGER_SOURCE,
          event: 'deploy_failed',
          task_id: 449,
          environment_id: 'agent-hq-dev',
          queue_id: 'queue-fail-configured',
          lease_id: 'lease-fail-configured',
          branch: 'feature/configured-failure',
          commit_sha: 'deadbeef1234',
          review_url: 'http://127.0.0.1:3510',
          message: 'Config-driven failure route',
        }),
      });

      expect(response.status).toBe(200);
      const payload = await response.json() as Record<string, unknown>;
      expect(payload.mapping_id).toBeTruthy();
      expect(payload.outcome).toBe('blocked');
      expect(payload.next_status).toBe('stalled');

      const task = await db.get(`SELECT status, failure_detail FROM tasks WHERE id = 449`) as {
        status: string;
        failure_detail: string;
      };
      expect(task.status).toBe('stalled');
      expect(task.failure_detail).toContain('Config-driven failure route');
      expect(task.failure_detail).toContain('Event: deploy_failed');
    } finally {
      await stopTestServer(server);
    }
  });

  it('accepts deployed_for_qa and records review evidence plus canonical review transition', async () => {
    const apiKey = await issueLeaseManagerApiKey();
    const { server, baseUrl } = await startTestServer();

    try {
      const response = await fetch(`${baseUrl}/api/v1/external/task-events`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': apiKey,
        },
        body: JSON.stringify({
          source: DEV_ENV_LEASE_MANAGER_SOURCE,
          event: 'deployed_for_qa',
          task_id: 449,
          environment_id: 'agent-hq-dev',
          queue_id: 'queue-123',
          lease_id: 'lease-123',
          branch: 'cinder-backend/task-449-external-task-events',
          commit_sha: '1234567890abcdef1234567890abcdef12345678',
          review_url: 'http://127.0.0.1:3510',
          message: 'Lease-backed deploy completed and is ready for QA.',
        }),
      });

      expect(response.status).toBe(200);
      const body = await response.json() as { ok: boolean; duplicate: boolean; outcome?: string | null; outcome_applied?: boolean; next_status?: string };
      expect(body).toMatchObject({
        ok: true,
        duplicate: false,
        outcome: 'completed_for_review',
        outcome_applied: true,
        next_status: 'review',
      });

      const task = await getDb().get(`
        SELECT status, custom_fields_json
        FROM tasks WHERE id = 449
      `) as {
        status: string;
        custom_fields_json: string | null;
      };
      expect(task.status).toBe('review');
      expect(JSON.parse(task.custom_fields_json ?? '{}')).toMatchObject({
        review_branch: 'cinder-backend/task-449-external-task-events',
        review_commit: '1234567890abcdef1234567890abcdef12345678',
        review_url: 'http://127.0.0.1:3510',
      });

      const notes = await getDb().all(`SELECT author, content FROM task_notes WHERE task_id = 449 ORDER BY id ASC`) as Array<{
        author: string;
        content: string;
      }>;
      expect(notes).toHaveLength(2);
      expect(notes[0].author).toBe(DEV_ENV_LEASE_MANAGER_SOURCE);
      expect(notes[0].content).toContain('Workflow event received');
      expect(notes[0].content).toContain('Event: deployed_for_qa');
      expect(notes[1].content).toContain('Outcome: completed_for_review');

      const statusHistory = await getDb().get(`
        SELECT old_value, new_value FROM task_history
        WHERE task_id = 449 AND field = 'status'
        ORDER BY id DESC LIMIT 1
      `) as { old_value: string; new_value: string };
      expect(statusHistory).toMatchObject({ old_value: 'in_progress', new_value: 'review' });

      const eventHistory = await getDb().get(`
        SELECT new_value FROM task_history
        WHERE task_id = 449 AND field = 'external_event_name'
        ORDER BY id DESC LIMIT 1
      `) as { new_value: string };
      expect(eventHistory.new_value).toBe('deployed_for_qa');

      const taskEvent = await getDb().get(`
        SELECT from_status, to_status, moved_by, move_type
        FROM task_events
        WHERE task_id = 449
        ORDER BY id DESC LIMIT 1
      `) as { from_status: string; to_status: string; moved_by: string; move_type: string };
      expect(taskEvent).toMatchObject({
        from_status: 'in_progress',
        to_status: 'review',
        moved_by: DEV_ENV_LEASE_MANAGER_SOURCE,
        move_type: 'outcome',
      });

      const receipts = await getDb().get(`SELECT COUNT(*) as count FROM external_task_event_receipts WHERE task_id = 449`) as { count: number };
      expect(receipts.count).toBe(1);
    } finally {
      await stopTestServer(server);
    }
  });

  it('accepts queued and deploying events as workflow status updates without blocking the task', async () => {
    const apiKey = await issueLeaseManagerApiKey();
    const { server, baseUrl } = await startTestServer();

    try {
      const queued = await fetch(`${baseUrl}/api/v1/external/task-events`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': apiKey,
        },
        body: JSON.stringify({
          source: DEV_ENV_LEASE_MANAGER_SOURCE,
          event: 'dev_deploy_queued',
          task_id: 449,
          environment_id: 'agent-hq-dev',
          queue_id: 'queue-queued',
          lease_id: 'lease-queued',
          branch: 'cinder-backend/task-449-external-task-events',
          commit_sha: '1234567890abcdef1234567890abcdef12345678',
          message: 'Shared dev environment is busy; deploy queued.',
        }),
      });

      expect(queued.status).toBe(200);
      expect(await queued.json()).toMatchObject({
        ok: true,
        duplicate: false,
        event: 'dev_deploy_queued',
        outcome: null,
        outcome_applied: true,
        next_status: 'dev_deploy_queued',
      });

      const queuedTask = await getDb().get(`SELECT status FROM tasks WHERE id = 449`) as { status: string };
      expect(queuedTask.status).toBe('dev_deploy_queued');

      const deploying = await fetch(`${baseUrl}/api/v1/external/task-events`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': apiKey,
        },
        body: JSON.stringify({
          source: DEV_ENV_LEASE_MANAGER_SOURCE,
          event: 'dev_deploying',
          task_id: 449,
          environment_id: 'agent-hq-dev',
          queue_id: 'queue-queued',
          lease_id: 'lease-queued',
          branch: 'cinder-backend/task-449-external-task-events',
          commit_sha: '1234567890abcdef1234567890abcdef12345678',
          message: 'Queued deploy has started.',
        }),
      });

      expect(deploying.status).toBe(200);
      expect(await deploying.json()).toMatchObject({
        ok: true,
        duplicate: false,
        event: 'dev_deploying',
        outcome: null,
        outcome_applied: true,
        next_status: 'dev_deploying',
      });

      const task = await getDb().get(`SELECT status FROM tasks WHERE id = 449`) as { status: string };
      expect(task.status).toBe('dev_deploying');

      const statusHistory = await getDb().all(`
        SELECT old_value, new_value FROM task_history
        WHERE task_id = 449 AND field = 'status'
        ORDER BY id ASC
      `) as Array<{ old_value: string; new_value: string }>;
      expect(statusHistory).toEqual(expect.arrayContaining([
        { old_value: 'in_progress', new_value: 'dev_deploy_queued' },
        { old_value: 'dev_deploy_queued', new_value: 'dev_deploying' },
      ]));

      const blockedCount = await getDb().get(`
        SELECT COUNT(*) AS count
        FROM task_history
        WHERE task_id = 449 AND field = 'status' AND new_value IN ('blocked', 'stalled')
      `) as { count: number };
      expect(blockedCount.count).toBe(0);
    } finally {
      await stopTestServer(server);
    }
  });

  it('accepts dev environment lease manager events authenticated with the calling agent key', async () => {
    const apiKey = (await issueMcpApiKeyForAgent(getDb(), 42, 'agent lease manager callback key')).apiKey;
    const { server, baseUrl } = await startTestServer();

    try {
      const response = await fetch(`${baseUrl}/api/v1/external/task-events`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': apiKey,
        },
        body: JSON.stringify({
          source: DEV_ENV_LEASE_MANAGER_SOURCE,
          event: 'dev_deploying',
          task_id: 449,
          environment_id: 'agent-hq-dev',
          queue_id: 'queue-agent-key',
          lease_id: 'lease-agent-key',
          branch: 'cinder-backend/task-449-external-task-events',
          commit_sha: '1234567',
          message: 'Lease manager callback sent with the calling agent key.',
        }),
      });

      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        ok: true,
        event: 'dev_deploying',
        next_status: 'dev_deploying',
      });

      const receipt = await getDb().get(`
        SELECT received_by
        FROM external_task_event_receipts
        WHERE queue_id = 'queue-agent-key'
      `) as { received_by: string };
      expect(receipt.received_by).toBe('cinder-backend');
    } finally {
      await stopTestServer(server);
    }
  });

  it('promotes a queued dev deploy to review when deployed_for_qa arrives', async () => {
    await getDb().run(`UPDATE tasks SET status = 'dev_deploy_queued' WHERE id = 449`);

    const apiKey = await issueLeaseManagerApiKey();
    const { server, baseUrl } = await startTestServer();

    try {
      const response = await fetch(`${baseUrl}/api/v1/external/task-events`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': apiKey,
        },
        body: JSON.stringify({
          source: DEV_ENV_LEASE_MANAGER_SOURCE,
          event: 'deployed_for_qa',
          task_id: 449,
          environment_id: 'agent-hq-dev',
          queue_id: 'queue-queued',
          lease_id: 'lease-queued',
          branch: 'cinder-backend/task-449-external-task-events',
          commit_sha: '1234567890abcdef1234567890abcdef12345678',
          review_url: 'http://127.0.0.1:3510',
          message: 'Queued deploy completed and is ready for QA.',
        }),
      });

      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        ok: true,
        duplicate: false,
        outcome: 'completed_for_review',
        outcome_applied: true,
        next_status: 'review',
      });

      const task = await getDb().get(`SELECT status, custom_fields_json FROM tasks WHERE id = 449`) as { status: string; custom_fields_json: string | null };
      expect(task.status).toBe('review');
      expect(JSON.parse(task.custom_fields_json ?? '{}')).toMatchObject({
        review_commit: '1234567890abcdef1234567890abcdef12345678',
      });
    } finally {
      await stopTestServer(server);
    }
  });

  it('reprocesses a rejected deployed_for_qa receipt after missing configuration evidence is recorded', async () => {
    const db = getDb();
    (cleanupTaskExecutionLinkage as jest.Mock).mockClear();
    await db.run(`
      INSERT INTO workflow_task_transition_requirements (tenant_id, workflow_id, project_id, workflow_type, task_type, outcome, field_name, message)
      VALUES (1, 10, 1, 'generic', 'backend', 'completed_for_review', 'configuration_resource', 'configuration_resource required')
    `);
    await db.run(`UPDATE tasks SET status = 'dev_deploying' WHERE id = 449`);

    const apiKey = await issueLeaseManagerApiKey();
    const { server, baseUrl } = await startTestServer();
    const payload = {
      source: DEV_ENV_LEASE_MANAGER_SOURCE,
      event: 'deployed_for_qa',
      task_id: 449,
      environment_id: 'agent-hq-dev',
      queue_id: 'queue-config-retry',
      lease_id: 'lease-config-retry',
      branch: 'cinder-backend/task-980-preserve-lifecycle-recovery-after-deploy',
      commit_sha: '5414a60758c163677f05d7f1faea3897c47be042',
      review_url: 'http://127.0.0.1:3510',
      message: 'Deploy completed before configuration evidence was recorded.',
    };

    try {
      const rejected = await fetch(`${baseUrl}/api/v1/external/task-events`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': apiKey,
        },
        body: JSON.stringify(payload),
      });

      expect(rejected.status).toBe(409);
      expect(await rejected.json()).toMatchObject({
        ok: false,
        code: 'external_task_event_transition_refused',
        receipt_accepted: true,
        processing_state: 'rejected',
        action_target: 'completed_for_review',
      });

      let task = await db.get(`
        SELECT status, active_instance_id, custom_fields_json
        FROM tasks
        WHERE id = 449
      `) as {
        status: string;
        active_instance_id: number | null;
        custom_fields_json: string | null;
      };
      expect(task.status).toBe('dev_deploying');
      expect(task.active_instance_id).toBe(1784);
      expect(JSON.parse(task.custom_fields_json ?? '{}').review_branch ?? null).toBeNull();
      expect(JSON.parse(task.custom_fields_json ?? '{}').review_commit ?? null).toBeNull();
      expect(cleanupTaskExecutionLinkage).not.toHaveBeenCalled();

      await db.run(`
        UPDATE tasks
        SET custom_fields_json = ?
        WHERE id = 449
      `, JSON.stringify({
                configuration_resource: 'dev-environment-lease-manager:lease-config-retry/configuration',
                configuration_review_hash: 'config-hash-980',
                configuration_review_receipt: 'receipt-config-980',
              }));

      const recovered = await fetch(`${baseUrl}/api/v1/external/task-events`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': apiKey,
        },
        body: JSON.stringify(payload),
      });

      expect(recovered.status).toBe(200);
      expect(await recovered.json()).toMatchObject({
        ok: true,
        duplicate: false,
        reprocessed: true,
        outcome: 'completed_for_review',
        outcome_applied: true,
        next_status: 'review',
      });

      const recoveredTask = await db.get(`
        SELECT status, custom_fields_json
        FROM tasks
        WHERE id = 449
      `) as {
        status: string;
        custom_fields_json: string | null;
      };
      const recoveredCustomFields = JSON.parse(recoveredTask.custom_fields_json ?? '{}') as Record<string, unknown>;
      expect(recoveredTask.status).toBe('review');
      expect(recoveredCustomFields.review_branch).toBe('cinder-backend/task-980-preserve-lifecycle-recovery-after-deploy');
      expect(recoveredCustomFields.review_commit).toBe('5414a60758c163677f05d7f1faea3897c47be042');
      expect(recoveredCustomFields.review_url).toBe('http://127.0.0.1:3510');
      expect(recoveredCustomFields).toMatchObject({
        configuration_resource: 'dev-environment-lease-manager:lease-config-retry/configuration',
      });
      expect(cleanupTaskExecutionLinkage).toHaveBeenCalledTimes(1);
      const cleanupCall = (cleanupTaskExecutionLinkage as jest.Mock).mock.calls[0];
      expect(cleanupCall[0]).not.toBe(db);
      expect(cleanupCall[0].inTransaction).toBe(true);
      expect(cleanupTaskExecutionLinkage).toHaveBeenCalledWith(
        expect.objectContaining({ inTransaction: true }),
        449,
        expect.objectContaining({
          changedBy: 'task_outcome',
        }),
      );

      const third = await fetch(`${baseUrl}/api/v1/external/task-events`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': apiKey,
        },
        body: JSON.stringify(payload),
      });
      expect(third.status).toBe(200);
      expect(await third.json()).toMatchObject({
        ok: true,
        duplicate: true,
        processing_state: 'duplicate',
      });
      expect(cleanupTaskExecutionLinkage).toHaveBeenCalledTimes(1);

      const receipts = await db.all(`
        SELECT processing_state, processing_error, mapping_action_target
        FROM external_task_event_receipts
        WHERE queue_id = 'queue-config-retry'
      `) as Array<{
        processing_state: string;
        processing_error: string | null;
        mapping_action_target: string;
      }>;
      expect(receipts).toHaveLength(1);
      expect(receipts[0]).toMatchObject({
        processing_state: 'processed',
        processing_error: null,
        mapping_action_target: 'completed_for_review',
      });

      const outcomeNotes = await db.get(`
        SELECT COUNT(*) AS count
        FROM task_notes
        WHERE task_id = 449 AND content LIKE 'Outcome: completed_for_review%'
      `) as { count: number };
      const workflowNotes = await db.get(`
        SELECT COUNT(*) AS count
        FROM task_notes
        WHERE task_id = 449 AND content LIKE 'Workflow event received%'
      `) as { count: number };
      const transitions = await db.get(`
        SELECT COUNT(*) AS count
        FROM task_events
        WHERE task_id = 449 AND from_status = 'dev_deploying' AND to_status = 'review'
      `) as { count: number };
      expect(outcomeNotes.count).toBe(1);
      expect(workflowNotes.count).toBe(1);
      expect(transitions.count).toBe(1);
    } finally {
      await stopTestServer(server);
    }
  });

  it('accepts deploy_failed and records blocked failure metadata', async () => {
    const apiKey = await issueLeaseManagerApiKey();
    const { server, baseUrl } = await startTestServer();

    try {
      const response = await fetch(`${baseUrl}/api/v1/external/task-events`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': apiKey,
        },
        body: JSON.stringify({
          source: DEV_ENV_LEASE_MANAGER_SOURCE,
          event: 'deploy_failed',
          task_id: 449,
          environment_id: 'agent-hq-dev',
          queue_id: 'queue-456',
          lease_id: 'lease-456',
          message: 'pnpm build failed during review deploy.',
        }),
      });

      expect(response.status).toBe(200);
      const body = await response.json() as { ok: boolean; outcome?: string | null; next_status?: string };
      expect(body).toMatchObject({ ok: true, outcome: 'env_blocked', next_status: 'stalled' });

      const task = await getDb().get(`SELECT status, failure_detail FROM tasks WHERE id = 449`) as {
        status: string;
        failure_detail: string | null;
      };
      expect(task.status).toBe('stalled');
      expect(String(task.failure_detail)).toContain('pnpm build failed during review deploy.');
    } finally {
      await stopTestServer(server);
    }
  });

  it('durably records deploy_failed before rejecting an invalid mapped outcome', async () => {
    const db = getDb();
    await db.run(`DELETE FROM external_event_mappings`);
    await db.run(`
      INSERT INTO external_event_mappings (
        tenant_id, project_id, source, event_name, task_type, status_includes_json, status_excludes_json,
        action_kind, action_target, apply_review_evidence, apply_failure_detail, enabled, priority
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `, 1, null, DEV_ENV_LEASE_MANAGER_SOURCE, 'deploy_failed', 'backend', JSON.stringify(['dev_deploying']), JSON.stringify([]), 'outcome', 'not_a_configured_outcome', 0, 1, 1, 900);
    await db.run(`UPDATE tasks SET status = 'dev_deploying' WHERE id = 449`);

    const apiKey = await issueLeaseManagerApiKey();
    const { server, baseUrl } = await startTestServer();

    try {
      const response = await fetch(`${baseUrl}/api/v1/external/task-events`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': apiKey,
          'user-agent': 'lease-manager-test',
        },
        body: JSON.stringify({
          source: DEV_ENV_LEASE_MANAGER_SOURCE,
          event: 'deploy_failed',
          task_id: 449,
          environment_id: 'agent-hq-dev',
          queue_id: 'c3ff00e4-b37e-4f2c-b902-374f34d396c4',
          lease_id: 'lease-invalid-outcome',
          branch: 'cinder-backend/task-887',
          commit_sha: 'feedface1234',
          failure_class: 'api_health_failed',
          phase: 'health_check',
          message: 'Deploy failed, but the mapped workflow outcome is invalid.',
        }),
      });

      expect(response.status).toBe(500);
      const body = await response.json() as Record<string, unknown>;
      expect(body).toMatchObject({
        ok: false,
        code: 'external_task_event_processing_failed',
        receipt_accepted: true,
        task_id: 449,
        event: 'deploy_failed',
        processing_state: 'rejected',
        action_kind: 'outcome',
        action_target: 'not_a_configured_outcome',
      });
      expect(body.receipt_id).toBeTruthy();

      const receipt = await db.get(`
        SELECT processing_state,
               processing_error,
               mapping_id,
               mapping_action_kind,
               mapping_action_target,
               payload_json,
               request_metadata_json,
               processed_at
        FROM external_task_event_receipts
        WHERE queue_id = ?
      `, 'c3ff00e4-b37e-4f2c-b902-374f34d396c4') as {
        processing_state: string;
        processing_error: string;
        mapping_id: number;
        mapping_action_kind: string;
        mapping_action_target: string;
        payload_json: string;
        request_metadata_json: string;
        processed_at: string | null;
      };
      expect(receipt).toBeTruthy();
      expect(receipt.processing_state).toBe('rejected');
      expect(receipt.processing_error).toContain('not_a_configured_outcome');
      expect(receipt.mapping_id).toBeTruthy();
      expect(receipt.mapping_action_kind).toBe('outcome');
      expect(receipt.mapping_action_target).toBe('not_a_configured_outcome');
      expect(receipt.payload_json).toContain('api_health_failed');
      expect(receipt.request_metadata_json).toContain('lease-manager-test');
      expect(receipt.processed_at).toBeTruthy();

      const task = await db.get(`SELECT status, failure_detail FROM tasks WHERE id = 449`) as {
        status: string;
        failure_detail: string | null;
      };
      expect(task.status).toBe('dev_deploying');
      expect(task.failure_detail).toBeNull();

      const notes = await db.get(`SELECT COUNT(*) as count FROM task_notes WHERE task_id = 449`) as { count: number };
      const history = await db.get(`SELECT COUNT(*) as count FROM task_history WHERE task_id = 449`) as { count: number };
      expect(notes.count).toBe(0);
      expect(history.count).toBe(0);
    } finally {
      await stopTestServer(server);
    }
  });

  it('seeds deploy failure classes as workflow events mapped to env_blocked', async () => {
    const db = getDb();
    const rows = await db.all(`
      SELECT event_name, action_kind, action_target, apply_failure_detail
      FROM external_event_mappings
      WHERE source = ?
        AND event_name IN (${DEV_ENV_DEPLOY_FAILURE_EVENTS.map(() => '?').join(',')})
      ORDER BY event_name
    `, DEV_ENV_LEASE_MANAGER_SOURCE, ...DEV_ENV_DEPLOY_FAILURE_EVENTS) as Array<{
      event_name: string;
      action_kind: string;
      action_target: string;
      apply_failure_detail: number;
    }>;

    expect(rows).toHaveLength(DEV_ENV_DEPLOY_FAILURE_EVENTS.length);
    expect(rows).toEqual(expect.arrayContaining(
      DEV_ENV_DEPLOY_FAILURE_EVENTS.map((eventName) => expect.objectContaining({
        event_name: eventName,
        action_kind: 'outcome',
        action_target: 'env_blocked',
        apply_failure_detail: 1,
      })),
    ));
  });

  it('accepts a structured database_migration_failed event and preserves failure details', async () => {
    const apiKey = await issueLeaseManagerApiKey();
    const { server, baseUrl } = await startTestServer();

    try {
      const response = await fetch(`${baseUrl}/api/v1/external/task-events`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': apiKey,
        },
        body: JSON.stringify({
          source: DEV_ENV_LEASE_MANAGER_SOURCE,
          event: 'database_migration_failed',
          task_id: 449,
          environment_id: 'agent-hq-dev',
          queue_id: 'queue-db-failed',
          lease_id: 'lease-db-failed',
          failure_class: 'database_migration_failed',
          phase: 'preflight',
          error: {
            migration_id: '20260516_551_routing_rule_scope',
            stderr: 'no such column: project_id',
          },
          message: 'Migration preflight failed before mutating the shared dev database.',
        }),
      });

      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        ok: true,
        outcome: 'env_blocked',
        next_status: 'stalled',
      });

      const task = await getDb().get(`SELECT status, failure_detail FROM tasks WHERE id = 449`) as {
        status: string;
        failure_detail: string | null;
      };
      expect(task.status).toBe('stalled');
      expect(String(task.failure_detail)).toContain('Failure Class: database_migration_failed');
      expect(String(task.failure_detail)).toContain('Phase: preflight');
      expect(String(task.failure_detail)).toContain('no such column: project_id');
    } finally {
      await stopTestServer(server);
    }
  });

  it('rejects malformed deployed_for_qa events without mutating the task but keeps the receipt', async () => {
    const apiKey = await issueLeaseManagerApiKey();
    const { server, baseUrl } = await startTestServer();

    try {
      const response = await fetch(`${baseUrl}/api/v1/external/task-events`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': apiKey,
        },
        body: JSON.stringify({
          source: DEV_ENV_LEASE_MANAGER_SOURCE,
          event: 'deployed_for_qa',
          task_id: 449,
          environment_id: 'agent-hq-dev',
          queue_id: 'queue-123',
          lease_id: 'lease-123',
          branch: 'cinder-backend/task-449-external-task-events',
          review_url: 'http://127.0.0.1:3510',
          message: 'Missing commit SHA should fail validation.',
        }),
      });

      expect(response.status).toBe(400);
      const body = await response.json() as { code?: string };
      expect(body.code).toBe('external_task_event_validation_failed');

      const task = await getDb().get(`SELECT status, custom_fields_json FROM tasks WHERE id = 449`) as {
        status: string;
        custom_fields_json: string | null;
      };
      const customFields = JSON.parse(task.custom_fields_json ?? '{}') as Record<string, unknown>;
      expect(task.status).toBe('in_progress');
      expect(customFields.review_branch ?? null).toBeNull();
      expect(customFields.review_commit ?? null).toBeNull();

      const notes = await getDb().get(`SELECT COUNT(*) as count FROM task_notes WHERE task_id = 449`) as { count: number };
      const history = await getDb().get(`SELECT COUNT(*) as count FROM task_history WHERE task_id = 449`) as { count: number };
      const receipts = await getDb().all(`
        SELECT processing_state,
               processing_error,
               mapping_action_target
        FROM external_task_event_receipts
        WHERE task_id = 449
      `) as Array<{
        processing_state: string;
        processing_error: string;
        mapping_action_target: string;
      }>;
      expect(notes.count).toBe(0);
      expect(history.count).toBe(0);
      expect(receipts).toHaveLength(1);
      expect(receipts[0].processing_state).toBe('rejected');
      expect(receipts[0].processing_error).toContain('review_commit');
      expect(receipts[0].mapping_action_target).toBe('completed_for_review');
    } finally {
      await stopTestServer(server);
    }
  });

  it('deduplicates identical accepted events without repeating notes or history', async () => {
    const apiKey = await issueLeaseManagerApiKey();
    const { server, baseUrl } = await startTestServer();
    const payload = {
      source: DEV_ENV_LEASE_MANAGER_SOURCE,
      event: 'dev_deploy_queued',
      task_id: 449,
      environment_id: 'agent-hq-dev',
      queue_id: 'queue-789',
      lease_id: 'lease-789',
      message: 'Queued for the shared dev environment.',
    };

    try {
      const first = await fetch(`${baseUrl}/api/v1/external/task-events`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': apiKey,
        },
        body: JSON.stringify(payload),
      });
      expect(first.status).toBe(200);
      expect((await first.json() as { duplicate: boolean }).duplicate).toBe(false);

      const second = await fetch(`${baseUrl}/api/v1/external/task-events`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': apiKey,
        },
        body: JSON.stringify(payload),
      });
      expect(second.status).toBe(200);
      expect((await second.json() as { duplicate: boolean }).duplicate).toBe(true);

      const noteCount = await getDb().get(`SELECT COUNT(*) as count FROM task_notes WHERE task_id = 449`) as { count: number };
      const historyCount = await getDb().get(`SELECT COUNT(*) as count FROM task_history WHERE task_id = 449 AND field = 'external_event_name'`) as { count: number };
      const receiptCount = await getDb().get(`SELECT COUNT(*) as count FROM external_task_event_receipts WHERE task_id = 449`) as { count: number };
      expect(noteCount.count).toBe(1);
      expect(historyCount.count).toBe(1);
      expect(receiptCount.count).toBe(1);
    } finally {
      await stopTestServer(server);
    }
  });

  it('rejects unauthorized or unknown-source callers', async () => {
    const apiKey = await issueLeaseManagerApiKey();
    const { server, baseUrl } = await startTestServer();

    try {
      const unauthorized = await fetch(`${baseUrl}/api/v1/external/task-events`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          source: DEV_ENV_LEASE_MANAGER_SOURCE,
          event: 'dev_deploy_queued',
          task_id: 449,
          environment_id: 'agent-hq-dev',
          queue_id: 'queue-999',
          lease_id: 'lease-999',
          message: 'Queued without auth.',
        }),
      });
      expect(unauthorized.status).toBe(401);

      const unknownSource = await fetch(`${baseUrl}/api/v1/external/task-events`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': apiKey,
        },
        body: JSON.stringify({
          source: 'unknown_service',
          event: 'dev_deploy_queued',
          task_id: 449,
          environment_id: 'agent-hq-dev',
          queue_id: 'queue-999',
          lease_id: 'lease-999',
          message: 'Queued from an unsupported source.',
        }),
      });
      expect(unknownSource.status).toBe(403);

      const noteCount = await getDb().get(`SELECT COUNT(*) as count FROM task_notes WHERE task_id = 449`) as { count: number };
      expect(noteCount.count).toBe(0);
    } finally {
      await stopTestServer(server);
    }
  });
});

import integrations,{inbound} from './integrations';
import {deliver,enqueue,sign} from '../lib/integrationEvents';
import {listRemoteMcpIdentities} from '../mcp/oauth/identities';

describe('standalone integrations',()=>{
  beforeEach(async()=>{
    tempDir=fs.mkdtempSync(path.join(os.tmpdir(),'integration-test-'));
    await resetDb();
    process.env.AGENT_HQ_INTEGRATION_KEYS=tempDir;
  });
  afterEach(async()=>{
    delete process.env.AGENT_HQ_INTEGRATION_KEYS;
    await teardownTestDb();
    fs.rmSync(tempDir,{recursive:true,force:true});
  });
  it('keeps both external and integration consent identities independent', async()=>{
    const db=getDb();
    await db.run("UPDATE agents SET agent_kind='external',oauth_selectable=true WHERE id IN (7,43)");
    const key=await issueLeaseManagerApiKey();
    await db.run("UPDATE agents SET agent_kind='integration' WHERE id=7");
    expect((await listRemoteMcpIdentities(db)).map(x=>x.agentId).sort()).toEqual([43,7]);
    expect(key).toBeTruthy();
    expect(Number(await db.value("SELECT count(*) FROM mcp_api_keys WHERE agent_id=7"))).toBeGreaterThan(0);
    expect(await db.value('SELECT id FROM core.integrations')).toBe(7);
  });
  it('enforces scopes, authenticates in both directions, persists only committed events and retries',async()=>{
    const db=getDb();
    const secret='x'.repeat(44);
    fs.writeFileSync(path.join(tempDir,'1-example.key'),secret);
    const app=express();
    let attempts=0;
    let sent:Record<string,unknown>={};
    app.post('/events',express.raw({type:'application/json'}),(req,res)=>{
      if(req.get('x-hq-signature')!==sign(secret,'out',req.get('x-hq-time')!,req.body.toString()))return res.sendStatus(401);
      sent=JSON.parse(req.body.toString());
      return res.sendStatus(++attempts===1?503:204);
    });
    app.post('/integration-events/:tenant/:slug',express.raw({type:'application/json'}),inbound);
    app.use(express.json());
    app.use('/api/v1',authenticateTestApiRequest());
    app.use('/api/v1/integrations',integrations);
    const server=app.listen(0,'127.0.0.1');
    await new Promise<void>(resolve=>server.once('listening',resolve));
    const base='http://127.0.0.1:'+(server.address() as {port:number}).port;
    try {
      const settings={scopes:[{project:1,workflow:10}],types:['backend'],receive:true,send:true,
        subscribe:['qa_pass'],publish:['ack'],fields:['review_commit'],url:base+'/events'};
      const response=await fetch(base+'/api/v1/integrations',{method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({slug:'example',name:'Example',settings})});
      expect(response.status).toEqual(200);
      expect((await fetch(base+'/api/v1/integrations')).status).toBe(200);
      await db.run("UPDATE tasks SET custom_fields_json=? WHERE id=449",JSON.stringify({review_commit:'a'.repeat(40),private:'omit'}));
      await db.run("UPDATE job_instances SET task_outcome='qa_pass' WHERE id=1784");
      await expect(db.withTransaction(async tx=>{
        await enqueue(tx,449,'review','awaiting_release_approval','qa_pass',1784,'cinder-backend');
        throw Error('rollback');
      })).rejects.toThrow('rollback');
      await enqueue(db,449,'review','ready','qa_fail',1784,'cinder-backend');
      expect(await deliver(db)).toBe(false);
      await enqueue(db,449,'review','awaiting_release_approval','qa_pass',1784,'cinder-backend');
      expect(await deliver(db)).toBe(true);
      expect(sent).toMatchObject({agent_id:42,task_id:449});
      expect(sent.evidence).toEqual({review_commit:'a'.repeat(40)});
      await db.run('UPDATE core.integration_deliveries SET due_at=now()');
      expect(await deliver(db)).toBe(true);
      expect(await db.value('SELECT state FROM core.integration_deliveries')).toEqual('delivered');
      const post=(event:string,task=449,direction:'in'|'out'='in')=>{
        const raw=JSON.stringify({source:'example',event,event_id:'unique',task_id:task});
        const ts=String(Math.floor(Date.now()/1000));
        return globalThis.fetch(base+'/integration-events/1/example',{method:'POST',body:raw,headers:{
          'content-type':'application/json','x-hq-time':ts,'x-hq-signature':sign(secret,direction,ts,raw)}});
      };
      expect((await post('ack',449,'out')).status).toBe(401);
      expect((await post('ack',800)).status).toBe(403);
      expect((await post('nope')).status).toBe(403);
      expect((await post('ack')).status).toBe(200);
      expect(await (await post('ack')).json()).toMatchObject({duplicate:true});
    } finally {await stopTestServer(server);}
  });
});

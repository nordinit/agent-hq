import { applyRuntimeEndToJobInstance } from './runtimeEnd';
import { retryDispatchOnce } from '../tasks/writeModel';
import { applyTaskOutcome } from '../../lib/taskOutcome';
import { configureTestWorkflowStatuses, RELEASE_STATUSES_FOR_TESTS } from '../../db/testWorkflowStatuses';
import { completeRunInstance, recordInstanceCheckIn, startRunInstance } from './callbacks';
import { dispatchFailureBackoffSeconds, MAX_DISPATCH_FAILURE_BACKOFF_SECONDS } from '../../lib/dispatchBackoff';
import { setupTestDb, teardownTestDb } from '../../db/testDb';
import { type Db } from "../../db/adapter/types";

jest.mock('../../integrations/telegram', () => ({
  notifyTelegram: jest.fn(() => Promise.resolve()),
}));

const PROJECT_ID = 86;
const WORKFLOW_ID = 700;
const AGENT_ID = 94;
const TASK_ID = 552;
const INSTANCE_ID = 3461;
const TENANT_ID = 42;
/** A second live instance, used by the stale-callback case as the task's real owner. */
const OTHER_INSTANCE_ID = 9999;

/**
 * Parents that the real schema requires and the old hand-built one did not: tasks.workflow_id is
 * NOT NULL and both it and project_id are foreign keys, so a task cannot exist on its own.
 */
async function seedScope(db: Db): Promise<void> {
  await db.run(`
    INSERT INTO tenants (id, name, slug, is_default)
    VALUES (?, 'Callback Test Tenant', 'callback-test', 1)
  `, TENANT_ID);
  await db.run(`
    INSERT INTO app_settings (key, value)
    VALUES ('default_tenant_id', ?), ('active_tenant_id', ?)
  `, TENANT_ID, TENANT_ID);
  await db.run(
    `INSERT INTO projects (id, tenant_id, name) VALUES (?, ?, 'Agent HQ')`,
    PROJECT_ID, TENANT_ID,
  );
  await db.run(`
    INSERT INTO workflows (id, tenant_id, project_id, name, workflow_type, status)
    VALUES (?, ?, ?, 'Routing', 'dev', 'active')
  `, WORKFLOW_ID, TENANT_ID, PROJECT_ID);
  await configureTestWorkflowStatuses(db, WORKFLOW_ID, { extra: RELEASE_STATUSES_FOR_TESTS });
  await db.run(`
    INSERT INTO agents (id, tenant_id, name, session_key, openclaw_agent_id, runtime_type)
    VALUES (?, ?, 'Cinder (Backend)', 'cinder-backend', 'cinder-backend', 'openclaw')
  `, AGENT_ID, TENANT_ID);
  await db.run(`
    INSERT INTO external_event_mappings (
      tenant_id, project_id, source, event_name, task_type, status_includes_json, status_excludes_json,
      action_kind, action_target, apply_review_evidence, apply_failure_detail, enabled, priority
    )
    VALUES (?, NULL, NULL, 'agent_started', NULL, '[]', '["in_progress","blocked","review","qa_pass","ready_to_merge","deployed","done","cancelled","failed"]', 'status', 'in_progress', 0, 0, 1, 100)
  `, TENANT_ID);
}

/**
 * tasks.active_instance_id and job_instances.task_id reference each other, so neither row can be
 * inserted already pointing at the other. The task goes in unowned and the linkage is set after
 * the instance exists.
 */
async function seedReadyTaskRun(db: Db, activeInstanceId: number | null = null): Promise<void> {
  await db.run(`
    INSERT INTO tasks (id, tenant_id, title, status, task_type, workflow_id, project_id, agent_id, updated_at)
    VALUES (?, ?, 'Allow task routing rules that apply to all task types', 'ready', 'backend', ?, ?, ?, CURRENT_TIMESTAMP)
  `, TASK_ID, TENANT_ID, WORKFLOW_ID, PROJECT_ID, AGENT_ID);
  await db.run(`
    INSERT INTO job_instances (id, tenant_id, agent_id, task_id, status, dispatched_at)
    VALUES (?, ?, ?, ?, 'running', CURRENT_TIMESTAMP)
  `, INSTANCE_ID, TENANT_ID, AGENT_ID, TASK_ID);
  if (activeInstanceId === OTHER_INSTANCE_ID) {
    // active_instance_id is a foreign key now, so "owned by another instance" has to be a real
    // competing run rather than a dangling id.
    await db.run(`
      INSERT INTO job_instances (id, tenant_id, agent_id, task_id, status, dispatched_at)
      VALUES (?, ?, ?, ?, 'running', CURRENT_TIMESTAMP)
    `, OTHER_INSTANCE_ID, TENANT_ID, AGENT_ID, TASK_ID);
  }
  if (activeInstanceId !== null) {
    await db.run(`UPDATE tasks SET active_instance_id = ? WHERE id = ?`, activeInstanceId, TASK_ID);
  }
}

describe('startRunInstance task ownership repair', () => {
  let db: Db;

  beforeEach(async () => {
    db = await setupTestDb();
    await seedScope(db);
  });

  afterEach(async () => {
    await teardownTestDb();
  });

  it('reattaches a matching live instance before applying the agent_started status mapping', async () => {
    await seedReadyTaskRun(db);

    expect(await startRunInstance(db, INSTANCE_ID, 'run:3461')).toEqual({ ok: true, id: INSTANCE_ID, session_key: 'run:3461' });

    const task = await db.get(`SELECT status, active_instance_id FROM tasks WHERE id = ?`, TASK_ID) as {
      status: string;
      active_instance_id: number | null;
    };
    expect(task).toEqual({ status: 'in_progress', active_instance_id: INSTANCE_ID });

    const history = await db.all(`
      SELECT field, old_value, new_value
      FROM task_history
      WHERE task_id = ?
      ORDER BY id
    `, TASK_ID);
    expect(history).toEqual([
      { field: 'active_instance_id', old_value: null, new_value: '3461' },
      { field: 'workflow_event_source', old_value: null, new_value: 'agent_hq_runtime' },
      { field: 'workflow_event_source_kind', old_value: null, new_value: 'agent_hq_internal' },
      { field: 'workflow_event_name', old_value: null, new_value: 'agent_started' },
      { field: 'workflow_event_instance_id', old_value: null, new_value: '3461' },
      { field: 'status', old_value: 'ready', new_value: 'in_progress' },
    ]);
  });

  it('does not let a stale start callback steal a task owned by another instance', async () => {
    await seedReadyTaskRun(db, OTHER_INSTANCE_ID);

    expect(await startRunInstance(db, INSTANCE_ID, 'run:3461')).toEqual({ ok: true, id: INSTANCE_ID, session_key: 'run:3461' });

    const task = await db.get(`SELECT status, active_instance_id FROM tasks WHERE id = ?`, TASK_ID) as {
      status: string;
      active_instance_id: number | null;
    };
    expect(task).toEqual({ status: 'ready', active_instance_id: OTHER_INSTANCE_ID });
  });

  it.each(['approved', 'submitted', 'closed', 'poc_pending', 'ready'])(
    'honors a workflow-specific protected-status rule when starting from %s', async (status) => {
      await seedReadyTaskRun(db, INSTANCE_ID);
      await db.run(`UPDATE external_event_mappings SET source = 'agent_hq_runtime' WHERE event_name = 'agent_started'`);
      await db.run(`UPDATE workflows SET workflow_type = 'lead_generation' WHERE id = ?`, WORKFLOW_ID);
      await db.run(`UPDATE tasks SET status = ?, task_type = 'proposal' WHERE id = ?`, status, TASK_ID);
      await db.run(`INSERT INTO external_event_mappings (
        tenant_id, project_id, workflow_id, workflow_type, source, event_name,
        status_includes_json, status_excludes_json, action_kind, action_target, enabled, priority
      ) VALUES (?, ?, ?, 'lead_generation', 'agent_hq_runtime', 'agent_started',
        '["approved","submitted","closed","poc_pending"]', '[]', 'ignore', NULL, 1, 200)`, TENANT_ID, PROJECT_ID, WORKFLOW_ID);

      await startRunInstance(db, INSTANCE_ID, 'run:3461');
      expect(await db.get(`SELECT status, active_instance_id FROM tasks WHERE id = ?`, TASK_ID)).toEqual({
        status: status === 'ready' ? 'in_progress' : status, active_instance_id: INSTANCE_ID,
      });
      expect(await db.get(`SELECT status FROM job_instances WHERE id = ?`, INSTANCE_ID)).toMatchObject({ status: 'running' });
      if (status !== 'ready') {
        expect(await db.all(`SELECT * FROM task_history WHERE task_id = ? AND field = 'status'`, TASK_ID)).toEqual([]);
      }
    },
  );
});

describe('completeRunInstance runtime failure', () => {
  let db: Db;

  beforeEach(async () => {
    db = await setupTestDb();
    await seedScope(db);
  });

  afterEach(async () => {
    await teardownTestDb();
  });

  async function seedInProgressRun(): Promise<void> {
    await seedReadyTaskRun(db, INSTANCE_ID);
    await db.run(`UPDATE tasks SET status = 'in_progress' WHERE id = ?`, TASK_ID);
    await db.run(`UPDATE job_instances SET session_key = 'run:3461' WHERE id = ?`, INSTANCE_ID);
  }

  async function addTransition(outcome: string, toStatus: string): Promise<void> {
    await db.run(`INSERT INTO workflow_task_transitions
      (tenant_id, workflow_id, task_type, from_status, outcome, to_status, enabled, priority)
      VALUES (?, ?, 'backend', 'in_progress', ?, ?, 1, 100)`, TENANT_ID, WORKFLOW_ID, outcome, toStatus);
  }

  it('posts the built-in runtime_failed outcome and routes it like any other outcome', async () => {
    await seedInProgressRun();
    await addTransition('runtime_failed', 'blocked');

    await expect(completeRunInstance(db, INSTANCE_ID, {
      status: 'failed',
      summary: 'Runtime process exited with code 1',
    })).resolves.toEqual({ ok: true, id: INSTANCE_ID, status: 'failed' });

    const task = await db.get(`SELECT status, failure_detail FROM tasks WHERE id = ?`, TASK_ID) as { status: string; failure_detail: string | null };
    expect(task.status).toBe('blocked');
    expect(task.failure_detail).toContain('Run failed before its agent posted an outcome');
    expect(await db.value('SELECT status FROM job_instances WHERE id = ?', INSTANCE_ID)).toBe('failed');
    expect(await db.value('SELECT task_outcome FROM job_instances WHERE id = ?', INSTANCE_ID)).toBe('runtime_failed');

    const note = await db.get(`SELECT content FROM task_notes WHERE task_id = ? AND content LIKE 'Run failed%' ORDER BY id DESC LIMIT 1`, TASK_ID) as { content: string };
    expect(note.content).toContain('not an outcome the agent reported');
  });

  it('keeps the task where it is to be dispatched again when no transition routes runtime_failed', async () => {
    await seedInProgressRun();
    // A blocked route exists, and runtime_failed does not borrow it.
    await addTransition('blocked', 'blocked');

    await expect(completeRunInstance(db, INSTANCE_ID, {
      status: 'failed',
      summary: 'OpenClaw state-lifecycle coordinator contention',
    })).resolves.toEqual({ ok: true, id: INSTANCE_ID, status: 'failed' });

    expect(await db.value('SELECT status FROM job_instances WHERE id = ?', INSTANCE_ID)).toBe('failed');
    expect(await db.get('SELECT status, failure_detail FROM tasks WHERE id = ?', TASK_ID))
      .toEqual({ status: 'in_progress', failure_detail: expect.stringContaining('will be dispatched again') });
    expect(await db.get(`SELECT new_value FROM task_history
      WHERE task_id = ? AND field = 'runtime_failed_unrouted'`, TASK_ID))
      .toEqual({ new_value: expect.stringContaining('Cannot apply outcome "runtime_failed" from "in_progress"') });
  });

  async function nextRun(id: number) {
    await db.run(`INSERT INTO job_instances (id, tenant_id, agent_id, task_id, status, dispatched_at)
      VALUES (?, ?, ?, ?, 'running', CURRENT_TIMESTAMP)`, id, TENANT_ID, AGENT_ID, TASK_ID);
    await db.run('UPDATE tasks SET active_instance_id = ? WHERE id = ?', id, TASK_ID);
  }

  async function safeStage() {
    await addTransition('blocked', 'blocked');
    await db.run("UPDATE workflows SET safe_outcome_retry_statuses = ARRAY['in_progress'] WHERE id = ?", WORKFLOW_ID);
    await db.run(`INSERT INTO external_event_mappings
      (tenant_id, source, event_name, action_kind, enabled, priority)
      VALUES (?, 'agent_hq_runtime', 'no_semantic_handoff_posted', 'ignore', 1, 100)`, TENANT_ID);
  }

  function nativeEnd(id: number) {
    return applyRuntimeEndToJobInstance(db, {
      instanceId: id, runtimeName: 'Claude Code',
      event: { type: 'end', sessionKey: 'run:' + id, success: true, endedAt: new Date().toISOString() },
    });
  }

  it('accounts for a native end and duplicate callbacks once, then holds on the next missing handoff', async () => {
    await seedInProgressRun();
    await safeStage();
    await Promise.all([nativeEnd(INSTANCE_ID), completeRunInstance(db, INSTANCE_ID, { status: 'done' })]);
    expect(await completeRunInstance(db, INSTANCE_ID, { status: 'done' })).toMatchObject({ status: 'failed' });
    expect(await db.get('SELECT status, failure_code, runtime_end_success, task_outcome FROM job_instances WHERE id = ?', INSTANCE_ID))
      .toEqual({ status: 'failed', failure_code: 'missing_required_outcome', runtime_end_success: 1, task_outcome: null });
    expect(await db.get('SELECT retry_count, dispatch_retry FROM tasks WHERE id = ?', TASK_ID))
      .toMatchObject({ retry_count: 1, dispatch_retry: { hold: null, count: 1 } });
    await nextRun(INSTANCE_ID + 1);
    await completeRunInstance(db, INSTANCE_ID + 1, {});
    await nativeEnd(INSTANCE_ID + 1);
    expect(await db.get('SELECT status, paused_at, retry_count, dispatch_retry FROM tasks WHERE id = ?', TASK_ID))
      .toMatchObject({ status: 'in_progress', paused_at: null, retry_count: 2, dispatch_retry: { hold: 'retry_limit' } });
    expect(await db.value("SELECT count(*) FROM task_history WHERE field = 'dispatch_failure'")).toBe(2);
    expect(await db.value("SELECT count(*) FROM notification_records WHERE type = 'task_dispatch_held'")).toBe(1);
    await db.run('UPDATE tasks SET active_instance_id = NULL WHERE id = ?', TASK_ID);
    const grant = (id: number) => retryDispatchOnce(db, TENANT_ID, TASK_ID, id, 'operator');
    await expect(grant(INSTANCE_ID)).rejects.toMatchObject({ status: 409 });
    await expect(grant(INSTANCE_ID + 1)).resolves.toMatchObject({ ok: true });
    await expect(grant(INSTANCE_ID + 1)).rejects.toMatchObject({ status: 409 });
    expect(await db.value("SELECT count(*) FROM task_history WHERE field = 'dispatch_retry_granted'")).toBe(1);
  });

  it('holds an unclassified stage immediately and reconciles a real late outcome', async () => {
    await seedInProgressRun();
    await addTransition('blocked', 'blocked');
    await nativeEnd(INSTANCE_ID);
    expect(await db.value("SELECT dispatch_retry->>'hold' FROM tasks WHERE id = ?", TASK_ID)).toBe('review_required');
    await applyTaskOutcome(db, { taskId: TASK_ID, instanceId: INSTANCE_ID, changedBy: 'agent', outcome: 'blocked' });
    expect(await db.get('SELECT status, retry_count, dispatch_retry FROM tasks WHERE id = ?', TASK_ID))
      .toEqual({ status: 'blocked', retry_count: 0, dispatch_retry: null });
  });

  it('processes a completion check-in through the same claim as a later callback', async () => {
    await seedInProgressRun();
    await safeStage();
    const checkIn = await recordInstanceCheckIn(db, INSTANCE_ID, { stage: 'completion', outcome: 'completed' });
    expect(checkIn).toMatchObject({ task_id: TASK_ID, note_created: true });
    expect(await completeRunInstance(db, INSTANCE_ID, {})).toMatchObject({ status: 'failed' });
    expect(await db.value("SELECT count(*) FROM task_history WHERE field = 'dispatch_failure'")).toBe(1);
  });

  it('rolls back a failed completion and permits exactly one replay', async () => {
    await seedInProgressRun();
    await safeStage();
    await expect(db.withTransaction(async tx => {
      await completeRunInstance(tx, INSTANCE_ID, {});
      throw new Error('rollback');
    })).rejects.toThrow('rollback');
    expect(await db.value('SELECT runtime_ended_at FROM job_instances WHERE id = ?', INSTANCE_ID)).toBeNull();
    expect(await db.value('SELECT retry_count FROM tasks WHERE id = ?', TASK_ID)).toBe(0);
    await nativeEnd(INSTANCE_ID);
    expect(await db.value('SELECT retry_count FROM tasks WHERE id = ?', TASK_ID)).toBe(1);
  });

  it('repairs a partially projected completion through the same missing-result policy', async () => {
    await seedInProgressRun();
    await safeStage();
    const partialEndedAt = '2026-09-01 00:00:00';
    await db.run('UPDATE job_instances SET runtime_ended_at = ?, runtime_end_success = 0 WHERE id = ?', partialEndedAt, INSTANCE_ID);
    const input = {
      instanceId: INSTANCE_ID, runtimeName: 'Claude Code', partialEndedAt,
      event: { type: 'end', sessionKey: 'run', success: true, endedAt: new Date().toISOString() },
    };
    expect(await applyRuntimeEndToJobInstance(db, input)).toMatchObject({ changed: true, nextStatus: 'failed' });
    expect(await applyRuntimeEndToJobInstance(db, input)).toMatchObject({ changed: false });
    expect(await db.value('SELECT retry_count FROM tasks WHERE id = ?', TASK_ID)).toBe(1);
  });

  it('persists a later provider reset independently of agent selection', async () => {
    await seedInProgressRun();
    const reset = new Date(Date.now() + 7200000);
    await applyRuntimeEndToJobInstance(db, {
      instanceId: INSTANCE_ID, runtimeName: 'Claude Code',
      event: { type: 'end', sessionKey: 'run', success: false, endedAt: new Date().toISOString(),
        failureCode: 'provider_limit', metadata: { retry_not_before: reset.toISOString() } },
    });
    expect(await db.value('SELECT dispatch_retry FROM tasks WHERE id = ?', TASK_ID))
      .toMatchObject({ code: 'provider_limit', hold: null, nextAt: reset.getTime() });
  });

  it('retains the rolling budget across stage visits and alerts on the fifth matching agent failure', async () => {
    await seedInProgressRun();
    for (let i = 0; i < 11; i++) {
      if (i) {
        await db.run("UPDATE tasks SET status = 'ready' WHERE id = ?", TASK_ID);
        await db.run("UPDATE tasks SET status = 'in_progress' WHERE id = ?", TASK_ID);
        await nextRun(INSTANCE_ID + i);
      }
      await completeRunInstance(db, INSTANCE_ID + i, { status: 'failed' });
      expect(await db.value("SELECT dispatch_retry->>'hold' FROM tasks WHERE id = ?", TASK_ID))
        .toBe(i < 10 ? null : 'daily_limit');
    }
    expect(await db.value("SELECT count(*) FROM notification_records WHERE type = 'agent_dispatch_failures'")).toBe(1);
    await db.run("UPDATE tasks SET status = 'ready' WHERE id = ?", TASK_ID);
    expect(await db.value("SELECT dispatch_retry->>'hold' FROM tasks WHERE id = ?", TASK_ID)).toBe('daily_limit');
  });

  it('recognizes either accepted outcome field on a callback', async () => {
    await seedInProgressRun();
    await safeStage();
    await db.run("UPDATE job_instances SET task_outcome = 'blocked' WHERE id = ?", INSTANCE_ID);
    await completeRunInstance(db, INSTANCE_ID, {});
    expect(await db.value('SELECT failure_code FROM job_instances WHERE id = ?', INSTANCE_ID)).toBeNull();
    expect(await db.value('SELECT retry_count FROM tasks WHERE id = ?', TASK_ID)).toBe(0);
  });

  async function failRun(): Promise<void> {
    await expect(completeRunInstance(db, INSTANCE_ID, {
      status: 'failed',
      summary: 'OpenClaw runtime failed (error)',
    })).resolves.toEqual({ ok: true, id: INSTANCE_ID, status: 'failed' });
  }

  it('makes an unrouted runtime failure wait out the dispatch backoff, anchored at the failure', async () => {
    await seedInProgressRun();
    await db.run(`UPDATE tasks SET dispatched_at = '2020-01-01 00:00:00', retry_count = 0 WHERE id = ?`, TASK_ID);

    await failRun();

    const task = await db.get(`SELECT retry_count, dispatched_at, failure_detail FROM tasks WHERE id = ?`, TASK_ID) as {
      retry_count: number; dispatched_at: string; failure_detail: string;
    };
    expect(task.retry_count).toBe(1);
    // Moved off the stale launch time, so a run that failed late still waits before the next one.
    expect(task.dispatched_at > '2020-01-01 00:00:00').toBe(true);
    expect(task.failure_detail).toContain(
      `will be dispatched again after ${dispatchFailureBackoffSeconds(1)} seconds (failed runs in a row: 1)`,
    );
    expect(await db.value(`SELECT new_value FROM task_history
      WHERE task_id = ? AND field = 'runtime_failed_retry_backoff_seconds'`, TASK_ID))
      .toBe(String(dispatchFailureBackoffSeconds(1)));
  });

  it('grows the backoff from the durable stage streak', async () => {
    await seedInProgressRun();
    await db.run('UPDATE tasks SET retry_count = 2 WHERE id = ?', TASK_ID);

    await failRun();

    expect(await db.value('SELECT retry_count FROM tasks WHERE id = ?', TASK_ID)).toBe(3);
    expect(await db.value('SELECT failure_detail FROM tasks WHERE id = ?', TASK_ID)).toContain(
      `after ${dispatchFailureBackoffSeconds(3)} seconds (failed runs in a row: 3)`,
    );
  });

  it('holds a fourth transient failure independently of workflow status and manual pauses', async () => {
    await seedInProgressRun();
    await db.run('UPDATE tasks SET retry_count = 3 WHERE id = ?', TASK_ID);

    await failRun();

    const task = await db.get(`SELECT status, paused_at, retry_count FROM tasks WHERE id = ?`, TASK_ID) as {
      status: string; paused_at: string | null; retry_count: number;
    };
    expect(task).toEqual({ status: 'in_progress', paused_at: null, retry_count: 4 });
    expect(await db.value("SELECT dispatch_retry->>'hold' FROM tasks WHERE id = ?", TASK_ID)).toBe('retry_limit');
    expect(dispatchFailureBackoffSeconds(task.retry_count)).toBe(MAX_DISPATCH_FAILURE_BACKOFF_SECONDS);
  });

  it('ends the stage streak when a transition routes runtime_failed', async () => {
    await seedInProgressRun();
    await db.run('UPDATE tasks SET retry_count = 1 WHERE id = ?', TASK_ID);
    await addTransition('runtime_failed', 'ready');

    await failRun();

    expect(await db.get('SELECT status, retry_count FROM tasks WHERE id = ?', TASK_ID))
      .toEqual({ status: 'ready', retry_count: 0 });
  });

  it('leaves the retry state alone when a later run has already started on the task', async () => {
    await seedInProgressRun();
    await db.run(`UPDATE tasks SET dispatched_at = '2020-01-01 00:00:00', retry_count = 0 WHERE id = ?`, TASK_ID);
    await db.run(`
      INSERT INTO job_instances (id, tenant_id, agent_id, task_id, status, dispatched_at)
      VALUES (?, ?, ?, ?, 'running', CURRENT_TIMESTAMP)
    `, INSTANCE_ID + 1, TENANT_ID, AGENT_ID, TASK_ID);

    await failRun();

    expect(await db.get('SELECT retry_count, dispatched_at FROM tasks WHERE id = ?', TASK_ID))
      .toEqual({ retry_count: 0, dispatched_at: '2020-01-01 00:00:00' });
  });
});

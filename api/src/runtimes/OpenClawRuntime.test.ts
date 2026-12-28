import { OpenClawRuntime } from './openclaw';
import { recordRunCheckIn } from '../domains/runs/observability';
import { markTaskNeedsAttentionForMissingSemanticHandoff } from '../domains/runs/lifecycleHandoff';
import { applyRuntimeFailedOutcome } from '../domains/runs/runtimeFailureEvent';
import { evaluateOpenClawInstanceSessionState } from '../domains/runs/openclawSessionState';
import { scheduleEndedActiveInstanceLinkageCleanup } from '../lib/taskLifecycle';
import { ensureCanonicalSessionForInstance } from '../lib/canonicalSessions';
import { type Db } from '../db/adapter/types';

jest.mock('../db/client', () => ({
  getDb: jest.fn(),
}));

jest.mock('../domains/runs/observability', () => ({
  recordRunCheckIn: jest.fn(),
}));

jest.mock('../domains/runs/runtimeFailureEvent', () => ({
  applyRuntimeFailedOutcome: jest.fn(),
}));

jest.mock('../lib/taskLifecycle', () => ({
  scheduleEndedActiveInstanceLinkageCleanup: jest.fn(),
}));

jest.mock('../lib/canonicalSessions', () => ({
  ensureCanonicalSessionForInstance: jest.fn(async () => null),
}));

jest.mock('../domains/runs/lifecycleHandoff', () => ({
  taskRequiresSemanticOutcome: jest.fn(() => true),
  markTaskNeedsAttentionForMissingSemanticHandoff: jest.fn(),
}));

jest.mock('../domains/runs/openclawSessionState', () => ({
  OPENCLAW_TERMINAL_QUIESCENCE_MS: 180000,
  evaluateOpenClawInstanceSessionState: jest.fn(() => ({
    state: null,
    decision: null,
    sessionFile: null,
    backfillReason: 'session_file_not_found',
  })),
}));

/**
 * Lifecycle evidence lives in `tasks.custom_fields_json`; the dedicated
 * review/qa/deploy columns were dropped from the schema. The runtime therefore
 * checks PostgreSQL's information schema before building its task lookup.
 */
const MOCKED_TABLES = new Set(['tasks', 'job_instances', 'chat_messages']);

const TASK_EVIDENCE_CUSTOM_FIELDS = {
  review_branch: 'cinder-backend/task-403-prevent-outcome-less-run-completions-fro',
  review_commit: '27bf9e9fb2f32af10d3f8cbd067f76a59b535240',
  review_url: 'http://localhost:3510/tasks/403',
  qa_verified_commit: '27bf9e9fb2f32af10d3f8cbd067f76a59b535240',
  qa_tested_url: 'http://localhost:3510/tasks/403',
};

/** SQL text is compared with insignificant whitespace collapsed. */
function normalizeSql(sql: string): string {
  return sql.replace(/\s+/g, ' ').trim();
}

describe('OpenClawRuntime terminal failure handling', () => {
  let db: Db;
  // Hoisted so the test bodies can assert against the same mocked statements the
  // adapter mock reads from; it is rebuilt per test in beforeEach.
  let statements: Map<string, { get?: jest.Mock; all?: jest.Mock; run?: jest.Mock }>;

  beforeEach(() => {
    jest.clearAllMocks();
    const { taskRequiresSemanticOutcome } = jest.requireMock('../domains/runs/lifecycleHandoff') as { taskRequiresSemanticOutcome: jest.Mock };
    taskRequiresSemanticOutcome.mockReturnValue(true);
    (evaluateOpenClawInstanceSessionState as jest.Mock).mockReturnValue({
      state: null,
      decision: null,
      sessionFile: null,
      backfillReason: 'session_file_not_found',
    });

    const statementEntries: Array<[string, { get?: jest.Mock; run?: jest.Mock; all?: jest.Mock }]> = [
      ['SELECT id, active_instance_id FROM tasks WHERE id = (SELECT task_id FROM job_instances WHERE id = ?) FOR UPDATE',
        { get: jest.fn().mockReturnValue({id: 383, active_instance_id: null}) }],
      ['SELECT id FROM job_instances WHERE id = ? FOR UPDATE', { get: jest.fn() }],
      ['SELECT 1 FROM job_instances WHERE task_id = ? AND id > ? LIMIT 1', { get: jest.fn() }],
      [
        `
        SELECT status, lifecycle_outcome_posted_at, task_outcome, task_id, session_key, stop_requested_at
        FROM job_instances
        WHERE id = ?
      `,
        {
          get: jest.fn().mockReturnValue({
            status: 'running',
            lifecycle_outcome_posted_at: null,
            task_outcome: null,
            task_id: 383,
            session_key: 'agent:test:hook:atlas:jobrun:1757',
          }),
        },
      ],
      [
        `
    SELECT content
    FROM chat_messages
    WHERE instance_id = ?
      AND role = 'assistant'
    ORDER BY timestamp DESC
    LIMIT 8
  `,
        {
          all: jest.fn().mockReturnValue([]),
        },
      ],
      [
        `
        UPDATE job_instances
        SET status = ?,
            started_at = COALESCE(started_at, ?),
            completed_at = COALESCE(completed_at, ?),
            runtime_ended_at = COALESCE(runtime_ended_at, ?),
            runtime_end_success = COALESCE(runtime_end_success, ?),
            runtime_end_error = COALESCE(?, runtime_end_error),
            runtime_end_source = COALESCE(?, runtime_end_source),
            failure_code = COALESCE(?, failure_code),
            token_input = COALESCE(?, token_input),
            token_output = COALESCE(?, token_output),
            token_total = COALESCE(?, token_total)
        WHERE id = ?
          AND status IN ('queued', 'dispatched', 'running')
          AND runtime_ended_at IS NULL AND stop_requested_at IS NULL
      `,
        {
          run: jest.fn().mockReturnValue({ changes: 1 }),
        },
      ],
      [
        `
        INSERT INTO chat_messages (id, tenant_id, agent_id, instance_id, role, content, timestamp, event_type, event_meta)
        SELECT ?, tenant_id, agent_id, id, 'system', ?, ?, 'turn_end', ?
        FROM job_instances
        WHERE id = ?
        ON CONFLICT(id) DO UPDATE SET
          content = excluded.content,
          timestamp = excluded.timestamp,
          event_type = excluded.event_type,
          event_meta = excluded.event_meta
      `,
        {
          run: jest.fn(),
        },
      ],
      [
        `
        UPDATE job_instances
        SET response = jsonb_set((COALESCE(response, '{}'))::jsonb, '{runtimeEnd}', (?)::jsonb)
        WHERE id = ?
      `,
        {
          run: jest.fn(),
        },
      ],
      [
        `SELECT 1 AS found FROM information_schema.columns
          WHERE table_schema = ANY(current_schemas(false)) AND table_name = ? AND column_name = ? LIMIT 1`,
        {
          get: jest.fn((table: string, column: string) => (
            table === 'tasks' && column === 'custom_fields_json' ? { found: 1 } : undefined
          )),
        },
      ],
      [
        `SELECT 1 AS found FROM information_schema.tables
          WHERE table_schema = ANY(current_schemas(false)) AND table_name = ? LIMIT 1`,
        {
          get: jest.fn((table: string) => (
            MOCKED_TABLES.has(table) ? { found: 1 } : undefined
          )),
        },
      ],
      [
        `
          SELECT ji.task_id, ji.agent_id,
                 t.status AS task_status,
                 t.project_id,
                 t.agent_id AS task_agent_id,
                 t.task_type,
                 t.workflow_id,
                 s.workflow_type,
                 t.custom_fields_json
          FROM job_instances ji
          LEFT JOIN tasks t ON t.id = ji.task_id
          LEFT JOIN workflows s ON s.id = t.workflow_id
          WHERE ji.id = ?
        `,
        {
          get: jest.fn().mockReturnValue({
            task_id: 383,
            agent_id: 42,
            task_status: 'review',
            project_id: 86,
            task_agent_id: 42,
            task_type: null,
            workflow_id: 9,
            workflow_type: 'enhancement',
            custom_fields_json: JSON.stringify(TASK_EVIDENCE_CUSTOM_FIELDS),
          }),
        },
      ],
    ];

    statements = new Map(statementEntries.map(([sql, stmt]) => [normalizeSql(sql), stmt])) as typeof statements;

    // The mock presents the PostgreSQL Db shape — db.get(sql, ...) / db.all(sql, ...).
    // The statements map stays the source of truth for what each query returns.
    const lookup = (sql: string) => {
      const stmt = statements.get(normalizeSql(sql));
      if (!stmt) throw new Error(`Unexpected SQL: ${sql}`);
      return stmt as { get?: jest.Mock; all?: jest.Mock; run?: jest.Mock };
    };

    db = {
      inTransaction: false,
      get: jest.fn(async (sql: string, ...params: unknown[]) => lookup(sql).get?.(...params)),
      all: jest.fn(async (sql: string, ...params: unknown[]) => lookup(sql).all?.(...params) ?? []),
      value: jest.fn(async (sql: string, ...params: unknown[]) => lookup(sql).get?.(...params)),
      run: jest.fn(async (sql: string, ...params: unknown[]) =>
        lookup(sql).run?.(...params) ?? { changes: 0, lastInsertId: null }),
      exec: jest.fn(async () => undefined),
      withTransaction: jest.fn(async (fn: (tx: Db) => Promise<unknown>) => fn(db)),
      close: jest.fn(async () => undefined),
    } as unknown as Db;

    const { getDb } = jest.requireMock('../db/client') as { getDb: jest.Mock };
    getDb.mockReturnValue(db);

    (statements.get(normalizeSql(`
    SELECT content
    FROM chat_messages
    WHERE instance_id = ?
      AND role = 'assistant'
    ORDER BY timestamp DESC
    LIMIT 8
  `)) as unknown as { all: jest.Mock }).all.mockReturnValue([]);
  });

  it('quarantines missing lifecycle handoff after runtime success on lifecycle-managed workflow states', async () => {
    const runtime = new OpenClawRuntime();
    const handleTurnEnd = (runtime as unknown as {
      handleTurnEnd: (instanceId: number, event: { success: boolean; reason: string; sessionKey: string; endedAt: string; type: string }, onRuntimeEnd?: jest.Mock) => Promise<void>;
    }).handleTurnEnd.bind(runtime);

    await handleTurnEnd(1757, {
      type: 'runEnded',
      success: true,
      reason: 'completed',
      sessionKey: 'agent:test:hook:atlas:jobrun:1757',
      endedAt: new Date().toISOString(),
    });

    expect(recordRunCheckIn).toHaveBeenCalledWith(db, expect.objectContaining({
      instanceId: 1757,
      stage: 'completion',
      runtimeEndSuccess: true,
      outcome: 'failed',
      summary: 'OpenClaw runtime ended without required lifecycle outcome',
    }));
    expect(applyRuntimeFailedOutcome).not.toHaveBeenCalled();
    expect(scheduleEndedActiveInstanceLinkageCleanup).toHaveBeenCalledWith(db, 383, 1757, {
      changedBy: 'task_lifecycle',
    });
    expect(ensureCanonicalSessionForInstance).toHaveBeenCalledWith(1757, {
      forceIngest: true,
      sessionKey: 'agent:test:hook:atlas:jobrun:1757',
    });
    expect(markTaskNeedsAttentionForMissingSemanticHandoff).toHaveBeenCalledWith(db, expect.objectContaining({
      taskId: 383,
      instanceId: 1757,
      workflowPhase: 'review',
      priorTaskStatus: 'review',
      reviewQaDeployEvidenceRecorded: 'yes',
    }));
  });

  it('persists token usage from OpenClaw terminal metadata', async () => {
    const runtime = new OpenClawRuntime();
    const handleTurnEnd = (runtime as unknown as {
      handleTurnEnd: (instanceId: number, event: { success: boolean; reason: string; sessionKey: string; endedAt: string; type: string; metadata?: Record<string, unknown> }, onRuntimeEnd?: jest.Mock) => Promise<void>;
    }).handleTurnEnd.bind(runtime);

    await handleTurnEnd(1757, {
      type: 'runEnded',
      success: true,
      reason: 'completed',
      sessionKey: 'agent:test:hook:atlas:jobrun:1757',
      endedAt: new Date().toISOString(),
      metadata: {
        usage: {
          input_tokens: 101,
          output_tokens: 202,
          total_tokens: 303,
        },
      },
    });

    const runtimeStateUpdate = statements.get(normalizeSql(`
        UPDATE job_instances
        SET status = ?,
            started_at = COALESCE(started_at, ?),
            completed_at = COALESCE(completed_at, ?),
            runtime_ended_at = COALESCE(runtime_ended_at, ?),
            runtime_end_success = COALESCE(runtime_end_success, ?),
            runtime_end_error = COALESCE(?, runtime_end_error),
            runtime_end_source = COALESCE(?, runtime_end_source),
            failure_code = COALESCE(?, failure_code),
            token_input = COALESCE(?, token_input),
            token_output = COALESCE(?, token_output),
            token_total = COALESCE(?, token_total)
        WHERE id = ?
          AND status IN ('queued', 'dispatched', 'running')
          AND runtime_ended_at IS NULL AND stop_requested_at IS NULL
      `)) as unknown as { run: jest.Mock };
    expect(runtimeStateUpdate.run).toHaveBeenCalledWith(
      expect.any(String),
      expect.any(String),
      expect.any(String),
      expect.any(String),
      1,
      null,
      'instance_complete',
      'missing_required_outcome',
      101,
      202,
      303,
      1757,
    );
  });

  it('posts a failed task outcome when provider-limit failure is detected behind a successful terminal event', async () => {
    const { taskRequiresSemanticOutcome } = jest.requireMock('../domains/runs/lifecycleHandoff') as { taskRequiresSemanticOutcome: jest.Mock };
    taskRequiresSemanticOutcome.mockReturnValue(false);
    (statements.get(normalizeSql(`
    SELECT content
    FROM chat_messages
    WHERE instance_id = ?
      AND role = 'assistant'
    ORDER BY timestamp DESC
    LIMIT 8
  `)) as unknown as { all: jest.Mock }).all.mockReturnValue([
      { content: 'Agent failed before reply: provider rate limit exceeded (429 too many requests)' },
    ]);

    const runtime = new OpenClawRuntime();
    const handleTurnEnd = (runtime as unknown as {
      handleTurnEnd: (instanceId: number, event: { success: boolean; reason: string; sessionKey: string; endedAt: string; type: string }, onRuntimeEnd?: jest.Mock) => Promise<void>;
    }).handleTurnEnd.bind(runtime);

    await handleTurnEnd(1757, {
      type: 'runEnded',
      success: true,
      reason: 'completed',
      sessionKey: 'agent:test:hook:atlas:jobrun:1757',
      endedAt: new Date().toISOString(),
    });

    expect(recordRunCheckIn).toHaveBeenCalledWith(db, expect.objectContaining({
      instanceId: 1757,
      stage: 'completion',
      runtimeEndSuccess: false,
      outcome: 'failed',
      summary: expect.stringContaining('rate limit exceeded'),
    }));
    expect(applyRuntimeFailedOutcome).toHaveBeenCalledWith(db, expect.objectContaining({
      taskId: 383,
      instanceId: 1757,
      runtimeEndError: expect.stringContaining('rate limit exceeded'),
    }));
    expect(scheduleEndedActiveInstanceLinkageCleanup).toHaveBeenCalledWith(db, 383, 1757, {
      changedBy: 'task_lifecycle',
    });
  });

  it('marks an immediate trajectory promptError terminal as failed with identifiers', async () => {
    const { taskRequiresSemanticOutcome } = jest.requireMock('../domains/runs/lifecycleHandoff') as { taskRequiresSemanticOutcome: jest.Mock };
    taskRequiresSemanticOutcome.mockReturnValue(false);
    (evaluateOpenClawInstanceSessionState as jest.Mock).mockReturnValue({
      state: {
        kind: 'trajectory_prompt_error',
        lastEventAt: null,
        trajectoryEndedAt: '2026-06-02T23:23:57.211Z',
        trajectorySessionId: '8c91a2de-8f6f-42ea-a6d0-6f1b1f55c101',
        trajectoryRunId: 'e5d90133-6f86-4430-8f09-83fd0c18f605',
      },
      decision: {
        terminal: true,
        success: false,
        reason: 'error',
        error: "The model 'gpt-image-2' does not exist.",
        metadata: {
          trajectory_terminal_authority: true,
          trajectory_session_id: '8c91a2de-8f6f-42ea-a6d0-6f1b1f55c101',
          trajectory_run_id: 'e5d90133-6f86-4430-8f09-83fd0c18f605',
        },
      },
      sessionFile: '/tmp/8c91a2de-8f6f-42ea-a6d0-6f1b1f55c101.jsonl',
      backfillReason: null,
    });

    const runtime = new OpenClawRuntime();
    const handleTurnEnd = (runtime as unknown as {
      handleTurnEnd: (instanceId: number, event: { success: boolean; reason: string; sessionKey: string; endedAt: string; type: string }, onRuntimeEnd?: jest.Mock) => Promise<void>;
    }).handleTurnEnd.bind(runtime);

    await handleTurnEnd(1757, {
      type: 'runEnded',
      success: true,
      reason: 'completed',
      sessionKey: 'agent:anchor-devops:run:4581:244f30ff-cf5d-4c86-96f9-273787cf8062',
      endedAt: '2026-06-02T23:23:57.211Z',
    });

    expect(recordRunCheckIn).toHaveBeenCalledWith(db, expect.objectContaining({
      instanceId: 1757,
      stage: 'completion',
      runtimeEndSuccess: false,
      outcome: 'failed',
      summary: expect.stringContaining("gpt-image-2"),
    }));
    expect(applyRuntimeFailedOutcome).toHaveBeenCalledWith(db, expect.objectContaining({
      taskId: 383,
      instanceId: 1757,
      runtimeEndError: "The model 'gpt-image-2' does not exist.",
    }));
    const responseUpdate = statements.get(normalizeSql(`
        UPDATE job_instances
        SET response = jsonb_set((COALESCE(response, '{}'))::jsonb, '{runtimeEnd}', (?)::jsonb)
        WHERE id = ?
      `)) as unknown as { run: jest.Mock };
    expect(JSON.parse(responseUpdate.run.mock.calls[0][0])).toMatchObject({
      success: false,
      error: "The model 'gpt-image-2' does not exist.",
      metadata: expect.objectContaining({
        trajectory_terminal_authority: true,
        trajectory_session_id: '8c91a2de-8f6f-42ea-a6d0-6f1b1f55c101',
        trajectory_run_id: 'e5d90133-6f86-4430-8f09-83fd0c18f605',
      }),
    });
  });

  it('defers gateway runtime end while raw JSONL shows active tool use', async () => {
    jest.useFakeTimers();
    (evaluateOpenClawInstanceSessionState as jest.Mock).mockReturnValue({
      state: {
        kind: 'active_tool_use',
        lastEventAt: '2026-05-14T00:54:58.000Z',
      },
      decision: {
        terminal: false,
        success: false,
        reason: 'timeout',
        deferReason: 'openclaw_tool_use_still_active',
        retryAfterMs: 120000,
        metadata: {},
      },
      sessionFile: '/tmp/session.jsonl',
      backfillReason: null,
    });

    try {
      const runtime = new OpenClawRuntime();
      const handleTurnEnd = (runtime as unknown as {
        handleTurnEnd: (instanceId: number, event: { success: boolean; reason: string; sessionKey: string; endedAt: string; type: string }, onRuntimeEnd?: jest.Mock) => Promise<void>;
      }).handleTurnEnd.bind(runtime);

      await handleTurnEnd(1757, {
        type: 'runEnded',
        success: false,
        reason: 'error',
        sessionKey: 'agent:test:hook:atlas:jobrun:1757',
        endedAt: '2026-05-14T00:46:30.000Z',
      });

      expect(recordRunCheckIn).not.toHaveBeenCalled();
      expect(markTaskNeedsAttentionForMissingSemanticHandoff).not.toHaveBeenCalled();
      expect(applyRuntimeFailedOutcome).not.toHaveBeenCalled();
    } finally {
      jest.clearAllTimers();
      jest.useRealTimers();
    }
  });

  it('lets raw final_answer override a gateway error terminal event', async () => {
    (evaluateOpenClawInstanceSessionState as jest.Mock).mockReturnValue({
      state: {
        kind: 'final_answer',
        lastEventAt: '2026-05-14T00:56:00.000Z',
      },
      decision: {
        terminal: true,
        success: true,
        reason: 'completed',
        metadata: { raw_session_state: 'final_answer' },
      },
      sessionFile: '/tmp/session.jsonl',
      backfillReason: null,
    });

    const runtime = new OpenClawRuntime();
    const handleTurnEnd = (runtime as unknown as {
      handleTurnEnd: (instanceId: number, event: { success: boolean; reason: string; sessionKey: string; endedAt: string; type: string }, onRuntimeEnd?: jest.Mock) => Promise<void>;
    }).handleTurnEnd.bind(runtime);

    await handleTurnEnd(1757, {
      type: 'runEnded',
      success: false,
      reason: 'error',
      sessionKey: 'agent:test:hook:atlas:jobrun:1757',
      endedAt: '2026-05-14T00:46:30.000Z',
    });

    expect(recordRunCheckIn).toHaveBeenCalledWith(db, expect.objectContaining({
      instanceId: 1757,
      stage: 'completion',
      runtimeEndSuccess: true,
      outcome: 'failed',
      summary: 'OpenClaw runtime ended without required lifecycle outcome',
    }));
    expect(markTaskNeedsAttentionForMissingSemanticHandoff).toHaveBeenCalledWith(db, expect.objectContaining({
      runtimeEnd: expect.objectContaining({
        success: true,
        endedAt: '2026-05-14T00:56:00.000Z',
      }),
    }));
  });
});

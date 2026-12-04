import { evaluateWatchdogDecision, WATCHDOG_MAX_DURATION_GRACE_MS } from './watchdog';

type Row = Parameters<typeof evaluateWatchdogDecision>[0];

const NOW = new Date('2026-11-27T12:00:00.000Z');

function minutesAgo(minutes: number): string {
  return new Date(NOW.getTime() - minutes * 60_000).toISOString();
}

function row(overrides: Partial<Row> = {}): Row {
  return {
    id: 1,
    agent_id: 7,
    status: 'running',
    dispatched_at: minutesAgo(30),
    created_at: minutesAgo(30),
    started_at: minutesAgo(30),
    task_id: 10,
    session_key: 'run:1:durable-1',
    timeout_seconds: null,
    startup_grace_seconds: null,
    heartbeat_stale_seconds: null,
    worktree_path: null,
    runtime_type: 'claude-code',
    runtime_config: null,
    agent_session_key: null,
    tenant_id: 1,
    run_id: null,
    repo_path: null,
    first_agent_call_at: minutesAgo(30),
    last_agent_call_at: minutesAgo(1),
    agent_name: 'Lattice',
    job_title: null,
    task_title: null,
    ...overrides,
  };
}

describe('watchdog run limits', () => {
  it('lets an active run continue for hours while it keeps calling Agent HQ', () => {
    const decision = evaluateWatchdogDecision(row({
      timeout_seconds: 86_400,
      first_agent_call_at: minutesAgo(5 * 60),
      last_agent_call_at: minutesAgo(2),
    }), NOW);
    expect(decision.shouldFail).toBe(false);
  });

  it('fails a run after 1 hour without an Agent HQ call by default', () => {
    const started = { first_agent_call_at: minutesAgo(120) };
    expect(evaluateWatchdogDecision(row({ ...started, last_agent_call_at: minutesAgo(59) }), NOW).shouldFail).toBe(false);
    const decision = evaluateWatchdogDecision(row({ ...started, last_agent_call_at: minutesAgo(60) }), NOW);
    expect(decision).toMatchObject({ shouldFail: true });
    expect(decision.reason).toContain('stale run: no authenticated Agent HQ call for 60m');
  });

  it('honours a per-agent idle limit', () => {
    const decision = evaluateWatchdogDecision(row({ heartbeat_stale_seconds: 1800, last_agent_call_at: minutesAgo(20) }), NOW);
    expect(decision.shouldFail).toBe(false);
  });

  it('caps a run at 24 hours by default, after a short grace', () => {
    const start = 24 * 60;
    const atLimit = evaluateWatchdogDecision(row({
      first_agent_call_at: minutesAgo(start),
      last_agent_call_at: minutesAgo(1),
    }), NOW);
    expect(atLimit.shouldFail).toBe(false);

    const pastGrace = evaluateWatchdogDecision(row({
      first_agent_call_at: minutesAgo(start + WATCHDOG_MAX_DURATION_GRACE_MS / 60_000),
      last_agent_call_at: minutesAgo(1),
    }), NOW);
    expect(pastGrace.shouldFail).toBe(true);
    expect(pastGrace.reason).toContain('reached the maximum run time of 24 hours');
  });

  it('uses the agent maximum when one is set', () => {
    const decision = evaluateWatchdogDecision(row({
      timeout_seconds: 3600,
      first_agent_call_at: minutesAgo(63),
      last_agent_call_at: minutesAgo(1),
    }), NOW);
    expect(decision.shouldFail).toBe(true);
    expect(decision.reason).toContain('maximum run time of 1 hour');
  });
});

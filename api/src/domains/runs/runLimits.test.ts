import {
  DEFAULT_RUN_IDLE_TIMEOUT_SECONDS,
  DEFAULT_RUN_MAX_DURATION_SECONDS,
  describeRunLimit,
  resolveRunLimits,
  runLimitTimerDelayMs,
} from './runLimits';

describe('run limits', () => {
  it('defaults to a 15 minute idle limit and a 24 hour maximum', () => {
    expect(DEFAULT_RUN_IDLE_TIMEOUT_SECONDS).toBe(900);
    expect(DEFAULT_RUN_MAX_DURATION_SECONDS).toBe(86_400);
    expect(resolveRunLimits({})).toEqual({ idleTimeoutSeconds: 900, maxDurationSeconds: 86_400 });
    expect(resolveRunLimits({ timeoutSeconds: null, idleTimeoutSeconds: 0 }))
      .toEqual({ idleTimeoutSeconds: 900, maxDurationSeconds: 86_400 });
  });

  it('uses the agent settings, accepting numeric strings from the database', () => {
    expect(resolveRunLimits({ timeoutSeconds: 7200, idleTimeoutSeconds: 1200 }))
      .toEqual({ idleTimeoutSeconds: 1200, maxDurationSeconds: 7200 });
    expect(resolveRunLimits({ timeoutSeconds: '3600', idleTimeoutSeconds: '600' }))
      .toEqual({ idleTimeoutSeconds: 600, maxDurationSeconds: 3600 });
  });

  it('never lets the idle limit exceed the maximum', () => {
    expect(resolveRunLimits({ timeoutSeconds: 600 })).toEqual({ idleTimeoutSeconds: 600, maxDurationSeconds: 600 });
  });

  it('describes limits in plain units', () => {
    expect(describeRunLimit(900)).toBe('15 minutes');
    expect(describeRunLimit(60)).toBe('1 minute');
    expect(describeRunLimit(86_400)).toBe('24 hours');
    expect(describeRunLimit(3600)).toBe('1 hour');
    expect(describeRunLimit(90)).toBe('90s');
  });

  it('clamps timer delays that setTimeout would otherwise fire at once', () => {
    expect(runLimitTimerDelayMs(86_400)).toBe(86_400_000);
    expect(runLimitTimerDelayMs(60 * 60 * 24 * 365)).toBe(2_147_483_647);
  });
});

/**
 * runLimits.ts — how long a run may last, and how long it may go quiet.
 *
 * A run is stopped when either limit is reached:
 *
 *   idle          No authenticated Agent HQ call from the run for the agent's
 *                 heartbeat_stale_seconds (default 15 minutes). Task and context
 *                 reads, notes, progress and explicit check-ins all count;
 *                 runtime output alone does not (agent contracts, "Proof of
 *                 Life"). Enforced by the watchdog.
 *   max duration  The agent's timeout_seconds (default 24 hours) from the real
 *                 start, however active the run is. Enforced by the local
 *                 runtimes on the process they own, and by the watchdog as a
 *                 backstop for every runtime.
 */

export const DEFAULT_RUN_IDLE_TIMEOUT_SECONDS = 15 * 60;
export const DEFAULT_RUN_MAX_DURATION_SECONDS = 24 * 60 * 60;

/** setTimeout fires immediately for delays above 2^31-1 ms (about 24.8 days). */
const MAX_TIMER_DELAY_MS = 2_147_483_647;

export interface RunLimits {
  idleTimeoutSeconds: number;
  maxDurationSeconds: number;
}

function positiveSeconds(value: unknown): number | null {
  const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  return typeof n === 'number' && Number.isFinite(n) && n > 0 ? Math.floor(n) : null;
}

/**
 * Resolve both limits from the agent's settings. A missing, zero or invalid
 * value falls back to the default. The idle limit never exceeds the maximum.
 */
export function resolveRunLimits(input: {
  timeoutSeconds?: unknown;
  idleTimeoutSeconds?: unknown;
}): RunLimits {
  const maxDurationSeconds = positiveSeconds(input.timeoutSeconds) ?? DEFAULT_RUN_MAX_DURATION_SECONDS;
  const idleTimeoutSeconds = positiveSeconds(input.idleTimeoutSeconds) ?? DEFAULT_RUN_IDLE_TIMEOUT_SECONDS;
  return { idleTimeoutSeconds: Math.min(idleTimeoutSeconds, maxDurationSeconds), maxDurationSeconds };
}

/** "15 minutes", "24 hours", "90s". */
export function describeRunLimit(seconds: number): string {
  if (seconds >= 3600 && seconds % 3600 === 0) {
    const hours = seconds / 3600;
    return `${hours} hour${hours === 1 ? '' : 's'}`;
  }
  if (seconds >= 60 && seconds % 60 === 0) {
    const minutes = seconds / 60;
    return `${minutes} minute${minutes === 1 ? '' : 's'}`;
  }
  return `${seconds}s`;
}

/** setTimeout delay for a run limit, clamped so a very long limit never fires at once. */
export function runLimitTimerDelayMs(seconds: number): number {
  return Math.min(Math.max(0, seconds) * 1000, MAX_TIMER_DELAY_MS);
}

/**
 * runtimes/runtimeFailure.ts — the failure causes a runtime reports through the AgentRuntime
 * interface.
 *
 * A runtime knows things about a failure that nothing downstream can recover from its error text:
 * that its login was rejected, that the provider refused the run, that it hit its own time limit.
 * Each adapter already works this out for itself under its own names (`claude_auth_required`,
 * `codex_auth_required`, `provider_quota`, …). This is the shared vocabulary those names map onto,
 * so the dispatcher, the run record and metrics can act on the cause without knowing which runtime
 * spoke, and without matching on wording that a CLI release can change.
 *
 * A code is a claim by the runtime, so the list holds only causes a runtime can actually know.
 * Causes decided elsewhere (an operator stop, a missing lifecycle outcome, a refused execution
 * grant, a watchdog timeout) are not runtime failure codes; runs.run_failure_reason derives those.
 * A runtime that cannot name the cause reports no code, and the reason falls back to the error
 * text as before.
 */
export const RUNTIME_FAILURE_CODES = [
  /** The runtime's own login is missing, expired or rejected. An operator has to sign it back in. */
  'sign_in_required',
  /** The model provider refused the run: usage, quota or rate limits. */
  'provider_limit',
  /** The runtime ended the run at its own maximum duration. */
  'timeout',
] as const;

export type RuntimeFailureCode = typeof RUNTIME_FAILURE_CODES[number];

export function isRuntimeFailureCode(value: unknown): value is RuntimeFailureCode {
  return typeof value === 'string' && (RUNTIME_FAILURE_CODES as readonly string[]).includes(value);
}

/**
 * The code an end event carries, wherever it travelled. Live events carry `failureCode`; an event
 * rebuilt by the runtime reconciler from the durable execution record only has its metadata, so
 * adapters mirror the code there as `failure_code`.
 */
export function runtimeEndFailureCode(event: {
  success: boolean;
  failureCode?: unknown;
  metadata?: Record<string, unknown> | null;
}): RuntimeFailureCode | null {
  if (event.success) return null;
  if (isRuntimeFailureCode(event.failureCode)) return event.failureCode;
  const mirrored = event.metadata?.failure_code;
  return isRuntimeFailureCode(mirrored) ? mirrored : null;
}

/**
 * A launch that failed before the runtime started, with the cause the runtime reported.
 *
 * The dispatcher raises this when prepareAuthProfiles fails, and a runtime may throw it from
 * dispatch(). The message stays the full human-readable reason; the code is what callers branch on.
 */
export class RuntimeLaunchError extends Error {
  readonly failureCode: RuntimeFailureCode | null;

  constructor(message: string, failureCode?: RuntimeFailureCode | null) {
    super(message);
    this.name = 'RuntimeLaunchError';
    this.failureCode = failureCode ?? null;
  }
}

export function launchFailureCode(error: unknown): RuntimeFailureCode | null {
  return error instanceof RuntimeLaunchError ? error.failureCode : null;
}

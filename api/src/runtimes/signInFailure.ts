/**
 * runtimes/signInFailure.ts — recognise a failure that means "the runtime CLI's own login is
 * missing, expired or rejected".
 *
 * These failures have one fix, and it is never a code change or a retry: an operator signs the
 * runtime back in on the host. Until that happens every run that uses the same login
 * fails the same way, so the dispatcher's notes and the run failure reason name it instead of
 * filing it under generic runtime or setup failure.
 *
 * The same phrases are matched in SQL by runs.run_failure_reason (migration 63). Keep the two in
 * step: dashboardRangesAndFailures.test.ts runs the same samples through the SQL function.
 */
const SIGN_IN_FAILURE_PATTERNS: readonly RegExp[] = [
  /\bnot authenticated\b/i,
  /\bfailed to authenticate\b/i,
  /\bauthentication failed\b/i,
  /\boauth (?:session|token) (?:has )?expired\b/i,
  /\bnot logged in\b/i,
  /\binvalid api key\b/i,
  /\binvalid bearer token\b/i,
];

export const SIGN_IN_FAILURE_REASON = 'sign_in_required';

/** What an operator does about a sign-in failure. Quoted in the notes the dispatcher writes. */
export const SIGN_IN_FIX_HINT =
  'Sign the runtime back in on the Agent HQ host, for the profile this agent uses ' +
  '(Claude Code: `claude auth login`; Codex: `codex login`). Every agent that shares the login fails ' +
  'the same way until then, and waiting tasks start by themselves once it is signed in.';

export function isRuntimeSignInFailure(text: string | null | undefined): boolean {
  if (!text) return false;
  return SIGN_IN_FAILURE_PATTERNS.some((pattern) => pattern.test(text));
}

import { isRuntimeSignInFailure, SIGN_IN_FIX_HINT } from './signInFailure';
import { NOT_SIGN_IN_FAILURE_SAMPLES, SIGN_IN_FAILURE_SAMPLES } from './signInFailure.samples';
import { classifyDispatchStartupFailure } from '../services/dispatcher';

describe('isRuntimeSignInFailure', () => {
  it.each(SIGN_IN_FAILURE_SAMPLES)('recognises a signed-out runtime login: %s', (sample) => {
    expect(isRuntimeSignInFailure(sample)).toBe(true);
  });

  it.each(NOT_SIGN_IN_FAILURE_SAMPLES)('leaves other failures alone: %s', (sample) => {
    expect(isRuntimeSignInFailure(sample)).toBe(false);
  });

  it('treats missing text as not a sign-in failure', () => {
    expect(isRuntimeSignInFailure(null)).toBe(false);
    expect(isRuntimeSignInFailure('')).toBe(false);
  });
});

describe('classifyDispatchStartupFailure', () => {
  it('names a signed-out login and hands it to the operator', () => {
    expect(classifyDispatchStartupFailure(SIGN_IN_FAILURE_SAMPLES[0])).toEqual({
      // Unchanged on purpose: the workflow event and the retry schedule stay as they were.
      failureOutcome: 'runtime_failed',
      category: 'runtime sign-in',
      rootCauseAssessment: 'the runtime CLI login is missing, expired or rejected',
      nextAction: SIGN_IN_FIX_HINT,
      nextOwner: 'PM/operator',
    });
  });

  it('outranks the looser repo and infrastructure matches', () => {
    // "git" and "connect" both appear here, and either would otherwise claim the failure.
    const reason = 'Codex profile for the git worktree is not authenticated; reconnect it.';
    expect(classifyDispatchStartupFailure(reason).category).toBe('runtime sign-in');
  });

  it('follows the code the runtime reported, whatever the wording', () => {
    expect(classifyDispatchStartupFailure('profile session is no longer valid', 'sign_in_required').category)
      .toBe('runtime sign-in');
    // A runtime that named a different cause is believed over a phrase in its message.
    expect(classifyDispatchStartupFailure('not authenticated', 'provider_limit').category)
      .not.toBe('runtime sign-in');
  });

  it('keeps the generic startup verdict for other credential failures', () => {
    expect(classifyDispatchStartupFailure(NOT_SIGN_IN_FAILURE_SAMPLES[0])).toMatchObject({
      category: 'runtime startup',
      nextOwner: 'dev',
    });
  });
});

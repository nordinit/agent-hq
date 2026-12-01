import {
  isRuntimeFailureCode,
  launchFailureCode,
  RUNTIME_FAILURE_CODES,
  runtimeEndFailureCode,
  RuntimeLaunchError,
} from './runtimeFailure';
import { RUN_FAILURE_REASONS } from '../domains/metrics/catalog';

describe('runtime failure codes', () => {
  it('are all failure reasons metrics can report', () => {
    // runs.run_failure_reason returns a reported code as the reason, so each one has to be a
    // reason the failure_reason field offers.
    for (const code of RUNTIME_FAILURE_CODES) expect(RUN_FAILURE_REASONS).toContain(code);
  });

  it('accepts only the shared vocabulary', () => {
    expect(isRuntimeFailureCode('sign_in_required')).toBe(true);
    expect(isRuntimeFailureCode('claude_auth_required')).toBe(false);
    expect(isRuntimeFailureCode(null)).toBe(false);
  });

  it('reads an end event code from the event or its mirrored metadata', () => {
    expect(runtimeEndFailureCode({ success: false, failureCode: 'timeout' })).toBe('timeout');
    expect(runtimeEndFailureCode({ success: false, metadata: { failure_code: 'provider_limit' } })).toBe('provider_limit');
    expect(runtimeEndFailureCode({ success: false, failureCode: 'sign_in_required', metadata: { failure_code: 'timeout' } }))
      .toBe('sign_in_required');
    expect(runtimeEndFailureCode({ success: true, failureCode: 'timeout' })).toBeNull();
    expect(runtimeEndFailureCode({ success: false, metadata: { failure_code: null } })).toBeNull();
  });

  it('carries a launch failure code on the error', () => {
    const error = new RuntimeLaunchError('Runtime credential preparation failed', 'sign_in_required');
    expect(error).toBeInstanceOf(Error);
    expect(error.message).toBe('Runtime credential preparation failed');
    expect(launchFailureCode(error)).toBe('sign_in_required');
    expect(launchFailureCode(new RuntimeLaunchError('no cause named'))).toBeNull();
    expect(launchFailureCode(new Error('plain'))).toBeNull();
  });
});

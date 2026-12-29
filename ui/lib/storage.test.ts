import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bytes, volumeWarning, type Policy, type Root } from '../features/settings/storage/model.ts';
import { isTenantOperatorPage } from './tenantOperatorPages.ts';

test('storage displays allocated bytes and signed growth in binary units', () => {
  assert.equal(bytes(0), '0 B');
  assert.equal(bytes(-1024 * 1024), '-1 MiB');
  assert.equal(bytes(1.5 * 1024 ** 3), '1.5 GiB');
});

test('volume warnings use absolute home thresholds and an external free percentage', () => {
  const policy = { criticalGiB: 15, warningGiB: 40, externalPercent: 15 } as Policy;
  const home = { capacity: 200 * 1024 ** 3, free: 20 * 1024 ** 3 } as Root;
  assert.equal(volumeWarning(home, policy), 'Low space');
  assert.equal(volumeWarning({ ...home, free: 0 }, policy), 'Critical');
  assert.equal(volumeWarning({ ...home, external: true }, policy), 'Low space');
  assert.equal(volumeWarning({ ...home, external: true, free: 30 * 1024 ** 3 }, policy), '');
  assert.equal(volumeWarning({ ...home, free: undefined }, policy), '');
});

test('storage is outside the named tenant operator console', () => {
  assert.equal(isTenantOperatorPage('/settings/storage'), false);
});

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { breakdown, bytes, olderThan, pastRetention } from '../features/settings/storage/model.ts';
import { isTenantOperatorPage } from './tenantOperatorPages.ts';

test('usage only counts three categories, even with stale additional data', () => {
  const entry = { bytes: 1024, skipped: 0, ages: {} };
  const usage = {
    backups: entry,
    sessions: entry,
    workspaces: { ...entry, bytes: 2048 },
    releases: { ...entry, bytes: 8192 },
  };
  const display = breakdown(usage);
  assert.equal(bytes(display.total), '4 KiB');
  assert.deepEqual(
    display.rows.map((r) => r.percent),
    [25, 25, 50],
  );
  assert.equal(display.partial, false);
  const missing = breakdown({ ...usage, workspaces: { ...entry, bytes: null } });
  assert.equal(missing.partial, true);
  assert.equal(missing.total, 2048);
  assert.equal(missing.rows[2].bytes, null);
});

test('retention totals respond to day changes without altering stored usage', () => {
  const entry = { bytes: 64, skipped: 0, ages: { 7: 10, 14: 20, 21: 30 } };
  assert.equal(pastRetention(entry, 7), 60);
  assert.equal(pastRetention(entry, 14), 50);
  assert.equal(pastRetention(entry, 30), 0);
  assert.equal(pastRetention(entry, NaN), null);
  assert.equal(pastRetention(undefined, 7), null);
  assert.equal(entry.bytes, 64);
});

test('storage is outside the named tenant operator console', () => {
  assert.equal(isTenantOperatorPage('/settings/storage'), false);
});

test('one retention period counts failed runtime sessions independently of local archive bytes', () => {
  const sessions = { bytes: null, skipped: 0, ages: {}, failedCounts: { 3: 2, 14: 1, 30: 4 } };
  assert.equal(olderThan(sessions.failedCounts, 14), 5);
  assert.equal(olderThan(sessions.failedCounts, 30), 4);
  assert.equal(pastRetention(sessions, 14), null);
  assert.equal(olderThan(undefined, 14), null);
});

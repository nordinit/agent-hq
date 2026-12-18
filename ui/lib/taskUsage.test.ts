import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readAllTaskUsage, summarizeTaskUsage } from './taskUsage.ts';

test('task totals use each run once and never add cached reads to reported tokens', () => {
  const result = summarizeTaskUsage([
    { id: 1, token_input: 30, token_output: 10, token_cached_input: 20 },
    { id: 2, token_total: 100, token_input: 70, token_output: 5 },
    { id: 1, token_input: 50, token_output: 15, token_cached_input: 30, token_usage_status: 'recorded' },
  ]);
  assert.deepEqual(result, {
    runs: 2, missing: 0, partial: 0,
    input: { tokens: 120, runs: 2 }, output: { tokens: 20, runs: 2 },
    total: { tokens: 165, runs: 2 }, cached: { tokens: 30, runs: 1 },
  });
});

test('zero, unavailable, partial and one-sided counts are distinct', () => {
  const zero = summarizeTaskUsage([{ id: 1, token_total: 0 }]);
  assert.equal(zero.missing, 0);
  assert.deepEqual(zero.total, { tokens: 0, runs: 1 });
  const result = summarizeTaskUsage([
    { id: 1, token_input: 9, token_output: 1, token_usage_status: 'partial' },
    { id: 2, token_total: 0, token_usage_status: 'unavailable' },
    { id: 3 },
    { id: 4, token_output: 0 },
    { id: 5, token_input: 7 },
  ]);
  assert.equal(result.partial, 3);
  assert.equal(result.missing, 2);
  assert.deepEqual(result.total, { tokens: 17, runs: 3 });
  assert.deepEqual(result.output, { tokens: 1, runs: 2 });
  assert.equal(summarizeTaskUsage([{ id: 6 }]).total.runs, 0);
});

test('all-run calculation pages by cursor and refuses inconsistent or cancelled results', async () => {
  const first = { items: [{ id: 5, token_total: 50 }], total: 2, has_more: true, next_before_id: 5 };
  const last = { items: [{ id: 4, token_total: 40 }], total: 2, has_more: false, next_before_id: null };
  const controller = new AbortController();
  const usage = await readAllTaskUsage(async cursor => cursor === 5 ? last : first, controller.signal);
  assert.equal(usage.total.tokens, 90);
  await assert.rejects(readAllTaskUsage(async () => first, controller.signal), /history changed/);
  await assert.rejects(readAllTaskUsage(async () => last, controller.signal), /history changed/);
  await assert.rejects(readAllTaskUsage(async cursor => cursor ? { ...last, total: 3 } : first, controller.signal), /history changed/);
  controller.abort();
  await assert.rejects(readAllTaskUsage(async () => last, controller.signal), { name: 'AbortError' });
});

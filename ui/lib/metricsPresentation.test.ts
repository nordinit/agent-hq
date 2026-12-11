import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createMetricsRequestGuard, formatMetricsContribution, formatMetricsValue, parseMetricsDraft, metricsScopeQuery, metricsExactValue, metricsRecordCount, metricsRecordNoun } from './metricsPresentation.ts';

test('ratio contributor rows show exact components, never treat numerator counts as percentages', () => {
  assert.equal(formatMetricsContribution({ value: 5, numerator: 5, denominator: 15 }, 'percent'), '5 / 15');
  assert.equal(formatMetricsContribution({ value: 0, numerator: 0, denominator: 0 }, 'percent'), '0 / 0');
  assert.equal(formatMetricsContribution({ value: 0.5 }, 'percent'), '50%');
  assert.equal(formatMetricsContribution({ value: true }), 'true');
});

test('zero, missing population, and rates have distinct presentations', () => {
  assert.equal(formatMetricsValue(0, 'count'), '0');
  assert.equal(formatMetricsValue(null, 'count'), '—');
  assert.equal(formatMetricsValue(0.5, 'percent'), '50%');
  assert.equal(formatMetricsValue(2 / 3, 'percent'), '66.67%');
});

test('exact decimals are not converted through an unsafe JavaScript number', () => {
  assert.equal(formatMetricsValue({ decimal: '9007199254740993.25' }), '9007199254740993.25');
  assert.equal(formatMetricsValue({ decimal: '0.333333333333333333' }, 'percent'), '33.33%');
  assert.equal(metricsExactValue({ decimal: '0.333333333333333333' }), '0.333333333333333333');
  assert.equal(formatMetricsValue({ decimal: '0.666666666666666666' }, 'percent'), '66.67%');
  assert.equal(formatMetricsValue({ decimal: '0.999999999999999999' }, 'percent'), '100%');
  assert.equal(formatMetricsValue({ decimal: '0.005' }, 'percent'), '0.5%');
  assert.equal(formatMetricsValue({ decimal: '-0.01' }, 'percent'), '-1%');
});

test('an older response cannot replace a result after filters or drafts change', () => {
  const guard = createMetricsRequestGuard();
  const firstScope = guard.begin();
  guard.invalidate();
  assert.equal(guard.isCurrent(firstScope), false);
  const currentScope = guard.begin();
  assert.equal(guard.isCurrent(currentScope), true);
  const refreshedScope = guard.begin();
  assert.equal(guard.isCurrent(currentScope), false);
  assert.equal(guard.isCurrent(refreshedScope), true);
});

test('advanced drafts preserve supplied business semantics and reject non-objects', () => {
  assert.deepEqual(parseMetricsDraft('{"success":{"status":"submitted"},"denominator":"successful"}'), {
    success: { status: 'submitted' }, denominator: 'successful',
  });
  assert.throws(() => parseMetricsDraft('[]'), /JSON object/);
  assert.throws(() => parseMetricsDraft('null'), /JSON object/);
  assert.throws(() => parseMetricsDraft('{'), SyntaxError);
});

test('all scope parameters are encoded without dropping explicit false values', () => {
  assert.equal(metricsScopeQuery({ project_id: 2, workflow_type: 'review & ship', include_archived: false, workflow_id: undefined }), '?project_id=2&workflow_type=review+%26+ship&include_archived=false');
});

test('record counts name what the metric counts, with a generic fallback', () => {
  assert.equal(metricsRecordCount(37, 'task'), '37 tasks');
  assert.equal(metricsRecordCount(1, 'run'), '1 run');
  assert.equal(metricsRecordCount(0, 'journey'), '0 journeys');
  assert.equal(metricsRecordCount(5, 'runtime_execution'), '5 items');
  assert.equal(metricsRecordCount(1, undefined), '1 item');
  assert.equal(metricsRecordNoun('agent'), 'agents');
});

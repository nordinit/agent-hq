import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildMetricsDefinition, newMetricsGuide, metricsGuideFromDefinition, metricsSignal, metricsUtcBoundary } from './metricsBuilder.ts';

test('a fresh metric does not assume a business success status or first-pass rate', () => {
  const definition = buildMetricsDefinition(newMetricsGuide());
  assert.equal(definition.measure.kind, 'aggregate');
  assert.equal(definition.grain, 'task');
  assert.equal(definition.journey, undefined);
  assert.throws(() => buildMetricsDefinition({ ...newMetricsGuide(), recipe: 'first_pass' }), /required milestone/);
});
test('guided milestones configure done, approved, and submitted through the same recipe', () => {
  for (const status of ['done', 'approved', 'submitted']) {
    const definition = buildMetricsDefinition({ ...newMetricsGuide(), recipe: 'milestone', success: `status:${status}` });
    assert.equal(definition.grain, 'event');
    assert.deepEqual(definition.measure, { kind: 'aggregate', aggregate: 'distinct_count', value: { field: 'id' }, where: { field: 'event.to_status', op: 'eq', value: status } });
  }
});
test('first-pass definition preserves selected denominator and does not add runtime failures as rework', () => {
  const guide = { ...newMetricsGuide(), recipe: 'first_pass' as const, success: 'status:approved', denominator: 'successful' as const };
  const definition = buildMetricsDefinition(guide);
  assert.equal(definition.journey?.rework, undefined);
  assert.equal(definition.journey?.denominator, 'successful');
  assert.equal(definition.journey?.counting, 'first_per_entity');
  assert.equal(definition.measure.kind, 'ratio');
  if (definition.measure.kind === 'ratio') assert.deepEqual(definition.measure.denominator.where, { field: 'journey.resolution', op: 'eq', value: 'success' });
  const selected = buildMetricsDefinition({ ...guide, rework: 'event:runtime.failed' });
  assert.deepEqual(selected.journey?.rework, { field: 'event.type', op: 'eq', value: 'runtime.failed' });
});
test('numeric field measurement keeps canonical identity and historical value basis', () => {
  const definition = buildMetricsDefinition({ ...newMetricsGuide(), recipe: 'numeric', field: 'field_project_a_amount', basis: 'at_event', success: 'status:submitted', aggregate: 'sum' });
  assert.equal(definition.grain, 'event');
  assert.equal(definition.time_basis, 'event_occurred_at');
  assert.deepEqual(definition.population, { field: 'event.to_status', op: 'eq', value: 'submitted' });
  assert.equal(definition.measure.kind, 'aggregate');
  if (definition.measure.kind === 'aggregate') assert.deepEqual(definition.measure.value, { field: 'field_project_a_amount', basis: 'at_event' });
});
test('custom population filters are typed and never treat an invalid checkbox as false', () => {
  const guide = { ...newMetricsGuide(), filterField: 'field_amount', filterType: 'number', filterValue: '12.5', filterOp: 'gte' as const };
  assert.deepEqual(buildMetricsDefinition(guide).population, { field: 'field_amount', op: 'gte', value: 12.5 });
  assert.throws(() => buildMetricsDefinition({ ...guide, filterValue: 'not a number' }), /valid number/);
  assert.throws(() => buildMetricsDefinition({ ...guide, filterType: 'checkbox', filterValue: 'perhaps' }), /true or false/);
});
test('title regex combines with population filters and survives guided editing', () => {
  const guide = {...newMetricsGuide(), titlePattern: '^(Lead|Proposal):', titleIgnoreCase: true, filterField: 'priority', filterValue: 'high'};
  const definition = buildMetricsDefinition(guide);
  assert.deepEqual(definition.population, {all: [{field: 'priority', op: 'eq', value: 'high'}, {field: 'title', op: 'matches_regex', value: '^(Lead|Proposal):', flags: 'i'}]});
  const restored = metricsGuideFromDefinition(definition);
  assert.ok(restored);
  assert.deepEqual(buildMetricsDefinition(restored), definition);
  assert.equal(buildMetricsDefinition({...newMetricsGuide(), titlePattern: ''}).population, undefined);
  assert.throws(() => buildMetricsDefinition({...guide, titlePattern: '['}), /Invalid regex/);
});
test('title regex preserves event population and journey definitions', () => {
  for (const guide of [
    {...newMetricsGuide(), titlePattern: '^Lead', recipe: 'numeric' as const, field: 'story_points', basis: 'at_event' as const, success: 'status:submitted'},
    {...newMetricsGuide(), titlePattern: '^Lead', recipe: 'first_pass' as const, success: 'status:approved'},
    {...newMetricsGuide(), titlePattern: '^Lead'},
  ]) {
    const definition = buildMetricsDefinition(guide), restored = metricsGuideFromDefinition(definition);
    assert.ok(restored);
    assert.deepEqual(buildMetricsDefinition(restored), definition);
  }
});
test('reset needs an explicit configured signal and status labels are not inferred', () => {
  assert.throws(() => buildMetricsDefinition({ ...newMetricsGuide(), recipe: 'first_pass', success: 'status:approved', counting: 'per_reset' }), /required milestone/);
  assert.deepEqual(metricsSignal('outcome:changes_requested'), { field: 'event.outcome', op: 'eq', value: 'changes_requested' });
});
test('time boundaries use selected timezone independent of browser locale', () => {
  assert.equal(metricsUtcBoundary('2026-09-09T12:30', 'America/New_York'), '2026-09-09T16:30:00.000Z');
  assert.equal(metricsUtcBoundary('2026-01-09T12:30', 'America/New_York'), '2026-01-09T17:30:00.000Z');
  assert.equal(metricsUtcBoundary('2026-09-09T12:30', 'UTC'), '2026-09-09T12:30:00.000Z');
  assert.equal(metricsUtcBoundary('', 'UTC'), undefined);
  assert.throws(() => metricsUtcBoundary('2026-03-08T02:30', 'America/New_York'), /does not exist/);
  assert.throws(() => metricsUtcBoundary('2026-11-01T01:30', 'America/New_York'), /occurs twice/);
  assert.throws(() => metricsUtcBoundary('2026-04-05T01:45', 'Australia/Lord_Howe'), /occurs twice/);
  assert.throws(() => metricsUtcBoundary('2026-02-31T12:00', 'UTC'), /valid calendar/);
});

test('guided edits reopen saved definitions losslessly and preserve complex definitions in advanced mode', () => {
  const original = buildMetricsDefinition({ ...newMetricsGuide(), recipe: 'first_pass', success: 'status:approved', rework: 'outcome:revise', denominator: 'successful' });
  const restored = metricsGuideFromDefinition(original);
  assert.ok(restored);
  assert.deepEqual(buildMetricsDefinition(restored), original);
  assert.equal(metricsGuideFromDefinition({ ...original, description: 'A custom advanced interpretation to preserve.' }), null);
});

test('guided routing and external mapping choices persist the exact scoped catalog predicate', () => {
  const predicate = { all: [{ field: 'event.type', op: 'eq' as const, value: 'task.external_event' }, { field: 'event.mapping_id', op: 'eq' as const, value: 45 }, { field: 'project_id', op: 'eq' as const, value: 11 }] };
  const guide = { ...newMetricsGuide(), recipe: 'milestone' as const, success: 'catalog:mapping:45' };
  const definition = buildMetricsDefinition(guide, { 'mapping:45': predicate });
  assert.equal(definition.measure.kind, 'aggregate');
  if (definition.measure.kind === 'aggregate') { assert.deepEqual(definition.measure.where, predicate); assert.notEqual(definition.measure.where, predicate); }
  assert.throws(() => buildMetricsDefinition(guide), /unavailable in this catalog scope/);
});

test('saved event calculations with population, title regex and routing signals reopen losslessly', () => {
  const predicate = { all: [{ field: 'event.outcome', op: 'eq' as const, value: 'approved' }, { field: 'event.from_status', op: 'eq' as const, value: 'review' }] };
  const catalogSignals = { 'route:1': predicate };
  for (const success of ['status:approved', 'catalog:route:1']) {
    for (const filterField of ['', 'priority']) {
      const guide = { ...newMetricsGuide(), recipe: 'numeric' as const, field: 'story_points', basis: 'at_event' as const,
        success, filterField, filterValue: 'high', titlePattern: '^Proposal', titleIgnoreCase: true };
      const definition = buildMetricsDefinition(guide, catalogSignals);
      const restored = metricsGuideFromDefinition(definition, catalogSignals);
      assert.ok(restored);
      assert.deepEqual(buildMetricsDefinition(restored, catalogSignals), definition);
    }
  }
});

test('all guided recipes preserve population and title matching when reopened', () => {
  for (const recipe of ['count', 'numeric', 'milestone', 'first_pass', 'duration', 'blocked', 'ever_blocked', 'percent_blocked', 'funnel'] as const) {
    const guide = { ...newMetricsGuide(), recipe, field: 'story_points', success: 'status:approved', blocked: 'status:blocked', unblocked: 'status:review',
      steps: ['status:review', 'status:approved'], filterField: 'priority', filterValue: 'high', titlePattern: 'Lead|Proposal' };
    const definition = buildMetricsDefinition(guide);
    const restored = metricsGuideFromDefinition(definition);
    assert.ok(restored, recipe);
    assert.deepEqual(buildMetricsDefinition(restored), definition);
  }
});

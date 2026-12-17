import assert from 'node:assert/strict';
import test from 'node:test';
import type { TaskFieldSchema } from './api/types';
import { fieldConstraints, resolvedFieldRows, schemaPayload } from './taskFieldSchema.ts';

test('saving a schema preserves select labels with commas, independent help text and flags', () => {
  const { task_type, schema } = schemaPayload({ task_type: null, fields: [
    { key: ' level ', label: 'Priority', type: 'select', options: [' High, urgent ', '', 'Low'],
      help_text: 'Triage order', required: true, system: true },
  ] });
  assert.equal(task_type, null);
  assert.deepEqual(schema.fields[0].options, ['High, urgent', 'Low']);
  assert.equal(schema.fields[0].help_text, 'Triage order');
  assert.equal(schema.fields[0].required, true);
  assert.equal(schema.fields[0].system, true);
  assert.equal(fieldConstraints(schema.fields[0]), 'High, urgent\nLow');
});

test('number limits preserve zero and decimal minimums and clear on a type change', () => {
  const { schema } = schemaPayload({ task_type: 'ticket', fields: [
    { key: 'count', type: 'number', minimum: 0, integer: true, options: ['old'] },
    { key: 'cost', type: 'number', minimum: -0.5, integer: false },
    { key: 'name', type: 'text', minimum: 0, integer: true, options: ['old'] },
  ] });
  const [count, cost, name] = schema.fields;
  assert.equal(fieldConstraints(count), 'Minimum 0\nWhole numbers only');
  assert.equal(fieldConstraints(cost), 'Minimum -0.5\nDecimals allowed');
  assert.equal(count.options, undefined);
  assert.equal(name.minimum, undefined);
  assert.equal(name.integer, undefined);
  assert.equal(name.options, undefined);
});

test('validation catches unfinished or conflicting rows instead of dropping them', () => {
  assert.throws(() => schemaPayload({ task_type: '', fields: [] }), /task type/);
  assert.throws(() => schemaPayload({ task_type: null, fields: [{ key: ' ' }] }), /row 1/);
  assert.throws(() => schemaPayload({ task_type: null, fields: [{ key: 'Ref' }, { key: 'ref' }] }), /more than once/);
  assert.throws(() => schemaPayload({ task_type: null, fields: [{ key: 'ref', type: 'select', options: [' '] }] }), /option/);
  assert.deepEqual(schemaPayload({ task_type: null, fields: [] }).schema.fields, []);
});

test('rule table resolves overrides once and keeps inherited and ineligible fields visible', () => {
  const schemas = [
    { task_type: 'ticket', schema: { fields: [{ key: 'ref', label: 'Ticket' }, { key: 'link', type: 'url' }] } },
    { task_type: 'other', schema: { fields: [{ key: 'irrelevant' }] } },
    { task_type: null, schema: { fields: [{ key: 'account' }, { key: 'ref', label: 'Reference' }] } },
  ] as TaskFieldSchema[];
  assert.deepEqual(resolvedFieldRows(schemas, 'ticket'), [
    { scope: 'default', field: { key: 'account' } },
    { scope: 'ticket', field: { key: 'ref', label: 'Ticket' } },
    { scope: 'ticket', field: { key: 'link', type: 'url' } },
  ]);
});

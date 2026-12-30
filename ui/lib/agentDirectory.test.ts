import test from 'node:test';
import assert from 'node:assert/strict';
import type { Agent } from './api/types';
import { matchesAgent, agentModel } from './agentDirectory.ts';
import { graphFocus } from './workflowGraphFocus.ts';

const agent = {
  name: 'Frontend Developer',
  slug: 'ui-builder',
  runtime_type: 'codex',
  agent_kind: 'managed',
  runtime_config: { model: 'custom/model' },
  enabled: 1,
} as Agent;
const all = { query: '', runtimes: [], models: [], kind: '', enabled: '' };
test('filters combine, match case-insensitive slugs and names, and use runtime model defaults', () => {
  assert.ok(matchesAgent(agent, { ...all, query: ' frontend ' }));
  const filters = {
    query: 'UI-Bui',
    runtimes: ['hermes', 'codex'],
    models: ['custom/model', 'another'],
    kind: 'managed',
    enabled: 'enabled',
  };
  assert.ok(matchesAgent(agent, filters));
  assert.equal(matchesAgent({ ...agent, enabled: 0 }, filters), false);
  assert.equal(matchesAgent({ ...agent, model: 'other' }, filters), false);
  assert.equal(matchesAgent(agent, { ...filters, runtimes: ['openclaw'] }), false);
  const external = { ...agent, agent_kind: 'external' as const };
  assert.equal(agentModel(external), '');
  assert.equal(matchesAgent(external, { ...all, kind: 'external', models: ['unconfigured'] }), true);
  assert.equal(matchesAgent(external, filters), false);
  assert.equal(matchesAgent({ ...agent, agent_kind: 'integration' }, all), false);
});
test('focus counts grouped transitions and self-loops, excluding links between adjacent statuses', () => {
  const arcs = [
    { key: 'ab', from: 'a', to: 'b', edgeIds: ['1', '2'] },
    { key: 'bc', from: 'b', to: 'c', edgeIds: ['3'] },
    { key: 'bb', from: 'b', to: 'b', edgeIds: ['4'] },
    { key: 'ac', from: 'a', to: 'c', edgeIds: ['5'] },
    { key: 'cd', from: 'c', to: 'd', edgeIds: ['6'] },
  ];
  const result = graphFocus('b', arcs);
  assert.deepEqual(result.nodes, new Set(['a', 'b', 'c']));
  assert.deepEqual(result.links, new Set(['ab', 'bc', 'bb']));
  assert.equal(result.incoming, 3);
  assert.equal(result.outgoing, 2);
  assert.deepEqual(graphFocus('isolated', arcs).nodes, new Set(['isolated']));
});

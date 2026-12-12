import assert from 'node:assert/strict';
import { test } from 'node:test';
import { graphFindings } from './workflowGraphFindings.ts';
import type { WorkflowGraph } from '@/lib/api';

test('warnings and errors mark problems, while retry notes apply only to runtime queues', () => {
  const person = { person_id: 1, enabled: true };
  const agent = { agent_id: 2, enabled: true };
  const nodes = [
    { id: 'review', assignments: [person, { ...agent, enabled: false }] },
    { id: 'mixed', assignments: [person, agent] },
    { id: 'intake', assignments: [agent] },
  ] as unknown as WorkflowGraph['nodes'];
  const retry = { severity: 'info', code: 'runtime_failed_unrouted', message: 'Retry' } as const;
  const { findings, problemNodes, problemEdges } = graphFindings({ nodes, lint: [
    ...nodes.map(n => ({ ...retry, node: n.id })),
    { ...retry, severity: 'warn', node: 'review', code: 'dead_end_status' },
    { ...retry, severity: 'error', edge: 't1', code: 'transition_to_unknown_status' },
    { ...retry, edge: 't2', code: 'detail' },
  ] });
  assert.deepEqual(findings.filter(f => f.code === retry.code).map(f => f.node), ['mixed', 'intake']);
  assert.deepEqual([...problemNodes], ['review']);
  assert.deepEqual([...problemEdges], ['t1']);
});

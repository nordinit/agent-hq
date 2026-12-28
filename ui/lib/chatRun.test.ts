import assert from 'node:assert/strict';
import test from 'node:test';
import { chatRunLabel, readRunHistory } from './chatRun.ts';
import { buildFallbackInstanceFromChatSession } from './chatDeepLinkSelection.ts';

test('request, task and direct chat labels reflect the run origin even with a numeric instance ID', () => {
  assert.equal(chatRunLabel({ instance_id: 4, run_stage: 'chat' }), 'Direct');
  assert.equal(chatRunLabel({ instance_id: null }), 'Direct');
  assert.equal(chatRunLabel({ instance_id: 4, task_id: 42 }), 'Task');
  assert.equal(chatRunLabel({ instance_id: 4, run_stage: 'request' }), 'Question');
  assert.equal(chatRunLabel({ instance_id: 4 }), 'Run');
  const run = buildFallbackInstanceFromChatSession({
    instance_id: 4, agent_id: 3, session_key: 'run:4', run_stage: 'request', request_id: 7,
    source_task_id: 42, request_prompt: 'What happened?', run_status: 'failed',
  });
  assert.ok(run);
  assert.equal(run.status, 'failed');
  assert.equal(run.source_task_id, 42);
  assert.equal(run.request_id, 7);
  assert.equal(run.task_id, null);
  assert.equal(chatRunLabel(run), 'Question');
});

test('loads every page of a run and polls the last page again for a streaming answer', async () => {
  const events = Array.from({ length: 1000 }, (_, i) => 'row ' + i);
  const offsets: number[] = [];
  const read = async ({ limit, offset }: { limit: number; offset: number }) => {
    offsets.push(offset);
    return events.slice(offset, offset + limit);
  };
  const first = await readRunHistory(read);
  assert.deepEqual(first, events);
  assert.deepEqual(offsets, [0, 500, 1000]);
  offsets.length = 0;
  events[999] = 'updated';
  events.push('answer');
  assert.deepEqual(await readRunHistory(read, first), events);
  assert.deepEqual(offsets, [500, 1000]);
});

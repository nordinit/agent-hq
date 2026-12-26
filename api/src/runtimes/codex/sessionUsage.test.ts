import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { CodexSessionUsage, codexSnapshot, trackCodexUsage } from './sessionUsage';

const id = '01943311-5533-7012-98bd-4c10259faeb5';
const start = Date.parse('2026-12-26T23:59:59Z');
const metadata = JSON.stringify({ type: 'session_meta', payload: { id, timestamp: new Date(start).toISOString() } });
function snapshot(input: number, output: number, cached = 3) {
  return JSON.stringify({ type: 'event_msg', payload: { type: 'token_count', info: {
    last_token_usage: { input_tokens: 1, output_tokens: 1 },
    total_token_usage: { input_tokens: input, cached_input_tokens: cached, output_tokens: output },
  } } });
}

let root: string;
let file: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-usage-'));
  file = path.join(root, 'sessions/2026/12/27', 'rollout-test-' + id + '.jsonl');
  fs.mkdirSync(path.dirname(file), { recursive: true });
});
afterEach(() => {
  jest.useRealTimers();
  fs.rmSync(root, { recursive: true, force: true });
});

it('reads cumulative snapshots across partial writes and rotation without summing or counting cache twice', async () => {
  const reader = new CodexSessionUsage(root, id, start);
  expect(await reader.read()).toBeNull();
  fs.writeFileSync(file, metadata + '\n' + snapshot(30, 4) + '\n' + snapshot(52, 7).slice(0, 40));
  expect(await reader.read()).toEqual({ inputTokens: 30, cachedInputTokens: 3, outputTokens: 4 });
  fs.appendFileSync(file, snapshot(52, 7).slice(40) + '\n' + snapshot(52, 7) + '\n' + snapshot(5, 2) + '\n');
  expect(await reader.read()).toEqual({ inputTokens: 52, cachedInputTokens: 3, outputTokens: 7 });
  fs.renameSync(file, file + '.old');
  fs.writeFileSync(file, metadata + '\n' + snapshot(999, 99) + '\n');
  expect((await reader.read(true))?.inputTokens).toBe(52);
});

it('ignores missing, mismatched and stale metadata, symlinks, wrong event types and invalid counts', async () => {
  for (const header of ['', metadata.replace(id, 'wrong'), metadata.replace('2026-', '2025-')]) {
    fs.writeFileSync(file, header + '\n' + snapshot(25, 1) + '\n');
    expect(await new CodexSessionUsage(root, id, start).read(true)).toBeNull();
  }
  fs.writeFileSync(file, [metadata, snapshot(33, 4).replace('event_msg', 'response_item'),
    snapshot(-1, 2), snapshot(2, 3, 4), snapshot(18, 3.5), 'not valid json'].join('\n'));
  expect(await new CodexSessionUsage(root, id, start).read(true)).toBeNull();
  fs.renameSync(file, file + '.old');
  fs.symlinkSync(file + '.old', file);
  expect(await new CodexSessionUsage(root, id, start).read(true)).toBeNull();
  expect(await new CodexSessionUsage(root, '../' + id, start).read()).toBeNull();
  expect(codexSnapshot({ input_tokens: Number.MAX_SAFE_INTEGER, output_tokens: 1 })).toBeNull();
});

it('ignores duplicate counters and does not cross a second session boundary', async () => {
  const reader = new CodexSessionUsage(root, id, start);
  fs.writeFileSync(file, metadata + '\n' + snapshot(30, 4) + '\n');
  const first = await reader.read();
  expect(first?.inputTokens).toBe(30);
  fs.appendFileSync(file, snapshot(30, 4) + '\n');
  expect(await reader.read()).toBe(first);
  fs.appendFileSync(file, metadata.replace(id, 'other') + '\n' + snapshot(999, 99) + '\n');
  expect(await reader.read(true)).toBe(first);
});

it('skips oversized messages and flushes a complete final line without a newline', async () => {
  fs.writeFileSync(file, metadata + '\n' + 'x'.repeat(1100000) + '\n' + snapshot(39, 8));
  const reader = new CodexSessionUsage(root, id, start);
  expect(await reader.read()).toBeNull();
  expect((await reader.read(true))?.inputTokens).toBe(39);
});

it('reports while running, then drains the final tail and stops polling', async () => {
  jest.useFakeTimers();
  fs.writeFileSync(file, metadata + '\n' + snapshot(22, 4) + '\n');
  let resolve!: () => void;
  const received = new Promise<void>(r => { resolve = r; });
  const report = jest.fn(() => resolve());
  const drain = trackCodexUsage(root, start, () => id, report);
  jest.advanceTimersByTime(2000);
  await received;
  expect(report).toHaveBeenCalledWith({ inputTokens: 22, outputTokens: 4, cachedInputTokens: 3 });
  fs.appendFileSync(file, snapshot(32, 6) + '\n');
  expect((await drain())?.inputTokens).toBe(32);
  expect(report).toHaveBeenCalledTimes(2);
  expect(jest.getTimerCount()).toBe(0);
});

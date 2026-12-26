import { constants } from 'node:fs';
import { open, readdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import type { RuntimeTokenCounts } from '../runTokenUsage';

const threadPattern = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i;
const MAX_LINE = 1024 * 1024;

function valid(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

// The native rollout contains cumulative counts per thread. Never add successive
// samples or add cache reads to input. Only stdout turn.completed is final.
export function codexSnapshot(value: unknown): RuntimeTokenCounts | null {
  if (!value || typeof value !== 'object') return null;
  const { input_tokens: input, output_tokens: output, cached_input_tokens: cached } =
    value as Record<string, unknown>;
  if (!valid(input) || !valid(output) || !Number.isSafeInteger(input + output)) return null;
  if (cached != null && (!valid(cached) || cached > input)) return null;
  return { inputTokens: input, outputTokens: output, cachedInputTokens: cached ?? null };
}

function dayDirectories(start: number) {
  const dirs = new Set<string>();
  // The CLI uses local dates. Also cover a UTC child and a launch across midnight.
  for (const time of [start, start - 60_000, start + 60_000]) {
    for (const stamp of [time - new Date(time).getTimezoneOffset() * 60_000, time]) {
      dirs.add(new Date(stamp).toISOString().slice(0, 10).replaceAll('-', '/'));
    }
  }
  return dirs;
}

/** A single fresh dispatch, scoped to its own runtime profile and native thread. */
export class CodexSessionUsage {
  private file?: string;
  private offset = 0;
  private pending = '';
  private skipping = false;
  private verified = false;
  private rejected = false;
  private identity?: string;
  private last: RuntimeTokenCounts | null = null;

  constructor(private readonly home: string, private readonly thread: string, private readonly start: number) {}

  private async locate(): Promise<string | undefined> {
    if (!threadPattern.test(this.thread)) return;
    const root = await realpath(this.home);
    const matches: string[] = [];
    for (const day of dayDirectories(this.start)) {
      const directory = path.join(root, 'sessions', day);
      if (await realpath(directory).catch(() => null) !== directory) continue;
      for (const entry of await readdir(directory, { withFileTypes: true })) {
        if (entry.isFile() && entry.name.startsWith('rollout-') && entry.name.endsWith('-' + this.thread + '.jsonl')) {
          matches.push(path.join(directory, entry.name));
        }
      }
    }
    return matches.length === 1 ? matches[0] : undefined;
  }

  private line(line: string) {
    if (this.rejected || !line) return;
    if (!line.includes('"session_meta"') && !(this.verified && line.includes('"token_count"'))) return;
    let event;
    try { event = JSON.parse(line); } catch { return; }
    const payload = event?.payload;
    if (event?.type === 'session_meta') {
      // Never cross into another session or turn in a concatenated file.
      this.rejected = this.verified || payload?.id !== this.thread
        || !(Math.abs(Date.parse(payload.timestamp ?? event.timestamp) - this.start) < 60_000);
      this.verified = !this.rejected;
      return;
    }
    if (!this.verified || event?.type !== 'event_msg' || payload?.type !== 'token_count') return;
    const counts = codexSnapshot(payload.info?.total_token_usage);
    if (!counts) return;
    if (this.last) {
      if (counts.inputTokens < this.last.inputTokens || counts.outputTokens < this.last.outputTokens) return;
      if (counts.inputTokens === this.last.inputTokens && counts.outputTokens === this.last.outputTokens
          && counts.cachedInputTokens === this.last.cachedInputTokens) return;
    }
    this.last = counts;
  }

  private consume(bytes: Buffer) {
    // Only field names, thread ID, timestamps and integer counters are inspected.
    // latin1 preserves byte boundaries across reads, including split UTF-8 text.
    const chunk = bytes.toString('latin1');
    let start = 0;
    while (start < chunk.length) {
      const end = chunk.indexOf('\n', start);
      const part = chunk.slice(start, end === -1 ? undefined : end);
      if (this.pending.length + part.length > MAX_LINE) this.skipping = true;
      if (!this.skipping) this.pending += part;
      if (end === -1) break;
      if (!this.skipping) this.line(this.pending);
      this.pending = '';
      this.skipping = false;
      start = end + 1;
    }
  }

  async read(final = false): Promise<RuntimeTokenCounts | null> {
    if (this.rejected) return this.last;
    try {
      this.file ??= await this.locate();
      if (!this.file) return this.last;
      const file = await open(this.file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const stat = await file.stat();
        this.identity ??= `${stat.dev}:${stat.ino}`;
        if (!stat.isFile() || this.identity !== `${stat.dev}:${stat.ino}` || stat.size < this.offset) {
          this.rejected = true;
          return this.last;
        }
        const buffer = Buffer.allocUnsafe(Math.min(64 * 1024, stat.size - this.offset));
        // Stop at the observed EOF even while the child continues to write.
        while (!this.rejected && this.offset < stat.size) {
          const { bytesRead } = await file.read(buffer, 0, Math.min(buffer.length, stat.size - this.offset), this.offset);
          if (!bytesRead) break;
          this.consume(buffer.subarray(0, bytesRead));
          this.offset += bytesRead;
        }
      } finally { await file.close(); }
    } catch {
      // Session history may be disabled, delayed, rotated or unreadable. Never
      // fail a run or log transcript content when counters are unavailable.
    } finally {
      if (final && !this.skipping && this.pending) this.line(this.pending);
    }
    return this.last;
  }
}

/** Serialize polls with the exit drain. A partial observation can never outrank a final event. */
export function trackCodexUsage(
  home: string,
  start: number,
  getThread: () => string | null,
  onSnapshot: (counts: RuntimeTokenCounts) => void,
) {
  let reader: CodexSessionUsage | undefined;
  let previous: RuntimeTokenCounts | null = null;
  let pending: Promise<void> | undefined;
  async function poll(final: boolean) {
    const thread = getThread();
    if (!thread) return;
    reader ??= new CodexSessionUsage(home, thread, start);
    const counts = await reader.read(final);
    if (counts && counts !== previous) {
      previous = counts;
      onSnapshot(counts);
    }
  }
  const timer = setInterval(() => {
    pending ??= poll(false).finally(() => { pending = undefined; });
  }, 2000);
  timer.unref();
  return async () => {
    clearInterval(timer);
    await pending;
    await poll(true);
    return previous;
  };
}

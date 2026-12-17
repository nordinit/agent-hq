/**
 * runtimes/WebhookRuntime.ts — Generic HTTP webhook AgentRuntime adapter.
 *
 * Dispatches tasks by POSTing a structured payload to any configured URL.
 * Designed for future runtimes that expose an HTTP endpoint (e.g. a self-hosted
 * Claude Code server, a custom agent framework, etc.).
 *
 * Dispatch payload:
 *   { message, agentId, sessionKey, timeoutSeconds, name, instanceId, taskId }
 *
 * The remote endpoint MUST respond with { runId: string }.
 *
 * Abort (optional): POST to abortUrl with { runId, sessionKey }.
 * Confirmation requires the matching runId and sessionKey, plus status cancelled or already_gone.
 * See docs/remote-workers.md for the acknowledgement and replay contract.
 *
 * The URLs are operator configuration. Scoped MCP keys cannot set runtime_type or any
 * runtime_config key beyond model/effort/limits (see agentHostExecutionFieldChange in
 * lib/mcpApiAuth.ts), so no private-address filtering is applied here. What the endpoint
 * answers is another matter: dispatch errors end up in run records and task history that
 * agents read, so they carry the HTTP status and never the response body.
 */

import { createHash } from 'node:crypto';
import type { AgentRuntime, DispatchParams, PrepareAuthProfilesParams, RuntimeAbortResult, RuntimeAuthProfileSyncResult } from './types';
import { skippedRuntimeAuthProfileSync } from './types';

// ── Config ───────────────────────────────────────────────────────────────────

export interface WebhookRuntimeConfig {
  /** POST endpoint to dispatch agent runs (required). */
  dispatchUrl: string;
  /** Optional Authorization header value, e.g. "Bearer sk-..." */
  authHeader?: string;
  /** Optional URL to POST abort requests. Without it cancellation is unconfirmed. */
  abortUrl?: string;
  /** Request timeout in milliseconds (default: 30 000). */
  timeoutMs?: number;
  /** Additional arbitrary config fields. */
  [key: string]: unknown;
}

// ── Types ────────────────────────────────────────────────────────────────────

interface DispatchPayload {
  message: string;
  agentId: string;
  sessionKey: string;
  timeoutSeconds: number;
  name: string;
  instanceId: number | null;
  taskId: number | null;
}

interface AbortPayload {
  runId: string;
  sessionKey: string;
}

// The durable identity distinguishes restored databases that reuse an instance ID.
// Keep the handle opaque, and never derive it from taskId (many runs per task).
function dispatchKey({ durableRunId, instanceId }: DispatchParams): string | undefined {
  const stableId = durableRunId?.trim() || '';
  if (!stableId && instanceId == null) return undefined;
  const value = stableId ? 'run:' + stableId : 'instance:' + instanceId;
  return 'agent-hq-' + createHash('sha256').update(value).digest('hex');
}

function validRunId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 512
    && value === value.trim() && !/[\x00-\x1f\x7f]/.test(value);
}

class RequestFailure extends Error {
  constructor(message: string, readonly timedOut = false) {
    super('WebhookRuntime: ' + message);
  }
}

// An acknowledgement is a small control message. Limit the decompressed body as
// it arrives, and keep the request deadline active until the last byte.
async function readAck(response: Response, operation: string): Promise<Record<string, unknown>> {
  const malformed = new RequestFailure(operation + ' endpoint returned an invalid acknowledgement');
  const reader = response.body?.getReader();
  if (!reader) throw malformed;
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.length;
    if (bytes > 64 * 1024) {
      void reader.cancel().catch(() => undefined);
      throw malformed;
    }
    chunks.push(value);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw malformed;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw malformed;
  return parsed as Record<string, unknown>;
}

// ── Runtime ──────────────────────────────────────────────────────────────────

export class WebhookRuntime implements AgentRuntime {
  readonly tokenUsageReporting = 'external' as const;
  private config: WebhookRuntimeConfig;

  constructor(config: WebhookRuntimeConfig) {
    if (!config.dispatchUrl) {
      throw new Error('WebhookRuntime: dispatchUrl is required in runtime_config');
    }
    if (config.lifecycleProxy !== undefined) {
      throw new Error(
        'WebhookRuntime: runtime_config.lifecycleProxy is no longer supported; use Agent HQ MCP/capability lifecycle tools instead',
      );
    }
    if (config.timeoutMs !== undefined && (!Number.isInteger(config.timeoutMs) || config.timeoutMs <= 0 || config.timeoutMs > 2_147_483_647)) {
      throw new Error('WebhookRuntime: timeoutMs must be a positive integer up to 2147483647');
    }
    this.config = config;
  }

  async prepareAuthProfiles(_params: PrepareAuthProfilesParams): Promise<RuntimeAuthProfileSyncResult> {
    return skippedRuntimeAuthProfileSync('Webhook runtime does not use local runtime auth profiles.');
  }

  private async post(operation: 'dispatch' | 'abort', url: string, body: DispatchPayload | AbortPayload, key?: string) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.config.timeoutMs ?? 30_000);
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(key ? { 'Idempotency-Key': key } : {}),
          ...(this.config.authHeader ? { Authorization: this.config.authHeader } : {}),
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      if (!response.ok) {
        void response.body?.cancel().catch(() => undefined);
        throw new RequestFailure(`${operation} endpoint returned HTTP ${response.status}`);
      }
      return await readAck(response, operation);
    } catch (error) {
      if (controller.signal.aborted) throw new RequestFailure(`${operation} request timed out`, true);
      if (error instanceof RequestFailure) throw error;
      // Errors thrown by fetch may include configured URLs or credentials.
      throw new RequestFailure(`${operation} request failed — fetch failed`);
    } finally {
      clearTimeout(timer);
    }
  }

  /** Acknowledgement means the worker accepted a run. The outcome still travels through MCP. */
  async dispatch(params: DispatchParams): Promise<{ runId: string }> {
    const body: DispatchPayload = {
      message: params.message,
      agentId: params.agentSlug,
      sessionKey: params.sessionKey,
      timeoutSeconds: params.timeoutSeconds,
      name: params.name,
      instanceId: params.instanceId ?? null,
      taskId: params.taskId ?? null,
    };
    const result = await this.post('dispatch', this.config.dispatchUrl, body, dispatchKey(params));
    if (!validRunId(result.runId)) {
      throw new RequestFailure('dispatch acknowledgement requires a valid runId');
    }
    return { runId: result.runId };
  }

  async abort(runId: string, sessionKey: string): Promise<RuntimeAbortResult> {
    const failure = { ok: false, confirmed: false, status: 'failed' } as const;
    if (!this.config.abortUrl) {
      return { ...failure, attempted: false, error: 'Webhook worker has no abort URL configured' };
    }
    if (!validRunId(runId) || !sessionKey?.trim()) {
      return { ...failure, attempted: false, error: 'Webhook cancellation requires a run ID and session key' };
    }
    try {
      const ack = await this.post('abort', this.config.abortUrl, { runId, sessionKey });
      if (ack.runId !== runId || ack.sessionKey !== sessionKey || (ack.status !== 'cancelled' && ack.status !== 'already_gone')) {
        return { ...failure, attempted: true, error: 'Webhook worker did not confirm cancellation of this run' };
      }
      return { attempted: true, confirmed: true, ok: true, status: ack.status === 'cancelled' ? 'signalled' : 'already_gone' };
    } catch (error) {
      return {
        ...failure, attempted: true,
        status: error instanceof RequestFailure && error.timedOut ? 'timed_out' : 'failed',
        error: error instanceof RequestFailure ? error.message : 'Webhook cancellation failed',
      };
    }
  }
}

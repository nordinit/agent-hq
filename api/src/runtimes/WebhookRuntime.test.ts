import { createServer, type Server } from 'node:http';
import { WebhookRuntime } from './WebhookRuntime';
import type { DispatchParams } from './types';

function buildParams(overrides: Partial<DispatchParams> = {}): DispatchParams {
  return {
    message: 'Run the task',
    agentSlug: 'remote-agent',
    sessionKey: 'run:123',
    timeoutSeconds: 30,
    name: 'Task 123',
    instanceId: 123,
    taskId: 456,
    ...overrides,
  };
}

describe('WebhookRuntime', () => {
  const originalFetch = global.fetch;

  afterEach(() => {
    global.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  it('dispatches without lifecycle callback URLs', async () => {
    const fetchMock = jest.fn(async (..._args: Parameters<typeof fetch>) => Response.json({ runId: 'webhook-run-1' })) as jest.MockedFunction<typeof fetch>;
    global.fetch = fetchMock;

    const runtime = new WebhookRuntime({ dispatchUrl: 'https://remote.example/dispatch' });
    const result = await runtime.dispatch(buildParams());

    expect(result.runId).toBe('webhook-run-1');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [, init] = fetchMock.mock.calls[0];
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    expect(body).toMatchObject({
      message: 'Run the task',
      agentId: 'remote-agent',
      sessionKey: 'run:123',
      timeoutSeconds: 30,
      name: 'Task 123',
      instanceId: 123,
      taskId: 456,
    });
    expect(body).not.toHaveProperty('callbackUrls');
    expect(JSON.stringify(body)).not.toContain('/api/v1/instances');
  });

  it('reports a failed dispatch by status without echoing the endpoint response or URL', async () => {
    global.fetch = jest.fn(async (..._args: Parameters<typeof fetch>) => ({
      ok: false,
      status: 500,
      text: async () => 'root:x:0:0:root:/root:/bin/bash\nAWS_SECRET_ACCESS_KEY=abc123',
    } as unknown as Response)) as jest.MockedFunction<typeof fetch>;
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);

    const runtime = new WebhookRuntime({ dispatchUrl: 'http://10.0.0.5/dispatch?token=hook-secret' });
    const failure = await runtime.dispatch(buildParams()).then(() => null, (err: Error) => err);

    expect(failure?.message).toBe('WebhookRuntime: dispatch endpoint returned HTTP 500');
    expect(failure?.message).not.toMatch(/root:x|AWS_SECRET|hook-secret/);
  });

  it('does not put the dispatch URL in network errors', async () => {
    global.fetch = jest.fn(async (..._args: Parameters<typeof fetch>): Promise<Response> => {
      throw new Error('failed to reach https://example.invalid/?token=hook-secret');
    }) as jest.MockedFunction<typeof fetch>;

    const runtime = new WebhookRuntime({ dispatchUrl: 'http://10.0.0.5/dispatch?token=hook-secret' });
    await expect(runtime.dispatch(buildParams())).rejects.toThrow('WebhookRuntime: dispatch request failed — fetch failed');
  });

  it('rejects removed lifecycleProxy config clearly', () => {
    expect(() => new WebhookRuntime({
      dispatchUrl: 'https://remote.example/dispatch',
      lifecycleProxy: true,
    })).toThrow('runtime_config.lifecycleProxy is no longer supported');
  });
});

// The example is also the contract fixture, so it cannot silently drift from the adapter.
const { createReferenceWorker } = require('../../../scripts/reference-remote-worker.cjs') as {
  createReferenceWorker: (authorization?: string) => Server;
};

async function loopback(server: Server, check: (url: string) => Promise<void>) {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  try {
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('No server address');
    await check('http://127.0.0.1:' + address.port);
  } finally {
    await new Promise<void>(resolve => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  }
}

describe('webhook worker on loopback', () => {
  it('authenticates, deduplicates deliveries across adapters and separates different instances of the same task', async () => {
    await loopback(createReferenceWorker('Bearer test-worker'), async url => {
      const dispatchUrl = url + '/dispatch';
      const config = { dispatchUrl, authHeader: 'Bearer test-worker' };
      await expect(new WebhookRuntime({ dispatchUrl }).dispatch(buildParams())).rejects.toThrow('HTTP 401');
      const runtime = new WebhookRuntime(config);
      const [first, replay] = await Promise.all([
        runtime.dispatch(buildParams()), new WebhookRuntime(config).dispatch(buildParams()),
      ]);
      expect(first.runId).toBeTruthy();
      expect(replay).toEqual(first);
      await expect(runtime.dispatch(buildParams({ message: 'Different task instructions' }))).rejects.toThrow('HTTP 409');
      expect(await runtime.dispatch(buildParams({ instanceId: 124 }))).not.toEqual(first);
      const restored = buildParams({ durableRunId: 'new-durable-id' });
      const restoredRun = await runtime.dispatch(restored);
      expect(restoredRun).not.toEqual(first);
      expect(await runtime.dispatch(restored)).toEqual(restoredRun);
      const adHoc = buildParams({ instanceId: undefined });
      expect(await runtime.dispatch(adHoc)).not.toEqual(await runtime.dispatch(adHoc));
    });
  });

  it('confirms only exact cancellations, including an acknowledged replay', async () => {
    await loopback(createReferenceWorker('Bearer test-worker'), async url => {
      const config = { dispatchUrl: url + '/dispatch', authHeader: 'Bearer test-worker' };
      const runtime = new WebhookRuntime({ ...config, abortUrl: url + '/abort' });
      const params = buildParams();
      const { runId } = await runtime.dispatch(params);
      expect(await new WebhookRuntime(config).abort(runId, params.sessionKey)).toMatchObject({ attempted: false, confirmed: false });
      expect(await runtime.abort('', params.sessionKey)).toMatchObject({ attempted: false, confirmed: false });
      expect(await runtime.abort(runId, 'wrong-session')).toMatchObject({ attempted: true, confirmed: false, ok: false });
      expect(await runtime.abort(runId, params.sessionKey)).toEqual({ attempted: true, confirmed: true, ok: true, status: 'signalled' });
      expect(await runtime.abort(runId, params.sessionKey)).toEqual({ attempted: true, confirmed: true, ok: true, status: 'already_gone' });
    });
  });

  it('rejects invalid, malformed and oversized acknowledgements without exposing the response', async () => {
    let body = '';
    await loopback(createServer((_req, res) => res.end(body)), async url => {
      const runtime = new WebhookRuntime({ dispatchUrl: url, abortUrl: url });
      for (const data of ['secret', 'null', '', '{"runId":"ok","secret":"' + 'a'.repeat(65536) + '"}']) {
        body = data;
        await expect(runtime.dispatch(buildParams())).rejects.toThrow('invalid acknowledgement');
      }
      for (const runId of [undefined, null, 0, ['secret'], '', '   ', 'secret\r\n', 'a'.repeat(513)]) {
        body = JSON.stringify({ runId });
        await expect(runtime.dispatch(buildParams())).rejects.toThrow('dispatch acknowledgement requires a valid runId');
      }
      for (const ack of [
        { runId: 'r', sessionKey: 's', status: 'queued' },
        { runId: 'other', sessionKey: 's', status: 'cancelled' },
        { runId: 'r', sessionKey: 'other', status: 'already_gone' },
        { runId: 'r', sessionKey: 's', status: ['cancelled'] },
        { ok: true },
      ]) {
        body = JSON.stringify(ack);
        expect(await runtime.abort('r', 's')).toMatchObject({ attempted: true, confirmed: false, ok: false });
      }
    });
  });

  it('keeps a deadline across both response headers and the acknowledgement body', async () => {
    await loopback(createServer((req, res) => {
      if (req.url === '/slow-body') res.write('{"runId":');
      // The HTTP connection deliberately stays open until the adapter times out.
    }), async url => {
      const runtime = new WebhookRuntime({ dispatchUrl: url + '/slow-body', abortUrl: url, timeoutMs: 100 });
      await expect(runtime.dispatch(buildParams())).rejects.toThrow('dispatch request timed out');
      expect(await runtime.abort('run-id', 'session-key')).toMatchObject({ status: 'timed_out', confirmed: false, ok: false });
    });
  });
});

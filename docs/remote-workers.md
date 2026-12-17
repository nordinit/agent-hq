# Test a webhook worker

A managed agent with the `webhook` runtime receives dispatch requests at a service you operate. A connected ChatGPT or Claude assistant has a separate MCP identity and cannot receive dispatch rules.

## Try the local fixture

From the repository root, run this command with Node.js 22 or newer.

```sh
node scripts/reference-remote-worker.cjs
```

The fixture prints its dispatch and cancellation URLs on a random port bound to `127.0.0.1`. In a second terminal, replace `PORT` below with that number. Use synthetic data.

```sh
base=http://127.0.0.1:PORT
curl -sS "$base/dispatch" -H 'Content-Type: application/json' \
  -H 'Idempotency-Key: example-1' \
  -d '{"message":"Check the brief","agentId":"researcher","sessionKey":"demo-session","timeoutSeconds":30,"name":"Review","instanceId":1,"taskId":42}'
```

Repeat the same request. Both responses should contain the same `runId`. Replace `RUN_ID` with that value.

```sh
curl -sS "$base/abort" -H 'Content-Type: application/json' \
  -d '{"runId":"RUN_ID","sessionKey":"demo-session"}'
```

The first response reports `cancelled`. A second cancellation reports `already_gone`. A different session or an unknown run receives HTTP 404. If you set `WORKER_AUTH_HEADER` when starting the fixture, include the matching `Authorization` header in both requests.

Stop the fixture with Ctrl-C. This process holds up to 1,000 simulated runs in memory and forgets them on exit. It executes no instructions and sends no Agent HQ lifecycle updates. Keep it separate from live workflows. From a container, loopback addresses refer to that container.

## Implement a worker

Set the agent's runtime to `webhook`. Its runtime configuration accepts `dispatchUrl`, optional `abortUrl`, optional `authHeader` and `timeoutMs` (default 30,000). The adapter sends the same configured authorization header to both URLs. Use trusted endpoints and HTTPS outside local tests. The timeout covers the HTTP request through the final acknowledgement byte. The task's execution allowance travels separately as `timeoutSeconds`.

### Dispatch

1. Authenticate the request. The JSON body has the shape shown above. `agentId` is the agent slug. `instanceId` and `taskId` can be null.
2. Read the opaque `Idempotency-Key` request header. The adapter derives a stable key from the durable run ID when available, otherwise from the instance ID. A dispatch with neither has no key. Scope stored keys to the authenticated sender.
3. Atomically record the key, a request digest and your run handle with the queued work. For an identical replay return the original handle. Refuse differing work under the same key, for example with HTTP 409. The reference fixture uses a byte-for-byte digest and in-memory state. A production worker needs durable storage.
4. Respond promptly with a 2xx JSON object such as `{"runId":"worker-127"}`. Use a non-secret, nonempty string of at most 512 characters without surrounding whitespace or ASCII control characters. Both endpoints limit acknowledgements to 64 KiB. A malformed response fails dispatch.
5. Report execution progress, evidence and outcomes separately through the [Agent HQ MCP lifecycle tools](agent-hq-mcp.md). The acknowledgement only records acceptance.

A timeout can occur after the worker has accepted the job. The adapter performs one HTTP submission per dispatch call. Replaying the same run sends the same key, but the worker must enforce it. A scheduler retry creating a new run has a new key. Check current task ownership before taking external actions and deduplicate those actions separately.

### Cancellation

When configured, Agent HQ posts `{"runId":"worker-127","sessionKey":"demo-session"}` to the abort URL. Check both identifiers. A successful response must match them exactly and confirm what happened.

```json
{"runId":"worker-127","sessionKey":"demo-session","status":"cancelled"}
```

Use `already_gone` only for a known run that has ended. An unknown handle, generic 2xx response, queued stop, missing endpoint, timeout or mismatched reply leaves cancellation unconfirmed. The adapter relies on the worker's acknowledgement and cannot independently observe remote process termination. It also cannot prove a spending limit or recover an unknown handle after a lost dispatch response.

## Automated checks

The API suite exercises the reference fixture on loopback and checks replay, authentication, cancellation, malformed replies and slow responses. Use a local PostgreSQL test server with permission to create isolated test databases.

```sh
cd api
AGENT_HQ_TEST_PG_URL=postgresql://localhost/postgres npm test -- src/runtimes/WebhookRuntime.test.ts --runInBand
```

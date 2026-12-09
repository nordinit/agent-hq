import { setupTestDb, teardownTestDb } from '../db/testDb';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { describe, expect, it, beforeEach, afterEach, jest } from '@jest/globals';

type SentRequest = {
  method: string;
  params: Record<string, unknown>;
};

const sentGatewayRequests: SentRequest[] = [];
const gatewaySockets: MockGatewaySocket[] = [];
const proxyClients: MockClientSocket[] = [];
let historyMessages: Array<Record<string, unknown>> = [];
let db: Db;
let openclawHome: string;
let previousOpenClawHome: string | undefined;

const TENANT_ID = 37;

jest.mock('../db/client', () => ({
  getDb: () => db,
}));

jest.mock('../lib/gatewaySettings', () => ({
  getConfiguredGatewayAuthToken: () => 'test-token',
  getConfiguredGatewayWsUrl: () => 'ws://gateway.test',
}));

jest.mock('../lib/openclawGatewayProtocol', () => ({
  resolveOpenClawGatewayProtocolVersion: () => 1,
}));

class MockGatewaySocket {
  static OPEN = 1;
  static CLOSED = 3;

  readyState = MockGatewaySocket.OPEN;
  private handlers = new Map<string, Array<(value?: unknown) => unknown>>();

  constructor() {
    gatewaySockets.push(this);
    setImmediate(() => {
      this.emit('message', Buffer.from(JSON.stringify({
        type: 'event',
        event: 'connect.challenge',
        payload: { nonce: 'nonce' },
      })));
    });
  }

  on(event: string, handler: (value?: unknown) => unknown): this {
    const handlers = this.handlers.get(event) ?? [];
    handlers.push(handler);
    this.handlers.set(event, handlers);
    return this;
  }

  send(raw: string): void {
    const frame = JSON.parse(raw) as {
      id: string;
      method: string;
      params: Record<string, unknown>;
    };
    sentGatewayRequests.push({ method: frame.method, params: frame.params });

    const payload =
      frame.method === 'chat.history'
        ? { messages: historyMessages }
        : {};
    setImmediate(() => {
      this.emit('message', Buffer.from(JSON.stringify({
        type: 'res',
        id: frame.id,
        ok: true,
        payload,
      })));
    });
  }

  async close(): Promise<void> {
    this.readyState = MockGatewaySocket.CLOSED;
    await this.emit('close');
  }

  async emit(event: string, value?: unknown): Promise<void> {
    const handlers = this.handlers.get(event) ?? [];
    await Promise.all(handlers.map(handler => handler(value)));
  }
}

jest.mock('ws', () => ({
  WebSocket: MockGatewaySocket,
  WebSocketServer: class MockWebSocketServer {},
}));

import type { IncomingMessage } from 'http';
import { createChatWebSocketVerifier } from '../lib/apiAuth';
import { operatorSessionCookieName } from '../lib/operatorSession';
import { approveExecutableFixture } from '../test-support/executionFixtures';
import { digest } from '../domains/people/accounts';
import { setupChatProxy } from './chat';
import { __resetGatewayConnectionPoolForTests } from '../runtimes/openclaw/gatewayClient';
import { stopInstanceExecution } from '../domains/runs/stopInstanceExecution';
import { type Db } from "../db/adapter/types";

class MockClientSocket {
  readyState = MockGatewaySocket.OPEN;
  sent: Array<Record<string, unknown>> = [];
  private handlers = new Map<string, Array<(value?: unknown) => unknown>>();

  on(event: string, handler: (value?: unknown) => unknown): this {
    const handlers = this.handlers.get(event) ?? [];
    handlers.push(handler);
    this.handlers.set(event, handlers);
    return this;
  }

  send(raw: string): void {
    this.sent.push(JSON.parse(raw) as Record<string, unknown>);
  }

  async close(): Promise<void> {
    this.readyState = MockGatewaySocket.CLOSED;
    await this.emit('close');
  }

  async emit(event: string, value?: unknown): Promise<void> {
    const handlers = this.handlers.get(event) ?? [];
    await Promise.all(handlers.map(handler => handler(value)));
  }
}

async function setupDb(): Promise<void> {
  db = await setupTestDb();

  await db.run(`
    INSERT INTO tenants (id, name, slug, is_default)
    VALUES (?, 'Chat Test Tenant', 'chat-test', 1)
  `, TENANT_ID);
  await db.run(`
    INSERT INTO app_settings (key, value)
    VALUES ('default_tenant_id', ?), ('active_tenant_id', ?)
  `, TENANT_ID, TENANT_ID);
  await db.run(`
    INSERT INTO agents (id, tenant_id, name, runtime_type, session_key, openclaw_agent_id)
    VALUES (2, ?, 'Atlas', 'openclaw', 'agent:atlas:main', 'atlas')
  `, TENANT_ID);
}

function waitForAsyncFrames(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(() => {
      setImmediate(() => {
        setImmediate(resolve);
      });
    });
  });
}

function waitForPoll(): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, 850));
}

function writeDirectSessionJsonl(sessionKey: string, lines: Array<Record<string, unknown>>): string {
  const sessionsDir = path.join(openclawHome, 'agents', 'atlas', 'sessions');
  fs.mkdirSync(sessionsDir, { recursive: true });
  const sessionFile = path.join(sessionsDir, 'direct-session.jsonl');
  fs.writeFileSync(
    path.join(sessionsDir, 'sessions.json'),
    JSON.stringify({
      [sessionKey]: {
        sessionId: 'direct-session',
        sessionFile,
        updatedAt: Date.parse('2026-06-03T20:45:00.000Z'),
      },
    }),
  );
  fs.writeFileSync(sessionFile, `${lines.map(line => JSON.stringify(line)).join('\n')}\n`);
  return sessionFile;
}

function connectProxyClient(req = {}): MockClientSocket {
  let connectionHandler: ((client: MockClientSocket, req: unknown) => void) | null = null;
  const server = {
    on: jest.fn((event: string, handler: (client: MockClientSocket, req: unknown) => void) => {
      if (event === 'connection') connectionHandler = handler;
      return server;
    }),
  };
  setupChatProxy(server as never);
  const client = new MockClientSocket();
  proxyClients.push(client);
  if (!connectionHandler) throw new Error('setupChatProxy did not register a connection handler');
  const handler = connectionHandler as (client: MockClientSocket, req: unknown) => void;
  handler(client, req);
  return client;
}

describe('chat websocket live structured persistence', () => {
  beforeEach(async () => {
    sentGatewayRequests.length = 0;
    gatewaySockets.length = 0;
    proxyClients.length = 0;
    historyMessages = [];
    previousOpenClawHome = process.env.OPENCLAW_HOME;
    openclawHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-hq-chat-jsonl-'));
    process.env.OPENCLAW_HOME = openclawHome;
    await setupDb();
  });

  afterEach(async () => {
    __resetGatewayConnectionPoolForTests();
    for (const client of proxyClients) {
      if (client.readyState === MockGatewaySocket.OPEN) await client.close();
    }
    await teardownTestDb();
    if (previousOpenClawHome === undefined) {
      delete process.env.OPENCLAW_HOME;
    } else {
      process.env.OPENCLAW_HOME = previousOpenClawHome;
    }
    fs.rmSync(openclawHome, { recursive: true, force: true });
  });

  it('binds the named login to one recorded conversation and checks revocation before forwarding events', async () => {
    const key = 'agent:atlas:web:direct:abc';
    const token = 'hq_person_' + 'a'.repeat(43);
    await db.run("INSERT INTO people (id,tenant_id,name,email,tenant_operator) VALUES (91,?,'Manager','manager@test.example',true)", TENANT_ID);
    await db.run("INSERT INTO person_sessions(token_hash,person_id,expires_at) VALUES (?,91,now()+interval '1 hour')",digest(token));
    await db.run("INSERT INTO canonical_chat_sessions(agent_id,channel,session_key) VALUES(2,'web',?)",key);
    const operatorToken = 'o'.repeat(64);
    const verify = createChatWebSocketVerifier({mode:'enforce',operatorToken},new Set());
    const cookie = operatorSessionCookieName(operatorToken) + '_person=' + token;
    const request = (sessionKey: string) => ({
      url: '/api/v1/chat/ws?' + new URLSearchParams({agentId:'2',sessionKey}),
      headers: {cookie,host:'localhost:3501'},
    } as IncomingMessage);
    const authenticate = (req: IncomingMessage, origin = 'http://localhost:3500') =>
      new Promise<boolean>(resolve => verify({req,origin},resolve));

    await db.run("INSERT INTO tenants(id,name,slug) VALUES(38,'Other','other')");
    await db.run("INSERT INTO agents(id,tenant_id,name,session_key,openclaw_agent_id) VALUES(3,38,'Other','agent:other:main','other')");
    expect(await authenticate(request('agent:other:main'))).toBe(false);
    expect(await authenticate(request('agent:atlas:web:direct:unknown'))).toBe(false);
    expect(await authenticate(request(key),'https://other.example')).toBe(false);
    const req = request(key);
    expect(await authenticate(req)).toBe(true);
    const client = connectProxyClient(req);
    await waitForAsyncFrames();
    await client.emit('message', Buffer.from(JSON.stringify({type:'chat.history',sessionKey:key})));
    await waitForAsyncFrames();
    const gw = gatewaySockets[0];
    const event = (sessionKey?: string) => gw.emit('message',Buffer.from(JSON.stringify({
      type:'event',event:'chat',payload:{sessionKey,state:'delta',message:{role:'assistant',content:'reply'}},
    })));
    await event('agent:elsewhere:main');
    await event();
    expect(client.sent.some(frame => frame.type === 'chat')).toBe(false);
    await approveExecutableFixture(db, TENANT_ID, 2, 'agent_runtime', 2);
    await client.emit('message',Buffer.from(JSON.stringify({type:'chat.send',sessionKey:key,message:'Hello Atlas'})));
    await waitForAsyncFrames();
    expect(sentGatewayRequests).toContainEqual(expect.objectContaining({
      method:'chat.send', params:expect.objectContaining({sessionKey:key,message:'Hello Atlas'}),
    }));
    await event(key);
    expect(client.sent).toContainEqual(expect.objectContaining({type:'chat',delta:'reply'}));
    await db.run("UPDATE people SET tenant_operator=false WHERE id=91");
    const count = client.sent.length;
    await event(key);
    expect(client.sent).toHaveLength(count);
    expect(client.readyState).toBe(MockGatewaySocket.CLOSED);
    expect(await authenticate(request(key))).toBe(false);
  });

  it('ingests direct Atlas structured rows from JSONL before final without a history refresh', async () => {
    const sessionKey = 'agent:atlas:web:direct:8fa72628-c1d7-401c-a106-9190b2b623d6';
    const client = connectProxyClient();

    await waitForAsyncFrames();

    await client.emit('message', Buffer.from(JSON.stringify({
      type: 'chat.send',
      sessionKey,
      message: 'Inspect the current session state.',
    })));

    await waitForAsyncFrames();
    expect(sentGatewayRequests).toEqual(expect.arrayContaining([
      expect.objectContaining({
        method: 'chat.send',
        params: expect.objectContaining({ sessionKey }),
      }),
    ]));

    const chatRun = await db.get(`
      SELECT id, durable_run_id
      FROM job_instances
      WHERE session_key = ?
      ORDER BY id DESC
      LIMIT 1
    `, sessionKey) as { id: number; durable_run_id: string };
    expect(chatRun?.id).toBeGreaterThan(0);

    writeDirectSessionJsonl(sessionKey, [
      {
        type: 'message',
        id: 'assistant-call',
        timestamp: '2026-06-03T20:45:00.000Z',
        message: {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: 'I should inspect the current session state.' },
            { type: 'toolCall', id: 'tool-1', name: 'exec_command', arguments: { cmd: 'pwd' } },
          ],
        },
      },
    ]);

    await waitForPoll();

    const midTurnRows = await db.all(`
      SELECT id, role, event_type, content, session_key
      FROM chat_messages
      WHERE session_key = ? AND event_type <> 'text'
      ORDER BY event_type ASC
    `, sessionKey);

    expect(midTurnRows).toEqual([
      expect.objectContaining({
        role: 'assistant',
        event_type: 'thought',
        content: 'I should inspect the current session state.',
        session_key: sessionKey,
      }),
      expect.objectContaining({
        role: 'assistant',
        event_type: 'tool_call',
        content: 'exec_command',
        session_key: sessionKey,
      }),
    ]);
    expect((midTurnRows[0] as { id: string }).id).toMatch(new RegExp(`^oc-jsonl-${chatRun.durable_run_id}-`));
    expect((midTurnRows[1] as { id: string }).id).toMatch(new RegExp(`^oc-jsonl-${chatRun.durable_run_id}-`));

    fs.appendFileSync(path.join(openclawHome, 'agents', 'atlas', 'sessions', 'direct-session.jsonl'), `${JSON.stringify(
      {
        type: 'message',
        id: 'assistant-text',
        timestamp: '2026-06-03T20:45:02.000Z',
        message: { role: 'assistant', content: [{ type: 'text', text: 'Done.' }] },
      },
    )}\n`);

    await gatewaySockets[0]?.emit('message', Buffer.from(JSON.stringify({
      type: 'event',
      event: 'chat',
      payload: {
        sessionKey,
        state: 'final',
        message: {
        role: 'assistant',
        timestamp: '2026-06-03T20:45:00.000Z',
        content: [{ type: 'text', text: 'Done.' }],
        },
      },
    })));
    await waitForAsyncFrames();

    const finalRows = await db.all(`
      SELECT id, role, event_type, content
      FROM chat_messages
      WHERE session_key = ?
      ORDER BY timestamp ASC, id ASC
    `, sessionKey);

    expect(sentGatewayRequests.filter(req => req.method === 'chat.history')).toEqual([]);
    const finalSummaries = finalRows.map(row => ({
      id: (row as { id: string }).id,
      role: (row as { role: string }).role,
      event_type: (row as { event_type: string }).event_type,
      content: (row as { content: string }).content,
    }));
    expect(finalSummaries).toEqual(expect.arrayContaining([
      expect.objectContaining({ role: 'user', event_type: 'text', content: 'Inspect the current session state.' }),
      expect.objectContaining({ role: 'assistant', event_type: 'thought', content: 'I should inspect the current session state.' }),
      expect.objectContaining({ role: 'assistant', event_type: 'tool_call', content: 'exec_command' }),
      expect.objectContaining({ role: 'assistant', event_type: 'text', content: 'Done.' }),
    ]));
    expect(finalRows.filter(row => (row as { event_type: string; role: string }).event_type === 'text' && (row as { role: string }).role === 'assistant')).toHaveLength(1);
  });

  it('rotates a direct chat session even when the key has an existing chat-stage instance', async () => {
    const sessionKey = 'agent:atlas:web:direct:8fa72628-c1d7-401c-a106-9190b2b623d6';
    await db.run(`
      INSERT INTO job_instances (id, tenant_id, agent_id, task_id, session_key, status, run_stage, durable_run_id)
      VALUES (4585, ?, 2, NULL, ?, 'done', 'chat', 'chat-existing')
    `, TENANT_ID, sessionKey);
    const client = connectProxyClient();

    await waitForAsyncFrames();

    await client.emit('message', Buffer.from(JSON.stringify({
      type: 'chat.new',
      sessionKey,
      channel: 'web',
    })));

    await waitForAsyncFrames();

    const errorMessages = client.sent.filter((msg) => msg.type === 'error');
    expect(errorMessages).toEqual([]);
    const rotation = client.sent.find((msg) => msg.type === 'chat.new') as { sessionKey?: string } | undefined;
    expect(rotation?.sessionKey).toMatch(/^agent:atlas:web:direct:/);
    expect(rotation?.sessionKey).not.toBe(sessionKey);
  });

  it('stops WebSocket chat through the durable exact target and preserves a subsequent turn', async () => {
    const sessionKey = 'agent:atlas:web:direct:stop-regression';
    const client = connectProxyClient();
    await waitForAsyncFrames();
    await client.emit('message', Buffer.from(JSON.stringify({ type: 'chat.send', sessionKey, message: 'first' })));
    await waitForAsyncFrames();
    const first = await db.get<{ id: number; runtime_abort_target: { runId: string; sessionKey: string; endpoint: string } }>(
      'SELECT id, runtime_abort_target FROM job_instances WHERE session_key = ? ORDER BY id DESC LIMIT 1', sessionKey,
    );
    expect(first?.runtime_abort_target).toMatchObject({ sessionKey, endpoint: 'ws://gateway.test' });
    await client.emit('message', Buffer.from(JSON.stringify({ type: 'chat.abort', sessionKey })));
    expect(sentGatewayRequests.filter(request => request.method === 'chat.abort')).toEqual([
      { method: 'chat.abort', params: { runId: first!.runtime_abort_target.runId, sessionKey } },
    ]);
    // This mock gateway acknowledges the RPC without asserting aborted=true.
    expect(client.sent).toContainEqual({ type: 'chat.abort', ok: false, status: 'stopped_runtime_uncertain' });
    expect(await db.get('SELECT status, runtime_ended_at FROM job_instances WHERE id = ?', first!.id)).toEqual({
      status: 'failed', runtime_ended_at: null,
    });
    await client.emit('message', Buffer.from(JSON.stringify({ type: 'chat.send', sessionKey, message: 'second' })));
    await waitForAsyncFrames();
    const second = await db.get<{ id: number; run_id: string }>(
      'SELECT id, run_id FROM job_instances WHERE session_key = ? ORDER BY id DESC LIMIT 1', sessionKey,
    );
    expect(second!.id).not.toBe(first!.id);
    expect(second!.run_id).not.toBe(first!.runtime_abort_target.runId);
    await stopInstanceExecution(db, first!.id, TENANT_ID, 'stop');
    expect(sentGatewayRequests.filter(request => request.method === 'chat.abort').at(-1)?.params.runId)
      .toBe(first!.runtime_abort_target.runId);
    expect(await db.get('SELECT status FROM job_instances WHERE id = ?', second!.id)).toEqual({ status: 'running' });
  });

  it('creates a fresh chat-stage job_instance for each direct chat send on one websocket', async () => {
    const sessionKey = 'agent:atlas:web:direct:8fa72628-c1d7-401c-a106-9190b2b623d6';
    const client = connectProxyClient();

    await waitForAsyncFrames();

    await client.emit('message', Buffer.from(JSON.stringify({
      type: 'chat.send',
      sessionKey,
      message: 'first turn',
    })));
    await waitForAsyncFrames();

    await client.emit('message', Buffer.from(JSON.stringify({
      type: 'chat.send',
      sessionKey,
      message: 'second turn',
    })));
    await waitForAsyncFrames();

    const chatRuns = await db.all(`
      SELECT agent_id, task_id, session_key, status, run_stage
      FROM job_instances
      WHERE session_key = ?
      ORDER BY id ASC
    `, sessionKey);

    expect(chatRuns).toHaveLength(2);
    expect(chatRuns).toEqual([
      expect.objectContaining({ agent_id: 2, task_id: null, session_key: sessionKey, status: 'done', run_stage: 'chat' }),
      expect.objectContaining({ agent_id: 2, task_id: null, session_key: sessionKey, status: 'running', run_stage: 'chat' }),
    ]);
  });
});

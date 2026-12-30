import { setupTestDb, teardownTestDb } from '../db/testDb';
import express from 'express';
import type { Server } from 'http';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { getDb } from '../db/client';
import agentsRouter from './agents';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { AgentHqApiClient } from '../mcp/apiClient';
import { buildEffectiveAccess } from '../mcp/accessView';
import { createAgentHqMcpServer } from '../mcp/serverFactory';

let tempDir: string;

async function resetDb(): Promise<void> {
  await setupTestDb();
  fs.rmSync(tempDir, { recursive: true, force: true });
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agents-job-instructions-'));

  const db = getDb();


  await db.run(`INSERT INTO tenants (id, name, slug, is_default) VALUES (1, 'Default Tenant', 'default', 1)`);
  await db.run(`INSERT INTO app_settings (key, value) VALUES ('default_tenant_id', '1'), ('active_tenant_id', '1')`);
  await db.run(`INSERT INTO provider_config (tenant_id, slug, status) VALUES (1, ?, ?)`, 'openai', 'connected');
}

async function startTestServer(): Promise<{ server: Server; baseUrl: string }> {
  const app = express();
  app.use(express.json());
  app.use('/api/v1/agents', agentsRouter);
  const server = await new Promise<Server>((resolve, reject) => {
    const bound = app.listen(0, '127.0.0.1', () => resolve(bound));
    bound.on('error', reject);
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Failed to bind test server');
  return { server, baseUrl: `http://127.0.0.1:${address.port}` };
}

async function stopTestServer(server: Server): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()));
  });
}

describe('agents job_instructions canonical paths', () => {
  beforeEach(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agents-job-instructions-'));
    await resetDb();
  });

  afterEach(async () => {
    await teardownTestDb();
    if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('reads the exact instruction block and revision only for an active agent in this tenant', async () => {
    const { server, baseUrl } = await startTestServer();
    try {
      const db = getDb();
      const text = '  Review tasks.\n' + 'Long instructions. '.repeat(1500) + '\n';
      await db.run("INSERT INTO tenants (id, name, slug, is_default) VALUES (2, 'Other Tenant', 'other', 0)");
      await db.run(`INSERT INTO agents (id, tenant_id, name, session_key, job_instructions, instructions_version, job_instructions_updated_at)
        VALUES (97, 1, 'Reviewer', 'agent:reviewer:main', ?, 7, '2026-12-01 12:00:00'),
               (98, 2, 'Other', 'agent:other:main', 'Private', 1, NULL)`, text);
      const read = (id: number) => fetch(`${baseUrl}/api/v1/agents/${id}/job-instructions`);
      const result = await read(97);
      expect(result.status).toBe(200);
      expect(result.headers.get('cache-control')).toContain('no-store');
      expect(await result.json()).toEqual({
        agent_id: 97, job_instructions: text, instructions_version: 7, job_instructions_updated_at: '2026-12-01 12:00:00',
      });
      const mcp = createAgentHqMcpServer({
        api: new AgentHqApiClient(baseUrl, null, null),
        hasApiKey: true,
        resolveAccess: async () => buildEffectiveAccess({
          identity: { agent_id: 1, agent_slug: 'reader', key_id: 1, key_role: 'scoped', tenant_id: 1, project_id: 1 },
          policy_mode: 'explicit', default_policy: 'scoped_runtime', scopes: [],
          enabled_capabilities: ['agents.manage_project_agents', 'projects.read_all'],
        }),
      });
      const client = new Client({ name: 'instruction-test', version: '1' });
      const [a, b] = InMemoryTransport.createLinkedPair();
      try {
        await mcp.connect(a);
        await client.connect(b);
        const name = 'agent_hq_get_agent_job_instructions';
        expect((await client.listTools()).tools.map(tool => tool.name)).toContain(name);
        const reply = await client.callTool({ name, arguments: { agent_id: 97 } });
        const [content] = reply.content as { text: string }[];
        expect(JSON.parse(content.text)).toMatchObject({ ok: true, data: { agent_id: 97, job_instructions: text } });
      } finally {
        await client.close();
        await mcp.close();
      }
      expect((await read(98)).status).toBe(404);
      await db.run("UPDATE agents SET deleted_at = '2026-12-02 00:00:00' WHERE id = 97");
      expect((await read(97)).status).toBe(404);
    } finally {
      await stopTestServer(server);
    }
  });

  it('creates agents with canonical job_instructions when the legacy pre_instructions column is absent', async () => {
    const { server, baseUrl } = await startTestServer();
    try {
      const response = await fetch(`${baseUrl}/api/v1/agents`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'Created Agent',
          role: 'Backend Engineer',
          session_key: 'agent:created:main',
          runtime_type: 'webhook',
          provision_openclaw: false,
          job_title: 'Created Agent',
          job_instructions: 'Created canonical instructions',
        }),
      });
      const body = await response.json() as Record<string, unknown>;

      expect(response.status).toBe(201);
      expect(body.job_instructions).toBe('Created canonical instructions');
      expect(body).not.toHaveProperty('pre_instructions');

      const db = getDb();
      const row = await db.get(`SELECT job_instructions FROM agents WHERE session_key = 'agent:created:main'`) as { job_instructions: string };
      expect(row.job_instructions).toBe('Created canonical instructions');
    } finally {
      await stopTestServer(server);
    }
  });

  it('creates agents without requiring or exposing legacy job_title lane metadata', async () => {
    const { server, baseUrl } = await startTestServer();
    try {
      const response = await fetch(`${baseUrl}/api/v1/agents`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'No Legacy Label Agent',
          role: 'Backend Engineer',
          session_key: 'agent:no-lane:main',
          runtime_type: 'webhook',
          provision_openclaw: false,
          job_instructions: 'Created without lane metadata',
        }),
      });
      const body = await response.json() as Record<string, unknown>;

      expect(response.status).toBe(201);
      expect(body).not.toHaveProperty('job_title');
      expect(body.job_instructions).toBe('Created without lane metadata');

      const db = getDb();
      const row = await db.get(`SELECT job_title FROM agents WHERE session_key = 'agent:no-lane:main'`) as { job_title: string };
      expect(row.job_title).toBe('');
    } finally {
      await stopTestServer(server);
    }
  });

  it('ignores legacy job_title on create and update while keeping old stored labels internal', async () => {
    const { server, baseUrl } = await startTestServer();
    try {
      const createResponse = await fetch(`${baseUrl}/api/v1/agents`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'Legacy Label Payload Agent',
          role: 'Backend Engineer',
          session_key: 'agent:legacy-lane-payload:main',
          runtime_type: 'webhook',
          provision_openclaw: false,
          job_title: 'Deprecated Label Payload',
        }),
      });
      const createBody = await createResponse.json() as Record<string, unknown>;

      expect(createResponse.status).toBe(201);
      expect(createBody).not.toHaveProperty('job_title');

      const db = getDb();
      const created = await db.get(`SELECT id, job_title FROM agents WHERE session_key = 'agent:legacy-lane-payload:main'`) as { id: number; job_title: string };
      expect(created.job_title).toBe('');

      await db.run(`UPDATE agents SET job_title = 'Historical Label' WHERE id = ?`, created.id);

      const updateResponse = await fetch(`${baseUrl}/api/v1/agents/${created.id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ job_title: 'Updated Deprecated Label Payload', role: 'Backend Engineer' }),
      });
      const updateBody = await updateResponse.json() as Record<string, unknown>;

      expect(updateResponse.status).toBe(200);
      expect(updateBody).not.toHaveProperty('job_title');

      const updated = await db.get(`SELECT job_title FROM agents WHERE id = ?`, created.id) as { job_title: string };
      expect(updated.job_title).toBe('Historical Label');
    } finally {
      await stopTestServer(server);
    }
  });

  it('still accepts and ignores legacy schedule payloads after the column was dropped', async () => {
    // agents.schedule was removed in migration 48; older clients may still send it.
    const { server, baseUrl } = await startTestServer();
    try {
      const createResponse = await fetch(`${baseUrl}/api/v1/agents`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'Legacy Schedule Payload Agent',
          role: 'Backend Engineer',
          session_key: 'agent:legacy-schedule-payload:main',
          runtime_type: 'webhook',
          provision_openclaw: false,
          schedule: '0 9 * * 1-5',
        }),
      });
      const createBody = await createResponse.json() as Record<string, unknown>;

      expect(createResponse.status).toBe(201);
      expect(createBody).not.toHaveProperty('schedule');

      const db = getDb();
      const created = await db.get(`SELECT id FROM agents WHERE session_key = 'agent:legacy-schedule-payload:main'`) as { id: number };
      const updateResponse = await fetch(`${baseUrl}/api/v1/agents/${created.id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ role: 'Backend Engineer', schedule: '0 10 * * 1' }),
      });
      const updateBody = await updateResponse.json() as Record<string, unknown>;

      expect(updateResponse.status).toBe(200);
      expect(updateBody).not.toHaveProperty('schedule');
    } finally {
      await stopTestServer(server);
    }
  });

  it('rejects pre_instructions on create and tells callers to use job_instructions', async () => {
    const { server, baseUrl } = await startTestServer();
    try {
      const response = await fetch(`${baseUrl}/api/v1/agents`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'Legacy Alias Create Agent',
          role: 'Backend Engineer',
          session_key: 'agent:legacy-create:main',
          runtime_type: 'webhook',
          provision_openclaw: false,
          job_title: 'Legacy Alias Create Agent',
          pre_instructions: 'Legacy alias create instructions',
        }),
      });
      const body = await response.json() as Record<string, unknown>;

      expect(response.status).toBe(400);
      expect(body.error).toBe('pre_instructions has been renamed to job_instructions');
      expect(body.field).toBe('job_instructions');

      const db = getDb();
      const row = await db.get(`SELECT COUNT(*) AS count FROM agents WHERE session_key = 'agent:legacy-create:main'`) as { count: number };
      expect(row.count).toBe(0);
    } finally {
      await stopTestServer(server);
    }
  });

  it('updates canonical job_instructions when the legacy pre_instructions column is absent', async () => {
    const db = getDb();
    await db.run(`
      INSERT INTO agents (id, tenant_id, name, role, session_key, runtime_type, preferred_provider, job_title, job_instructions)
      VALUES (41, 1, 'Cinder', 'Backend Engineer', 'agent:cinder:main', 'webhook', 'openai', 'Backend Engineer', 'Initial instructions')
    `);

    const { server, baseUrl } = await startTestServer();
    try {
      const response = await fetch(`${baseUrl}/api/v1/agents/41`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ job_instructions: 'Updated canonical instructions' }),
      });
      const body = await response.json() as Record<string, unknown>;

      expect(response.status).toBe(200);
      expect(body.job_instructions).toBe('Updated canonical instructions');
      expect(body).not.toHaveProperty('pre_instructions');

      const row = await db.get(`
        SELECT job_instructions, job_instructions_updated_at, instructions_version
        FROM agents
        WHERE id = 41
      `) as {
        job_instructions: string;
        job_instructions_updated_at: string | null;
        instructions_version: number;
      };
      expect(row.job_instructions).toBe('Updated canonical instructions');
      expect(row.job_instructions_updated_at).toBeTruthy();
      expect(row.instructions_version).toBe(1);
    } finally {
      await stopTestServer(server);
    }
  });

  it('rejects pre_instructions on update and preserves the canonical stored value', async () => {
    const db = getDb();
    await db.run(`
      INSERT INTO agents (id, tenant_id, name, role, session_key, runtime_type, preferred_provider, job_title, job_instructions)
      VALUES (42, 1, 'Cinder', 'Backend Engineer', 'agent:cinder:main-2', 'webhook', 'openai', 'Backend Engineer', 'Initial instructions')
    `);

    const { server, baseUrl } = await startTestServer();
    try {
      const response = await fetch(`${baseUrl}/api/v1/agents/42`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pre_instructions: 'Legacy alias instructions' }),
      });
      const body = await response.json() as Record<string, unknown>;

      expect(response.status).toBe(400);
      expect(body.error).toBe('pre_instructions has been renamed to job_instructions');
      expect(body.field).toBe('job_instructions');

      const row = await db.get(`SELECT job_instructions FROM agents WHERE id = 42`) as { job_instructions: string };
      expect(row.job_instructions).toBe('Initial instructions');
    } finally {
      await stopTestServer(server);
    }
  });
});

import express from 'express';
import type { Server } from 'http';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { getDb } from '../db/client';
import { setupTestDb, teardownTestDb } from '../db/testDb';
import router from './provider-connections';
import { resolveRuntimeProviderDispatchSelection } from '../domains/providers/runtimeAdapters';
import { withCodexDirectory } from '../domains/providers/codexProfileDirectory';
import { codexProviderHomeReference } from '../runtimes/codex/auth';

const originalRuntimeRoots = process.env.AGENT_HQ_ALLOWED_RUNTIME_HOME_ROOTS;
const originalOpenClawStateDir = process.env.OPENCLAW_STATE_DIR;
const originalClaudeBinaryAllowlist = process.env.AGENT_HQ_ALLOWED_CLAUDE_BINARIES;
let tempDir = '';

async function startServer(): Promise<{ server: Server; baseUrl: string }> {
  const app = express();
  app.use(express.json());
  app.use('/api/v1/provider-connections', router);
  const server = await new Promise<Server>(resolve => {
    const bound = app.listen(0, '127.0.0.1', () => resolve(bound));
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('test server did not bind');
  return { server, baseUrl: `http://127.0.0.1:${address.port}` };
}

describe('runtime-owned provider connections', () => {
  beforeEach(async () => {
    // tempDir isolates the external OpenClaw state read by discovery from PostgreSQL fixture state.
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-hq-provider-connections-'));
    process.env.AGENT_HQ_ALLOWED_RUNTIME_HOME_ROOTS = tempDir;
    process.env.OPENCLAW_STATE_DIR = path.join(tempDir, 'openclaw');
    await setupTestDb();
    const db = getDb();
    await db.run(`INSERT INTO tenants (id, name, slug, is_default) VALUES (1, 'Default Tenant', 'default', 1)`);
    await db.run(`
      INSERT INTO app_settings (key, value)
      VALUES ('default_tenant_id', '1'), ('active_tenant_id', '1')
    `);
    const authPath = path.join(process.env.OPENCLAW_STATE_DIR, 'agents', 'builder', 'agent', 'auth-profiles.json');
    fs.mkdirSync(path.dirname(authPath), { recursive: true });
    fs.writeFileSync(authPath, JSON.stringify({
      profiles: { 'anthropic:work': { type: 'oauth', provider: 'anthropic', access: 'do-not-store', refresh: 'do-not-store' } },
    }));
  });

  afterEach(async () => {
    await teardownTestDb();
    if (originalRuntimeRoots == null) delete process.env.AGENT_HQ_ALLOWED_RUNTIME_HOME_ROOTS;
    else process.env.AGENT_HQ_ALLOWED_RUNTIME_HOME_ROOTS = originalRuntimeRoots;
    if (originalOpenClawStateDir == null) delete process.env.OPENCLAW_STATE_DIR;
    else process.env.OPENCLAW_STATE_DIR = originalOpenClawStateDir;
    if (originalClaudeBinaryAllowlist == null) delete process.env.AGENT_HQ_ALLOWED_CLAUDE_BINARIES;
    else process.env.AGENT_HQ_ALLOWED_CLAUDE_BINARIES = originalClaudeBinaryAllowlist;
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('discovers and stores only a runtime credential reference', async () => {
    const { server, baseUrl } = await startServer();
    try {
      const discover = await fetch(`${baseUrl}/api/v1/provider-connections/discover`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ provider: 'anthropic', runtime: 'openclaw', auth_mode: 'subscription', agent_slug: 'builder' }),
      });
      expect(discover.status).toBe(200);
      const discovered = await discover.json() as { connections: Array<{ externalRef: string; metadata: Record<string, unknown> }> };
      expect(discovered.connections[0].externalRef).toBe('builder/anthropic:work');
      expect(JSON.stringify(discovered)).not.toContain('do-not-store');

      const create = await fetch(`${baseUrl}/api/v1/provider-connections`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          provider_slug: 'anthropic',
          auth_mode: 'subscription',
          runtime_type: 'openclaw',
          external_ref: 'builder/anthropic:work',
          agent_slug: 'builder',
          metadata: { account_label: 'Work', credential_owner: 'openclaw' },
        }),
      });
      expect(create.status).toBe(201);
      const saved = await create.json() as Record<string, unknown>;
      expect(saved).toMatchObject({ provider_slug: 'anthropic', runtime_type: 'openclaw', status: 'connected' });
      const row = await getDb().get('SELECT config FROM provider_config WHERE slug = ?', 'anthropic');
      expect(row).toBeUndefined();
      const connection = await getDb().get('SELECT external_ref, metadata FROM provider_connections') as { external_ref: string; metadata: string };
      expect(connection.external_ref).toBe('builder/anthropic:work');
      expect(connection.metadata).not.toContain('do-not-store');
    } finally {
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
  });

  it('reuses a Codex directory registered in Settings for validation and independent agent dispatches', async () => {
    const oldDataRoot = process.env.AGENT_HQ_DATA_DIR;
    const oldBinaries = process.env.AGENT_HQ_ALLOWED_CODEX_BINARIES;
    const previousPath = process.env.PATH;
    const { server, baseUrl } = await startServer();
    try {
      process.env.AGENT_HQ_DATA_DIR = path.join(tempDir, 'state');
      const codexBin = path.join(tempDir, 'codex');
      fs.writeFileSync(codexBin, '#!/bin/sh\nexit 1\n', { mode: 0o700 });
      process.env.AGENT_HQ_ALLOWED_CODEX_BINARIES = codexBin;
      process.env.PATH = tempDir + path.delimiter + previousPath;
      const codexHome = path.join(tempDir, 'profiles', 'operations');
      fs.mkdirSync(codexHome, { recursive: true });
      fs.writeFileSync(path.join(codexHome, 'auth.json'), '{"tokens":{"access_token":"fixture"}}');
      const post = (route: string, body: unknown) => fetch(baseUrl + '/api/v1/provider-connections' + route, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      });
      const ref = codexProviderHomeReference(codexHome);
      const create = await post('', { provider_slug: 'openai-codex', runtime_type: 'codex', auth_mode: 'subscription',
        external_ref: ref, display_name: 'Operations', runtime_config: { codexHome },
      });
      expect(create.status).toBe(201);
      const saved = await create.json() as { id: number };
      expect(JSON.stringify(saved)).not.toContain(codexHome);
      expect((await post('/' + saved.id + '/validate', {})).status).toBe(200);
      const selection = await resolveRuntimeProviderDispatchSelection({
        db: getDb(), tenantId: 1, runtimeType: 'codex', providerConnectionId: saved.id,
        runtimeConfig: { reasoningEffort: 'high' },
      });
      expect(selection.runtimeConfig).toMatchObject({ codexHome, providerConnectionExternalRef: ref, reasoningEffort: 'high' });
      expect(withCodexDirectory(2, ref, {})).not.toHaveProperty('codexHome');
    } finally {
      if (oldDataRoot === undefined) delete process.env.AGENT_HQ_DATA_DIR;
      else process.env.AGENT_HQ_DATA_DIR = oldDataRoot;
      if (oldBinaries === undefined) delete process.env.AGENT_HQ_ALLOWED_CODEX_BINARIES;
      else process.env.AGENT_HQ_ALLOWED_CODEX_BINARIES = oldBinaries;
      process.env.PATH = previousPath;
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
  });

  it('recovers a previously connected named Codex directory by its exact reference', () => {
    const home = jest.spyOn(os, 'homedir').mockReturnValue(tempDir);
    try {
      const first = path.join(tempDir, '.codex-first');
      const second = path.join(tempDir, '.codex-second');
      fs.mkdirSync(first);
      fs.mkdirSync(second);
      expect(withCodexDirectory(1, codexProviderHomeReference(second), {})).toEqual({ codexHome: second });
      expect(withCodexDirectory(1, codexProviderHomeReference(path.join(tempDir, '.codex-missing')), {})).toEqual({});
    } finally {
      home.mockRestore();
    }
  });

  it('rejects discovery of a Codex profile outside the allowed runtime directories', async () => {
    const { server, baseUrl } = await startServer();
    try {
      const response = await fetch(`${baseUrl}/api/v1/provider-connections/discover`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          provider: 'openai-codex', runtime: 'codex', auth_mode: 'subscription',
          runtime_config: { codexHome: '/outside-agent-runtime-roots' },
        }),
      });
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ error: expect.stringContaining('runtime_config.codexHome') });
    } finally {
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
  });

  it('rejects secret-bearing metadata', async () => {
    const { server, baseUrl } = await startServer();
    try {
      const response = await fetch(`${baseUrl}/api/v1/provider-connections`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          provider_slug: 'anthropic',
          auth_mode: 'subscription',
          runtime_type: 'openclaw',
          external_ref: 'builder/anthropic:work',
          agent_slug: 'builder',
          metadata: { refresh_token: 'forbidden' },
        }),
      });
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ error: expect.stringMatching(/must not contain/i) });
    } finally {
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
  });

  it('revalidates an isolated CLI profile from the linked agent without persisting its path', async () => {
    const claudeHome = path.join(tempDir, 'claude-builder');
    const claudeBin = path.join(tempDir, 'claude');
    fs.mkdirSync(claudeHome, { recursive: true });
    fs.writeFileSync(path.join(claudeHome, '.credentials.json'), JSON.stringify({
      claudeAiOauth: { accessToken: 'never-return-this-token' },
    }));
    fs.writeFileSync(claudeBin, '#!/bin/sh\nexit 0\n', 'utf8');
    fs.chmodSync(claudeBin, 0o755);
    process.env.AGENT_HQ_ALLOWED_CLAUDE_BINARIES = claudeBin;
    const runtimeConfig = { claudeConfigDir: claudeHome, claudeBin };

    const { server, baseUrl } = await startServer();
    try {
      const discover = await fetch(`${baseUrl}/api/v1/provider-connections/discover`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          provider: 'anthropic',
          runtime: 'claude-code',
          auth_mode: 'subscription',
          agent_slug: 'builder',
          runtime_config: runtimeConfig,
        }),
      });
      expect(discover.status).toBe(200);
      const discovered = await discover.json() as { connections: Array<{ externalRef: string; displayName: string; metadata: Record<string, unknown> }> };
      const connection = discovered.connections[0];
      expect(connection).toBeDefined();
      expect(JSON.stringify(connection)).not.toContain(claudeHome);

      const create = await fetch(`${baseUrl}/api/v1/provider-connections`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          provider_slug: 'anthropic',
          auth_mode: 'subscription',
          runtime_type: 'claude-code',
          external_ref: connection.externalRef,
          display_name: connection.displayName,
          agent_slug: 'builder',
          runtime_config: runtimeConfig,
        }),
      });
      const saved = await create.json() as { id: number; metadata: Record<string, unknown> };
      expect(create.status).toBe(201);
      expect(JSON.stringify(saved)).not.toContain(claudeHome);
      expect(JSON.stringify(saved)).not.toContain('never-return-this-token');

      await getDb().run(`
        INSERT INTO agents (
          tenant_id, name, session_key, runtime_type, runtime_config,
          preferred_provider, provider_connection_id
        ) VALUES (1, 'Builder', 'agent:builder:main', 'claude-code', ?, 'anthropic', ?)
      `, JSON.stringify(runtimeConfig), saved.id);

      const validate = await fetch(`${baseUrl}/api/v1/provider-connections/${saved.id}/validate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      });
      expect(validate.status).toBe(200);
      expect(await validate.json()).toMatchObject({ ok: true, status: 'connected' });
    } finally {
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
  });
});

import {approveExecutableFixture} from '../test-support/executionFixtures';
import { listWorkflowTaskStatuses } from '../domains/routing/policy/statuses';
import express from 'express';
import type { Server } from 'http';
import fs from 'fs';
import os from 'os';
import path from 'path';
import tenantsRouter from './tenants';
import projectsRouter from './projects';
import tasksRouter from './tasks';
import agentsRouter from './agents';
import artifactsRouter from './artifacts';
import workflowsRouter from './workflows';
import skillsRouter from './skills';
import toolsRouter, { agentToolsRouter } from './tools';
import mcpServersRouter, { agentMcpServersRouter } from './mcp-servers';
import { getDb } from '../db/client';
import { setupTestDb, teardownTestDb } from '../db/testDb';
import { installInitialConfiguration } from '../db/migrate';
import { ensureTenantSchema } from '../lib/tenantContext';
import { DEFAULT_PROJECT_NAME, STARTER_AGENT_DEFINITIONS } from '../lib/starterCatalog';
import {
  AGENT_HQ_DISPATCHER_SOURCE,
  AGENT_HQ_RUNTIME_SOURCE,
  DEV_ENV_LEASE_MANAGER_SOURCE,
  removeDevEnvironmentLeaseManagerWorkflowEventDefaultsForTenant,
} from '../domains/routing/externalEventMappings';
import { materializeAgentMcpConfig } from '../runtimes/mcpMaterialization';

const originalWorkspaceParent = process.env.WORKSPACE_PARENT;
let workspaceDir = '';

async function startServer(): Promise<{ server: Server; baseUrl: string }> {
  const app = express();
  app.use(express.json());
  app.use('/api/v1/tenants', tenantsRouter);
  app.use('/api/v1/companies', tenantsRouter);
  app.use('/api/v1/projects', projectsRouter);
  app.use('/api/v1/tasks', tasksRouter);
  app.use('/api/v1/agents', agentsRouter);
  app.use('/api/v1/artifacts', artifactsRouter);
  app.use('/api/v1/tools', toolsRouter);
  app.use('/api/v1/agents/:id/tools', agentToolsRouter);
  app.use('/api/v1/mcp-servers', mcpServersRouter);
  app.use('/api/v1/agents/:id/mcp-servers', agentMcpServersRouter);
  app.use('/api/v1/workflows', workflowsRouter);
  app.use('/api/v1/skills', skillsRouter);
  const server = await new Promise<Server>((resolve) => {
    const bound = app.listen(0, '127.0.0.1', () => resolve(bound));
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('test server did not bind');
  return { server, baseUrl: `http://127.0.0.1:${address.port}` };
}

async function stopServer(server: Server): Promise<void> {
  await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
}

async function resetFullDb(): Promise<void> {
  // WORKSPACE_PARENT is set before the explicit install because provisioning bakes absolute paths
  // into agents.workspace_path and writes identity documents to disk.
  workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-hq-tenants-'));
  process.env.WORKSPACE_PARENT = path.join(workspaceDir, 'openclaw');
  await setupTestDb();
  const result = await installInitialConfiguration(getDb());
  if (!result.installed) throw new Error('test fixture expected a fresh explicit installation');
}

async function cleanup(): Promise<void> {
  await teardownTestDb();
  if (originalWorkspaceParent == null) delete process.env.WORKSPACE_PARENT;
  else process.env.WORKSPACE_PARENT = originalWorkspaceParent;
  if (workspaceDir) fs.rmSync(workspaceDir, { recursive: true, force: true });
  workspaceDir = '';
}

async function json<T>(url: string, options?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    ...options,
    headers: { 'Content-Type': 'application/json', ...(options?.headers ?? {}) },
  });
  const body = await res.json() as T;
  if (!res.ok) throw new Error(JSON.stringify(body));
  return body;
}

async function setActiveTenant(baseUrl: string, tenantId: number): Promise<void> {
  await json(`${baseUrl}/api/v1/tenants/active`, {
    method: 'PUT',
    body: JSON.stringify({ tenant_id: tenantId }),
  });
}

describe('tenant workspace isolation', () => {
  afterEach(cleanup);

  it('creates and selects a blank tenant that stays blank on a starter-mode retry', async () => {
    await resetFullDb();
    const { server, baseUrl } = await startServer();
    try {
      const url = `${baseUrl}/api/v1/tenants`;
      const create = (startBlank: boolean) => json<{ tenant: { id: number }; active_tenant_id: number }>(url, {
        method: 'POST',
        body: JSON.stringify({ name: 'Blank Studio', start_blank: startBlank, set_active: true }),
      });
      const [created, concurrent] = await Promise.all([create(true), create(true)]);
      const tenantId = created.tenant.id;
      expect(created.active_tenant_id).toBe(tenantId);
      expect(concurrent.tenant.id).toBe(tenantId);
      expect((await create(false)).tenant.id).toBe(tenantId);

      const db = getDb();
      for (const table of ['projects', 'agents', 'workflows', 'workflow_types', 'tools', 'external_event_mappings']) {
        expect(await db.all(`SELECT 1 FROM ${table} WHERE tenant_id = ?`, tenantId)).toEqual([]);
      }
      expect(await json(`${baseUrl}/api/v1/mcp-servers`)).toEqual([
        expect.objectContaining({ tenant_id: tenantId, slug: 'agent-hq', enabled: 1 }),
      ]);
      expect(await db.all('SELECT name, source FROM skills WHERE tenant_id = ?', tenantId)).toEqual([
        { name: 'agent-hq-admin', source: 'system' },
      ]);
      const skill = await json<{ files: string[] }>(`${baseUrl}/api/v1/skills/agent-hq-admin`);
      const packagedFiles = fs.readdirSync(path.resolve(__dirname, '../../../skills/agent-hq-admin/references')).filter(name => name.endsWith('.md'));
      expect(skill.files.sort()).toEqual(['SKILL.md', ...packagedFiles.map(file => 'references/' + file)].sort());
      const project = await json<{ tenant_id: number; name: string }>(`${baseUrl}/api/v1/projects`, {
        method: 'POST',
        body: JSON.stringify({ name: 'First project' }),
      });
      expect(project).toMatchObject({ tenant_id: tenantId, name: 'First project' });
    } finally {
      await stopServer(server);
    }
  });

  it('creates tenants with default starter data idempotently by slug', async () => {
    await resetFullDb();
    const { server, baseUrl } = await startServer();
    try {
      const first = await json<{ tenant: { id: number } }>(`${baseUrl}/api/v1/tenants`, {
        method: 'POST',
        body: JSON.stringify({ name: 'Acme', slug: 'acme', set_active: true }),
      });
      const retry = await json<{ tenant: { id: number } }>(`${baseUrl}/api/v1/tenants`, {
        method: 'POST',
        body: JSON.stringify({ name: 'Acme', slug: 'acme', set_active: true }),
      });

      expect(retry.tenant.id).toBe(first.tenant.id);
      const db = getDb();
      expect((await db.get(`SELECT COUNT(*) AS n FROM tenants WHERE slug = 'acme'`) as { n: number }).n).toBe(1);
      expect((await db.get(`SELECT COUNT(*) AS n FROM projects WHERE tenant_id = ?`, first.tenant.id) as { n: number }).n).toBe(1);
      expect((await db.get(`SELECT COUNT(*) AS n FROM projects WHERE tenant_id = ? AND name = ?`, first.tenant.id, DEFAULT_PROJECT_NAME) as { n: number }).n).toBe(1);
      expect((await db.get(`SELECT COUNT(*) AS n FROM workflows WHERE tenant_id = ?`, first.tenant.id) as { n: number }).n).toBe(4);
      // A tenant gets its starter agents and nothing else: there is no built-in assistant.
      expect((await db.get(`SELECT COUNT(*) AS n FROM agents WHERE tenant_id = ?`, first.tenant.id) as { n: number }).n).toBe(STARTER_AGENT_DEFINITIONS.length);
      const pmAgent = await db.get(`
        SELECT id, workspace_path
        FROM agents
        WHERE tenant_id = ? AND system_role = ?
      `, first.tenant.id, STARTER_AGENT_DEFINITIONS[0].systemRole) as { id: number; workspace_path: string };
      expect((await db.get(`
        SELECT COUNT(*) AS n
        FROM agents
        WHERE tenant_id = ?
          AND system_role IN (${STARTER_AGENT_DEFINITIONS.map(() => '?').join(', ')})
      `, first.tenant.id, ...STARTER_AGENT_DEFINITIONS.map((definition) => definition.systemRole)) as { n: number }).n).toBe(4);
      const starterAgents = await db.all(`
        SELECT id, name, enabled, workspace_path, openclaw_agent_id, runtime_type, runtime_config, preferred_provider, model, job_instructions, skill_names
        FROM agents
        WHERE tenant_id = ?
          AND system_role IN (${STARTER_AGENT_DEFINITIONS.map(() => '?').join(', ')})
        ORDER BY name ASC
      `, first.tenant.id, ...STARTER_AGENT_DEFINITIONS.map((definition) => definition.systemRole)) as Array<{
        id: number;
        name: string;
        enabled: number;
        workspace_path: string;
        openclaw_agent_id: string | null;
        runtime_type: string;
        runtime_config: string;
        preferred_provider: string;
        model: string | null;
        job_instructions: string;
        skill_names: string;
      }>;
      expect(starterAgents.map((agent) => agent.name).sort()).toEqual(['Developer Agent', 'Ops Agent', 'PM Agent', 'Review Agent']);
      for (const agent of starterAgents) {
        const definition = STARTER_AGENT_DEFINITIONS.find((entry) => entry.name === agent.name);
        if (!definition) throw new Error(`missing starter definition for ${agent.name}`);
        const skillNames = JSON.parse(agent.skill_names) as string[];
        const runtimeConfig = JSON.parse(agent.runtime_config) as {
          provisioning_state?: string;
          provisioning_template?: {
            identity_doc_model?: string;
            identity_docs?: Record<string, string>;
            workspace_path?: string | null;
            openclaw_agent_id?: string | null;
            workflow_assignments?: string[];
            contract_assignments?: string[];
            mcp_capabilities?: string[];
            mcp_server_slugs?: string[];
            tool_slugs?: string[];
            skill_names?: string[];
          };
        };
        expect(skillNames).toEqual(definition.skillNames);
        expect(skillNames).not.toEqual(expect.arrayContaining(['agent-hq-admin', 'atlas-agent-hq-admin', 'cover-agent']));
        expect(agent.enabled).toBe(0);
        expect(agent.workspace_path).toContain(path.join('openclaw', `workspace-acme-${definition.systemRole.split('.').pop()}`));
        expect(fs.existsSync(agent.workspace_path)).toBe(true);
        expect(agent.openclaw_agent_id).toBe(`acme-${definition.systemRole.split('.').pop()}`);
        expect(agent.runtime_type).toBe('openclaw');
        expect(agent.preferred_provider).toBe('anthropic');
        expect(agent.model).toBeNull();
        expect(agent.job_instructions.length).toBeGreaterThan(0);
        expect(runtimeConfig.provisioning_state).toBe('provisioned');
        expect(runtimeConfig.provisioning_template?.identity_doc_model).toBe('inline_runtime_config_documents');
        expect(runtimeConfig.provisioning_template?.identity_docs?.['IDENTITY.md']).toContain(agent.name);
        expect(runtimeConfig.provisioning_template?.workspace_path).toBe(agent.workspace_path);
        expect(runtimeConfig.provisioning_template?.openclaw_agent_id).toBe(agent.openclaw_agent_id);
        expect(runtimeConfig.provisioning_template?.workflow_assignments).toEqual(expect.arrayContaining(['generic']));
        expect(runtimeConfig.provisioning_template?.contract_assignments?.length).toBeGreaterThan(0);
        expect(runtimeConfig.provisioning_template?.mcp_capabilities).toEqual(expect.arrayContaining(['tasks.write_active_lifecycle']));
        expect(runtimeConfig.provisioning_template?.mcp_server_slugs).toEqual(['agent-hq']);
        expect(runtimeConfig.provisioning_template?.tool_slugs).toEqual(definition.toolSlugs);
        expect(runtimeConfig.provisioning_template?.skill_names).toEqual(definition.skillNames);
        await expect(materializeAgentMcpConfig({db,agentId:agent.id,workingDirectory:agent.workspace_path})).rejects.toThrow('explicit host.execute');
        expect(Number((await db.get<{n:number}>('SELECT count(*) AS n FROM execution_bindings WHERE subject_kind=? AND subject_id=?','agent',agent.id))!.n)).toBe(0);
        const assignedToolSlugs = (await db.all(`
          SELECT t.slug
          FROM agent_tool_assignments ata
          JOIN tools t ON t.id = ata.tool_id
          WHERE ata.agent_id = ? AND ata.enabled = 1
          ORDER BY t.slug ASC
        `, agent.id)).map((row: any) => row.slug);
        expect(assignedToolSlugs).toEqual([...definition.toolSlugs].sort());
      }
      expect((await db.get(`
        SELECT COUNT(*) AS n
        FROM agent_mcp_capability_policies
        WHERE agent_id = ? AND enabled = 1
      `, pmAgent.id) as { n: number }).n).toBeGreaterThan(0);
      expect((await db.get(`
        SELECT COUNT(*) AS n
        FROM agent_mcp_assignments ama
        JOIN agents a ON a.id = ama.agent_id
        JOIN mcp_servers s ON s.id = ama.mcp_server_id
        WHERE a.tenant_id = ?
          AND s.slug = 'agent-hq'
          AND s.tenant_id = a.tenant_id
          AND ama.enabled = 1
      `, first.tenant.id) as { n: number }).n).toBe(STARTER_AGENT_DEFINITIONS.length);
      expect((await db.get(`
        SELECT COUNT(*) AS n
        FROM agent_mcp_assignments ama
        JOIN agents a ON a.id = ama.agent_id
        JOIN mcp_servers s ON s.id = ama.mcp_server_id
        WHERE s.slug = 'agent-hq'
          AND a.tenant_id != s.tenant_id
      `) as { n: number }).n).toBe(0);
      const starterWorkflow = await db.get(`SELECT id FROM workflows WHERE tenant_id = ? LIMIT 1`, first.tenant.id) as { id: number };
      // A workflow's statuses are its type's; starter setup writes none per workflow.
      expect((await listWorkflowTaskStatuses(db, starterWorkflow.id)).length).toBeGreaterThan(0);
      expect(Number((await db.get(`SELECT COUNT(*) AS n FROM workflow_task_statuses WHERE workflow_id = ?`, starterWorkflow.id) as { n: number }).n)).toBe(0);
      const expectedRelationshipCounts: Record<string, number> = { dev: 5, generic: 1, ops: 1, lead_generation: 1 };
      for (const workflowType of ['dev', 'generic', 'ops', 'lead_generation']) {
        const starterWorkflow = await db.get(`SELECT id FROM workflows WHERE tenant_id = ? AND workflow_type = ? LIMIT 1`, first.tenant.id, workflowType) as { id: number };
        expect(starterWorkflow).toBeTruthy();
        expect((await listWorkflowTaskStatuses(db, starterWorkflow.id)).length).toBeGreaterThan(0);
        expect((await db.get(`SELECT COUNT(*) AS n FROM workflow_task_transitions WHERE workflow_id = ?`, starterWorkflow.id) as { n: number }).n).toBeGreaterThan(0);
        expect((await db.get(`SELECT COUNT(*) AS n FROM workflow_type_task_statuses WHERE workflow_type_key = ?`, workflowType) as { n: number }).n).toBeGreaterThan(0);
        expect((await db.get(`
          SELECT COUNT(*) AS n
          FROM workflow_type_relationship_types
          WHERE tenant_id = ? AND workflow_type_key = ?
        `, first.tenant.id, workflowType) as { n: number }).n).toBe(expectedRelationshipCounts[workflowType]);
      }
      expect((await db.get(`
        SELECT COUNT(*) AS n
        FROM workflow_task_routing_rules rr
        JOIN agents a ON a.id = rr.agent_id
        JOIN projects p ON p.id = rr.project_id
        WHERE rr.tenant_id = ?
          AND p.name = ?
          AND rr.workflow_type = 'dev'
          AND rr.task_type = 'backend'
          AND rr.status = 'ready'
          AND a.system_role = ?
      `, first.tenant.id, DEFAULT_PROJECT_NAME, STARTER_AGENT_DEFINITIONS.find((definition) => definition.name === 'Developer Agent')?.systemRole) as { n: number }).n).toBe(1);
      expect((await db.get(`
        SELECT COUNT(*) AS n
        FROM workflow_task_routing_rules rr
        JOIN agents a ON a.id = rr.agent_id
        JOIN projects p ON p.id = rr.project_id
        WHERE rr.tenant_id = ?
          AND p.name = ?
          AND rr.workflow_type = 'dev'
          AND rr.task_type = 'backend'
          AND rr.status = 'review'
          AND a.system_role = ?
      `, first.tenant.id, DEFAULT_PROJECT_NAME, STARTER_AGENT_DEFINITIONS.find((definition) => definition.name === 'Review Agent')?.systemRole) as { n: number }).n).toBe(1);
      const defaultProject = await db.get(`SELECT id FROM projects WHERE tenant_id = ? AND name = ?`, first.tenant.id, DEFAULT_PROJECT_NAME) as { id: number };
      const devWorkflow = await db.get(`SELECT id FROM workflows WHERE tenant_id = ? AND project_id = ? AND workflow_type = 'dev'`, first.tenant.id, defaultProject.id) as { id: number };
      const sampleTaskId = Number((await db.run(`
        INSERT INTO tasks (tenant_id, project_id, workflow_id, title, description, status, priority, task_type, story_points)
        VALUES (?, ?, ?, 'Sample backend task', '', 'ready', 'medium', 'backend', 3)
      `, first.tenant.id, defaultProject.id, devWorkflow.id)).lastInsertId);
      expect((await db.get(`
        SELECT COUNT(*) AS n
        FROM tasks t
        JOIN workflows s ON s.id = t.workflow_id
        JOIN workflow_task_routing_rules rr
          ON rr.tenant_id = t.tenant_id
         AND rr.project_id = t.project_id
         AND rr.workflow_type = s.workflow_type
         AND (rr.workflow_id = t.workflow_id OR rr.workflow_id IS NULL)
         AND rr.status = t.status
         AND rr.task_type = t.task_type
        JOIN agents a ON a.id = rr.agent_id AND a.enabled = 0
        WHERE t.id = ?
          AND a.system_role = ?
      `, sampleTaskId, STARTER_AGENT_DEFINITIONS.find((definition) => definition.name === 'Developer Agent')?.systemRole) as { n: number }).n).toBeGreaterThan(0);
      expect((await db.get(`
        SELECT COUNT(*) AS n
        FROM story_point_model_routing mr
        JOIN projects p ON p.id = mr.project_id
        WHERE mr.tenant_id = ?
          AND p.name = ?
          AND mr.provider = 'anthropic'
      `, first.tenant.id, DEFAULT_PROJECT_NAME) as { n: number }).n).toBe(3);
      expect((await db.get(`
        SELECT COUNT(*) AS n
        FROM workflow_type_relationship_types
        WHERE tenant_id != ? AND workflow_type_key IN ('dev', 'generic', 'ops')
      `, first.tenant.id) as { n: number }).n).toBeGreaterThan(0);
    } finally {
      await stopServer(server);
    }
  });

  it('does not restore a deleted starter workflow during ordinary tenant and startup paths', async () => {
    await resetFullDb();
    const { server, baseUrl } = await startServer();
    try {
      const created = await json<{ tenant: { id: number } }>(`${baseUrl}/api/v1/tenants`, {
        method: 'POST',
        body: JSON.stringify({ name: 'No Reseed', slug: 'no-reseed', set_active: true }),
      });
      const db = getDb();
      const opsWorkflow = await db.get(`
        SELECT id
        FROM workflows
        WHERE tenant_id = ? AND workflow_type = 'ops'
        LIMIT 1
      `, created.tenant.id) as { id: number };
      expect(opsWorkflow).toBeTruthy();
      const defaultTenantId = (await db.get(`SELECT id FROM tenants WHERE slug = 'default'`) as { id: number }).id;
      const defaultServer = await db.get(`
        SELECT id
        FROM mcp_servers
        WHERE tenant_id = ? AND slug = 'agent-hq'
      `, defaultTenantId) as { id: number };
      const localServer = await db.get(`
        SELECT id
        FROM mcp_servers
        WHERE tenant_id = ? AND slug = 'agent-hq'
      `, created.tenant.id) as { id: number };
      const developer = await db.get(`
        SELECT id
        FROM agents
        WHERE tenant_id = ? AND name = 'Developer Agent'
        ORDER BY id ASC
        LIMIT 1
      `, created.tenant.id) as { id: number } | undefined;
      expect(developer).toBeTruthy();
      await db.run(`
        DELETE FROM agent_mcp_assignments
        WHERE agent_id = ? AND mcp_server_id = ?
      `, developer!.id, localServer.id);
      await db.run(`
        INSERT INTO agent_mcp_assignments (agent_id, mcp_server_id, overrides, enabled)
        VALUES (?, ?, '{"repair":"preserve"}', 1)
        ON CONFLICT DO NOTHING
      `, developer!.id, defaultServer.id);

      await db.run(`DELETE FROM workflows WHERE id = ?`, opsWorkflow.id);
      const ledgerCountBefore = (await db.get(`
        SELECT COUNT(*) AS n
        FROM default_package_applications
        WHERE tenant_id = ?
      `, created.tenant.id) as { n: number }).n;
      const installLedgerCountBefore = (await db.get(`
        SELECT COUNT(*) AS n
        FROM default_package_applications
        WHERE tenant_id = ? AND mode = 'install'
      `, created.tenant.id) as { n: number }).n;

      await json(`${baseUrl}/api/v1/tenants`);
      await json(`${baseUrl}/api/v1/tenants/active`);
      await setActiveTenant(baseUrl, created.tenant.id);
      await json(`${baseUrl}/api/v1/tasks`);
      const retry = await json<{ tenant: { id: number } }>(`${baseUrl}/api/v1/tenants`, {
        method: 'POST',
        body: JSON.stringify({ name: 'No Reseed', slug: 'no-reseed', set_active: true }),
      });
      expect(retry.tenant.id).toBe(created.tenant.id);
      await ensureTenantSchema(db);
      expect((await db.get(`
        SELECT COUNT(*) AS n
        FROM workflows
        WHERE tenant_id = ? AND workflow_type = 'ops'
      `, created.tenant.id) as { n: number }).n).toBe(0);
      expect((await db.get(`
        SELECT COUNT(*) AS n
        FROM workflows
        WHERE tenant_id = ? AND name = 'Operations'
      `, created.tenant.id) as { n: number }).n).toBe(0);
      expect((await db.get(`
        SELECT COUNT(*) AS n
        FROM default_package_applications
        WHERE tenant_id = ?
      `, created.tenant.id) as { n: number }).n).toBe(ledgerCountBefore);
      expect((await db.get(`
        SELECT COUNT(*) AS n
        FROM default_package_applications
        WHERE tenant_id = ? AND mode = 'install'
      `, created.tenant.id) as { n: number }).n).toBe(installLedgerCountBefore);
      expect(await db.get(`
        SELECT overrides, enabled
        FROM agent_mcp_assignments
        WHERE agent_id = ? AND mcp_server_id = ?
      `, developer!.id, defaultServer.id)).toMatchObject({ overrides: '{"repair":"preserve"}', enabled: 1 });
      expect(await db.get(`
        SELECT overrides, enabled
        FROM agent_mcp_assignments
        WHERE agent_id = ? AND mcp_server_id = ?
      `, developer!.id, localServer.id)).toBeUndefined();
    } finally {
      await stopServer(server);
    }
  });

  it('restores deleted starter workflows when default package reinstall is explicitly requested', async () => {
    await resetFullDb();
    const { server, baseUrl } = await startServer();
    try {
      const created = await json<{ tenant: { id: number } }>(`${baseUrl}/api/v1/tenants`, {
        method: 'POST',
        body: JSON.stringify({ name: 'Repair Co', slug: 'repair-co', set_active: true }),
      });
      const db = getDb();
      const opsWorkflow = await db.get(`
        SELECT id
        FROM workflows
        WHERE tenant_id = ? AND workflow_type = 'ops'
        LIMIT 1
      `, created.tenant.id) as { id: number };
      expect(opsWorkflow).toBeTruthy();
      await db.run(`DELETE FROM workflows WHERE id = ?`, opsWorkflow.id);

      const reinstall = await json<{ ok: boolean; result: { mode: string; created: Record<string, number> } }>(`${baseUrl}/api/v1/tenants/${created.tenant.id}/default-package/reinstall`, {
        method: 'POST',
      });

      expect(reinstall).toMatchObject({ ok: true, result: { mode: 'reinstall' } });
      expect(reinstall.result.created.workflows).toBeGreaterThanOrEqual(1);
      expect((await db.get(`
        SELECT COUNT(*) AS n
        FROM workflows
        WHERE tenant_id = ? AND workflow_type = 'ops' AND name = 'Operations'
      `, created.tenant.id) as { n: number }).n).toBe(1);
      expect((await db.get(`
        SELECT COUNT(*) AS n
        FROM default_package_applications
        WHERE tenant_id = ? AND mode = 'reinstall'
      `, created.tenant.id) as { n: number }).n).toBe(1);
    } finally {
      await stopServer(server);
    }
  });

  it('creates a tenant when migrated starter workflow status config exists for multiple tenants', async () => {
    await resetFullDb();
    const { server, baseUrl } = await startServer();
    try {
      const acme = await json<{ tenant: { id: number } }>(`${baseUrl}/api/v1/tenants`, {
        method: 'POST',
        body: JSON.stringify({ name: 'Acme', slug: 'acme' }),
      });
      const beta = await json<{ tenant: { id: number } }>(`${baseUrl}/api/v1/tenants`, {
        method: 'POST',
        body: JSON.stringify({ name: 'Beta', slug: 'beta' }),
      });

      const db = getDb();
      const defaultTenant = await db.get(`SELECT id FROM tenants WHERE is_default = 1 LIMIT 1`) as { id: number };
      const insertStatus = async (tenantId: number, label: string): Promise<void> => {
        await db.run(`
          INSERT INTO workflow_type_task_statuses (
            tenant_id, workflow_type_key, status_key, label, color, terminal, is_system,
            allowed_transitions_json, stage_order, is_default_entry, metadata_json,
            created_at, updated_at
          ) VALUES (?, 'generic', 'todo', ?, 'slate', 0, 1, '[]', 0, 1, '{}', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
          ON CONFLICT DO NOTHING
        `, tenantId, label);
      };
      await insertStatus(defaultTenant.id, 'Default Todo');
      await insertStatus(acme.tenant.id, 'Acme Todo');
      await insertStatus(beta.tenant.id, 'Beta Todo');

      const created = await json<{ tenant: { id: number } }>(`${baseUrl}/api/v1/tenants`, {
        method: 'POST',
        body: JSON.stringify({ name: 'Gamma', slug: 'gamma' }),
      });

      const starterWorkflow = await db.get(`
        SELECT id
        FROM workflows
        WHERE tenant_id = ? AND workflow_type = 'generic'
        LIMIT 1
      `, created.tenant.id) as { id: number };
      // The new tenant's workflow uses its own tenant's generic type, with one todo.
      expect((await listWorkflowTaskStatuses(db, starterWorkflow.id)).filter((status) => status.name === 'todo')).toHaveLength(1);
      expect(Number((await db.get(`
        SELECT COUNT(*) AS n
        FROM workflow_type_task_statuses
        WHERE tenant_id = ? AND workflow_type_key = 'generic' AND status_key = 'todo'
      `, created.tenant.id) as { n: number }).n)).toBe(1);
    } finally {
      await stopServer(server);
    }
  });

  it('scopes workflow metadata readback to the active tenant starter definitions', async () => {
    await resetFullDb();
    const { server, baseUrl } = await startServer();
    try {
      const acme = await json<{ tenant: { id: number } }>(`${baseUrl}/api/v1/tenants`, {
        method: 'POST',
        body: JSON.stringify({ name: 'Acme', slug: 'acme' }),
      });
      const beta = await json<{ tenant: { id: number } }>(`${baseUrl}/api/v1/tenants`, {
        method: 'POST',
        body: JSON.stringify({ name: 'Beta', slug: 'beta' }),
      });

      const db = getDb();
      await db.run(`
        UPDATE workflow_type_task_statuses
        SET label = 'Acme Todo'
        WHERE tenant_id = ? AND workflow_type_key = 'generic' AND status_key = 'todo'
      `, acme.tenant.id);
      await db.run(`
        UPDATE workflow_type_task_statuses
        SET label = 'Beta Todo'
        WHERE tenant_id = ? AND workflow_type_key = 'generic' AND status_key = 'todo'
      `, beta.tenant.id);

      await setActiveTenant(baseUrl, acme.tenant.id);
      const acmeMetadata = await json<{
        statuses: Array<{ name: string; label: string }>;
        relationship_types: Array<{ tenant_id?: number; key: string }>;
      }>(`${baseUrl}/api/v1/workflows/workflow-metadata?workflow_type=generic`);
      expect(acmeMetadata.statuses.map((status) => status.name)).toEqual(['todo', 'ready', 'in_progress', 'review', 'done']);
      expect(acmeMetadata.statuses.find((status) => status.name === 'todo')?.label).toBe('Acme Todo');
      expect(acmeMetadata.relationship_types).toEqual([
        expect.objectContaining({ tenant_id: acme.tenant.id, key: 'blocked_by' }),
      ]);

      await setActiveTenant(baseUrl, beta.tenant.id);
      const betaMetadata = await json<{
        statuses: Array<{ name: string; label: string }>;
        relationship_types: Array<{ tenant_id?: number; key: string }>;
      }>(`${baseUrl}/api/v1/workflows/workflow-metadata?workflow_type=generic`);
      expect(betaMetadata.statuses.map((status) => status.name)).toEqual(['todo', 'ready', 'in_progress', 'review', 'done']);
      expect(betaMetadata.statuses.find((status) => status.name === 'todo')?.label).toBe('Beta Todo');
      expect(betaMetadata.relationship_types).toEqual([
        expect.objectContaining({ tenant_id: beta.tenant.id, key: 'blocked_by' }),
      ]);
    } finally {
      await stopServer(server);
    }
  });

  it('keeps legacy company routes and request aliases working for compatibility', async () => {
    await resetFullDb();
    const { server, baseUrl } = await startServer();
    try {
      const created = await json<{ tenant: { id: number; name: string } }>(`${baseUrl}/api/v1/companies`, {
        method: 'POST',
        body: JSON.stringify({ name: 'Legacy Alias', slug: 'legacy-alias' }),
      });

      const selected = await json<{ active_tenant_id: number }>(`${baseUrl}/api/v1/companies/active`, {
        method: 'PUT',
        body: JSON.stringify({ company_id: created.tenant.id }),
      });
      expect(selected.active_tenant_id).toBe(created.tenant.id);

      const deleted = await json<{ ok: boolean; deleted_tenant: { id: number } }>(`${baseUrl}/api/v1/companies/${created.tenant.id}`, {
        method: 'DELETE',
        body: JSON.stringify({ company_name: created.tenant.name }),
      });
      expect(deleted).toMatchObject({ ok: true, deleted_tenant: { id: created.tenant.id } });
    } finally {
      await stopServer(server);
    }
  });

  it('blocks deleting the default tenant through the tenant API', async () => {
    await resetFullDb();
    const { server, baseUrl } = await startServer();
    try {
      const db = getDb();
      const defaultTenant = await db.get(`SELECT id, name FROM tenants WHERE is_default = 1`) as { id: number; name: string };
      const response = await fetch(`${baseUrl}/api/v1/tenants/${defaultTenant.id}`, {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ confirmation: defaultTenant.name }),
      });
      const body = await response.json() as { error?: string };

      expect(response.status).toBe(409);
      expect(body.error).toMatch(/Default tenant cannot be deleted/);
      expect((await db.get(`SELECT COUNT(*) AS n FROM tenants WHERE is_default = 1`) as { n: number }).n).toBe(1);
    } finally {
      await stopServer(server);
    }
  });

  it('requires the exact tenant name before deletion', async () => {
    await resetFullDb();
    const { server, baseUrl } = await startServer();
    try {
      const acme = await json<{ tenant: { id: number } }>(`${baseUrl}/api/v1/tenants`, {
        method: 'POST',
        body: JSON.stringify({ name: 'Acme', slug: 'acme' }),
      });

      const response = await fetch(`${baseUrl}/api/v1/tenants/${acme.tenant.id}`, {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ confirmation: 'wrong name' }),
      });
      const body = await response.json() as { error?: string };

      expect(response.status).toBe(400);
      expect(body.error).toMatch(/requires typing the exact tenant name/);
      expect((await getDb().get(`SELECT COUNT(*) AS n FROM tenants WHERE id = ?`, acme.tenant.id) as { n: number }).n).toBe(1);
    } finally {
      await stopServer(server);
    }
  });

  it('deletes an active non-default tenant and switches to a remaining tenant', async () => {
    await resetFullDb();
    const { server, baseUrl } = await startServer();
    try {
      const acme = await json<{ tenant: { id: number; name: string } }>(`${baseUrl}/api/v1/tenants`, {
        method: 'POST',
        body: JSON.stringify({ name: 'Acme', slug: 'acme', set_active: true }),
      });
      const beta = await json<{ tenant: { id: number } }>(`${baseUrl}/api/v1/tenants`, {
        method: 'POST',
        body: JSON.stringify({ name: 'Beta', slug: 'beta' }),
      });

      const db = getDb();
      const defaultTenant = await db.get(`SELECT id FROM tenants WHERE is_default = 1`) as { id: number };
      const acmeAgent = await db.get(`SELECT id FROM agents WHERE tenant_id = ? LIMIT 1`, acme.tenant.id) as { id: number };
      const acmeProject = await db.get(`SELECT id FROM projects WHERE tenant_id = ? LIMIT 1`, acme.tenant.id) as { id: number };
      const acmeWorkflow = await db.get(`SELECT id FROM workflows WHERE tenant_id = ? LIMIT 1`, acme.tenant.id) as { id: number };
      const acmeTask = {
        id: Number((await db.run(`
          INSERT INTO tasks (tenant_id, project_id, workflow_id, title, description, status, priority)
          VALUES (?, ?, ?, 'Acme cleanup task', '', 'todo', 'medium')
        `, acme.tenant.id, acmeProject.id, acmeWorkflow.id)).lastInsertId),
      };
      const betaAgent = await db.get<{ id: number }>('SELECT id FROM agents WHERE tenant_id = ? LIMIT 1', beta.tenant.id);
      const betaTask = await db.get<{ id: number }>(`
        INSERT INTO tasks (tenant_id, project_id, workflow_id, title)
        SELECT tenant_id, project_id, id, 'Beta task' FROM workflows WHERE tenant_id = ? LIMIT 1
        RETURNING id
      `, beta.tenant.id);
      if (!betaAgent || !betaTask) throw new Error('Expected Beta dispatch fixtures');
      await db.run(`INSERT INTO dispatch_log (task_id, agent_id) VALUES (?, ?), (?, NULL), (NULL, ?)`,
        acmeTask.id, acmeAgent.id, acmeTask.id, acmeAgent.id);
      await db.run(`INSERT INTO dispatch_log (task_id, agent_id) VALUES (?, ?), (?, ?)`,
        betaTask.id, betaAgent.id, betaTask.id, acmeAgent.id);
      const acmeToolId = Number((await db.run(`
        INSERT INTO tools (tenant_id, name, slug, implementation_type, implementation_body)
        VALUES (?, 'Acme Tool', 'acme-delete-tool', 'bash', 'echo ok')
      `, acme.tenant.id)).lastInsertId);
      const acmeServerId = Number((await db.run(`
        INSERT INTO mcp_servers (tenant_id, name, slug, command)
        VALUES (?, 'Acme MCP', 'acme-delete-mcp', 'node')
      `, acme.tenant.id)).lastInsertId);
      await db.run(`INSERT INTO agent_tool_assignments (agent_id, tool_id) VALUES (?, ?)`, acmeAgent.id, acmeToolId);
      await db.run(`INSERT INTO agent_mcp_assignments (agent_id, mcp_server_id) VALUES (?, ?)`, acmeAgent.id, acmeServerId);
      const keyId = (await db.run(`INSERT INTO mcp_api_keys (agent_id, name, key_prefix, key_hash) VALUES (?, 'Acme Key', 'acme', 'hash-acme')`, acmeAgent.id)).lastInsertId;
      const instanceId = Number((await db.run(`INSERT INTO job_instances (agent_id, task_id, status) VALUES (?, ?, 'done')`, acmeAgent.id, acmeTask.id)).lastInsertId);
      await db.run(`INSERT INTO execution_credential_scopes (key_id, agent_id, instance_id, durable_run_id, expires_at)
        VALUES (?, ?, ?, 'acme-run', now())`, keyId, acmeAgent.id, instanceId);
      await approveExecutableFixture(db, acme.tenant.id, acmeAgent.id, 'mcp_server', acmeServerId);
      await db.run(`INSERT INTO executable_secret_values (id, tenant_id, digest, value)
        VALUES ('acme-secret', ?, 'test', 'fixture'), ('beta-secret', ?, 'test', 'fixture')`, acme.tenant.id, beta.tenant.id);
      await db.run(`INSERT INTO execution_audit (tenant_id, actor, action, decision) VALUES (?, 'operator', 'operator_authorization', 'allowed'), (?, 'operator', 'operator_authorization', 'allowed')`, acme.tenant.id, beta.tenant.id);
      const auditBefore = await db.all('SELECT * FROM execution_audit ORDER BY id');
      for (const table of ['executable_secret_values', 'executable_revisions', 'execution_audit']) {
        await expect(db.run(`DELETE FROM ${table} WHERE tenant_id = ?`, acme.tenant.id)).rejects.toMatchObject({ code: '55000' });
      }
      const sessionId = Number((await db.run(`
        INSERT INTO sessions (tenant_id, external_key, runtime, agent_id, task_id, instance_id, project_id)
        VALUES (?, 'acme-session', 'openclaw', ?, ?, ?, ?)
      `, acme.tenant.id, acmeAgent.id, acmeTask.id, instanceId, acmeProject.id)).lastInsertId);
      await db.run(`INSERT INTO session_messages (session_id, ordinal, role, content, timestamp) VALUES (?, 1, 'user', 'hi', CURRENT_TIMESTAMP)`, sessionId);
      await db.run(`INSERT INTO chat_messages (id, agent_id, role, content, session_key) VALUES ('acme-chat', ?, 'user', 'hi', 'acme-session')`, acmeAgent.id);
      await db.run(`INSERT INTO canonical_chat_sessions (agent_id, channel, session_key) VALUES (?, 'web', 'acme-session')`, acmeAgent.id);
      await db.run(`
        INSERT INTO story_point_model_routing (tenant_id, project_id, workflow_id, workflow_type, max_points, model)
        VALUES (?, ?, ?, 'generic', 1, 'test-model')
      `, acme.tenant.id, acmeProject.id, acmeWorkflow.id);
      await db.run(`
        INSERT INTO external_event_mappings (tenant_id, project_id, event_name)
        VALUES (?, ?, 'acme.delete.test')
      `, acme.tenant.id, acmeProject.id);

      const response = await fetch(`${baseUrl}/api/v1/tenants/${acme.tenant.id}`, {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ confirmation: 'Acme' }),
      });
      const body = await response.json() as {
        ok?: boolean;
        active_tenant_id?: number;
        active_tenant_changed?: boolean;
        tenants?: Array<{ id: number }>;
        deleted_counts?: Record<string, number>;
        error?: string;
      };

      if (response.status !== 200) {
        throw new Error(`Expected 200, received ${response.status}: ${JSON.stringify(body)}`);
      }

      expect(body.ok).toBe(true);
      expect(body.active_tenant_changed).toBe(true);
      expect(body.active_tenant_id).toBe(defaultTenant.id);
      expect(body.tenants?.some((tenant) => tenant.id === acme.tenant.id)).toBe(false);
      expect(body.tenants?.some((tenant) => tenant.id === beta.tenant.id)).toBe(true);
      expect(body.deleted_counts?.tenants).toBe(1);
      expect(body.deleted_counts?.execution_credential_scopes).toBe(1);
      expect(body.deleted_counts?.execution_bindings).toBe(1);
      expect(await db.all('SELECT * FROM execution_audit ORDER BY id')).toEqual(auditBefore);
      for (const table of ['executable_secret_values', 'executable_revisions', 'execution_bindings']) {
        expect(await db.all(`SELECT 1 FROM ${table} WHERE tenant_id = ?`, acme.tenant.id)).toEqual([]);
      }
      expect(await db.value('SELECT id FROM executable_secret_values WHERE tenant_id = ?', beta.tenant.id)).toBe('beta-secret');
      await expect(db.run('DELETE FROM execution_audit WHERE tenant_id = ?', acme.tenant.id)).rejects.toMatchObject({ code: '55000' });
      await expect(db.run(`INSERT INTO execution_audit (tenant_id, actor, action, decision)
        VALUES (?, 'operator', 'operator_authorization', 'allowed')`, acme.tenant.id)).rejects.toMatchObject({ code: '23503' });
      await expect(db.run(`INSERT INTO tenants (id, name, slug) VALUES (?, 'New Acme', 'new-acme')`, acme.tenant.id))
        .rejects.toMatchObject({ code: '23505' });
      expect(body.deleted_counts?.dispatch_log).toBe(3);
      expect(await db.all('SELECT agent_id FROM dispatch_log WHERE task_id = ? ORDER BY id', betaTask.id)).toEqual([
        { agent_id: betaAgent.id },
        { agent_id: null },
      ]);

      for (const table of ['projects', 'workflows', 'tasks', 'agents', 'tools', 'mcp_servers', 'sessions', 'story_point_model_routing', 'external_event_mappings']) {
        expect((await db.get(`SELECT COUNT(*) AS n FROM ${table} WHERE tenant_id = ?`, acme.tenant.id) as { n: number }).n).toBe(0);
      }
      expect((await db.get(`SELECT COUNT(*) AS n FROM session_messages WHERE session_id = ?`, sessionId) as { n: number }).n).toBe(0);
      expect((await db.get(`SELECT COUNT(*) AS n FROM chat_messages WHERE id = 'acme-chat'`) as { n: number }).n).toBe(0);
      expect((await db.get(`SELECT COUNT(*) AS n FROM canonical_chat_sessions WHERE agent_id = ?`, acmeAgent.id) as { n: number }).n).toBe(0);
      expect((await db.get(`SELECT COUNT(*) AS n FROM job_instances WHERE id = ?`, instanceId) as { n: number }).n).toBe(0);
      expect((await db.get(`SELECT COUNT(*) AS n FROM agent_tool_assignments WHERE tool_id = ?`, acmeToolId) as { n: number }).n).toBe(0);
      expect((await db.get(`SELECT COUNT(*) AS n FROM agent_mcp_assignments WHERE mcp_server_id = ?`, acmeServerId) as { n: number }).n).toBe(0);
      expect((await db.get(`SELECT COUNT(*) AS n FROM mcp_api_keys WHERE agent_id = ?`, acmeAgent.id) as { n: number }).n).toBe(0);
      expect((await db.get(`SELECT COUNT(*) AS n FROM projects WHERE tenant_id = ?`, beta.tenant.id) as { n: number }).n).toBeGreaterThan(0);
    } finally {
      await stopServer(server);
    }
  });

  it('seeds no built-in assistant and keeps each tenant\'s starter agents to itself', async () => {
    await resetFullDb();
    const { server, baseUrl } = await startServer();
    try {
      const acme = await json<{ tenant: { id: number } }>(`${baseUrl}/api/v1/tenants`, {
        method: 'POST',
        body: JSON.stringify({ name: 'Acme', slug: 'acme' }),
      });
      const beta = await json<{ tenant: { id: number } }>(`${baseUrl}/api/v1/tenants`, {
        method: 'POST',
        body: JSON.stringify({ name: 'Beta', slug: 'beta' }),
      });

      const db = getDb();
      expect((await db.get(`SELECT COUNT(*) AS n FROM agents WHERE system_role = 'atlas' OR lower(name) = 'atlas'`) as { n: number }).n).toBe(0);

      await setActiveTenant(baseUrl, acme.tenant.id);
      const acmeAgents = await json<Array<{ id: number; tenant_id: number }>>(`${baseUrl}/api/v1/agents`);
      await setActiveTenant(baseUrl, beta.tenant.id);
      const betaAgents = await json<Array<{ id: number; tenant_id: number }>>(`${baseUrl}/api/v1/agents`);

      expect(acmeAgents.length).toBe(STARTER_AGENT_DEFINITIONS.length);
      expect(betaAgents.length).toBe(STARTER_AGENT_DEFINITIONS.length);
      expect(acmeAgents.every((agent) => agent.tenant_id === acme.tenant.id)).toBe(true);
      expect(betaAgents.every((agent) => agent.tenant_id === beta.tenant.id)).toBe(true);
    } finally {
      await stopServer(server);
    }
  });

  it('provisions tenant-local Agent HQ MCP servers and materializes only the local assignment', async () => {
    await resetFullDb();
    const { server, baseUrl } = await startServer();
    try {
      const acme = await json<{ tenant: { id: number } }>(`${baseUrl}/api/v1/tenants`, {
        method: 'POST',
        body: JSON.stringify({ name: 'Acme', slug: 'acme' }),
      });

      const db = getDb();
      const defaultTenantId = (await db.get(`SELECT id FROM tenants WHERE slug = 'default'`) as { id: number }).id;
      const defaultServer = await db.get(`
        SELECT id, tenant_id, slug
        FROM mcp_servers
        WHERE tenant_id = ? AND slug = 'agent-hq'
      `, defaultTenantId) as { id: number; tenant_id: number; slug: string };
      const acmeServer = await db.get(`
        SELECT id, tenant_id, slug
        FROM mcp_servers
        WHERE tenant_id = ? AND slug = 'agent-hq'
      `, acme.tenant.id) as { id: number; tenant_id: number; slug: string };

      expect(defaultServer).toMatchObject({ tenant_id: defaultTenantId, slug: 'agent-hq' });
      expect(acmeServer).toMatchObject({ tenant_id: acme.tenant.id, slug: 'agent-hq' });
      expect(acmeServer.id).not.toBe(defaultServer.id);

      for (const definition of STARTER_AGENT_DEFINITIONS) {
        const agent = await db.get(`
          SELECT id
          FROM agents
          WHERE tenant_id = ? AND system_role = ?
        `, acme.tenant.id, definition.systemRole) as { id: number };
        const assignment = await db.all(`
          SELECT s.id AS server_id, s.tenant_id AS server_tenant_id, ama.enabled
          FROM agent_mcp_assignments ama
          JOIN mcp_servers s ON s.id = ama.mcp_server_id
          WHERE ama.agent_id = ? AND s.slug = 'agent-hq'
        `, agent.id) as Array<{ server_id: number; server_tenant_id: number; enabled: number }>;
        expect(assignment).toEqual([{ server_id: acmeServer.id, server_tenant_id: acme.tenant.id, enabled: 1 }]);
      }
      expect((await db.get(`
        SELECT COUNT(*) AS n
        FROM agent_mcp_assignments ama
        JOIN agents a ON a.id = ama.agent_id
        JOIN mcp_servers s ON s.id = ama.mcp_server_id
        WHERE a.tenant_id != s.tenant_id
      `) as { n: number }).n).toBe(0);

      const acmeDeveloper = await db.get(`
        SELECT id
        FROM agents
        WHERE tenant_id = ? AND system_role = ?
      `, acme.tenant.id, STARTER_AGENT_DEFINITIONS.find((definition) => definition.name === 'Developer Agent')?.systemRole) as { id: number };
      await db.run(`
        INSERT INTO agent_mcp_assignments (agent_id, mcp_server_id, overrides, enabled)
        VALUES (?, ?, '{}', 1)
        ON CONFLICT DO NOTHING
      `, acmeDeveloper.id, defaultServer.id);

      const localServer=await db.get<{id:number}>('SELECT id FROM mcp_servers WHERE tenant_id=? AND slug=?',acme.tenant.id,'agent-hq');
      await db.run('UPDATE agents SET enabled=1 WHERE id=?',acmeDeveloper.id);
      await approveExecutableFixture(db,acme.tenant.id,acmeDeveloper.id,'mcp_server',localServer!.id);
      const workingDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-hq-tenant-mcp-materialize-'));
      const result = await materializeAgentMcpConfig({
              db,
              agentId: acmeDeveloper.id,
              workingDirectory,
            });
      const config = JSON.parse(fs.readFileSync(path.join(workingDirectory, '.mcp.json'), 'utf8')) as {
        mcpServers: Record<string, unknown>;
        agentHqManagedMcpServers: string[];
      };
      const agentHqKeys = Object.keys(config.mcpServers).filter((key) => key.startsWith('agent-hq__agent-'));

      expect(result.ok).toBe(true);
      expect(result.count).toBe(1);
      expect(agentHqKeys).toEqual([`agent-hq__agent-${acmeDeveloper.id}`]);
      expect(config.agentHqManagedMcpServers).toEqual([`agent-hq__agent-${acmeDeveloper.id}`]);
      expect((await db.get(`
        SELECT COUNT(*) AS n
        FROM agent_mcp_assignments ama
        JOIN agents a ON a.id = ama.agent_id
        JOIN mcp_servers s ON s.id = ama.mcp_server_id
        WHERE a.tenant_id != s.tenant_id
      `) as { n: number }).n).toBe(1);

      await setActiveTenant(baseUrl, acme.tenant.id);
      const visibleServers = await json<Array<{ id: number; tenant_id: number; slug: string }>>(`${baseUrl}/api/v1/mcp-servers`);
      expect(visibleServers.filter((row) => row.slug === 'agent-hq')).toEqual([
        expect.objectContaining({ id: acmeServer.id, tenant_id: acme.tenant.id, slug: 'agent-hq' }),
      ]);
    } finally {
      await stopServer(server);
    }
  });

  it('serves artifacts only from a named agent of the active tenant', async () => {
    await resetFullDb();
    const { server, baseUrl } = await startServer();
    try {
      const acme = await json<{ tenant: { id: number } }>(`${baseUrl}/api/v1/tenants`, {
        method: 'POST',
        body: JSON.stringify({ name: 'Acme', slug: 'acme' }),
      });

      const db = getDb();
      const defaultTenantId = (await db.get(`SELECT id FROM tenants WHERE slug = 'default'`) as { id: number }).id;
      const acmeAgent = await db.get(`SELECT id, workspace_path FROM agents WHERE tenant_id = ? AND system_role = ?`, acme.tenant.id, STARTER_AGENT_DEFINITIONS[0].systemRole) as { id: number; workspace_path: string };
      const defaultWorkspace = path.join(path.dirname(acmeAgent.workspace_path), 'workspace-default-tenant-agent');
      const defaultAgent = Number((await db.run(`
        INSERT INTO agents (tenant_id, name, role, session_key, workspace_path)
        VALUES (?, 'Default Agent', 'Agent', 'agent:default-tenant-agent:main', ?)
      `, defaultTenantId, defaultWorkspace)).lastInsertId);
      fs.mkdirSync(defaultWorkspace, { recursive: true });
      fs.mkdirSync(acmeAgent.workspace_path, { recursive: true });
      fs.writeFileSync(path.join(defaultWorkspace, 'default-only.md'), 'default workspace', 'utf-8');
      fs.writeFileSync(path.join(acmeAgent.workspace_path, 'acme-only.md'), 'acme workspace', 'utf-8');

      await setActiveTenant(baseUrl, acme.tenant.id);
      // No agent named: nothing, rather than some other agent's files.
      const unnamed = await json<{ root: string; children: Array<{ name: string }> }>(`${baseUrl}/api/v1/artifacts/tree`);
      expect(unnamed.root).toBe('');
      expect(unnamed.children).toEqual([]);

      const tree = await json<{ root: string; children: Array<{ name: string }> }>(`${baseUrl}/api/v1/artifacts/tree?agentId=${acmeAgent.id}`);
      expect(tree.root).toBe(acmeAgent.workspace_path);
      expect(tree.children.map((child) => child.name)).toContain('acme-only.md');
      expect(tree.children.map((child) => child.name)).not.toContain('default-only.md');

      const crossTenantResponse = await fetch(`${baseUrl}/api/v1/artifacts/tree?agentId=${defaultAgent}`);
      expect(crossTenantResponse.status).toBe(404);
    } finally {
      await stopServer(server);
    }
  });

  it('returns empty workspace state for an existing tenant with no provisioned agents', async () => {
    await resetFullDb();
    const { server, baseUrl } = await startServer();
    try {
      const db = getDb();
      const tenantId = Number((await db.run(`
        INSERT INTO tenants (name, slug, is_default)
        VALUES ('Legacy Empty', 'legacy-empty', 0)
      `)).lastInsertId);
      await setActiveTenant(baseUrl, tenantId);
      const agents = await json<Array<{ id: number }>>(`${baseUrl}/api/v1/agents`);
      const tree = await json<{ root: string; children: Array<{ name: string }> }>(`${baseUrl}/api/v1/artifacts/tree`);

      expect(agents).toEqual([]);
      expect(tree.root).toBe('');
      expect(tree.children).toEqual([]);
    } finally {
      await stopServer(server);
    }
  });

  it('seeds fresh tenants with only Agent HQ runtime and dispatcher workflow events', async () => {
    await resetFullDb();
    const { server, baseUrl } = await startServer();
    try {
      const acme = await json<{ tenant: { id: number } }>(`${baseUrl}/api/v1/tenants`, {
        method: 'POST',
        body: JSON.stringify({ name: 'Acme', slug: 'acme' }),
      });

      const db = getDb();
      const sources = await db.all(`
        SELECT DISTINCT source
        FROM external_event_mappings
        WHERE tenant_id = ?
        ORDER BY source ASC
      `, acme.tenant.id) as Array<{ source: string }>;
      expect(sources.map((row) => row.source)).toEqual([
        AGENT_HQ_DISPATCHER_SOURCE,
        AGENT_HQ_RUNTIME_SOURCE,
      ]);
      expect((await db.get(`
        SELECT COUNT(*) AS n
        FROM external_event_mappings
        WHERE tenant_id = ? AND source = ?
      `, acme.tenant.id, AGENT_HQ_RUNTIME_SOURCE) as { n: number }).n).toBeGreaterThan(0);
      expect((await db.get(`
        SELECT COUNT(*) AS n
        FROM external_event_mappings
        WHERE tenant_id = ? AND source = ?
      `, acme.tenant.id, AGENT_HQ_DISPATCHER_SOURCE) as { n: number }).n).toBeGreaterThan(0);
      expect((await db.get(`
        SELECT COUNT(*) AS n
        FROM external_event_mappings
        WHERE tenant_id = ? AND source = ?
      `, acme.tenant.id, DEV_ENV_LEASE_MANAGER_SOURCE) as { n: number }).n).toBe(0);
    } finally {
      await stopServer(server);
    }
  });

  it('repairs only tenant-scoped Dev lease-manager workflow event defaults', async () => {
    await resetFullDb();
    const { server, baseUrl } = await startServer();
    try {
      const acme = await json<{ tenant: { id: number } }>(`${baseUrl}/api/v1/tenants`, {
        method: 'POST',
        body: JSON.stringify({ name: 'Acme', slug: 'acme' }),
      });

      const db = getDb();
      const defaultTenant = await db.get(`SELECT id FROM tenants WHERE is_default = 1`) as { id: number };
      const defaultDevRowsBefore = (await db.get(`
        SELECT COUNT(*) AS n
        FROM external_event_mappings
        WHERE tenant_id = ? AND source = ?
      `, defaultTenant.id, DEV_ENV_LEASE_MANAGER_SOURCE) as { n: number }).n;

      await db.run(`
        INSERT INTO external_event_mappings (
          tenant_id, project_id, source, event_name, task_type,
          status_includes_json, status_excludes_json, action_kind, action_target,
          apply_review_evidence, apply_failure_detail, enabled, priority
        ) VALUES (?, NULL, ?, 'deploy_failed', NULL, '[]', '["stalled","failed","done","cancelled"]', 'outcome', 'env_blocked', 0, 1, 1, 100)
      `, acme.tenant.id, DEV_ENV_LEASE_MANAGER_SOURCE);

      const result = await removeDevEnvironmentLeaseManagerWorkflowEventDefaultsForTenant(db, acme.tenant.id);

      expect(result.deleted).toBe(1);
      expect((await db.get(`
        SELECT COUNT(*) AS n
        FROM external_event_mappings
        WHERE tenant_id = ? AND source = ?
      `, acme.tenant.id, DEV_ENV_LEASE_MANAGER_SOURCE) as { n: number }).n).toBe(0);
      expect((await db.get(`
        SELECT COUNT(*) AS n
        FROM external_event_mappings
        WHERE tenant_id = ? AND source = ?
      `, defaultTenant.id, DEV_ENV_LEASE_MANAGER_SOURCE) as { n: number }).n).toBe(defaultDevRowsBefore);
    } finally {
      await stopServer(server);
    }
  });

  it('isolates projects, workflows, tasks, and agents by active tenant context', async () => {
    await resetFullDb();
    const { server, baseUrl } = await startServer();
    try {
      const acme = await json<{ tenant: { id: number } }>(`${baseUrl}/api/v1/tenants`, {
        method: 'POST',
        body: JSON.stringify({ name: 'Acme', slug: 'acme' }),
      });
      const beta = await json<{ tenant: { id: number } }>(`${baseUrl}/api/v1/tenants`, {
        method: 'POST',
        body: JSON.stringify({ name: 'Beta', slug: 'beta' }),
      });

      const db = getDb();
      const acmeProject = await db.get(`SELECT id FROM projects WHERE tenant_id = ? LIMIT 1`, acme.tenant.id) as { id: number };
      const betaProject = await db.get(`SELECT id FROM projects WHERE tenant_id = ? LIMIT 1`, beta.tenant.id) as { id: number };
      const acmeWorkflow = await db.get(`SELECT id FROM workflows WHERE tenant_id = ? LIMIT 1`, acme.tenant.id) as { id: number };
      const betaWorkflow = await db.get(`SELECT id FROM workflows WHERE tenant_id = ? LIMIT 1`, beta.tenant.id) as { id: number };
      await db.run(`
        INSERT INTO tasks (tenant_id, project_id, workflow_id, title, description, status, priority)
        VALUES (?, ?, ?, ?, '', 'todo', 'medium'), (?, ?, ?, ?, '', 'todo', 'medium')
      `, acme.tenant.id, acmeProject.id, acmeWorkflow.id, 'Acme Task', beta.tenant.id, betaProject.id, betaWorkflow.id, 'Beta Task');
      await db.run(`
        INSERT INTO agents (tenant_id, project_id, name, role, session_key, workspace_path)
        VALUES (?, ?, 'Acme Agent', 'Agent', 'acme-agent', ''), (?, ?, 'Beta Agent', 'Agent', 'beta-agent', '')
      `, acme.tenant.id, acmeProject.id, beta.tenant.id, betaProject.id);

      await setActiveTenant(baseUrl, acme.tenant.id);
      const acmeProjects = await json<Array<{ tenant_id: number; name: string }>>(`${baseUrl}/api/v1/projects`);
      const acmeTasks = await json<Array<{ tenant_id: number; title: string }>>(`${baseUrl}/api/v1/tasks?include_closed=true`);
      const acmeAgents = await json<Array<{ tenant_id: number; name: string }>>(`${baseUrl}/api/v1/agents`);
      const acmeWorkflows = await json<Array<{ tenant_id: number }>>(`${baseUrl}/api/v1/workflows?include_closed=true`);
      await setActiveTenant(baseUrl, beta.tenant.id);
      const betaProjects = await json<Array<{ tenant_id: number; name: string }>>(`${baseUrl}/api/v1/projects`);
      const betaTasks = await json<Array<{ tenant_id: number; title: string }>>(`${baseUrl}/api/v1/tasks?include_closed=true`);
      const betaAgents = await json<Array<{ tenant_id: number; name: string }>>(`${baseUrl}/api/v1/agents`);
      const betaWorkflows = await json<Array<{ tenant_id: number }>>(`${baseUrl}/api/v1/workflows?include_closed=true`);

      expect(acmeProjects.every((row) => row.tenant_id === acme.tenant.id)).toBe(true);
      expect(betaProjects.every((row) => row.tenant_id === beta.tenant.id)).toBe(true);
      expect(acmeTasks.map((row) => row.title)).toContain('Acme Task');
      expect(acmeTasks.map((row) => row.title)).not.toContain('Beta Task');
      expect(betaTasks.map((row) => row.title)).toContain('Beta Task');
      expect(betaTasks.map((row) => row.title)).not.toContain('Acme Task');
      expect(acmeAgents.map((row) => row.name)).toContain('Acme Agent');
      expect(acmeAgents.map((row) => row.name)).not.toContain('Beta Agent');
      expect(betaAgents.map((row) => row.name)).toContain('Beta Agent');
      expect(betaAgents.map((row) => row.name)).not.toContain('Acme Agent');
      expect(acmeWorkflows.every((row) => row.tenant_id === acme.tenant.id)).toBe(true);
      expect(betaWorkflows.every((row) => row.tenant_id === beta.tenant.id)).toBe(true);
    } finally {
      await stopServer(server);
    }
  });

  it('uses tenant route guards for project audit reads and project mutations', async () => {
    await resetFullDb();
    const { server, baseUrl } = await startServer();
    try {
      const acme = await json<{ tenant: { id: number } }>(`${baseUrl}/api/v1/tenants`, {
        method: 'POST',
        body: JSON.stringify({ name: 'Acme', slug: 'acme' }),
      });
      const beta = await json<{ tenant: { id: number } }>(`${baseUrl}/api/v1/tenants`, {
        method: 'POST',
        body: JSON.stringify({ name: 'Beta', slug: 'beta' }),
      });

      await setActiveTenant(baseUrl, acme.tenant.id);
      const forgedCreate = await json<{ id: number; tenant_id: number; name: string }>(`${baseUrl}/api/v1/projects`, {
        method: 'POST',
        body: JSON.stringify({
          name: 'Forged tenant body project',
          tenant_id: beta.tenant.id,
          company_id: beta.tenant.id,
        }),
      });
      expect(forgedCreate.tenant_id).toBe(acme.tenant.id);

      const ownAudit = await json<Array<{ project_id: number; action: string }>>(`${baseUrl}/api/v1/projects/${forgedCreate.id}/audit`);
      expect(ownAudit.some((entry) => entry.project_id === forgedCreate.id && entry.action === 'created')).toBe(true);

      const queryManipulation = await fetch(`${baseUrl}/api/v1/projects/${forgedCreate.id}/audit?tenant_id=${beta.tenant.id}`);
      expect(queryManipulation.status).toBe(400);
      await expect(queryManipulation.json()).resolves.toMatchObject({
        code: 'tenant_selector_not_allowed',
        error: 'Explicit tenant selectors are not allowed for this request context',
      });

      const headerManipulation = await fetch(`${baseUrl}/api/v1/projects/${forgedCreate.id}/audit`, {
        headers: { 'X-Agent-HQ-Tenant-ID': String(beta.tenant.id) },
      });
      expect(headerManipulation.status).toBe(400);
      await expect(headerManipulation.json()).resolves.toMatchObject({
        code: 'tenant_selector_not_allowed',
        error: 'Explicit tenant selectors are not allowed for this request context',
      });

      const crossTenantUpdate = await fetch(`${baseUrl}/api/v1/projects/${forgedCreate.id}?tenant_id=${beta.tenant.id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Beta should not update this' }),
      });
      expect(crossTenantUpdate.status).toBe(400);
      expect((await getDb().get(`SELECT name, tenant_id FROM projects WHERE id = ?`, forgedCreate.id) as { name: string; tenant_id: number })).toMatchObject({
        name: 'Forged tenant body project',
        tenant_id: acme.tenant.id,
      });
    } finally {
      await stopServer(server);
    }
  });

  it('scopes workflow delete and workflow-type active counts to the selected tenant', async () => {
    await resetFullDb();
    const { server, baseUrl } = await startServer();
    try {
      const acme = await json<{ tenant: { id: number } }>(`${baseUrl}/api/v1/tenants`, {
        method: 'POST',
        body: JSON.stringify({ name: 'Acme', slug: 'acme' }),
      });
      const beta = await json<{ tenant: { id: number } }>(`${baseUrl}/api/v1/tenants`, {
        method: 'POST',
        body: JSON.stringify({ name: 'Beta', slug: 'beta' }),
      });

      const db = getDb();
      const acmeStarter = await db.get(`
        SELECT key, tenant_id FROM workflow_types WHERE tenant_id = ? AND key = 'generic' LIMIT 1
      `, acme.tenant.id) as { key: string; tenant_id: number } | undefined;
      const betaStarter = await db.get(`
        SELECT key, tenant_id FROM workflow_types WHERE tenant_id = ? AND key = 'generic' LIMIT 1
      `, beta.tenant.id) as { key: string; tenant_id: number } | undefined;
      expect(acmeStarter).toMatchObject({ key: 'generic', tenant_id: acme.tenant.id });
      expect(betaStarter).toMatchObject({ key: 'generic', tenant_id: beta.tenant.id });
      expect((await db.get(`SELECT COUNT(*) AS n FROM workflow_types WHERE tenant_id IS NULL`) as { n: number }).n).toBe(0);

      await db.run(`
        INSERT INTO workflow_types (tenant_id, key, name, description, is_system)
        VALUES (?, 'tenant_leak_regression', 'Tenant Leak Regression', '', 0)
      `, acme.tenant.id);
      await db.run(`
        INSERT INTO workflow_types (tenant_id, key, name, description, is_system)
        VALUES (?, 'tenant_leak_regression_beta', 'Tenant Leak Regression Beta', '', 0)
      `, beta.tenant.id);

      const acmeProject = await db.get(`SELECT id FROM projects WHERE tenant_id = ? LIMIT 1`, acme.tenant.id) as { id: number };
      const betaProject = await db.get(`SELECT id FROM projects WHERE tenant_id = ? LIMIT 1`, beta.tenant.id) as { id: number };
      const acmeWorkflow = await db.get(`SELECT id FROM workflows WHERE tenant_id = ? LIMIT 1`, acme.tenant.id) as { id: number };
      const betaWorkflow = await db.get(`SELECT id FROM workflows WHERE tenant_id = ? LIMIT 1`, beta.tenant.id) as { id: number };
      const acmeAgent = await db.get(`SELECT id FROM agents WHERE tenant_id = ? LIMIT 1`, acme.tenant.id) as { id: number };

      await db.run(`
        UPDATE workflows
        SET workflow_type = 'tenant_leak_regression', status = 'active'
        WHERE id = ?
      `, acmeWorkflow.id);
      await db.run(`
        UPDATE workflows
        SET workflow_type = 'tenant_leak_regression', status = 'closed'
        WHERE id = ?
      `, betaWorkflow.id);

      const acmeTaskId = Number((await db.run(`
        INSERT INTO tasks (tenant_id, project_id, workflow_id, title, description, status, priority)
        VALUES (?, ?, ?, 'Acme Active Task', '', 'in_progress', 'medium')
      `, acme.tenant.id, acmeProject.id, acmeWorkflow.id)).lastInsertId);
      await db.run(`INSERT INTO job_instances (task_id, agent_id, status) VALUES (?, ?, 'running')`, acmeTaskId, acmeAgent.id);

      await setActiveTenant(baseUrl, acme.tenant.id);
      const acmeTypeDelete = await fetch(`${baseUrl}/api/v1/workflows/types/tenant_leak_regression`, { method: 'DELETE' });
      expect(acmeTypeDelete.status).toBe(409);
      await expect(acmeTypeDelete.json()).resolves.toMatchObject({
        error: 'Cannot delete workflow type "tenant_leak_regression" because 1 open workflow(s) still use it in this tenant',
        code: 'workflow_type_in_use',
        open_workflow_count: 1,
      });
      await expect(fetch(`${baseUrl}/api/v1/workflows/types/tenant_leak_regression_beta`)).resolves.toMatchObject({ status: 404 });

      const wrongTenantDelete = await fetch(`${baseUrl}/api/v1/workflows/${betaWorkflow.id}`, { method: 'DELETE' });
      expect(wrongTenantDelete.status).toBe(404);

      await setActiveTenant(baseUrl, beta.tenant.id);
      const betaDelete = await fetch(`${baseUrl}/api/v1/workflows/${betaWorkflow.id}`, { method: 'DELETE' });
      expect(betaDelete.status).toBe(200);
      await expect(betaDelete.json()).resolves.toEqual({ ok: true });
      expect((await db.get(`SELECT COUNT(*) AS n FROM workflows WHERE id = ?`, betaWorkflow.id) as { n: number }).n).toBe(0);
      expect((await db.get(`SELECT COUNT(*) AS n FROM workflows WHERE id = ?`, acmeWorkflow.id) as { n: number }).n).toBe(1);

      const betaTypeResponse = await fetch(`${baseUrl}/api/v1/workflows/types/tenant_leak_regression_beta`);
      expect(betaTypeResponse.status).toBe(200);
      const betaType = await betaTypeResponse.json() as { deletion: { protected: boolean; open_workflow_count: number; total_workflow_count: number } };
      expect(betaType.deletion).toEqual(expect.objectContaining({
        protected: false,
        open_workflow_count: 0,
        total_workflow_count: 0,
      }));
      const betaTypeDelete = await fetch(`${baseUrl}/api/v1/workflows/types/tenant_leak_regression_beta`, { method: 'DELETE' });
      expect(betaTypeDelete.status).toBe(200);
      await expect(betaTypeDelete.json()).resolves.toEqual({ ok: true });
      expect((await db.get(`SELECT COUNT(*) AS n FROM workflow_types WHERE key = 'tenant_leak_regression_beta'`) as { n: number }).n).toBe(0);

      await setActiveTenant(baseUrl, acme.tenant.id);
      const acmeSameKeyCreate = await fetch(`${baseUrl}/api/v1/workflows/types`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ key: 'tenant_same_key_regression', name: 'Tenant Same Key Regression' }),
      });
      expect(acmeSameKeyCreate.status).toBe(201);

      await setActiveTenant(baseUrl, beta.tenant.id);
      const betaSameKeyCreate = await fetch(`${baseUrl}/api/v1/workflows/types`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ key: 'tenant_same_key_regression', name: 'Tenant Same Key Regression' }),
      });
      expect(betaSameKeyCreate.status).toBe(201);

      await setActiveTenant(baseUrl, acme.tenant.id);
      const acmeRelationshipCreate = await json<{ id: number; tenant_id: number; key: string }>(`${baseUrl}/api/v1/workflows/types/tenant_same_key_regression/relationship-types`, {
        method: 'POST',
        body: JSON.stringify({
          key: 'tenant_owned_relation',
          label: 'Tenant Owned Relation',
          inverse_label: 'Inverse',
          category: 'qa',
          direction_semantics: 'informational',
        }),
      });
      expect(acmeRelationshipCreate).toMatchObject({
        tenant_id: acme.tenant.id,
        key: 'tenant_owned_relation',
      });

      await setActiveTenant(baseUrl, beta.tenant.id);
      const betaRelationshipCreate = await json<{ id: number; tenant_id: number; key: string }>(`${baseUrl}/api/v1/workflows/types/tenant_same_key_regression/relationship-types`, {
        method: 'POST',
        body: JSON.stringify({
          key: 'tenant_owned_relation',
          label: 'Beta Tenant Owned Relation',
          inverse_label: 'Beta Inverse',
          category: 'qa',
          direction_semantics: 'informational',
        }),
      });
      expect(betaRelationshipCreate).toMatchObject({
        tenant_id: beta.tenant.id,
        key: 'tenant_owned_relation',
      });

      const betaRelationships = await json<{ relationship_types: Array<{ id: number; tenant_id: number; key: string; label: string }> }>(`${baseUrl}/api/v1/workflows/types/tenant_same_key_regression/relationship-types`);
      expect(betaRelationships.relationship_types).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: betaRelationshipCreate.id, tenant_id: beta.tenant.id, key: 'tenant_owned_relation', label: 'Beta Tenant Owned Relation' }),
      ]));
      expect(betaRelationships.relationship_types).not.toEqual(expect.arrayContaining([
        expect.objectContaining({ id: acmeRelationshipCreate.id }),
      ]));

      await expect(fetch(`${baseUrl}/api/v1/workflows/types/tenant_same_key_regression/relationship-types/${acmeRelationshipCreate.id}`)).resolves.toMatchObject({ status: 404 });
      const betaRelationshipDelete = await fetch(`${baseUrl}/api/v1/workflows/types/tenant_same_key_regression/relationship-types/${betaRelationshipCreate.id}`, { method: 'DELETE' });
      expect(betaRelationshipDelete.status).toBe(200);
      await expect(betaRelationshipDelete.json()).resolves.toEqual({ ok: true });

      await setActiveTenant(baseUrl, acme.tenant.id);
      const acmeRelationshipStillVisible = await fetch(`${baseUrl}/api/v1/workflows/types/tenant_same_key_regression/relationship-types/${acmeRelationshipCreate.id}`);
      expect(acmeRelationshipStillVisible.status).toBe(200);

      await setActiveTenant(baseUrl, beta.tenant.id);
      const betaSameKeyDelete = await fetch(`${baseUrl}/api/v1/workflows/types/tenant_same_key_regression`, { method: 'DELETE' });
      expect(betaSameKeyDelete.status).toBe(200);
      await expect(betaSameKeyDelete.json()).resolves.toEqual({ ok: true });

      await setActiveTenant(baseUrl, acme.tenant.id);
      const acmeSameKeyStillVisible = await fetch(`${baseUrl}/api/v1/workflows/types/tenant_same_key_regression`);
      expect(acmeSameKeyStillVisible.status).toBe(200);

      const acmeTypeResponse = await fetch(`${baseUrl}/api/v1/workflows/types/tenant_leak_regression`);
      expect(acmeTypeResponse.status).toBe(200);
      const acmeType = await acmeTypeResponse.json() as { deletion: { protected: boolean; open_workflow_count: number; total_workflow_count: number } };
      expect(acmeType.deletion).toEqual(expect.objectContaining({
        protected: true,
        open_workflow_count: 1,
        total_workflow_count: 1,
      }));
    } finally {
      await stopServer(server);
    }
  });

  it('isolates direct task lookups and capability registries by tenant context', async () => {
    await resetFullDb();
    const { server, baseUrl } = await startServer();
    try {
      const acme = await json<{ tenant: { id: number } }>(`${baseUrl}/api/v1/tenants`, {
        method: 'POST',
        body: JSON.stringify({ name: 'Acme', slug: 'acme' }),
      });
      const beta = await json<{ tenant: { id: number } }>(`${baseUrl}/api/v1/tenants`, {
        method: 'POST',
        body: JSON.stringify({ name: 'Beta', slug: 'beta' }),
      });

      const db = getDb();
      const acmeProject = await db.get(`SELECT id FROM projects WHERE tenant_id = ? LIMIT 1`, acme.tenant.id) as { id: number };
      const betaProject = await db.get(`SELECT id FROM projects WHERE tenant_id = ? LIMIT 1`, beta.tenant.id) as { id: number };
      const acmeWorkflow = await db.get(`SELECT id FROM workflows WHERE tenant_id = ? LIMIT 1`, acme.tenant.id) as { id: number };
      const betaWorkflow = await db.get(`SELECT id FROM workflows WHERE tenant_id = ? LIMIT 1`, beta.tenant.id) as { id: number };
      const acmeTaskId = Number((await db.run(`
        INSERT INTO tasks (tenant_id, project_id, workflow_id, title, description, status, priority)
        VALUES (?, ?, ?, 'Acme direct task', '', 'todo', 'medium')
      `, acme.tenant.id, acmeProject.id, acmeWorkflow.id)).lastInsertId);
      const betaTaskId = Number((await db.run(`
        INSERT INTO tasks (tenant_id, project_id, workflow_id, title, description, status, priority)
        VALUES (?, ?, ?, 'Beta direct task', '', 'todo', 'medium')
      `, beta.tenant.id, betaProject.id, betaWorkflow.id)).lastInsertId);
      const acmeAgentId = Number((await db.run(`
        INSERT INTO agents (tenant_id, project_id, name, role, session_key, workspace_path)
        VALUES (?, ?, 'Acme Tool Agent', 'Agent', 'acme-tool-agent', '')
      `, acme.tenant.id, acmeProject.id)).lastInsertId);
      const betaAgentId = Number((await db.run(`
        INSERT INTO agents (tenant_id, project_id, name, role, session_key, workspace_path)
        VALUES (?, ?, 'Beta Tool Agent', 'Agent', 'beta-tool-agent', '')
      `, beta.tenant.id, betaProject.id)).lastInsertId);

      await setActiveTenant(baseUrl, acme.tenant.id);
      const acmeTask = await json<{ id: number; title: string }>(`${baseUrl}/api/v1/tasks/${acmeTaskId}`);
      expect(acmeTask.title).toBe('Acme direct task');
      await expect(fetch(`${baseUrl}/api/v1/tasks/${betaTaskId}`)).resolves.toMatchObject({ status: 404 });

      const acmeTool = await json<{ id: number; tenant_id: number; name: string }>(`${baseUrl}/api/v1/tools`, {
        method: 'POST',
        body: JSON.stringify({ name: 'Acme Tool', slug: 'acme-tool', implementation_type: 'bash' }),
      });
      await setActiveTenant(baseUrl, beta.tenant.id);
      const betaTool = await json<{ id: number; tenant_id: number; name: string }>(`${baseUrl}/api/v1/tools`, {
        method: 'POST',
        body: JSON.stringify({ name: 'Beta Tool', slug: 'beta-tool', implementation_type: 'bash' }),
      });
      await setActiveTenant(baseUrl, acme.tenant.id);
      const acmeTools = await json<Array<{ id: number; tenant_id: number; name: string }>>(`${baseUrl}/api/v1/tools`);
      expect(acmeTools.map((tool) => tool.name)).toContain('Acme Tool');
      expect(acmeTools.map((tool) => tool.name)).not.toContain('Beta Tool');
      await expect(fetch(`${baseUrl}/api/v1/tools/${betaTool.id}`)).resolves.toMatchObject({ status: 404 });
      await expect(fetch(`${baseUrl}/api/v1/agents/${acmeAgentId}/tools`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tool_id: betaTool.id }),
      })).resolves.toMatchObject({ status: 404 });
      const acmeToolAssignment = await json<{ tool_id: number }>(`${baseUrl}/api/v1/agents/${acmeAgentId}/tools`, {
        method: 'POST',
        body: JSON.stringify({ tool_id: acmeTool.id }),
      });
      expect(acmeToolAssignment.tool_id).toBe(acmeTool.id);

      await setActiveTenant(baseUrl, beta.tenant.id);
      const betaServer = await json<{ id: number; tenant_id: number }>(`${baseUrl}/api/v1/mcp-servers`, {
        method: 'POST',
        body: JSON.stringify({ name: 'Beta MCP', slug: 'beta-mcp', command: 'node' }),
      });
      await setActiveTenant(baseUrl, acme.tenant.id);
      const acmeServer = await json<{ id: number; tenant_id: number }>(`${baseUrl}/api/v1/mcp-servers`, {
        method: 'POST',
        body: JSON.stringify({ name: 'Acme MCP', slug: 'acme-mcp', command: 'node' }),
      });
      await expect(fetch(`${baseUrl}/api/v1/mcp-servers/${betaServer.id}`)).resolves.toMatchObject({ status: 404 });
      await expect(fetch(`${baseUrl}/api/v1/agents/${betaAgentId}/mcp-servers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mcp_server_id: acmeServer.id }),
      })).resolves.toMatchObject({ status: 404 });
    } finally {
      await stopServer(server);
    }
  });

  it('rejects cross-tenant workflow and task relationship mutations', async () => {
    await resetFullDb();
    const { server, baseUrl } = await startServer();
    try {
      const acme = await json<{ tenant: { id: number } }>(`${baseUrl}/api/v1/tenants`, {
        method: 'POST',
        body: JSON.stringify({ name: 'Acme', slug: 'acme' }),
      });
      const beta = await json<{ tenant: { id: number } }>(`${baseUrl}/api/v1/tenants`, {
        method: 'POST',
        body: JSON.stringify({ name: 'Beta', slug: 'beta' }),
      });

      const db = getDb();
      const acmeProject = await db.get(`SELECT id FROM projects WHERE tenant_id = ? LIMIT 1`, acme.tenant.id) as { id: number };
      const betaProject = await db.get(`SELECT id FROM projects WHERE tenant_id = ? LIMIT 1`, beta.tenant.id) as { id: number };
      const acmeWorkflow = await db.get(`SELECT id FROM workflows WHERE tenant_id = ? LIMIT 1`, acme.tenant.id) as { id: number };
      const betaWorkflow = await db.get(`SELECT id FROM workflows WHERE tenant_id = ? LIMIT 1`, beta.tenant.id) as { id: number };
      const acmeTaskId = Number((await db.run(`
        INSERT INTO tasks (tenant_id, project_id, workflow_id, title, description, status, priority)
        VALUES (?, ?, ?, 'Acme relationship source', '', 'todo', 'medium')
      `, acme.tenant.id, acmeProject.id, acmeWorkflow.id)).lastInsertId);
      const betaTaskId = Number((await db.run(`
        INSERT INTO tasks (tenant_id, project_id, workflow_id, title, description, status, priority)
        VALUES (?, ?, ?, 'Beta relationship target', '', 'todo', 'medium')
      `, beta.tenant.id, betaProject.id, betaWorkflow.id)).lastInsertId);

      await setActiveTenant(baseUrl, acme.tenant.id);
      await expect(fetch(`${baseUrl}/api/v1/workflows/${betaWorkflow.id}`)).resolves.toMatchObject({ status: 404 });
      await expect(fetch(`${baseUrl}/api/v1/workflows/${betaWorkflow.id}/metrics`)).resolves.toMatchObject({ status: 404 });
      await expect(fetch(`${baseUrl}/api/v1/workflows/${betaWorkflow.id}/close`, { method: 'POST' })).resolves.toMatchObject({ status: 404 });

      const crossProjectWorkflow = await fetch(`${baseUrl}/api/v1/workflows/${acmeWorkflow.id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ project_id: betaProject.id }),
      });
      expect(crossProjectWorkflow.status).toBe(404);

      const crossTenantRelationship = await fetch(`${baseUrl}/api/v1/tasks/${acmeTaskId}/relationships`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ target_task_id: betaTaskId, relationship_type_key: 'relates_to' }),
      });
      expect(crossTenantRelationship.status).toBe(404);

      const crossTenantCreate = await fetch(`${baseUrl}/api/v1/tasks`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: 'Invalid cross tenant task',
          project_id: acmeProject.id,
          workflow_id: acmeWorkflow.id,
          relationships: [{ target_task_id: betaTaskId, relationship_type_key: 'relates_to' }],
        }),
      });
      expect(crossTenantCreate.status).toBe(400);
      await expect(crossTenantCreate.json()).resolves.toMatchObject({
        error: `target_task_id ${betaTaskId} is not in the same workspace`,
      });
    } finally {
      await stopServer(server);
    }
  });
});

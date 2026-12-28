// Routing fixtures mock the independent publication boundary; authority is tested in access/boundaries.test.ts.
jest.mock('../domains/execution/authority', () => ({...jest.requireActual('../domains/execution/authority'),requirePublishedProfile:jest.fn(async()=>({}))}));
import { setupTestDb, teardownTestDb } from '../db/testDb';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { type Db } from '../db/adapter/types';

jest.mock('../runtimes', () => ({
  resolveRuntime: jest.fn(),
}));

jest.mock('../runtimes/executablePolicy', () => ({
  ...(jest.requireActual('../runtimes/executablePolicy') as object),
  resolveAllowedRuntimeExecutable: jest.fn(() => ({
    path: '/opt/agent-hq/test-bin/claude',
    fingerprint: `sha256:${'a'.repeat(64)}`,
  })),
}));

jest.mock('./worktreeManager', () => ({
  createTaskWorktree: jest.fn(() => ({ created: false, workspacePath: null, branch: null, error: null })),
}));

// These routing/path fixtures intentionally use synthetic filesystem paths.
// Workspace lease behavior is exercised with real directories in its own suite.
jest.mock('./workspaceLease', () => ({
  ...(jest.requireActual('./workspaceLease') as object),
  acquireWorkspaceLease: jest.fn(() => jest.fn()),
}));

jest.mock('../lib/taskNotifications', () => ({
  notifyTaskStatusChange: jest.fn(),
}));

jest.mock('../runtimes/skillMaterialization', () => ({
  getSkillMaterializationAdapter: jest.fn(() => ({
    adapterName: 'test',
    materialize: jest.fn(() => ({ ok: true, count: 0, details: [], warnings: [] })),
  })),
}));

jest.mock('../runtimes/mcpMaterialization', () => ({
  syncAssignedMcpForAgent: jest.fn(() => ({
    ok: true,
    count: 0,
    path: '',
    bundlePath: '',
    openClawConfigPath: '',
    serverNames: [],
    warnings: [],
  })),
}));

jest.mock('../lib/githubIdentity', () => ({
  resolveGitHubIdentity: jest.fn(() => null),
  injectGitHubCredentials: jest.fn(),
  cleanupGitHubCredentials: jest.fn(),
  buildGitHubCredentialEnv: jest.fn(() => ({ GH_TOKEN: 'ghp-test-token' })),
}));

const mockedGitHubIdentity = jest.requireMock('../lib/githubIdentity') as {
  resolveGitHubIdentity: jest.Mock;
  injectGitHubCredentials: jest.Mock;
  cleanupGitHubCredentials: jest.Mock;
  buildGitHubCredentialEnv: jest.Mock;
};

jest.mock('../lib/agentHqBaseUrl', () => ({
  getAgentHqBaseUrl: jest.fn(() => 'http://localhost:3501'),
}));

import { resolveRuntime } from '../runtimes';
import type { AgentRuntime } from '../runtimes';
import { dispatchFailureBackoffSeconds, dispatchInstance, resolveModelFromStoryPoints, runDispatcher } from './dispatcher';
import { parseTimestamp, timestampFromEpochMs } from '../lib/timestamps';

const mockedResolveRuntime = resolveRuntime as jest.MockedFunction<typeof resolveRuntime>;
const mockedTaskNotifications = jest.requireMock('../lib/taskNotifications') as {
  notifyTaskStatusChange: jest.Mock;
};

function mockRuntime(dispatch: jest.Mock): AgentRuntime {
  return {
    tokenUsageReporting: 'unavailable',
    prepareAuthProfiles: jest.fn().mockResolvedValue({
      ok: true,
      status: 'skipped',
      providersSynced: [],
      runtimeAuthProvidersSynced: [],
      openclawAuthProvidersSynced: [],
    }),
    dispatch,
    abort: jest.fn().mockResolvedValue(undefined),
  };
}

async function seedProjectParents(
  db: Db,
  options: {
    projectTenantId?: number;
    workflows?: Array<{ id: number; workflowType: string; tenantId?: number; name?: string }>;
  } = {},
): Promise<void> {
  const projectTenantId = options.projectTenantId ?? 1;
  await db.run(`
    INSERT INTO tenants (id, name, slug, is_default)
    VALUES
      (1, 'Default Tenant', 'default', 1),
      (2, 'Tenant Two', 'tenant-two', 0),
      (4, 'Tenant Four', 'tenant-four', 0)
  `);
  await db.run(`INSERT INTO projects (id, tenant_id, name) VALUES (86, ?, 'Agent HQ')`, projectTenantId);
  for (const workflow of options.workflows ?? []) {
    await db.run(`
      INSERT INTO workflows (id, tenant_id, project_id, name, workflow_type, status)
      VALUES (?, ?, 86, ?, ?, 'active')
    `, workflow.id, workflow.tenantId ?? projectTenantId, workflow.name ?? `Workflow ${workflow.id}`, workflow.workflowType);
  }
}

async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  description: string,
  timeoutMs = 3_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error(`Timed out waiting for ${description}`);
}

async function waitForInstanceDispatchPersistence(db: Db, instanceId: number): Promise<void> {
  await waitFor(async () => {
    const row = await db.get(`SELECT response FROM job_instances WHERE id = ?`, instanceId) as { response: string | null } | undefined;
    return Boolean(row?.response);
  }, `job instance #${instanceId} runtime response persistence`);
}

describe('runDispatcher thinking-level routing', () => {
  it('resolveModelFromStoryPoints returns configured thinking_level', async () => {
    const db = await setupTestDb();
    await seedProjectParents(db);
    await db.run(`
      INSERT INTO story_point_model_routing (project_id, workflow_id, max_points, provider, model, thinking_level, label)
      VALUES (86, NULL, 5, 'anthropic', 'anthropic/claude-sonnet-4-6', 'medium', 'default route')
    `);

    expect(await resolveModelFromStoryPoints(db, 3, 'anthropic', { projectId: 86 })).toEqual({
      model: 'anthropic/claude-sonnet-4-6',
      max_turns: null,
      max_budget_usd: null,
      thinking_level: 'medium',
      fast_mode: null,
      label: 'default route',
    });

    await teardownTestDb();
  });

  it('resolveModelFromStoryPoints ignores disabled rules', async () => {
    const db = await setupTestDb();
    await seedProjectParents(db);
    await db.run(`
      INSERT INTO story_point_model_routing (project_id, workflow_id, max_points, provider, model, thinking_level, enabled, label)
      VALUES
        (86, NULL, 5, 'anthropic', 'anthropic/disabled', 'medium', 0, 'disabled route'),
        (86, NULL, 8, 'anthropic', 'anthropic/enabled', 'low', 1, 'enabled route')
    `);

    expect(await resolveModelFromStoryPoints(db, 3, 'anthropic', { projectId: 86 })).toEqual(expect.objectContaining({
      model: 'anthropic/enabled',
      label: 'enabled route',
    }));

    await teardownTestDb();
  });

  it('resolveModelFromStoryPoints prefers workflow scoped rules before project scoped rules', async () => {
    const db = await setupTestDb();
    await seedProjectParents(db, { workflows: [{ id: 57, workflowType: 'generic' }] });
    await db.run(`
      INSERT INTO story_point_model_routing (project_id, workflow_id, max_points, provider, model, thinking_level, label)
      VALUES
        (86, NULL, 5, 'openai-codex', 'openai/gpt-5.4', 'medium', 'project'),
        (86, 57, 5, 'openai-codex', 'openai/gpt-5.5', 'high', 'workflow')
    `);

    expect(await resolveModelFromStoryPoints(db, 3, 'openai-codex', { projectId: 86, workflowId: 57 })).toEqual({
      model: 'openai/gpt-5.5',
      max_turns: null,
      max_budget_usd: null,
      thinking_level: 'high',
      fast_mode: null,
      label: 'workflow',
    });

    expect(await resolveModelFromStoryPoints(db, 3, 'openai-codex', { projectId: 86, workflowId: 58 })).toEqual({
      model: 'openai/gpt-5.4',
      max_turns: null,
      max_budget_usd: null,
      thinking_level: 'medium',
      fast_mode: null,
      label: 'project',
    });

    await teardownTestDb();
  });

  it('resolveModelFromStoryPoints applies workflow-type scoped rules between workflow and project scopes', async () => {
    const db = await setupTestDb();
    await seedProjectParents(db, {
      workflows: [
        { id: 57, workflowType: 'dev' },
        { id: 58, workflowType: 'dev' },
        { id: 59, workflowType: 'generic' },
      ],
    });
    await db.run(`
      INSERT INTO story_point_model_routing (project_id, workflow_id, workflow_type, max_points, provider, model, thinking_level, label)
      VALUES
        (86, NULL, NULL, 5, 'openai-codex', 'openai/project', 'medium', 'project'),
        (NULL, NULL, 'dev', 5, 'openai-codex', 'openai/global-dev-default', 'low', 'global-dev-default'),
        (86, NULL, 'dev', 5, 'openai-codex', 'openai/dev-default', 'high', 'dev-default'),
        (86, 57, NULL, 5, 'openai-codex', 'openai/workflow', 'adaptive', 'workflow')
    `);

    expect(await resolveModelFromStoryPoints(db, 3, 'openai-codex', { projectId: 86, workflowId: 57 })).toEqual(expect.objectContaining({
      model: 'openai/workflow',
      thinking_level: 'adaptive',
      label: 'workflow',
    }));
    expect(await resolveModelFromStoryPoints(db, 3, 'openai-codex', { projectId: 86, workflowId: 58 })).toEqual(expect.objectContaining({
      model: 'openai/dev-default',
      thinking_level: 'high',
      label: 'dev-default',
    }));
    expect(await resolveModelFromStoryPoints(db, 3, 'openai-codex', { projectId: 86, workflowId: 59 })).toEqual(expect.objectContaining({
      model: 'openai/project',
      thinking_level: 'medium',
      label: 'project',
    }));

    await db.run(`DELETE FROM story_point_model_routing WHERE label = 'dev-default'`);
    expect(await resolveModelFromStoryPoints(db, 3, 'openai-codex', { projectId: 86, workflowId: 58 })).toEqual(expect.objectContaining({
      model: 'openai/global-dev-default',
      thinking_level: 'low',
      label: 'global-dev-default',
    }));
    expect(await resolveModelFromStoryPoints(db, 3, 'openai-codex', { workflowType: 'dev' })).toEqual(expect.objectContaining({
      model: 'openai/global-dev-default',
      thinking_level: 'low',
      label: 'global-dev-default',
    }));

    await teardownTestDb();
  });

  it('resolveModelFromStoryPoints ignores legacy global rows with no explicit scope', async () => {
    const db = await setupTestDb();
    await seedProjectParents(db, { workflows: [{ id: 57, workflowType: 'generic' }] });
    await db.run(`
      INSERT INTO story_point_model_routing (project_id, workflow_id, max_points, provider, model, thinking_level, label)
      VALUES (NULL, NULL, 5, 'openai-codex', 'openai/gpt-5.4', 'medium', 'legacy-global')
    `);

    expect(await resolveModelFromStoryPoints(db, 3, 'openai-codex', { projectId: 86, workflowId: 57 })).toBeNull();

    await teardownTestDb();
  });

  it('resolveModelFromStoryPoints requires tenant-scoped routing rows to match the task tenant', async () => {
    const db = await setupTestDb();
    await seedProjectParents(db, { projectTenantId: 4 });
    await db.run(`
      INSERT INTO story_point_model_routing (tenant_id, project_id, workflow_id, workflow_type, max_points, provider, model, thinking_level, label)
      VALUES
        (1, 86, NULL, 'dev', 5, 'openai', 'anthropic/claude-sonnet-4-6', 'medium', 'tenant-1-wrong-model'),
        (4, 86, NULL, 'dev', 5, 'openai', 'openai/gpt-5.5', 'high', 'tenant-4-openai')
    `);

    expect(await resolveModelFromStoryPoints(db, 3, 'openai', { tenantId: 4, projectId: 86, workflowType: 'dev' })).toEqual(expect.objectContaining({
      model: 'openai/gpt-5.5',
      label: 'tenant-4-openai',
    }));
    expect(await resolveModelFromStoryPoints(db, 3, 'openai', { tenantId: 2, projectId: 86, workflowType: 'dev' })).toBeNull();

    await teardownTestDb();
  });

  it('passes routed thinking_level into runtime dispatch and persists resolved output', async () => {
    const db = await setupTestDb();
    await seedProjectParents(db, {
      projectTenantId: 4,
      workflows: [{ id: 10, workflowType: 'generic', tenantId: 4 }],
    });
    await db.run(`
      INSERT INTO agents (id, tenant_id, job_title, project_id, job_instructions, enabled, timeout_seconds, model, skill_names, session_key, name, runtime_type, runtime_config, workspace_path, preferred_provider, sort_rules)
      VALUES (1, 4, 'Backend Engineer', 86, 'Do the task', 1, 900, 'openai/gpt-5.5', '[]', 'agent:backend:main', 'Cinder', 'openclaw', '{}', '/tmp', 'openai', '[]')
    `);

    await db.run(`
      INSERT INTO tasks (id, tenant_id, title, description, status, priority, agent_id, project_id, task_type, workflow_id, created_at, story_points, updated_at)
      VALUES (382, 4, 'Add thinking routing', 'Implement support', 'ready', 'medium', 1, 86, 'backend', 10, '2026-04-28T20:00:00.000Z', 4, '2026-04-28T20:00:00.000Z')
    `);

    await db.run(`
      INSERT INTO story_point_model_routing (tenant_id, project_id, workflow_id, max_points, provider, model, thinking_level, fast_mode, label)
      VALUES
        (1, 86, 10, 4, 'openai', 'anthropic/claude-sonnet-4-6', 'medium', 0, 'Tenant 1 Anthropic route'),
        (4, 86, 10, 4, 'openai', 'openai/gpt-5.5', 'high', 1, 'Tenant 4 OpenAI route')
    `);

    await db.run(`
      INSERT INTO workflow_task_routing_rules (tenant_id, workflow_id, project_id, workflow_type, task_type, status, agent_id, priority)
      VALUES (4, 10, 86, 'generic', 'backend', 'ready', 1, 5)
    `);

    const callOrder: string[] = [];
    const dispatchMock = jest.fn(async () => {
      callOrder.push('dispatch');
      return { runId: 'run-123' };
    });
    const runtime = mockRuntime(dispatchMock);
    const prepareAuthProfiles = runtime.prepareAuthProfiles as jest.Mock;
    prepareAuthProfiles.mockImplementation(async () => {
      callOrder.push('prepareAuthProfiles');
      return {
        ok: true,
        status: 'skipped',
        providersSynced: [],
        runtimeAuthProvidersSynced: [],
        openclawAuthProvidersSynced: [],
      };
    });
    mockedResolveRuntime.mockReturnValue(runtime);

    const result = await runDispatcher(db, 86);
    expect(result.dispatched).toBe(1);

    await waitForInstanceDispatchPersistence(db, 1);

    expect(dispatchMock).toHaveBeenCalledWith(expect.objectContaining({
      model: 'openai/gpt-5.5',
      thinking: 'high',
      fastMode: true,
      workspaceRoot: '/tmp',
      activeRepoRoot: '/tmp',
      runtimeConfig: expect.objectContaining({ workingDirectory: '/tmp', fastMode: true }),
    }));
    expect(prepareAuthProfiles).toHaveBeenCalledWith(expect.objectContaining({
      agentSlug: 'backend',
      preferredProvider: 'openai',
      runtimeConfig: expect.objectContaining({ workingDirectory: '/tmp', fastMode: true }),
    }));
    expect(callOrder).toEqual(['prepareAuthProfiles', 'dispatch']);

    const instance = await db.get(`SELECT tenant_id, effective_model, effective_thinking_level, effective_fast_mode FROM job_instances LIMIT 1`) as { tenant_id: number | null; effective_model: string | null; effective_thinking_level: string | null; effective_fast_mode: number | null };
    expect(instance).toEqual({
      tenant_id: 4,
      effective_model: 'openai/gpt-5.5',
      effective_thinking_level: 'high',
      effective_fast_mode: 1,
    });

    await teardownTestDb();
  });

  it('records the cause a runtime reports when its launch check fails', async () => {
    const db = await setupTestDb();
    await seedProjectParents(db, {
      projectTenantId: 4,
      workflows: [{ id: 10, workflowType: 'generic', tenantId: 4 }],
    });
    await db.run(`
      INSERT INTO agents (id, tenant_id, job_title, project_id, job_instructions, enabled, timeout_seconds, model, skill_names, session_key, name, runtime_type, runtime_config, workspace_path, preferred_provider, sort_rules)
      VALUES (1, 4, 'Backend Engineer', 86, 'Do the task', 1, 900, 'openai/gpt-5.5', '[]', 'agent:backend:main', 'Cinder', 'openclaw', '{}', '/tmp', 'openai', '[]')
    `);

    await db.run(`
      INSERT INTO tasks (id, tenant_id, title, description, status, priority, agent_id, project_id, task_type, workflow_id, created_at, story_points, updated_at)
      VALUES (382, 4, 'Add thinking routing', 'Implement support', 'ready', 'medium', 1, 86, 'backend', 10, '2026-04-28T20:00:00.000Z', 4, '2026-04-28T20:00:00.000Z')
    `);

    await db.run(`
      INSERT INTO story_point_model_routing (tenant_id, project_id, workflow_id, max_points, provider, model, thinking_level, fast_mode, label)
      VALUES
        (1, 86, 10, 4, 'openai', 'anthropic/claude-sonnet-4-6', 'medium', 0, 'Tenant 1 Anthropic route'),
        (4, 86, 10, 4, 'openai', 'openai/gpt-5.5', 'high', 1, 'Tenant 4 OpenAI route')
    `);

    await db.run(`
      INSERT INTO workflow_task_routing_rules (tenant_id, workflow_id, project_id, workflow_type, task_type, status, agent_id, priority)
      VALUES (4, 10, 86, 'generic', 'backend', 'ready', 1, 5)
    `);

    const dispatchMock = jest.fn(async () => ({ runId: 'never-started' }));
    const runtime = mockRuntime(dispatchMock);
    // The wording is deliberately nothing the text matcher knows: only the code can classify it.
    (runtime.prepareAuthProfiles as jest.Mock).mockResolvedValue({
      ok: false,
      status: 'failed',
      providersSynced: [],
      runtimeAuthProvidersSynced: [],
      openclawAuthProvidersSynced: [],
      error: 'profile session is no longer valid',
      failureCode: 'sign_in_required',
    });
    mockedResolveRuntime.mockReturnValue(runtime);

    await runDispatcher(db, 86);
    let instance: { status: string; error: string | null; failure_code: string | null } | undefined;
    for (let attempt = 0; attempt < 100; attempt += 1) {
      instance = await db.get(`SELECT status, error, failure_code FROM job_instances LIMIT 1`);
      if (instance?.status === 'failed') break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }

    expect(dispatchMock).not.toHaveBeenCalled();
    expect(instance).toEqual({
      status: 'failed',
      error: 'Runtime credential preparation failed for openai: profile session is no longer valid',
      failure_code: 'sign_in_required',
    });
    expect(await db.value(`
      SELECT runs.run_failure_reason(status, error, runtime_end_error, lifecycle_handoff_status, runtime_end_source, failure_code)
      FROM job_instances LIMIT 1
    `)).toBe('sign_in_required');

    let note: { content: string } | undefined;
    for (let attempt = 0; attempt < 100 && !note; attempt += 1) {
      note = await db.get(`SELECT content FROM task_notes WHERE task_id = 382 AND content LIKE '%Dispatch startup failed%' ORDER BY id DESC LIMIT 1`);
      if (!note) await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(note?.content).toContain('Root cause assessment: the runtime CLI login is missing, expired or rejected');
    expect(note?.content).toContain('Next owner: PM/operator');
    expect(note?.content).toContain('Sign the runtime back in on the Agent HQ host');
  });


  it('makes task worktree authoritative for runtime cwd and repo-root metadata', async () => {
    const db = await setupTestDb();
    await seedProjectParents(db, { workflows: [{ id: 10, workflowType: 'generic' }] });
    await db.run(`
      INSERT INTO agents (id, tenant_id, job_title, project_id, job_instructions, enabled, timeout_seconds, model, skill_names, session_key, name, runtime_type, runtime_config, workspace_path, preferred_provider, repo_path, sort_rules)
      VALUES (1, 1, 'Backend Engineer', 86, 'Do the task', 1, 900, 'anthropic/claude-sonnet-4-6', '[]', 'agent:backend:main', 'Cinder', 'claude-code', '{"workingDirectory":"  /parent/workspace/../workspace-root  "}', '/parent/workspace', 'anthropic', '/repos/agent-hq', '[]')
    `);

    await db.run(`
      INSERT INTO tasks (id, tenant_id, title, description, status, priority, agent_id, project_id, task_type, workflow_id, created_at, story_points, updated_at)
      VALUES (375, 1, 'Fix worktree root handoff', 'Make worktree repo root authoritative', 'ready', 'high', 1, 86, 'backend', 10, '2026-04-28T20:00:00.000Z', 3, '2026-04-28T20:00:00.000Z')
    `);

    await db.run(`
      INSERT INTO workflow_task_routing_rules (tenant_id, workflow_id, project_id, workflow_type, task_type, status, agent_id, priority)
      VALUES (1, 10, 86, 'generic', 'backend', 'ready', 1, 5)
    `);

    const dispatchMock = jest.fn().mockResolvedValue({ runId: 'run-375' });
    mockedResolveRuntime.mockReturnValue(mockRuntime(dispatchMock));
    mockedGitHubIdentity.resolveGitHubIdentity.mockReturnValue({
      id: 7,
      identity: {
        githubUser: 'cinder-agent',
        gitAuthorName: 'Cinder',
        gitAuthorEmail: 'cinder@agenthq',
        token: 'secret-token',
      },
    });

    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);

    const { createTaskWorktree } = jest.requireMock('./worktreeManager') as { createTaskWorktree: jest.Mock };
    createTaskWorktree.mockReturnValue({
      created: true,
      workspacePath: '/Users/test/workspaces/task-375',
      branch: 'task-375-fix',
      error: null,
    });

    const result = await runDispatcher(db, 86);
    expect(result.dispatched).toBe(1);

    await waitForInstanceDispatchPersistence(db, 1);

    const runtimeParams = dispatchMock.mock.calls[0]?.[0];
    expect(runtimeParams).toMatchObject({
      workspaceRoot: '/parent/workspace',
      activeRepoRoot: '/Users/test/workspaces/task-375',
      pathMetadata: {
        pathMode: 'worktree',
        repoRootSource: 'worktree',
        workspaceRootSource: 'workspace',
        worktreeRoot: '/Users/test/workspaces/task-375',
        runtimeConfigWorkingDirectory: '/parent/workspace-root',
      },
    });
    expect(runtimeParams?.runtimeConfig).toMatchObject({ workingDirectory: '/Users/test/workspaces/task-375' });
    expect(runtimeParams?.message).toContain('## Active Workspace Context');
    expect(mockedGitHubIdentity.injectGitHubCredentials).toHaveBeenCalledWith(
      '/Users/test/workspaces/task-375',
      expect.objectContaining({ githubUser: 'cinder-agent' }),
    );
    // The credential env is built from the identity alone — it is process environment for the
    // whole run, not something scoped to a directory the agent has to read from.
    expect(mockedGitHubIdentity.buildGitHubCredentialEnv).toHaveBeenCalledWith(
      expect.objectContaining({
        identity: expect.objectContaining({ githubUser: 'cinder-agent' }),
      }),
    );
    // ...and it reaches the adapter as secretEnv, never inside runtime_config. Merging it into
    // runtime_config.env put a token in a field whose own validator rejects credentials, which
    // made every claude-code and codex dispatch throw before it could spawn.
    expect(runtimeParams?.secretEnv).toEqual({ GH_TOKEN: 'ghp-test-token' });
    expect((runtimeParams?.runtimeConfig as { env?: unknown })?.env).toBeUndefined();

    const dispatchedMessage = dispatchMock.mock.calls[0]?.[0]?.message as string;
    expect(dispatchedMessage).toContain('## Active Workspace Context');
    expect(dispatchedMessage).toContain('- **Path mode:** worktree');
    expect(dispatchedMessage).toContain('- **Active repo root:** /Users/test/workspaces/task-375');
    expect(dispatchedMessage).toContain('- **Workspace container root:** /parent/workspace');
    expect(dispatchedMessage).toContain('- **Task worktree:** /Users/test/workspaces/task-375');
    expect(dispatchedMessage).toContain('Start all file inspection, searches, edits, and git commands from the active repo root first.');
    expect(dispatchedMessage).toContain('Do not begin by probing the workspace container root for repo files when the active repo root differs.');
    expect(dispatchedMessage).toContain('Do not treat the workspace container root as the repo root when a task worktree or other active repo root is present.');

    const loggedMessages = logSpy.mock.calls.map(([message]) => String(message));
    expect(loggedMessages).toEqual(expect.arrayContaining([
      '[dispatcher] Instance #1 path resolution: mode=worktree activeRepoRoot=/Users/test/workspaces/task-375 workspaceRoot=/parent/workspace worktreePath=/Users/test/workspaces/task-375 runtimeConfigWorkingDirectory=/parent/workspace-root repoRootSource=worktree workspaceRootSource=workspace',
      '[dispatcher] Instance #1 runtime config handoff: mode=worktree workingDirectory=/Users/test/workspaces/task-375 activeRepoRoot=/Users/test/workspaces/task-375 workspaceRoot=/parent/workspace worktreePath=/Users/test/workspaces/task-375 runtimeConfigWorkingDirectory=/parent/workspace-root repoRootSource=worktree workspaceRootSource=workspace',
    ]));

    logSpy.mockRestore();

    const payloadSent = await db.get(`SELECT payload_sent FROM job_instances LIMIT 1`) as { payload_sent: string | null };
    expect(JSON.parse(payloadSent.payload_sent ?? '{}')).toEqual(expect.objectContaining({
      mode: 'runtime-dispatch',
      transport: 'ws.send',
    }));

    const instance = await db.get(`SELECT worktree_path FROM job_instances LIMIT 1`) as { worktree_path: string | null };
    expect(instance.worktree_path).toBe('/Users/test/workspaces/task-375');

    await teardownTestDb();
  });

  it('writes run context into the active worktree with consistent repo-root metadata', async () => {
    const db = await setupTestDb();
    await seedProjectParents(db, { workflows: [{ id: 10, workflowType: 'generic' }] });
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatcher-worktree-'));
    const workspaceRoot = path.join(tempRoot, 'workspace-root');
    const worktreeRoot = path.join(workspaceRoot, 'task-375');
    fs.mkdirSync(worktreeRoot, { recursive: true });

    try {
      await db.run(`
        INSERT INTO agents (id, tenant_id, job_title, project_id, job_instructions, enabled, timeout_seconds, model, skill_names, session_key, name, runtime_type, runtime_config, workspace_path, preferred_provider, repo_path, sort_rules)
        VALUES (1, 1, 'Backend Engineer', 86, 'Do the task', 1, 900, 'anthropic/claude-sonnet-4-6', '[]', 'agent:backend:main', 'Cinder', 'claude-code', '{"workingDirectory":"/stale/root"}', ?, 'anthropic', '/repos/agent-hq', '[]')
      `, workspaceRoot);

      await db.run(`
        INSERT INTO tasks (id, tenant_id, title, description, status, priority, agent_id, project_id, task_type, workflow_id, created_at, story_points, updated_at)
        VALUES (375, 1, 'Fix worktree root handoff', 'Make worktree repo root authoritative', 'ready', 'high', 1, 86, 'backend', 10, '2026-04-28T20:00:00.000Z', 3, '2026-04-28T20:00:00.000Z')
      `);

      await db.run(`
        INSERT INTO workflow_task_routing_rules (tenant_id, workflow_id, project_id, workflow_type, task_type, status, agent_id, priority)
        VALUES (1, 10, 86, 'generic', 'backend', 'ready', 1, 5)
      `);

      const dispatchMock = jest.fn().mockResolvedValue({ runId: 'run-375' });
      mockedResolveRuntime.mockReturnValue(mockRuntime(dispatchMock));

      const { createTaskWorktree } = jest.requireMock('./worktreeManager') as { createTaskWorktree: jest.Mock };
      createTaskWorktree.mockReturnValue({
        created: true,
        workspacePath: worktreeRoot,
        branch: 'task-375-fix',
        error: null,
      });

      const result = await runDispatcher(db, 86);
      expect(result.dispatched).toBeGreaterThanOrEqual(0);
      expect(result.errors).toEqual([]);

      await waitForInstanceDispatchPersistence(db, 1);

      const runContextPath = path.join(worktreeRoot, '.agent-hq-run-context.json');
      const runContext = JSON.parse(fs.readFileSync(runContextPath, 'utf-8')) as {
        workspace_root: string | null;
        active_repo_root: string | null;
        worktree_root: string | null;
      };

      expect(runContext).toEqual(expect.objectContaining({
        workspace_root: workspaceRoot,
        active_repo_root: worktreeRoot,
        worktree_root: worktreeRoot,
      }));

      expect(dispatchMock).toHaveBeenCalledWith(expect.objectContaining({
        workspaceRoot: workspaceRoot,
        activeRepoRoot: worktreeRoot,
        pathMetadata: {
          pathMode: 'worktree',
          repoRootSource: 'worktree',
          workspaceRootSource: 'workspace',
          worktreeRoot: worktreeRoot,
          runtimeConfigWorkingDirectory: '/stale/root',
        },
        runtimeConfig: expect.objectContaining({ workingDirectory: worktreeRoot }),
      }));
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true });
      await teardownTestDb();
    }
  });

  it('normalizes dispatch path inputs before making the worktree authoritative', async () => {
    const db = await setupTestDb();
    await seedProjectParents(db, { workflows: [{ id: 10, workflowType: 'generic' }] });
    await db.run(`
      INSERT INTO agents (id, tenant_id, job_title, project_id, job_instructions, enabled, timeout_seconds, model, skill_names, session_key, name, runtime_type, runtime_config, workspace_path, preferred_provider, repo_path, sort_rules)
      VALUES (1, 1, 'Backend Engineer', 86, 'Do the task', 1, 900, 'anthropic/claude-sonnet-4-6', '[]', 'agent:backend:main', 'Cinder', 'openclaw', '{"workingDirectory":"/parent/workspace"}', '/parent/workspace', 'anthropic', '/repos/agent-hq', '[]')
    `);

    await db.run(`
      INSERT INTO tasks (id, tenant_id, title, description, status, priority, agent_id, project_id, task_type, workflow_id, created_at, story_points, updated_at)
      VALUES (375, 1, 'Fix worktree root handoff', 'Make worktree repo root authoritative', 'ready', 'high', 1, 86, 'backend', 10, '2026-04-28T20:00:00.000Z', 3, '2026-04-28T20:00:00.000Z')
    `);

    await db.run(`
      INSERT INTO workflow_task_routing_rules (tenant_id, workflow_id, project_id, workflow_type, task_type, status, agent_id, priority)
      VALUES (1, 10, 86, 'generic', 'backend', 'ready', 1, 5)
    `);

    const dispatchMock = jest.fn().mockResolvedValue({ runId: 'run-375' });
    mockedResolveRuntime.mockReturnValue(mockRuntime(dispatchMock));

    const { createTaskWorktree } = jest.requireMock('./worktreeManager') as { createTaskWorktree: jest.Mock };
    createTaskWorktree.mockReturnValue({
      created: true,
      workspacePath: '/parent/workspace/task-375',
      branch: 'task-375-fix',
      error: null,
    });

    await runDispatcher(db, 86);
    await waitForInstanceDispatchPersistence(db, 1);

    expect(dispatchMock).toHaveBeenCalledWith(expect.objectContaining({
      workspaceRoot: '/parent/workspace',
      activeRepoRoot: '/parent/workspace/task-375',
      pathMetadata: {
        pathMode: 'worktree',
        repoRootSource: 'worktree',
        workspaceRootSource: 'workspace',
        worktreeRoot: '/parent/workspace/task-375',
        runtimeConfigWorkingDirectory: '/parent/workspace',
      },
      runtimeConfig: expect.objectContaining({
        workingDirectory: '/parent/workspace/task-375',
      }),
    }));

    await teardownTestDb();
  });

  it('surfaces worktree startup failures on the task instead of leaving it silently ready', async () => {
    jest.clearAllMocks();

    const db = await setupTestDb();
    await seedProjectParents(db, { workflows: [{ id: 10, workflowType: 'generic', name: 'Bugs' }] });

    await db.run(`
      INSERT INTO agents (id, tenant_id, job_title, project_id, job_instructions, enabled, timeout_seconds, session_key, name, runtime_type, workspace_path, repo_path, repo_access_mode, openclaw_agent_id, sort_rules)
      VALUES (1, 1, 'Ember', 86, 'Do the task', 1, 900, 'agent:ember:main', 'Ember', 'openclaw', '/parent/workspace', '/repos/agent-hq', 'worktree', 'ember-frontend', '[]')
    `);
    await db.run(`
      INSERT INTO tasks (id, tenant_id, title, description, status, priority, project_id, task_type, workflow_id, created_at, updated_at)
      VALUES (442, 1, 'Surface dispatcher failure', 'Task', 'ready', 'high', 86, 'frontend', 10, '2026-05-06T18:00:00.000Z', '2026-05-06T18:00:00.000Z')
    `);
    await db.run(`INSERT INTO workflow_task_routing_rules (tenant_id, workflow_id, project_id, workflow_type, task_type, status, agent_id, priority) VALUES (1, 10, 86, 'generic', 'frontend', 'ready', 1, 10)`);

    const { createTaskWorktree } = jest.requireMock('./worktreeManager') as { createTaskWorktree: jest.Mock };
    createTaskWorktree.mockReturnValue({
      created: false,
      workspacePath: null,
      branch: null,
      error: "fatal: 'origin' does not appear to be a git repository\nfatal: ambiguous argument 'origin/main': unknown revision",
    });

    await db.run(`
      INSERT INTO external_event_mappings (tenant_id, project_id, workflow_id, workflow_type, source, event_name, task_type, action_kind, action_target, apply_failure_detail, enabled, priority)
      VALUES (1, 86, 10, 'generic', 'agent_hq_dispatcher', 'dispatch_startup_failed', 'frontend', 'status', 'stalled', 1, 1, 100)
    `);

    const result = await runDispatcher(db, 86);
    expect(result.dispatched).toBe(0);
    expect(result.skipped).toBe(1);

    const task = await db.get(`SELECT status, agent_id, assigned_agent_id, routing_reason, failure_detail, previous_status, active_instance_id FROM tasks WHERE id = 442`) as Record<string, unknown>;
    expect(task.status).toBe('stalled');
    expect(task.agent_id).toBeNull();
    expect(task.assigned_agent_id).toBe(1);
    expect(task.active_instance_id).toBeNull();
    expect(String(task.failure_detail)).toContain('Dispatcher startup failure workflow event');
    expect(String(task.failure_detail)).toContain('Matched agent: Ember (#1)');
    expect(String(task.failure_detail)).toContain('Event: dispatch_startup_failed');
    expect(String(task.failure_detail)).toContain('repo setup / worktree creation');
    expect(String(task.routing_reason)).toContain('Rule: Ember (agent #1)');
    expect(task.previous_status).toBe('ready');

    const note = await db.get(`SELECT content FROM task_notes WHERE task_id = 442 ORDER BY id DESC LIMIT 1`) as { content: string };
    expect(note.content).toContain('Summary: Dispatch startup failed after routing matched Ember');
    expect(note.content).toContain('Failure or issue observed: Worktree creation failed for task #442');
    expect(note.content).toContain('Root cause assessment: repo configuration or checkout state');
    expect(note.content).toContain('Evidence: workflow_event=dispatch_startup_failed');
    expect(note.content).toContain('mapping=#1');
    expect(note.content).toContain('action=status→stalled');
    expect(note.content).toContain('Next owner: dev');

    const eventHistory = await db.all(`SELECT field, new_value FROM task_history WHERE task_id = 442 AND field LIKE 'workflow_event_%'`) as Array<{ field: string; new_value: string | null }>;
    expect(eventHistory).toEqual(expect.arrayContaining([
      expect.objectContaining({ field: 'workflow_event_source', new_value: 'agent_hq_dispatcher' }),
      expect.objectContaining({ field: 'workflow_event_name', new_value: 'dispatch_startup_failed' }),
      expect.objectContaining({ field: 'workflow_event_failure_category', new_value: 'repo setup / worktree creation' }),
      expect.objectContaining({ field: 'workflow_event_prior_status', new_value: 'ready' }),
      expect.objectContaining({ field: 'workflow_event_action_kind', new_value: 'status' }),
      expect.objectContaining({ field: 'workflow_event_action_target', new_value: 'stalled' }),
    ]));

    const notification = await db.get(`
      SELECT type, title, body, source, outlet, metadata_json
      FROM notification_records
      WHERE type = 'task_dispatch_startup_failed'
    `) as { type: string; title: string; body: string; source: string; outlet: string; metadata_json: string };
    expect(notification.title).toBe('Task #442 dispatch startup failed');
    expect(notification.body).toContain('Task: #442 Surface dispatcher failure');
    expect(notification.body).toContain('Project: Agent HQ');
    expect(notification.body).toContain('Workflow: Bugs');
    expect(notification.body).toContain('Matched agent: Ember (#1)');
    expect(notification.body).toContain('Routing reason: Priority: high | Created: 2026-05-06T18:00:00.000Z | Rule: Ember (agent #1)');
    expect(notification.body).toContain('Failure category: repo setup / worktree creation');
    expect(notification.body).toContain("Failure message: Worktree creation failed for task #442");
    expect(notification.body).toContain('Mapping: #1; action=status -> stalled');
    expect(notification.body).toContain('Status: ready -> stalled');
    expect(notification.body).toContain('Next action: Fix the repo setup for the matched route, then redispatch the task.');
    expect(notification.source).toBe('agent_hq_dispatcher');
    expect(notification.outlet).toBe('agent_hq');
    expect(JSON.parse(notification.metadata_json)).toEqual(expect.objectContaining({
      taskId: 442,
      matchedAgentId: 1,
      matchedAgentLabel: 'Ember',
      failureCategory: 'repo setup / worktree creation',
      mappingActionKind: 'status',
      mappingActionTarget: 'stalled',
      priorStatus: 'ready',
      resolvedStatus: 'stalled',
    }));
    expect(mockedTaskNotifications.notifyTaskStatusChange).toHaveBeenCalledWith(db, expect.objectContaining({
      taskId: 442,
      fromStatus: 'ready',
      toStatus: 'stalled',
      source: 'dispatcher',
    }));

    expect(mockedResolveRuntime).not.toHaveBeenCalled();
    await teardownTestDb();
  });

  it('records a startup failure notification when workflow mapping ignores the event and status stays ready', async () => {
    jest.clearAllMocks();

    const db = await setupTestDb();
    await seedProjectParents(db, { workflows: [{ id: 10, workflowType: 'dev', name: 'Enhancements' }] });
    await db.run(`
      INSERT INTO workflow_types (tenant_id, key, name, repo_required)
      VALUES (1, 'dev', 'Development', 1)
    `);

    await db.run(`
      INSERT INTO agents (id, tenant_id, job_title, project_id, job_instructions, enabled, timeout_seconds, session_key, name, runtime_type, workspace_path, repo_path, repo_access_mode, openclaw_agent_id, sort_rules)
      VALUES (1, 1, 'Cinder', 86, 'Do the task', 1, 900, 'agent:cinder:main', 'Cinder', 'openclaw', '/parent/workspace', '/repos/agent-hq', 'worktree', 'cinder-backend', '[]')
    `);
    await db.run(`
      INSERT INTO tasks (id, tenant_id, title, description, status, priority, project_id, task_type, workflow_id, created_at, updated_at)
      VALUES (932, 1, 'Notify operators when dispatch startup fails without a status change', 'Task', 'ready', 'high', 86, 'backend', 10, '2026-07-06T18:00:00.000Z', '2026-07-06T18:00:00.000Z')
    `);
    await db.run(`INSERT INTO workflow_task_routing_rules (tenant_id, workflow_id, project_id, workflow_type, task_type, status, agent_id, priority) VALUES (1, 10, 86, 'dev', 'backend', 'ready', 1, 10)`);
    await db.run(`
      INSERT INTO external_event_mappings (tenant_id, project_id, workflow_id, workflow_type, source, event_name, task_type, action_kind, action_target, apply_failure_detail, enabled, priority)
      VALUES (1, 86, 10, 'dev', 'agent_hq_dispatcher', 'dispatch_startup_failed', 'backend', 'ignore', NULL, 1, 1, 100)
    `);

    const { createTaskWorktree } = jest.requireMock('./worktreeManager') as { createTaskWorktree: jest.Mock };
    createTaskWorktree.mockReturnValue({
      created: false,
      workspacePath: null,
      branch: null,
      error: "fatal: ambiguous argument 'origin/main': unknown revision",
    });

    const first = await runDispatcher(db, 86);
    await db.run(`UPDATE tasks SET dispatched_at = NULL WHERE id = 932`);
    const second = await runDispatcher(db, 86);
    expect(first.dispatched).toBe(0);
    expect(first.skipped).toBe(1);
    expect(second.dispatched).toBe(0);
    expect(second.skipped).toBe(0);

    const task = await db.get(`SELECT status, failure_detail, previous_status FROM tasks WHERE id = 932`) as Record<string, unknown>;
    expect(task.status).toBe('ready');
    expect(task.previous_status).toBe('ready');
    expect(String(task.failure_detail)).toContain('Action: ignore');
    expect(String(task.failure_detail)).toContain('Message: Workflow-level repository configuration is required for repo-backed workflow dispatch');

    const notifications = await db.all(`
      SELECT title, body, source, outlet, metadata_json
      FROM notification_records
      WHERE type = 'task_dispatch_startup_failed'
      ORDER BY id
    `) as Array<{ title: string; body: string; source: string; outlet: string; metadata_json: string }>;
    expect(notifications).toHaveLength(1);
    expect(notifications[0].title).toBe('Task #932 dispatch startup failed');
    expect(notifications[0].body).toContain('Task: #932 Notify operators when dispatch startup fails without a status change');
    expect(notifications[0].body).toContain('Workflow: Enhancements');
    expect(notifications[0].body).toContain('Matched agent: Cinder (#1)');
    expect(notifications[0].body).toContain('Failure category: repo setup / worktree creation');
    expect(notifications[0].body).toContain('Failure message: Workflow-level repository configuration is required for repo-backed workflow dispatch');
    expect(notifications[0].body).toContain('Mapping: #1; action=ignore');
    expect(notifications[0].body).toContain('Status: ready (unchanged)');
    expect(notifications[0].body).toContain('Next action: Fix the repo setup for the matched route, then redispatch the task.');
    expect(notifications[0].source).toBe('agent_hq_dispatcher');
    expect(notifications[0].outlet).toBe('agent_hq');
    expect(JSON.parse(notifications[0].metadata_json)).toEqual(expect.objectContaining({
      taskId: 932,
      failureCategory: 'repo setup / worktree creation',
      mappingActionKind: 'ignore',
      mappingActionTarget: null,
      priorStatus: 'ready',
      resolvedStatus: 'ready',
    }));
    expect(mockedTaskNotifications.notifyTaskStatusChange).not.toHaveBeenCalled();
    expect(mockedResolveRuntime).not.toHaveBeenCalled();

    // A fallback route must not retry the same failed preparation immediately.
    await db.run(`INSERT INTO agents (id, tenant_id, name, session_key, enabled, project_id)
      VALUES (2, 1, 'Fallback', 'fallback', 1, 86)`);
    await db.run(`INSERT INTO workflow_task_routing_rules (tenant_id, workflow_id, project_id, workflow_type, task_type, status, agent_id, priority)
      VALUES (1, 10, 86, 'dev', 'backend', 'ready', 2, 5)`);

    // A permanent setup error holds immediately even if a fallback is available.
    expect(await db.value("SELECT dispatch_retry->>'hold' FROM tasks WHERE id = 932")).toBe('setup');
    for (let attempt = 3; attempt <= 6; attempt += 1) {
      await db.run("UPDATE tasks SET dispatched_at = '2000-01-01 00:00:00' WHERE id = 932");
      await runDispatcher(db, 86);
    }
    const retrying = await db.get<{ retry_count: number; paused_at: string | null; status: string }>(
      'SELECT retry_count, paused_at, status FROM tasks WHERE id = 932',
    );
    expect(retrying).toEqual({ retry_count: 1, status: 'ready', paused_at: null });
    // A second dispatcher pass must honor the persisted cooldown.
    expect((await runDispatcher(db, 86)).dispatched).toBe(0);
    expect((await db.get('SELECT count(*) AS n FROM task_notes WHERE task_id = 932') as { n: number }).n).toBe(1);

    await teardownTestDb();
  });

  it.each([
    { attemptsBefore: 0, mapping: 'absent' },
    { attemptsBefore: 2, mapping: 'absent' },
    { attemptsBefore: 2, mapping: 'ignore' },
    { attemptsBefore: 2, mapping: 'status' },
    { attemptsBefore: 3, mapping: 'ignore' },
    { attemptsBefore: 20, mapping: 'ignore' },
  ])('bounds retries with $mapping mapping after $attemptsBefore failures', async ({ attemptsBefore, mapping }) => {
    jest.clearAllMocks();

    const db = await setupTestDb();
    await seedProjectParents(db, { workflows: [{ id: 10, workflowType: 'generic', name: 'Bugs' }] });

    await db.run(`
      INSERT INTO agents (id, tenant_id, job_title, project_id, job_instructions, enabled, timeout_seconds, session_key, name, runtime_type, workspace_path, repo_path, repo_access_mode, openclaw_agent_id, sort_rules)
      VALUES (1, 1, 'Cinder', 86, 'Do the task', 1, 900, 'agent:agent-hq:cinder-platform-engineer:backend-engineer:main', 'Cinder', 'openclaw', '/parent/workspace', '/repos/agent-hq', 'worktree', 'cinder-backend', '[]')
    `);
    await db.run(`
      INSERT INTO tasks (id, tenant_id, title, description, status, priority, project_id, task_type, workflow_id, created_at, updated_at)
      VALUES (444, 1, 'Surface dispatcher failure', 'Task', 'ready', 'high', 86, 'backend', 10, '2026-05-06T18:00:00.000Z', '2026-05-06T18:00:00.000Z')
    `);
    await db.run(`INSERT INTO workflow_task_routing_rules (tenant_id, workflow_id, project_id, workflow_type, task_type, status, agent_id, priority) VALUES (1, 10, 86, 'generic', 'backend', 'ready', 1, 10)`);

    await db.run('UPDATE tasks SET retry_count = ? WHERE id = 444', attemptsBefore);
    if (mapping !== 'absent') {
      await db.run(`INSERT INTO external_event_mappings
        (tenant_id, project_id, workflow_id, workflow_type, source, event_name, task_type, action_kind, action_target, apply_failure_detail, enabled, priority)
        VALUES (1, 86, 10, 'generic', 'agent_hq_dispatcher', 'dispatch_startup_failed', 'backend', ?, ?, 1, 1, 100)`,
      mapping, mapping === 'status' ? 'ready' : null);
    }
    const expectedAttempts = attemptsBefore + 1;
    const held = expectedAttempts >= 4;

    const { createTaskWorktree } = jest.requireMock('./worktreeManager') as { createTaskWorktree: jest.Mock };
    createTaskWorktree.mockReturnValue({
      created: true,
      workspacePath: '/parent/workspace/task-444',
      branch: 'task-444-fix',
      error: null,
    });

    const dispatchMock = jest.fn().mockRejectedValue(new Error('Gateway connect timeout'));
    mockedResolveRuntime.mockReturnValue(mockRuntime(dispatchMock));

    const result = await runDispatcher(db, 86);
    expect(result.dispatched).toBe(1);
    await waitFor(async () => {
      const row = await db.get(`
        SELECT
          retry_count,
          active_instance_id,
          (SELECT COUNT(*) FROM task_notes WHERE task_id = 444) AS note_count,
          (SELECT COUNT(*) FROM notification_records WHERE type = 'task_dispatch_startup_failed') AS notification_count,
          (SELECT status FROM job_instances WHERE task_id = 444 ORDER BY id DESC LIMIT 1) AS instance_status,
          (SELECT error FROM job_instances WHERE task_id = 444 ORDER BY id DESC LIMIT 1) AS instance_error
        FROM tasks
        WHERE id = 444
      `) as {
        retry_count: number;
        active_instance_id: number | null;
        note_count: number;
        notification_count: number;
        instance_status: string | null;
        instance_error: string | null;
      };
      return row.retry_count === expectedAttempts
        && row.active_instance_id === null
        && Number(row.note_count) === 1
        && Number(row.notification_count) === (held ? 1 : 0)
        && row.instance_status === 'failed'
        && row.instance_error === 'Gateway connect timeout';
    }, 'all durable task #444 dispatch failure effects');

    // The notification is the final awaited persistence step in the detached
    // fireAgentRun failure path. Yield once more so that promise can return
    // before teardown truncates the shared PostgreSQL fixture tables.
    await new Promise<void>(resolve => setImmediate(resolve));

    const task = await db.get(`SELECT status, agent_id, assigned_agent_id, routing_reason, retry_count, failure_detail, previous_status, active_instance_id, paused_at, pause_reason FROM tasks WHERE id = 444`) as Record<string, unknown>;
    expect(task.status).toBe('ready');
    expect(task.agent_id).toBeNull();
    expect(task.assigned_agent_id).toBe(1);
    expect(task.active_instance_id).toBeNull();
    expect(task.retry_count).toBe(expectedAttempts);
    expect(task.paused_at).toBeNull();
    expect(task.pause_reason).toBeNull();
    expect(String(task.failure_detail)).toContain('Dispatcher startup failure workflow event');
    expect(String(task.failure_detail)).toContain('Matched agent: Cinder (#1)');
    expect(String(task.failure_detail)).toContain('runtime infrastructure');
    expect(String(task.routing_reason)).toContain('Rule: Cinder (agent #1)');
    expect(task.previous_status).toBe('ready');
    expect(dispatchMock).toHaveBeenCalledWith(expect.objectContaining({
      agentSlug: 'cinder-backend',
    }));

    const note = await db.get(`SELECT content FROM task_notes WHERE task_id = 444 ORDER BY id DESC LIMIT 1`) as { content: string };
    expect(note.content).toContain(`Summary: Dispatch startup failed after routing matched Cinder (attempt ${expectedAttempts})`);
    const delaySeconds = dispatchFailureBackoffSeconds(expectedAttempts);
    expect(delaySeconds).toBe(expectedAttempts === 1 ? 120 : 1800);
    expect(note.content).toContain(held ? 'Automatic dispatch is held for review' : `Automatic dispatch can retry after ${delaySeconds} seconds`);
    expect(note.content).toContain('Result: partial');
    expect(note.content).toContain('Evidence: workflow_event=dispatch_startup_failed');
    expect(note.content).toContain('legacy_outcome=infra_failed');
    expect(note.content).toContain('Next owner: PM/operator');

    const instance = await db.get(`SELECT status, error FROM job_instances WHERE task_id = 444 ORDER BY id DESC LIMIT 1`) as { status: string; error: string | null };
    expect(instance.status).toBe('failed');
    expect(instance.error).toBe('Gateway connect timeout');

    const failure = await db.get<{ dispatched_at: string }>('SELECT dispatched_at FROM tasks WHERE id = 444');
    const retryAt = parseTimestamp(failure!.dispatched_at)!.getTime() + delaySeconds * 1000;
    const clock = jest.spyOn(Date, 'now');
    try {
      clock.mockReturnValue(retryAt - 1);
      expect((await runDispatcher(db, 86)).dispatched).toBe(0);
      expect(dispatchMock).toHaveBeenCalledTimes(1);

      // Being due must never override an operator pause.
      clock.mockReturnValue(retryAt);
      await db.run("UPDATE tasks SET paused_at = ?, pause_reason = 'Operator investigation' WHERE id = 444", timestampFromEpochMs(retryAt));
      expect((await runDispatcher(db, 86)).dispatched).toBe(0);
      await db.run('UPDATE tasks SET paused_at = NULL, pause_reason = NULL WHERE id = 444');

      // An expired deadline cannot release a hold.
      expect(await db.value("SELECT dispatch_retry->>'hold' FROM tasks WHERE id = 444")).toBe(held ? 'retry_limit' : null);
      dispatchMock.mockResolvedValue({ runId: 'recovered-run-444' });
      expect((await runDispatcher(db, 86)).dispatched).toBe(held ? 0 : 1);
    } finally {
      clock.mockRestore();
    }
    if (!held) {
      const active = await db.value<number>('SELECT active_instance_id FROM tasks WHERE id = 444');
      await waitForInstanceDispatchPersistence(db, active!);
    }
    expect(await db.value('SELECT retry_count FROM tasks WHERE id = 444')).toBe(expectedAttempts);
    expect(dispatchMock).toHaveBeenCalledTimes(held ? 1 : 2);
    expect(await db.value('SELECT count(*) FROM job_instances WHERE task_id = 444')).toBe(held ? 1 : 2);
    await teardownTestDb();
  });

  it('does not dispatch a stalled task that lacks a matching workflow routing rule, even if agent_id is set', async () => {
    const db = await setupTestDb();
    await seedProjectParents(db, { workflows: [{ id: 10, workflowType: 'generic' }] });
    await db.run(`
      INSERT INTO agents (id, tenant_id, job_title, project_id, job_instructions, enabled, timeout_seconds, model, skill_names, session_key, name, runtime_type, runtime_config, workspace_path, preferred_provider, sort_rules)
      VALUES (2, 1, 'Beacon', 86, 'Do the task', 1, 900, 'openai/gpt-5.5', '[]', 'agent:beacon:main', 'Beacon', 'openclaw', '{}', '/tmp', 'openai-codex', '[]')
    `);

    await db.run(`
      INSERT INTO tasks (id, tenant_id, title, description, status, priority, agent_id, project_id, task_type, workflow_id, created_at, updated_at)
      VALUES (417, 1, 'Stalled task should not redispatch', 'Regression coverage', 'stalled', 'high', 2, 86, 'backend', 10, '2026-04-28T20:00:00.000Z', '2026-04-28T20:00:00.000Z')
    `);

    await db.run(`
      INSERT INTO workflow_task_routing_rules (tenant_id, workflow_id, project_id, workflow_type, task_type, status, agent_id, priority)
      VALUES (1, 10, 86, 'generic', 'backend', 'ready', 2, 5)
    `);

    const dispatchMock = jest.fn().mockResolvedValue({ runId: 'run-stalled-417' });
    mockedResolveRuntime.mockReturnValue(mockRuntime(dispatchMock));

    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);

    const result = await runDispatcher(db, 86);
    expect(result.dispatched).toBe(0);
    expect(result.skipped).toBeGreaterThan(0);
    expect(dispatchMock).not.toHaveBeenCalled();

    const instances = await db.get(`SELECT COUNT(*) as n FROM job_instances`) as { n: number };
    expect(instances.n).toBe(0);

    const taskRow = await db.get(`SELECT status, active_instance_id, agent_id FROM tasks WHERE id = 417`) as {
      status: string;
      active_instance_id: number | null;
      agent_id: number | null;
    };
    expect(taskRow).toEqual({
      status: 'stalled',
      active_instance_id: null,
      agent_id: 2,
    });

    expect(logSpy).toHaveBeenCalledWith(
      '[dispatcher] Task #417 not dispatched: no matching routing rule for workflow_id=10 status=stalled task_type=backend'
    );

    logSpy.mockRestore();
    await teardownTestDb();
  });

  it('dispatchInstance passes routed thinking_level into runtime dispatch', async () => {
    const db = await setupTestDb();
    await seedProjectParents(db, { workflows: [{ id: 10, workflowType: 'generic' }] });
    await db.run(`
      INSERT INTO agents (id, tenant_id, name, session_key, project_id, job_title, job_instructions)
      VALUES (1, 1, 'Cinder', 'agent:cinder:main', 86, 'Backend Engineer', 'Do the task')
    `);
    await db.run(`
      INSERT INTO tasks (id, tenant_id, title, project_id, workflow_id, task_type, story_points)
      VALUES (382, 1, 'Add thinking routing', 86, 10, 'backend', 6)
    `);
    await db.run(`
      INSERT INTO job_instances (id, tenant_id, agent_id, task_id, status, created_at)
      VALUES (11, 1, 1, 382, 'queued', '2026-04-28T20:00:00.000Z')
    `);
    await db.run('UPDATE tasks SET active_instance_id = 11 WHERE id = 382');

    await db.run(`
      INSERT INTO story_point_model_routing (tenant_id, project_id, workflow_id, max_points, provider, model, thinking_level, label)
      VALUES (1, 86, 10, 8, NULL, 'openai/gpt-5.5', 'adaptive', 'deeper route')
    `);

    const dispatchMock = jest.fn().mockResolvedValue({ runId: 'run-456' });
    mockedResolveRuntime.mockReturnValue(mockRuntime(dispatchMock));

    const dispatcherModule = jest.requireActual('./dispatcher') as typeof import('./dispatcher');
    const getDbSpy = jest.spyOn(require('../db/client'), 'getDb').mockReturnValue(db);

    try {
      await dispatchInstance({
        instanceId: 11,
        agentId: 1,
        sessionKey: 'hook:atlas:jobrun:11',
        jobTitle: 'Backend Engineer',
        message: 'Run the task',
        storyPoints: 6,
        projectId: 86,
        workflowId: 10,
        model: null,
        timeoutSeconds: 900,
        runtimeType: 'openclaw',
        runtimeConfig: '{}',
      });
    } finally {
      getDbSpy.mockRestore();
    }

    expect(dispatchMock).toHaveBeenCalledWith(expect.objectContaining({
      model: 'openai/gpt-5.5',
      thinking: 'adaptive',
    }));

    await teardownTestDb();
  });

  /** Runs one dispatchInstance for agent 1 and returns the thinking level recorded on the run. */
  async function recordedThinkingFor(
    db: Db,
    runtime: { runtimeType: string; runtimeConfig: string },
    rule: { thinking_level: string } | null,
  ): Promise<string | null> {
    await seedProjectParents(db, { workflows: [{ id: 10, workflowType: 'generic' }] });
    await db.run(`
      INSERT INTO agents (id, tenant_id, name, session_key, project_id, job_title, job_instructions)
      VALUES (1, 1, 'Cinder', 'agent:cinder:main', 86, 'Backend Engineer', 'Do the task')
    `);
    await db.run(`
      INSERT INTO tasks (id, tenant_id, title, project_id, workflow_id, task_type, story_points)
      VALUES (382, 1, 'Record thinking', 86, 10, 'backend', 2)
    `);
    await db.run(`
      INSERT INTO job_instances (id, tenant_id, agent_id, task_id, status, created_at)
      VALUES (11, 1, 1, 382, 'queued', '2026-04-28T20:00:00.000Z')
    `);
    await db.run('UPDATE tasks SET active_instance_id = 11 WHERE id = 382');
    if (rule) {
      await db.run(`
        INSERT INTO story_point_model_routing (tenant_id, project_id, workflow_id, max_points, provider, model, thinking_level, label)
        VALUES (1, 86, 10, 8, NULL, 'openai/gpt-5.5', ?, 'routed')
      `, rule.thinking_level);
    }
    mockedResolveRuntime.mockReturnValue(mockRuntime(jest.fn().mockResolvedValue({ runId: 'run-789' })));
    const getDbSpy = jest.spyOn(require('../db/client'), 'getDb').mockReturnValue(db);
    try {
      await dispatchInstance({
        instanceId: 11,
        agentId: 1,
        sessionKey: 'hook:atlas:jobrun:11',
        jobTitle: 'Backend Engineer',
        message: 'Run the task',
        storyPoints: 2,
        projectId: 86,
        workflowId: 10,
        model: 'openai/gpt-5.5',
        timeoutSeconds: 900,
        ...runtime,
      }).catch(() => undefined); // Only the recorded level matters here, not the rest of the launch.
    } finally {
      getDbSpy.mockRestore();
    }
    return await db.value(`SELECT effective_thinking_level FROM job_instances WHERE id = 11`) as string | null;
  }

  it('records the agent reasoning effort for a Codex run that no rule sets a level for', async () => {
    const db = await setupTestDb();
    expect(await recordedThinkingFor(db, { runtimeType: 'codex', runtimeConfig: '{"reasoningEffort":"high"}' }, null)).toBe('high');
    await teardownTestDb();
  });

  it('records the rule level for a Codex run when the rule sets one', async () => {
    const db = await setupTestDb();
    expect(await recordedThinkingFor(db, { runtimeType: 'codex', runtimeConfig: '{"reasoningEffort":"high"}' }, { thinking_level: 'low' })).toBe('low');
    await teardownTestDb();
  });

  it('records the agent effort for a Claude Code run, which does not take the rule level', async () => {
    const db = await setupTestDb();
    expect(await recordedThinkingFor(db, { runtimeType: 'claude-code', runtimeConfig: '{"effort":"medium"}' }, { thinking_level: 'low' })).toBe('medium');
    await teardownTestDb();
  });
});

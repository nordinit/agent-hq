import express from 'express';
import fs from 'fs';
import os from 'os';
import path from 'path';
import type { Server } from 'http';
import { getDb } from '../db/client';
import { setupTestDb, teardownTestDb } from '../db/testDb';
import projectFilesRouter from './project-files';
import workflowFilesRouter from './workflow-files';

const ORIGINAL = {
  project: process.env.AGENT_HQ_PROJECT_UPLOADS_DIR,
  workflow: process.env.AGENT_HQ_WORKFLOW_UPLOADS_DIR,
};

function restoreEnv(name: string, value: string | undefined): void {
  if (value == null) delete process.env[name];
  else process.env[name] = value;
}

type FileBody = { id: number; folder: string; path: string; original_name: string; workflow_id: number | null; current_version: number; new_version?: boolean; scope: string };

describe('project file folders', () => {
  let tempDir: string;
  let server: Server | null = null;
  let base = '';

  beforeEach(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'file-folders-'));
    process.env.AGENT_HQ_PROJECT_UPLOADS_DIR = path.join(tempDir, 'projects');
    process.env.AGENT_HQ_WORKFLOW_UPLOADS_DIR = path.join(tempDir, 'workflows');
    await setupTestDb();
    const db = getDb();
    await db.run(`INSERT INTO tenants (id, name, slug, is_default) VALUES (101, 'One', 'one', 1), (202, 'Two', 'two', 0) ON CONFLICT DO NOTHING`);
    await db.run(`INSERT INTO projects (id, tenant_id, name) VALUES (700, 101, 'One'), (701, 101, 'Other'), (800, 202, 'Two')`);
    await db.run(`INSERT INTO workflows (id, tenant_id, project_id, name) VALUES (71, 101, 700, 'Sales'), (72, 101, 700, 'Intake'), (73, 101, 701, 'Elsewhere')`);
    await db.run(
      `INSERT INTO app_settings (key, value) VALUES ('default_tenant_id', '101'), ('active_tenant_id', '101')
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    );
    const app = express();
    app.use(express.json());
    app.use('/api/v1/projects/:id/files', projectFilesRouter);
    app.use('/api/v1/projects/:projectId/workflows/:workflowId/files', workflowFilesRouter);
    await new Promise<void>((resolve) => {
      server = app.listen(0, '127.0.0.1', () => {
        const address = server?.address();
        if (!address || typeof address === 'string') throw new Error('Failed to bind test server');
        base = `http://127.0.0.1:${address.port}/api/v1/projects`;
        resolve();
      });
    });
  });

  afterEach(async () => {
    await new Promise<void>((resolve, reject) => {
      if (!server) return resolve();
      server.close((err) => err ? reject(err) : resolve());
    });
    server = null;
    await teardownTestDb();
    restoreEnv('AGENT_HQ_PROJECT_UPLOADS_DIR', ORIGINAL.project);
    restoreEnv('AGENT_HQ_WORKFLOW_UPLOADS_DIR', ORIGINAL.workflow);
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  async function upload(area: string, name: string, content: string, folder?: string) {
    const form = new FormData();
    form.append('file', new Blob([content], { type: 'text/plain' }), name);
    if (folder !== undefined) form.append('folder', folder);
    const res = await fetch(`${base}/${area}/files`, { method: 'POST', body: form });
    return { status: res.status, body: await res.json() as FileBody & { error?: string; code?: string } };
  }
  async function json(method: string, url: string, body?: unknown) {
    const res = await fetch(`${base}/${url}`, {
      method,
      headers: { 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: res.status, body: await res.json() as Record<string, any> };
  }
  const paths = async (area: string, query = '') =>
    ((await json('GET', `${area}/files${query}`)).body as unknown as FileBody[]).map((file) => file.path);

  it('keeps files in folders and adds a version when a name is uploaded again', async () => {
    const first = await upload('700', 'Plan.md', 'one', 'Research/Leads');
    expect(first.status).toBe(201);
    expect(first.body).toMatchObject({ folder: 'Research/Leads', path: 'Research/Leads/Plan.md', workflow_id: null, scope: 'project', current_version: 1 });

    // Same name, other case, other folder spelling: the same file, one version later.
    const again = await upload('700', 'plan.md', 'two', 'research/leads');
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({ id: first.body.id, path: 'Research/Leads/Plan.md', current_version: 2, new_version: true });
    expect(await (await fetch(`${base}/700/files/${first.body.id}/download`)).text()).toBe('two');

    await upload('700', 'notes.txt', 'top');
    expect(await paths('700')).toEqual(['notes.txt', 'Research/Leads/Plan.md']);
    expect(await paths('700', '?folder=Research')).toEqual([]);
    expect(await paths('700', '?folder=research&recursive=true')).toEqual(['Research/Leads/Plan.md']);
    expect(await paths('700', `?path=${encodeURIComponent('RESEARCH/leads/PLAN.md')}`)).toEqual(['Research/Leads/Plan.md']);

    const folders = await json('GET', '700/files/folders');
    expect(folders.body.folders.map((f: { path: string; file_count: number }) => [f.path, f.file_count])).toEqual([['Research', 0], ['Research/Leads', 1]]);
    expect(folders.body.workflows.map((w: { name: string }) => w.name)).toEqual(['Intake', 'Sales']);

    // A replacement keeps the file's name and place.
    const form = new FormData();
    form.append('file', new Blob(['three'], { type: 'text/plain' }), 'renamed-upload.md');
    const replaced = await fetch(`${base}/700/files/${first.body.id}`, { method: 'PUT', body: form });
    expect(await replaced.json()).toMatchObject({ path: 'Research/Leads/Plan.md', current_version: 3 });
  });

  it('refuses unsafe paths and the reserved Workflows folder at the project top level', async () => {
    for (const folder of ['../up', 'a/./b', 'back\\slash']) {
      expect((await upload('700', 'x.txt', 'x', folder)).status).toBe(400);
    }
    expect((await upload('700', 'x.txt', 'x', 'workflows/mine')).body.code).toBe('reserved_folder');
    expect((await json('POST', '700/files/folders', { path: 'Workflows' })).status).toBe(400);
    // Inside a workflow folder the name is free.
    expect((await upload('700/workflows/71', 'x.txt', 'x', 'workflows')).status).toBe(201);
  });

  it('creates, renames and deletes folders with their contents', async () => {
    expect((await json('POST', '700/files/folders', { path: 'Empty/Deeper' })).status).toBe(201);
    expect((await json('POST', '700/files/folders', { path: 'empty/deeper' })).status).toBe(200);
    const a = await upload('700', 'a.txt', 'a', 'Docs');
    await upload('700', 'b.txt', 'b', 'Docs/Old');
    await upload('700', 'c.txt', 'c', 'Docsy');

    expect((await json('PATCH', '700/files/folders', { path: 'Docs', new_path: 'Docs/Inside' })).status).toBe(400);
    expect((await json('PATCH', '700/files/folders', { path: 'Docs', new_path: 'Empty' })).status).toBe(409);
    const renamed = await json('PATCH', '700/files/folders', { path: 'docs', new_path: 'Archive/2026' });
    expect(renamed).toMatchObject({ status: 200, body: { path: 'Archive/2026', files_moved: 2 } });
    expect(await paths('700')).toEqual(['Archive/2026/a.txt', 'Archive/2026/Old/b.txt', 'Docsy/c.txt']);
    expect((await json('GET', `700/files/${a.body.id}`)).body).toMatchObject({ folder: 'Archive/2026' });

    const blobs = fs.readdirSync(path.join(tempDir, 'projects', '700')).length;
    const deleted = await json('DELETE', `700/files/folders?path=${encodeURIComponent('Archive')}`);
    expect(deleted).toMatchObject({ status: 200, body: { files_deleted: 2, folders_deleted: 3 } });
    expect(fs.readdirSync(path.join(tempDir, 'projects', '700')).length).toBe(blobs - 2);
    expect(await paths('700')).toEqual(['Docsy/c.txt']);
    expect((await json('DELETE', '700/files/folders?path=Archive')).status).toBe(404);
  });

  it('moves files between folders and between the project and its workflow folders', async () => {
    const file = await upload('700', 'brief.md', 'brief', 'Inbox');
    await upload('700', 'brief.md', 'other', 'Done');

    expect((await json('PATCH', `700/files/${file.body.id}`, { folder: 'done' })).status).toBe(409);
    const renamed = await json('PATCH', `700/files/${file.body.id}`, { folder: 'Done', name: 'brief-v2.md' });
    expect(renamed.body).toMatchObject({ path: 'Done/brief-v2.md', current_version: 1 });

    const intoWorkflow = await json('PATCH', `700/files/${file.body.id}`, { workflow_id: 71, folder: 'Specs' });
    expect(intoWorkflow.body).toMatchObject({ workflow_id: 71, path: 'Specs/brief-v2.md', scope: 'workflow' });
    expect((await json('GET', `700/files/${file.body.id}`)).status).toBe(404);
    expect(await paths('700/workflows/71')).toEqual(['Specs/brief-v2.md']);
    expect((await json('GET', '700/workflows/71/files/folders')).body).toEqual({
      folders: [expect.objectContaining({ path: 'Specs', file_count: 1 })],
    });

    // Another workflow of the same project; never one of another project.
    expect((await json('PATCH', `700/workflows/71/files/${file.body.id}`, { workflow_id: 73 })).status).toBe(404);
    const across = await json('PATCH', `700/workflows/71/files/${file.body.id}`, { workflow_id: 72 });
    expect(across.body).toMatchObject({ workflow_id: 72, path: 'brief-v2.md' });
    const back = await json('PATCH', `700/workflows/72/files/${file.body.id}`, { workflow_id: null });
    expect(back.body).toMatchObject({ workflow_id: null, path: 'brief-v2.md', scope: 'project' });

    const history = await json('GET', `700/files/${file.body.id}/versions`);
    expect(history.body).toHaveLength(1);
  });

  it('keeps each tenant to its own files', async () => {
    const file = await upload('700', 'secret.txt', 'one', 'Private');
    await getDb().run(`UPDATE app_settings SET value = '202' WHERE key = 'active_tenant_id'`);
    expect((await json('GET', '700/files/folders')).status).toBe(404);
    expect((await json('PATCH', `700/files/${file.body.id}`, { name: 'x.txt' })).status).toBe(404);
    expect((await json('DELETE', '700/files/folders?path=Private')).status).toBe(404);
    expect((await json('PATCH', `800/files/${file.body.id}`, { name: 'x.txt' })).status).toBe(404);
  });
});

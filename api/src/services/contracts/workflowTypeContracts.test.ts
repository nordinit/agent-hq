import fs from 'fs';
import os from 'os';
import path from 'path';
import type { Db } from '../../db/adapter/types';
import { setupTestDb, teardownTestDb } from '../../db/testDb';
import { getShippedContractRoot, readWorkflowTypeContractTemplate } from './templateStore';
import {
  deleteWorkflowTypeContract,
  findWorkflowType,
  importContractFilesOnce,
  resolveWorkflowTypeContract,
  saveWorkflowTypeContract,
} from './workflowTypeContracts';

const originalRoot = process.env.AGENT_CONTRACT_ROOT;
let root: string;
let db: Db;

async function type(tenantId: number, key: string) {
  await db.run(
    `INSERT INTO workflow_types (tenant_id, key, name, description, is_system) VALUES (?, ?, ?, '', 0)
     ON CONFLICT (tenant_id, key) DO NOTHING`,
    tenantId, key, key.toUpperCase(),
  );
  return (await findWorkflowType(db, tenantId, key))!;
}

beforeEach(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'type-contracts-'));
  process.env.AGENT_CONTRACT_ROOT = root;
  fs.writeFileSync(path.join(root, 'generic.md'), 'installation generic {{taskId}}');
  fs.writeFileSync(path.join(root, 'dev.md'), 'installation dev {{taskId}}');
  db = await setupTestDb();
  await db.run(`INSERT INTO tenants (id, name, slug, is_default) VALUES (1, 'One', 'one', 1), (2, 'Two', 'two', 0) ON CONFLICT DO NOTHING`);
});

afterEach(async () => {
  await teardownTestDb();
  if (originalRoot == null) delete process.env.AGENT_CONTRACT_ROOT;
  else process.env.AGENT_CONTRACT_ROOT = originalRoot;
  fs.rmSync(root, { recursive: true, force: true });
});

describe('workflow type contracts', () => {
  it('keeps one tenant\'s contract away from another tenant\'s type with the same key', async () => {
    const devOne = await type(1, 'dev');
    await type(2, 'dev');
    await saveWorkflowTypeContract(db, devOne, 'tenant one dev', 'user:1');

    await expect(resolveWorkflowTypeContract(db, 1, 'dev')).resolves.toMatchObject({
      content: 'tenant one dev', source: 'workflow_type', inheritedFrom: null, updatedBy: 'user:1',
    });
    await expect(resolveWorkflowTypeContract(db, 2, 'dev')).resolves.toMatchObject({
      content: 'installation dev {{taskId}}', source: 'default', inheritedFrom: null,
    });
  });

  it('falls back to the default for the key, then generic, and back again on delete', async () => {
    const ops = await type(1, 'ops');
    await expect(resolveWorkflowTypeContract(db, 1, 'ops')).resolves.toMatchObject({
      content: 'installation generic {{taskId}}', source: 'default', inheritedFrom: 'generic',
    });
    await saveWorkflowTypeContract(db, ops, 'ops v1', 'operator');
    await saveWorkflowTypeContract(db, ops, 'ops v2', 'operator');
    await expect(resolveWorkflowTypeContract(db, 1, 'ops')).resolves.toMatchObject({ content: 'ops v2' });

    await expect(deleteWorkflowTypeContract(db, ops)).resolves.toBe(true);
    await expect(deleteWorkflowTypeContract(db, ops)).resolves.toBe(false);
    await expect(resolveWorkflowTypeContract(db, 1, 'ops')).resolves.toMatchObject({ source: 'default' });
  });

  it('goes away with its workflow type', async () => {
    const ops = await type(1, 'ops');
    await saveWorkflowTypeContract(db, ops, 'ops contract', 'operator');
    await db.run('DELETE FROM workflow_types WHERE id = ?', ops.id);
    await expect(db.get('SELECT 1 FROM workflow_type_contracts WHERE workflow_type_id = ?', ops.id)).resolves.toBeUndefined();
  });

  it('imports the files each existing type was using, once, and leaves shipped defaults alone', async () => {
    const shipped = readWorkflowTypeContractTemplate('lead_generation', getShippedContractRoot());
    fs.writeFileSync(path.join(root, 'lead_generation.md'), shipped.content);
    const devOne = await type(1, 'dev');
    const opsTwo = await type(2, 'ops');
    const leads = await type(1, 'lead_generation');
    const kept = await type(1, 'kept');
    await saveWorkflowTypeContract(db, kept, 'already its own', 'user:7');

    await expect(importContractFilesOnce(db)).resolves.toBe(2);
    await expect(resolveWorkflowTypeContract(db, 1, 'dev')).resolves.toMatchObject({
      content: 'installation dev {{taskId}}', source: 'workflow_type', updatedBy: `import:${path.join(root, 'dev.md')}`,
    });
    await expect(resolveWorkflowTypeContract(db, 2, 'ops')).resolves.toMatchObject({
      content: 'installation generic {{taskId}}', source: 'workflow_type',
    });
    // Identical to what ships with the code: keeps following the shipped default.
    await expect(db.get('SELECT 1 FROM workflow_type_contracts WHERE workflow_type_id = ?', leads.id)).resolves.toBeUndefined();
    await expect(resolveWorkflowTypeContract(db, 1, 'kept')).resolves.toMatchObject({ content: 'already its own' });

    // Later file edits and later deletes are not undone by a restart.
    await deleteWorkflowTypeContract(db, devOne);
    fs.writeFileSync(path.join(root, 'generic.md'), 'edited later');
    await expect(importContractFilesOnce(db)).resolves.toBe(0);
    await expect(resolveWorkflowTypeContract(db, 1, 'dev')).resolves.toMatchObject({ source: 'default' });
    await expect(resolveWorkflowTypeContract(db, 2, 'ops')).resolves.toMatchObject({ content: 'installation generic {{taskId}}' });
    expect(opsTwo.tenant_id).toBe(2);
  });
});

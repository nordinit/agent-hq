import { readFileSync } from 'node:fs';
import path from 'node:path';
import { POSTGRES_MIGRATION_DIRS } from './pg/migrationDirs';
import { setupTestDb, teardownTestDb } from './testDb';

afterEach(teardownTestDb);

test('the external identity migration preserves existing credentials, IDs and consent eligibility', async () => {
  const db = await setupTestDb();
  const migration = readFileSync(path.join(POSTGRES_MIGRATION_DIRS[0], '65-external-agent-identities.sql'), 'utf8');
  await db.withTransaction(async tx => {
    await tx.exec('SAVEPOINT before_legacy_migration');
    // Recreate the pre-65 schema without the projection added in migration 85.
    await tx.exec('DROP VIEW IF EXISTS core.integrations');
    await tx.exec('ALTER TABLE agents DROP COLUMN agent_kind, DROP COLUMN oauth_selectable');
    await tx.run("INSERT INTO tenants (id,name,slug) VALUES (1,'Workspace','workspace')");
    await tx.run("INSERT INTO projects (id,tenant_id,name) VALUES (99,1,'Agency')");
    await tx.run(`INSERT INTO agents (id,tenant_id,project_id,name,role,session_key,enabled) VALUES
      (1,1,99,'Mobile','Remote MCP client','a',1), (2,1,99,'CRM','Service login','b',1),
      (3,1,99,'Attachment Storage','Remote MCP client','c',0), (4,1,99,'Miles','Sales Manager','d',1),
      (5,1,99,'Known client','Remote MCP client','e',1)`);
    await tx.run("UPDATE agents SET model='explicit-model' WHERE id=5");
    await tx.run("UPDATE agents SET runtime_type='codex' WHERE id=4");
    await tx.run("INSERT INTO mcp_api_keys (id,agent_id,tenant_id,name,key_prefix,key_hash,role) VALUES (11,2,1,'CRM key','test','fixture','scoped')");
    await tx.exec(migration);
    expect(await tx.all('SELECT id,agent_kind,oauth_selectable,runtime_type,enabled FROM agents ORDER BY id')).toEqual([
      { id: 1, agent_kind: 'external', oauth_selectable: true, runtime_type: null, enabled: 1 },
      { id: 2, agent_kind: 'external', oauth_selectable: false, runtime_type: null, enabled: 1 },
      { id: 3, agent_kind: 'external', oauth_selectable: true, runtime_type: null, enabled: 0 },
      { id: 4, agent_kind: 'managed', oauth_selectable: false, runtime_type: 'codex', enabled: 1 },
      { id: 5, agent_kind: 'external', oauth_selectable: true, runtime_type: 'openclaw', enabled: 1 },
    ]);
    expect(await tx.value('SELECT model FROM agents WHERE id=5')).toBe('explicit-model');
    expect(await tx.get('SELECT agent_id,enabled,key_hash FROM mcp_api_keys WHERE id=11'))
      .toEqual({ agent_id: 2, enabled: 1, key_hash: 'fixture' });
    await tx.exec('ROLLBACK TO SAVEPOINT before_legacy_migration');
  });
});

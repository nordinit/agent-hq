#!/usr/bin/env node
/** Exercise representative queries on a disposable, populated Agent HQ database. */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const connectionString = process.argv[2] || process.env.AGENT_HQ_TEST_PG_URL;
if (!connectionString) {
  console.error('Set AGENT_HQ_TEST_PG_URL or pass a PostgreSQL URL as the first argument.');
  process.exit(1);
}

const require = createRequire(new URL('../../api/package.json', import.meta.url));
require('tsx/cjs');
const { Pool } = require('pg');
const { PostgresAdapter } = require('./src/db/adapter/PostgresAdapter.ts');
const { PG_CONNECTION_OPTIONS } = require('./src/db/pg/schemas.ts');
const pool = new Pool({ connectionString, options: PG_CONNECTION_OPTIONS });
const db = new PostgresAdapter(pool);
let checks = 0;
let failures = 0;

async function check(name, fn) {
  checks++;
  try {
    const detail = await fn();
    console.log(`  ok    ${name}${detail ? `  (${detail})` : ''}`);
  } catch (err) {
    failures++;
    console.error(`  FAIL  ${name}\n        ${err.message}`);
  }
}

async function withRollback(probe) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    try {
      return await probe(client);
    } finally {
      await client.query('ROLLBACK');
    }
  } finally {
    client.release();
  }
}

async function main() {
  console.log('Checking the Agent HQ PostgreSQL schema and data.');

  await check('workflows table exists and has rows', async () => {
    const rows = await db.all(`SELECT COUNT(*)::int AS c FROM workflows`);
    if (!rows[0].c) throw new Error('workflows is empty');
    return `${rows[0].c} workflows`;
  });

  await check('tasks.workflow_id resolves and joins to workflows', async () => {
    const rows = await db.all(`
      SELECT COUNT(*)::int AS c
      FROM tasks t JOIN workflows s ON s.id = t.workflow_id
    `);
    return `${rows[0].c} tasks joined`;
  });

  await check('agents current columns are queryable', async () => {
    const rows = await db.all(`SELECT COUNT(*)::int AS c FROM agents WHERE job_title IS NOT NULL`);
    return `${rows[0].c} agents with a job title`;
  });

  await check('positional parameters translate', async () => {
    const rows = await db.all(`SELECT id, title FROM tasks WHERE status = ? LIMIT ?`, 'done', 3);
    return `${rows.length} rows`;
  });

  await check('the dispatcher-style claim query runs', async () => {
    const rows = await db.all(`
      SELECT t.id, t.title, t.priority, t.status
        FROM tasks t
       WHERE t.status = ? AND t.workflow_id IS NOT NULL
       ORDER BY CASE t.priority WHEN 'high' THEN 0 WHEN 'medium' THEN 1 ELSE 2 END, t.id
       LIMIT 5`, 'todo');
    return `${rows.length} candidate task(s)`;
  });

  await check('aggregate + GROUP BY over the current schema', async () => {
    const rows = await db.all(`
      SELECT s.id, s.name, COUNT(t.id)::int AS task_count
        FROM workflows s LEFT JOIN tasks t ON t.workflow_id = s.id
       GROUP BY s.id, s.name
       ORDER BY task_count DESC
       LIMIT 5`);
    return `top workflow has ${rows[0]?.task_count ?? 0} tasks`;
  });

  await check('string_agg aggregation', async () => {
    const rows = await db.all(`
      SELECT string_agg(DISTINCT status, ',') AS statuses FROM tasks`);
    return rows[0].statuses?.slice(0, 60) ?? '(none)';
  });

  await check('NULL-safe comparison (IS NOT DISTINCT FROM)', async () => {
    // PostgreSQL rejects a bound parameter after a bare IS; application SQL uses the
    // native null-safe operator.
    const rows = await db.all(
      `SELECT COUNT(*)::int AS c FROM tasks WHERE agent_id IS NOT DISTINCT FROM ?`, null);
    return `${rows[0].c} unassigned`;
  });

  await check('large transcript table is readable', async () => {
    const rows = await db.all(`SELECT COUNT(*)::int AS c FROM chat_messages`);
    return `${rows[0].c} messages`;
  });

  await check('count NULL and empty task descriptions', async () => {
    const rows = await db.all(`
      SELECT COUNT(*) FILTER (WHERE description IS NULL)::int  AS nulls,
             COUNT(*) FILTER (WHERE description = '')::int     AS empties
        FROM tasks`);
    return `null=${rows[0].nulls} empty=${rows[0].empties}`;
  });

  await check('identity sequences advance past the loaded data', async () => {
    // Restoring explicit IDs can leave a sequence behind its table.
    const columns = await db.all(`
      SELECT format('%I.%I', n.nspname, c.relname) AS relation, quote_ident(a.attname) AS column_name,
             pg_get_serial_sequence(format('%I.%I', n.nspname, c.relname), a.attname) AS sequence
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        JOIN pg_attribute a ON a.attrelid = c.oid AND a.attidentity <> ''
       WHERE n.nspname = ANY(current_schemas(false)) AND c.relkind = 'r'
       ORDER BY 1`);

    const behind = [];
    assert.ok(columns.length, 'no identity columns found');
    for (const { relation, column_name, sequence } of columns) {
      assert.ok(sequence, `missing identity sequence for ${relation}.${column_name}`);
      const { next_value, max_id } = await db.get(`
        SELECT CASE WHEN is_called THEN last_value + 1 ELSE last_value END AS next_value,
               (SELECT MAX(${column_name}) FROM ${relation}) AS max_id
        FROM ${sequence}`);
      if (max_id !== null && next_value <= max_id) {
        behind.push(`${relation}.${column_name} (next ${next_value} <= max ${max_id})`);
      }
    }
    if (behind.length) {
      throw new Error(`sequence(s) behind their data: ${behind.slice(0, 5).join(', ')}`);
    }
    return `${columns.length} identity sequence(s) ahead of their data`;
  });

  await check('insert returns a generated id, then rolls back', async () => {
    const id = await withRollback(async (client) => {
      const { rows } = await client.query(`
        INSERT INTO projects (tenant_id, name)
        VALUES ((SELECT id FROM tenants ORDER BY id LIMIT 1), 'smoke-test-project')
        RETURNING id`);
      assert.ok(rows[0]?.id, 'RETURNING gave no id');
      return rows[0].id;
    });
    assert.equal(await db.value('SELECT count(*) FROM projects WHERE id = ?', id), 0);
    return `id ${id}, rolled back`;
  });

  await check('tasks reject a missing workflow', async () => {
    await withRollback(async (client) => {
      await assert.rejects(client.query(`
        INSERT INTO tasks (title, workflow_id, tenant_id)
        SELECT 'smoke-test-orphan', MIN(id) - 1, (SELECT id FROM tenants ORDER BY id LIMIT 1)
        FROM workflows`), { code: '23503', constraint: 'fk_tasks_6' });
    });
    return 'workflow foreign key enforced';
  });

  console.log('');
  console.log(failures === 0
    ? `SMOKE TEST PASSED (${checks} checks)`
    : `SMOKE TEST FAILED: ${failures} of ${checks} checks`);
  process.exitCode = failures === 0 ? 0 : 1;
}

try {
  await main();
} finally {
  await db.close();
}

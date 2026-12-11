import type { Db } from '../../db/adapter/types';
import {
  getShippedContractRoot,
  normalizeContractTemplateKey,
  readWorkflowTypeContractTemplate,
  type LoadedContractTemplate,
} from './templateStore';

/**
 * One agent dispatch contract per workflow type, stored on the type (workflow_type_contracts).
 * A type without one uses the installation's default template for its key, then generic.md.
 */

export interface WorkflowTypeRef {
  id: number;
  tenant_id: number;
  key: string;
  name: string;
  project_id: number | null;
}

export interface ResolvedWorkflowTypeContract extends LoadedContractTemplate {
  /** workflow_type: the type's own contract. default: the installation template for its key. */
  source: 'workflow_type' | 'default';
  updatedAt: string | null;
  updatedBy: string | null;
}

/** Generous for a procedure document (the largest in use is ~19 KB), small enough to stay a prompt. */
export const MAX_CONTRACT_LENGTH = 200_000;
const IMPORT_MARKER = 'agent_contracts_imported_at';

function badRequest(message: string): Error & { status: number } {
  return Object.assign(new Error(message), { status: 400 });
}

export function readContractContent(value: unknown): string {
  if (typeof value !== 'string') throw badRequest('`content` (string) is required');
  if (value.length > MAX_CONTRACT_LENGTH) throw badRequest(`Contract is longer than ${MAX_CONTRACT_LENGTH} characters`);
  return value;
}

export async function findWorkflowType(db: Db, tenantId: number, workflowTypeKey: unknown): Promise<WorkflowTypeRef | null> {
  const key = normalizeContractTemplateKey(typeof workflowTypeKey === 'string' ? workflowTypeKey : null);
  const row = await db.get<WorkflowTypeRef>(
    'SELECT id, tenant_id, key, name, project_id FROM workflow_types WHERE tenant_id = ? AND key = ? LIMIT 1',
    tenantId,
    key,
  );
  return row ? { ...row, id: Number(row.id), tenant_id: Number(row.tenant_id), project_id: row.project_id == null ? null : Number(row.project_id) } : null;
}

/**
 * The contract a run of this workflow type gets. Without a tenant (no task context) only the
 * default template can be resolved.
 */
export async function resolveWorkflowTypeContract(
  db: Db | null | undefined,
  tenantId: number | null | undefined,
  workflowTypeKey: string | null | undefined,
): Promise<ResolvedWorkflowTypeContract> {
  const key = normalizeContractTemplateKey(workflowTypeKey);
  if (db && tenantId != null) {
    const own = await db.get<{ content: string; updated_by: string; updated_at: string }>(`
      SELECT c.content, c.updated_by, to_char(c.updated_at AT TIME ZONE 'utc', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS updated_at
      FROM workflow_type_contracts c
      JOIN workflow_types t ON t.id = c.workflow_type_id AND t.tenant_id = c.tenant_id
      WHERE c.tenant_id = ? AND t.key = ?
      LIMIT 1
    `, tenantId, key);
    if (own) {
      return {
        content: own.content,
        path: `workflow_type:${key}`,
        inheritedFrom: null,
        source: 'workflow_type',
        updatedAt: own.updated_at,
        updatedBy: own.updated_by,
      };
    }
  }
  return { ...readWorkflowTypeContractTemplate(key), source: 'default', updatedAt: null, updatedBy: null };
}

export async function saveWorkflowTypeContract(db: Db, type: WorkflowTypeRef, content: string, actor: string): Promise<void> {
  await db.run(`
    INSERT INTO workflow_type_contracts (workflow_type_id, tenant_id, content, updated_by, updated_at)
    VALUES (?, ?, ?, ?, now())
    ON CONFLICT (workflow_type_id) DO UPDATE
      SET content = EXCLUDED.content, updated_by = EXCLUDED.updated_by, updated_at = EXCLUDED.updated_at
  `, type.id, type.tenant_id, content, actor);
}

/** Returns false when the type had no contract of its own. */
export async function deleteWorkflowTypeContract(db: Db, type: WorkflowTypeRef): Promise<boolean> {
  const result = await db.run(
    'DELETE FROM workflow_type_contracts WHERE workflow_type_id = ? AND tenant_id = ?',
    type.id,
    type.tenant_id,
  );
  return Number(result.changes ?? 0) > 0;
}

function tryReadTemplate(key: string, root?: string): LoadedContractTemplate | null {
  try {
    return readWorkflowTypeContractTemplate(key, root);
  } catch {
    return null;
  }
}

/**
 * Copies the contract files every existing workflow type was using into that type, once per
 * database. Afterwards edits change only the type's own row, and the files are only the default
 * for types created later.
 *
 * A type is skipped when its file content is exactly what the shipped template would give, so it
 * keeps following the shipped default. Claimed with a marker row inside the same transaction:
 * a failed import leaves no marker and runs again on the next start.
 */
export async function importContractFilesOnce(db: Db): Promise<number> {
  return db.withTransaction(async (tx) => {
    const claimed = await tx.get(`
      INSERT INTO app_settings (key, value, updated_at)
      VALUES (?, ?, to_char(now() AT TIME ZONE 'utc', 'YYYY-MM-DD HH24:MI:SS'))
      ON CONFLICT(key) DO NOTHING
      RETURNING key
    `, IMPORT_MARKER, new Date().toISOString());
    if (!claimed) return 0;

    const types = await tx.all<{ id: number; tenant_id: number; key: string }>(`
      SELECT t.id, t.tenant_id, t.key FROM workflow_types t
      WHERE NOT EXISTS (SELECT 1 FROM workflow_type_contracts c WHERE c.workflow_type_id = t.id)
      ORDER BY t.id
    `);
    let imported = 0;
    for (const type of types) {
      const current = tryReadTemplate(type.key);
      if (!current) continue;
      const shipped = tryReadTemplate(type.key, getShippedContractRoot());
      if (shipped && shipped.content === current.content) continue;
      await tx.run(`
        INSERT INTO workflow_type_contracts (workflow_type_id, tenant_id, content, updated_by)
        VALUES (?, ?, ?, ?)
        ON CONFLICT (workflow_type_id) DO NOTHING
      `, type.id, type.tenant_id, current.content, `import:${current.path}`);
      imported += 1;
    }
    return imported;
  });
}

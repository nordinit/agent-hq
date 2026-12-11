import type { Db } from '../../db/adapter/types';

/**
 * Project files form one folder tree per project. A file belongs either to the project itself
 * (workflow_id NULL) or to one of its workflows, whose files make up that workflow's folder in the
 * project tree. Each of those places is a file area. Folders exist only in the database: a file
 * records the folder it sits in, and core.project_folders keeps every folder so empty ones can be
 * listed too. Names are unique per folder, ignoring case.
 */
export type FileArea = { tenantId: number; projectId: number; workflowId: number | null };

export class FileStoreError extends Error {
  constructor(readonly status: number, message: string, readonly code?: string) {
    super(message);
    this.name = 'FileStoreError';
  }
}

const MAX_SEGMENT = 255;
const MAX_FOLDER = 1024;
// The project's top-level "Workflows" folder holds the workflow folders, so the project area
// cannot have a folder of its own by that name.
const RESERVED_ROOT_FOLDER = 'workflows';

function checkSegment(segment: string, what: string): void {
  if (segment === '.' || segment === '..') throw new FileStoreError(400, `A ${what} cannot be named "${segment}"`, 'invalid_path');
  if (/[\\\u0000-\u001f\u007f]/.test(segment)) throw new FileStoreError(400, `A ${what} cannot contain backslashes or control characters`, 'invalid_path');
  if (segment.length > MAX_SEGMENT) throw new FileStoreError(400, `A ${what} can be at most ${MAX_SEGMENT} characters`, 'invalid_path');
}

/** A folder path: segments joined by "/", no leading or trailing slash; '' is the area's top level. */
export function normalizeFolder(raw: unknown, area?: Pick<FileArea, 'workflowId'>): string {
  if (raw == null) return '';
  if (typeof raw !== 'string') throw new FileStoreError(400, 'folder must be a string', 'invalid_path');
  const segments = raw.split('/').map((segment) => segment.trim()).filter(Boolean);
  for (const segment of segments) checkSegment(segment, 'folder');
  const folder = segments.join('/');
  if (folder.length > MAX_FOLDER) throw new FileStoreError(400, `A folder path can be at most ${MAX_FOLDER} characters`, 'invalid_path');
  if (area && area.workflowId == null && segments[0]?.toLowerCase() === RESERVED_ROOT_FOLDER) {
    throw new FileStoreError(400, 'The top-level "Workflows" folder is reserved for workflow folders', 'reserved_folder');
  }
  return folder;
}

export function normalizeName(raw: unknown): string {
  if (typeof raw !== 'string' || !raw.trim()) throw new FileStoreError(400, 'A file name is required', 'invalid_name');
  const name = raw.trim();
  if (name.includes('/')) throw new FileStoreError(400, 'A file name cannot contain "/"; use the folder instead', 'invalid_name');
  checkSegment(name, 'file name');
  return name;
}

/** Splits "a/b/c.txt" into folder "a/b" and name "c.txt". */
export function splitPath(raw: unknown, area?: Pick<FileArea, 'workflowId'>): { folder: string; name: string } {
  if (typeof raw !== 'string') throw new FileStoreError(400, 'path must be a string', 'invalid_path');
  const segments = raw.split('/').map((segment) => segment.trim()).filter(Boolean);
  const name = normalizeName(segments.pop() ?? '');
  return { folder: normalizeFolder(segments.join('/'), area), name };
}

export function joinPath(folder: string, name: string): string {
  return folder ? `${folder}/${name}` : name;
}

function parentOf(folder: string): string {
  const index = folder.lastIndexOf('/');
  return index < 0 ? '' : folder.slice(0, index);
}

/** The area's rows: `f` is the file or folder alias. */
function areaWhere(area: FileArea, alias: string): { sql: string; params: unknown[] } {
  return area.workflowId == null
    ? { sql: `${alias}.project_id = ? AND ${alias}.workflow_id IS NULL`, params: [area.projectId] }
    : { sql: `${alias}.project_id = ? AND ${alias}.workflow_id = ?`, params: [area.projectId, area.workflowId] };
}

/** Rows inside `folder` or any folder below it, compared without case. */
function subtreeWhere(column: string, folder: string): { sql: string; params: unknown[] } {
  return {
    sql: `(lower(${column}) = lower(?::text) OR lower(substr(${column}, 1, char_length(?::text) + 1)) = lower(?::text || '/'))`,
    params: [folder, folder, folder],
  };
}

export type FileRow = {
  id: number;
  project_id: number;
  workflow_id: number | null;
  folder: string;
  filename: string;
  original_name: string;
  mime_type: string;
  size_bytes: number;
  file_path: string;
  uploaded_by: string;
  created_at: string;
  updated_by: string;
  updated_at: string;
  current_version: number;
  current_version_id: number | null;
};

const FILE_COLUMNS = `f.id, f.project_id, f.workflow_id, f.folder, f.filename, f.original_name, f.mime_type,
  f.size_bytes, f.file_path, f.uploaded_by, f.created_at, f.updated_by, f.updated_at, f.current_version,
  f.current_version_id`;

/** What the API returns for a file. The stored blob path stays server-side unless asked for. */
export function fileResponse(row: FileRow, area: FileArea, options: { includeFilePath?: boolean } = {}) {
  const { file_path: filePath, ...rest } = row;
  return {
    ...rest,
    tenant_id: area.tenantId,
    workflow_id: row.workflow_id ?? null,
    folder: row.folder ?? '',
    path: joinPath(row.folder ?? '', row.original_name),
    scope: row.workflow_id == null ? 'project' as const : 'workflow' as const,
    ...(options.includeFilePath ? { file_path: filePath } : {}),
  };
}

/** The area when the project (and workflow) belong to the tenant, else undefined. */
export async function resolveFileArea(
  db: Db,
  tenantId: number,
  projectId: number | string,
  workflowId: number | string | null,
): Promise<FileArea | undefined> {
  const project = await db.get<{ id: number }>('SELECT id FROM projects WHERE id = ? AND tenant_id = ?', projectId, tenantId);
  if (!project) return undefined;
  if (workflowId == null) return { tenantId, projectId: Number(project.id), workflowId: null };
  const workflow = await db.get<{ id: number }>(
    'SELECT id FROM workflows WHERE id = ? AND project_id = ? AND tenant_id = ?',
    workflowId, project.id, tenantId,
  );
  return workflow ? { tenantId, projectId: Number(project.id), workflowId: Number(workflow.id) } : undefined;
}

export async function listFiles(
  db: Db,
  area: FileArea,
  options: { folder?: string; recursive?: boolean; path?: string } = {},
): Promise<FileRow[]> {
  const where = areaWhere(area, 'f');
  const clauses = [where.sql];
  const params = [...where.params];
  if (options.path !== undefined) {
    const { folder, name } = splitPath(options.path, area);
    clauses.push('lower(f.folder) = lower(?::text) AND lower(f.original_name) = lower(?::text)');
    params.push(folder, name);
  } else if (options.folder !== undefined) {
    const folder = normalizeFolder(options.folder);
    if (options.recursive) {
      if (folder) {
        const subtree = subtreeWhere('f.folder', folder);
        clauses.push(subtree.sql);
        params.push(...subtree.params);
      }
    } else {
      clauses.push('lower(f.folder) = lower(?::text)');
      params.push(folder);
    }
  }
  return db.all<FileRow>(
    `SELECT ${FILE_COLUMNS} FROM project_files f WHERE ${clauses.join(' AND ')}
     ORDER BY lower(f.folder), lower(f.original_name), f.id`,
    ...params,
  );
}

export async function getFile(db: Db, area: FileArea, fileId: number | string): Promise<FileRow | undefined> {
  const where = areaWhere(area, 'f');
  return db.get<FileRow>(`SELECT ${FILE_COLUMNS} FROM project_files f WHERE f.id = ? AND ${where.sql}`, fileId, ...where.params);
}

async function findByName(db: Db, area: FileArea, folder: string, name: string): Promise<FileRow | undefined> {
  const where = areaWhere(area, 'f');
  return db.get<FileRow>(
    `SELECT ${FILE_COLUMNS} FROM project_files f
     WHERE ${where.sql} AND lower(f.folder) = lower(?::text) AND lower(f.original_name) = lower(?::text)`,
    ...where.params, folder, name,
  );
}

/**
 * Makes sure `folder` and every folder above it exist, and returns the path as stored: an existing
 * folder keeps the capitalization it was created with.
 */
export async function ensureFolders(db: Db, area: FileArea, folder: string, actor: string): Promise<string> {
  if (!folder) return '';
  const where = areaWhere(area, 'd');
  let canonical = '';
  for (const segment of folder.split('/')) {
    const wanted = joinPath(canonical, segment);
    const existing = await db.get<{ path: string }>(
      `SELECT d.path FROM project_folders d WHERE ${where.sql} AND lower(d.path) = lower(?::text)`,
      ...where.params, wanted,
    );
    if (existing) {
      canonical = existing.path;
      continue;
    }
    await db.run(
      `INSERT INTO project_folders (project_id, workflow_id, path, created_by) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING`,
      area.projectId, area.workflowId, wanted, actor,
    );
    canonical = wanted;
  }
  return canonical;
}

export type FolderRow = { path: string; created_at: string | null; created_by: string | null; file_count: number };

/** Every folder in the area, with the number of files directly inside each. */
export async function listFolders(db: Db, area: FileArea): Promise<FolderRow[]> {
  const folders = areaWhere(area, 'd');
  const files = areaWhere(area, 'f');
  const rows = await db.all<FolderRow>(
    `SELECT d.path, d.created_at, d.created_by,
       (SELECT count(*) FROM project_files f WHERE ${files.sql} AND lower(f.folder) = lower(d.path))::int AS file_count
     FROM project_folders d WHERE ${folders.sql}
     ORDER BY lower(d.path)`,
    ...files.params, ...folders.params,
  );
  return rows.map((row) => ({ ...row, file_count: Number(row.file_count) }));
}

/** The project's workflows as folders of the project tree. */
export async function listWorkflowFolders(db: Db, area: FileArea) {
  const rows = await db.all<{ id: number; name: string; status: string; file_count: number }>(
    `SELECT w.id, w.name, w.status,
       (SELECT count(*) FROM project_files f WHERE f.project_id = w.project_id AND f.workflow_id = w.id)::int AS file_count
     FROM workflows w WHERE w.project_id = ? AND w.tenant_id = ?
     ORDER BY lower(w.name), w.id`,
    area.projectId, area.tenantId,
  );
  return rows.map((row) => ({ ...row, file_count: Number(row.file_count) }));
}

export type StoredUpload = { filename: string; originalname: string; mimetype: string; size: number; path: string };

async function insertVersion(db: Db, area: FileArea, fileId: number, version: number, upload: StoredUpload, actor: string, now: string, source: string) {
  const result = await db.run(
    `INSERT INTO project_file_versions (
       tenant_id, project_id, file_id, version_number, filename, original_name, mime_type,
       size_bytes, file_path, created_by, created_at, change_source
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    area.tenantId, area.projectId, fileId, version, upload.filename, upload.originalname, upload.mimetype,
    upload.size, upload.path, actor, now, source,
  );
  return result.lastInsertId;
}

async function addVersion(db: Db, area: FileArea, file: FileRow, upload: StoredUpload, actor: string, now: string, source: string) {
  const version = Number(file.current_version ?? 1) + 1;
  const versionId = await insertVersion(db, area, file.id, version, upload, actor, now, source);
  // The file keeps its name and place; only the content and its type change.
  await db.run(
    `UPDATE project_files SET filename = ?, mime_type = ?, size_bytes = ?, file_path = ?,
       updated_by = ?, updated_at = ?, current_version = ?, current_version_id = ?
     WHERE id = ?`,
    upload.filename, upload.mimetype, upload.size, upload.path, actor, now, version, versionId, file.id,
  );
}

/**
 * Stores an upload at `folder`/`name`. A name already used in that folder (ignoring case) adds a
 * version to that file instead of creating a second one.
 */
export async function saveUpload(
  db: Db,
  area: FileArea,
  input: { folder: string; name: string; upload: StoredUpload; actor: string; now: string },
): Promise<{ id: number; created: boolean }> {
  return db.withTransaction(async (tx) => {
    const folder = await ensureFolders(tx, area, input.folder, input.actor);
    const existing = await findByName(tx, area, folder, input.name);
    if (existing) {
      await addVersion(tx, area, existing, input.upload, input.actor, input.now, 'api_upload_version');
      return { id: existing.id, created: false };
    }
    const inserted = await tx.run(
      `INSERT INTO project_files (
         project_id, workflow_id, folder, filename, original_name, mime_type, size_bytes, file_path,
         uploaded_by, created_at, updated_by, updated_at, current_version
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
      area.projectId, area.workflowId, folder, input.upload.filename, input.name, input.upload.mimetype,
      input.upload.size, input.upload.path, input.actor, input.now, input.actor, input.now,
    );
    const fileId = Number(inserted.lastInsertId);
    const versionId = await insertVersion(tx, area, fileId, 1, input.upload, input.actor, input.now, 'api_upload');
    await tx.run('UPDATE project_files SET current_version_id = ? WHERE id = ?', versionId, fileId);
    return { id: fileId, created: true };
  });
}

export async function replaceContent(db: Db, area: FileArea, file: FileRow, upload: StoredUpload, actor: string, now: string) {
  await db.withTransaction((tx) => addVersion(tx, area, file, upload, actor, now, 'api_replace'));
}

/** Renames a file and/or moves it to another folder, possibly in another area of the project. */
export async function moveFile(
  db: Db,
  file: FileRow,
  target: { area: FileArea; folder: string; name: string },
  actor: string,
  now: string,
): Promise<void> {
  await db.withTransaction(async (tx) => {
    const folder = await ensureFolders(tx, target.area, target.folder, actor);
    const clash = await findByName(tx, target.area, folder, target.name);
    if (clash && clash.id !== file.id) {
      throw new FileStoreError(409, `"${joinPath(folder, target.name)}" already exists there`, 'name_taken');
    }
    await tx.run(
      `UPDATE project_files SET workflow_id = ?, folder = ?, original_name = ?, updated_by = ?, updated_at = ? WHERE id = ?`,
      target.area.workflowId, folder, target.name, actor, now, file.id,
    );
  });
}

async function folderExists(db: Db, area: FileArea, folder: string): Promise<boolean> {
  const where = areaWhere(area, 'd');
  const row = await db.get(`SELECT 1 FROM project_folders d WHERE ${where.sql} AND lower(d.path) = lower(?::text)`, ...where.params, folder);
  return Boolean(row);
}

export async function createFolder(db: Db, area: FileArea, folder: string, actor: string) {
  if (!folder) throw new FileStoreError(400, 'A folder path is required', 'invalid_path');
  return db.withTransaction(async (tx) => {
    const existed = await folderExists(tx, area, folder);
    const path = await ensureFolders(tx, area, folder, actor);
    return { path, created: !existed };
  });
}

/** Renames or moves a folder, with everything inside it, within its area. */
export async function renameFolder(db: Db, area: FileArea, from: string, to: string, actor: string, now: string) {
  if (!from || !to) throw new FileStoreError(400, 'Both the folder and its new path are required', 'invalid_path');
  const caseOnly = from.toLowerCase() === to.toLowerCase();
  if (!caseOnly && to.toLowerCase().startsWith(`${from.toLowerCase()}/`)) {
    throw new FileStoreError(400, 'A folder cannot be moved inside itself', 'invalid_path');
  }
  return db.withTransaction(async (tx) => {
    const where = areaWhere(area, 'd');
    const current = await tx.get<{ path: string }>(
      `SELECT d.path FROM project_folders d WHERE ${where.sql} AND lower(d.path) = lower(?::text)`,
      ...where.params, from,
    );
    if (!current) throw new FileStoreError(404, 'Folder not found', 'folder_not_found');
    if (!caseOnly && await folderExists(tx, area, to)) {
      throw new FileStoreError(409, `A folder "${to}" already exists`, 'name_taken');
    }
    const parent = await ensureFolders(tx, area, parentOf(to), actor);
    const target = joinPath(parent, to.slice(to.lastIndexOf('/') + 1));
    const source = current.path;
    const folders = subtreeWhere('d.path', source);
    await tx.run(
      `UPDATE project_folders d SET path = ?::text || substr(d.path, char_length(?::text) + 1)
       WHERE ${where.sql} AND ${folders.sql}`,
      target, source, ...where.params, ...folders.params,
    );
    const fileArea = areaWhere(area, 'f');
    const files = subtreeWhere('f.folder', source);
    const moved = await tx.run(
      `UPDATE project_files f SET folder = ?::text || substr(f.folder, char_length(?::text) + 1), updated_by = ?, updated_at = ?
       WHERE ${fileArea.sql} AND ${files.sql}`,
      target, source, actor, now, ...fileArea.params, ...files.params,
    );
    return { path: target, files_moved: moved.changes };
  });
}

/**
 * Deletes a folder, its subfolders and every file in them. Returns the stored blobs (all versions)
 * for the caller to remove once the transaction has committed.
 */
export async function deleteFolder(db: Db, area: FileArea, folder: string) {
  if (!folder) throw new FileStoreError(400, 'A folder path is required', 'invalid_path');
  return db.withTransaction(async (tx) => {
    const folderArea = areaWhere(area, 'd');
    const folders = subtreeWhere('d.path', folder);
    const fileArea = areaWhere(area, 'f');
    const files = subtreeWhere('f.folder', folder);
    const doomed = await tx.all<{ id: number; file_path: string }>(
      `SELECT f.id, f.file_path FROM project_files f WHERE ${fileArea.sql} AND ${files.sql}`,
      ...fileArea.params, ...files.params,
    );
    const folderCount = await tx.value<number>(
      `SELECT count(*)::int FROM project_folders d WHERE ${folderArea.sql} AND ${folders.sql}`,
      ...folderArea.params, ...folders.params,
    );
    if (!doomed.length && !Number(folderCount)) throw new FileStoreError(404, 'Folder not found', 'folder_not_found');
    const ids = doomed.map((file) => file.id);
    const versions = ids.length
      ? await tx.all<{ file_path: string }>('SELECT file_path FROM project_file_versions WHERE file_id = ANY(?::bigint[])', ids)
      : [];
    if (ids.length) await tx.run('DELETE FROM project_files WHERE id = ANY(?::bigint[])', ids);
    await tx.run(`DELETE FROM project_folders d WHERE ${folderArea.sql} AND ${folders.sql}`, ...folderArea.params, ...folders.params);
    return {
      files_deleted: ids.length,
      folders_deleted: Number(folderCount),
      blobs: [...new Set([...doomed.map((file) => file.file_path), ...versions.map((version) => version.file_path)])],
    };
  });
}

/** Stored blobs of one file, every version included. */
export async function fileBlobs(db: Db, file: FileRow): Promise<string[]> {
  const versions = await db.all<{ file_path: string }>('SELECT file_path FROM project_file_versions WHERE file_id = ?', file.id);
  return [...new Set([file.file_path, ...versions.map((version) => version.file_path)])];
}

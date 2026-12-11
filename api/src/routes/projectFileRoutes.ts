import express, { type Router, type Request, type Response } from 'express';
import multer from 'multer';
import path from 'path';
import fs from 'fs';
import { getDb } from '../db/client';
import { resolveTenantIdFromRequest } from '../lib/tenantContext';
import { nowTimestamp } from '../lib/timestamps';
import { resolveUploadsRoot } from '../config';
import { requireNumericId } from '../lib/routeParams';
import {
  PROJECT_FILE_MAX_BYTES,
  requireNumericRouteParams,
  resolveUploadDirectory,
  singleFileUpload,
} from '../lib/uploadStorage';
import { setUserContentHeaders } from '../lib/userContentHeaders';
import {
  createFolder,
  deleteFolder,
  fileBlobs,
  fileResponse,
  FileStoreError,
  getFile,
  listFiles,
  listFolders,
  listWorkflowFolders,
  moveFile,
  normalizeFolder,
  normalizeName,
  renameFolder,
  replaceContent,
  resolveFileArea,
  saveUpload,
  type FileArea,
} from '../domains/files/projectFileStore';

/**
 * One router for both places a file can live: the project itself (mounted at
 * /projects/:id/files) and one of its workflows (/projects/:projectId/workflows/:workflowId/files).
 * Each serves the files and folders of its own area; a move can carry a file to another area of
 * the same project.
 */
export type FileRouteKind = 'project' | 'workflow';
type Kind = FileRouteKind;

function uploadsBase(kind: Kind): string {
  return kind === 'project'
    ? process.env.AGENT_HQ_PROJECT_UPLOADS_DIR ?? path.join(resolveUploadsRoot(), 'projects')
    : process.env.AGENT_HQ_WORKFLOW_UPLOADS_DIR ?? path.join(resolveUploadsRoot(), 'workflows');
}

function areaParams(kind: Kind, req: Request): { projectId: string; workflowId: string | null } {
  const params = req.params as { id?: string; projectId?: string; workflowId?: string };
  return kind === 'project'
    ? { projectId: String(params.id), workflowId: null }
    : { projectId: String(params.projectId), workflowId: String(params.workflowId) };
}

function sendError(res: Response, err: unknown): Response {
  const status = typeof err === 'object' && err && 'status' in err ? Number((err as { status?: number }).status) : 500;
  const code = typeof err === 'object' && err && 'code' in err && typeof (err as { code?: unknown }).code === 'string'
    ? (err as { code: string }).code
    : undefined;
  if (err && typeof err === 'object' && (err as { code?: string }).code === '23505') {
    return res.status(409).json({ error: 'A file or folder with that name already exists there', code: 'name_taken' });
  }
  return res.status(Number.isInteger(status) && status >= 400 && status < 600 ? status : 500).json({
    error: err instanceof Error ? err.message : String(err),
    ...(code ? { code } : {}),
  });
}

function removeBlobs(paths: Iterable<string>): void {
  for (const filePath of paths) {
    try {
      if (filePath && fs.existsSync(filePath)) fs.unlinkSync(filePath);
    } catch (err) {
      console.warn('[project-files] Failed to delete from disk:', err);
    }
  }
}

function actorOf(req: Request): string {
  if (req.person) return `user:${req.person.id}`;
  const body = (req.body ?? {}) as { uploaded_by?: unknown; updated_by?: unknown };
  const named = body.updated_by ?? body.uploaded_by;
  return typeof named === 'string' && named.trim() ? named.trim() : 'manual';
}

function hasKey(body: unknown, key: string): boolean {
  return Boolean(body && typeof body === 'object' && Object.prototype.hasOwnProperty.call(body, key));
}

/** Adds the file routes to `router`, which must be created with mergeParams. */
export function registerProjectFileRoutes(router: Router, kind: Kind): void {
  // The ids come from the parent mount and name the upload directory, so they are checked before
  // anything else runs — multer included.
  router.use(requireNumericRouteParams(...(kind === 'project' ? ['id'] : ['projectId', 'workflowId'])));
  router.param('fileId', requireNumericId);
  router.use(express.json({ limit: '64kb' }));

  const storage = multer.diskStorage({
    destination: (req, _file, cb) => {
      try {
        const { projectId, workflowId } = areaParams(kind, req as Request);
        const dir = resolveUploadDirectory(uploadsBase(kind), projectId, ...(workflowId ? [workflowId] : []));
        fs.mkdirSync(dir, { recursive: true });
        cb(null, dir);
      } catch (err) {
        cb(err as Error, '');
      }
    },
    filename: (_req, file, cb) => {
      const ext = path.extname(file.originalname);
      const base = path.basename(file.originalname, ext).replace(/[^a-zA-Z0-9_.-]/g, '_');
      cb(null, `${Date.now()}-${base}${ext}`);
    },
  });
  const upload = singleFileUpload(multer({ storage, limits: { fileSize: PROJECT_FILE_MAX_BYTES, files: 1 } }), PROJECT_FILE_MAX_BYTES);

  async function area(req: Request): Promise<FileArea | undefined> {
    const db = getDb();
    const tenantId = await resolveTenantIdFromRequest(db, req);
    const { projectId, workflowId } = areaParams(kind, req);
    return resolveFileArea(db, tenantId, projectId, workflowId);
  }
  const notFound = kind === 'project' ? 'Project not found' : 'Workflow not found';

  // GET …/files — every file in the area, or one folder's (?folder=, ?recursive=true), or the
  // file at ?path=folder/name.
  router.get('/', async (req: Request, res: Response) => {
    try {
      const scope = await area(req);
      if (!scope) return res.status(404).json({ error: notFound });
      const { folder, recursive, path: filePath } = req.query;
      const rows = await listFiles(getDb(), scope, {
        folder: typeof folder === 'string' ? folder : undefined,
        recursive: recursive === 'true',
        path: typeof filePath === 'string' ? filePath : undefined,
      });
      return res.json(rows.map((row) => fileResponse(row, scope)));
    } catch (err) {
      return sendError(res, err);
    }
  });

  // GET …/files/folders — the area's folders; the project's also lists its workflow folders.
  router.get('/folders', async (req: Request, res: Response) => {
    try {
      const scope = await area(req);
      if (!scope) return res.status(404).json({ error: notFound });
      const db = getDb();
      return res.json({
        folders: await listFolders(db, scope),
        ...(kind === 'project' ? { workflows: await listWorkflowFolders(db, scope) } : {}),
      });
    } catch (err) {
      return sendError(res, err);
    }
  });

  // POST …/files/folders {path} — creates the folder and any missing folders above it.
  router.post('/folders', async (req: Request, res: Response) => {
    try {
      const scope = await area(req);
      if (!scope) return res.status(404).json({ error: notFound });
      const folder = normalizeFolder((req.body as { path?: unknown })?.path, scope);
      const result = await createFolder(getDb(), scope, folder, actorOf(req));
      return res.status(result.created ? 201 : 200).json(result);
    } catch (err) {
      return sendError(res, err);
    }
  });

  // PATCH …/files/folders {path, new_path} — renames or moves a folder with its contents.
  router.patch('/folders', async (req: Request, res: Response) => {
    try {
      const scope = await area(req);
      if (!scope) return res.status(404).json({ error: notFound });
      const body = (req.body ?? {}) as { path?: unknown; new_path?: unknown };
      const from = normalizeFolder(body.path);
      const to = normalizeFolder(body.new_path, scope);
      return res.json(await renameFolder(getDb(), scope, from, to, actorOf(req), nowTimestamp()));
    } catch (err) {
      return sendError(res, err);
    }
  });

  // DELETE …/files/folders?path= — deletes the folder, its subfolders and their files.
  router.delete('/folders', async (req: Request, res: Response) => {
    try {
      const scope = await area(req);
      if (!scope) return res.status(404).json({ error: notFound });
      const folder = normalizeFolder(req.query.path);
      const { blobs, ...result } = await deleteFolder(getDb(), scope, folder);
      removeBlobs(blobs);
      return res.json({ ok: true, ...result });
    } catch (err) {
      return sendError(res, err);
    }
  });

  // POST …/files — upload (field "file", optional "folder"). A name already in that folder adds a
  // new version of that file (200, new_version: true) instead of a second file (201).
  router.post('/', upload, async (req: Request, res: Response) => {
    try {
      const scope = await area(req);
      if (!scope) {
        removeBlobs([req.file?.path ?? '']);
        return res.status(404).json({ error: notFound });
      }
      if (!req.file) return res.status(400).json({ error: 'No file uploaded (field name must be "file")' });
      const body = (req.body ?? {}) as { folder?: unknown; name?: unknown };
      const folder = normalizeFolder(body.folder, scope);
      const name = normalizeName(typeof body.name === 'string' && body.name.trim() ? body.name : req.file.originalname);
      const db = getDb();
      const saved = await saveUpload(db, scope, { folder, name, upload: req.file, actor: actorOf(req), now: nowTimestamp() });
      const row = await getFile(db, scope, saved.id);
      return res.status(saved.created ? 201 : 200).json({ ...fileResponse(row!, scope), new_version: !saved.created });
    } catch (err) {
      removeBlobs([req.file?.path ?? '']);
      return sendError(res, err);
    }
  });

  // GET …/files/:fileId
  router.get('/:fileId', async (req: Request, res: Response) => {
    try {
      const scope = await area(req);
      if (!scope) return res.status(404).json({ error: notFound });
      const file = await getFile(getDb(), scope, req.params.fileId);
      if (!file) return res.status(404).json({ error: 'File not found' });
      return res.json(fileResponse(file, scope, { includeFilePath: true }));
    } catch (err) {
      return sendError(res, err);
    }
  });

  // GET …/files/:fileId/download
  router.get('/:fileId/download', async (req: Request, res: Response) => {
    try {
      const scope = await area(req);
      if (!scope) return res.status(404).json({ error: notFound });
      const file = await getFile(getDb(), scope, req.params.fileId);
      if (!file) return res.status(404).json({ error: 'File not found' });
      if (!fs.existsSync(file.file_path)) return res.status(404).json({ error: 'File not found on disk' });
      setUserContentHeaders(res, { mimeType: file.mime_type, filename: file.original_name, download: true });
      return res.sendFile(path.resolve(file.file_path));
    } catch (err) {
      return sendError(res, err);
    }
  });

  // GET …/files/:fileId/versions
  router.get('/:fileId/versions', async (req: Request, res: Response) => {
    try {
      const scope = await area(req);
      if (!scope) return res.status(404).json({ error: notFound });
      const db = getDb();
      const file = await getFile(db, scope, req.params.fileId);
      if (!file) return res.status(404).json({ error: 'File not found' });
      const versions = await db.all<Record<string, unknown>>(
        `SELECT id, tenant_id, project_id, file_id, version_number, filename, original_name, mime_type,
           size_bytes, created_by, created_at, change_source
         FROM project_file_versions
         WHERE tenant_id = ? AND project_id = ? AND file_id = ?
         ORDER BY version_number DESC`,
        scope.tenantId, scope.projectId, file.id,
      );
      return res.json(versions.map((version) => ({
        ...version,
        workflow_id: file.workflow_id ?? null,
        scope: file.workflow_id == null ? 'project' : 'workflow',
      })));
    } catch (err) {
      return sendError(res, err);
    }
  });

  // PUT …/files/:fileId — new content for the file, recorded as a new version. Name and folder stay.
  router.put('/:fileId', upload, async (req: Request, res: Response) => {
    try {
      const scope = await area(req);
      if (!scope) {
        removeBlobs([req.file?.path ?? '']);
        return res.status(404).json({ error: notFound });
      }
      if (!req.file) return res.status(400).json({ error: 'No file uploaded (field name must be "file")' });
      const db = getDb();
      const file = await getFile(db, scope, req.params.fileId);
      if (!file) {
        removeBlobs([req.file.path]);
        return res.status(404).json({ error: 'File not found' });
      }
      await replaceContent(db, scope, file, req.file, actorOf(req), nowTimestamp());
      return res.json(fileResponse((await getFile(db, scope, file.id))!, scope));
    } catch (err) {
      removeBlobs([req.file?.path ?? '']);
      return sendError(res, err);
    }
  });

  // PATCH …/files/:fileId {name?, folder?, workflow_id?} — rename and/or move. workflow_id moves
  // the file to that workflow's folder (null: to the project's own files) in the same project.
  router.patch('/:fileId', async (req: Request, res: Response) => {
    try {
      const scope = await area(req);
      if (!scope) return res.status(404).json({ error: notFound });
      const db = getDb();
      const file = await getFile(db, scope, req.params.fileId);
      if (!file) return res.status(404).json({ error: 'File not found' });
      const body = (req.body ?? {}) as { name?: unknown; folder?: unknown; workflow_id?: unknown };
      let target = scope;
      if (hasKey(body, 'workflow_id')) {
        const raw = body.workflow_id;
        if (raw !== null && !(Number.isInteger(Number(raw)) && Number(raw) > 0)) {
          throw new FileStoreError(400, 'workflow_id must be a workflow id or null', 'invalid_workflow');
        }
        const moved = await resolveFileArea(db, scope.tenantId, scope.projectId, raw === null ? null : Number(raw));
        if (!moved) throw new FileStoreError(404, 'Workflow not found in this project', 'workflow_not_found');
        target = moved;
      }
      const name = hasKey(body, 'name') ? normalizeName(body.name) : file.original_name;
      // A move to another area without a folder lands at that area's top level.
      const folder = hasKey(body, 'folder')
        ? normalizeFolder(body.folder, target)
        : target.workflowId === scope.workflowId ? file.folder : '';
      await moveFile(db, file, { area: target, folder, name }, actorOf(req), nowTimestamp());
      return res.json(fileResponse((await getFile(db, target, file.id))!, target));
    } catch (err) {
      return sendError(res, err);
    }
  });

  // DELETE …/files/:fileId
  router.delete('/:fileId', async (req: Request, res: Response) => {
    try {
      const scope = await area(req);
      if (!scope) return res.status(404).json({ error: notFound });
      const db = getDb();
      const file = await getFile(db, scope, req.params.fileId);
      if (!file) return res.status(404).json({ error: 'File not found' });
      const blobs = await fileBlobs(db, file);
      await db.run('DELETE FROM project_files WHERE id = ?', file.id);
      removeBlobs(blobs);
      return res.json({ ok: true });
    } catch (err) {
      return sendError(res, err);
    }
  });

}

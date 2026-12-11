'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { apiFetch, getApiBase } from '@/lib/api/http';
import type { ProjectFile, ProjectFileVersion } from '@/lib/api';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Card } from '@/components/ui/card';
import {
  ChevronRight, Download, Eye, FileText, Folder, FolderInput, FolderPlus, FolderUp, History, Image as ImageIcon,
  Package, Pencil, Replace, Trash2, Upload, X,
} from 'lucide-react';
import {
  formatProjectFileBytes,
  getProjectFileCurrentVersion,
  getProjectFileLatestMetadata,
  getProjectFileOriginalUploadMetadata,
  getProjectFileVersionMetadata,
} from '@/lib/projectFilesDisplay';
import { childFolders, filesIn, folderContents, folderName, joinFolder, parentFolder, uploadFolder } from '@/lib/fileTree';

/**
 * A project's files as one folder tree: the project's own files and folders, plus a "Workflows"
 * folder holding each workflow's folder. Rooted at a workflow (scope="workflow") it shows only that
 * workflow's folder. Named people pass `person`: their own routes, and their role decides what
 * they may change in each place.
 */
interface Props {
  projectId: number;
  workflowId?: number;
  scope?: 'project' | 'workflow';
  /** With scope="project" and a workflowId: open at that workflow's folder. */
  startInWorkflow?: boolean;
  person?: { permissions: (workflowId: number | null) => string[] };
}

type Area = number | null;
type Location = { kind: 'area'; workflowId: Area; folder: string } | { kind: 'workflows' };
type WorkflowFolder = { id: number; name: string; status: string; file_count: number };
type AreaData = { files: ProjectFile[]; folders: string[] };
type Upload = { file: File; relativePath?: string };

const areaKey = (workflowId: Area) => (workflowId == null ? 'project' : `workflow:${workflowId}`);

function getFileIcon(mimeType: string): React.ReactNode {
  if (mimeType.startsWith('image/')) return <ImageIcon className="w-4 h-4 text-blue-400" />;
  if (mimeType.startsWith('text/') || ['application/json', 'application/javascript'].includes(mimeType)) {
    return <FileText className="w-4 h-4 text-green-400" />;
  }
  return <Package className="w-4 h-4 text-slate-400" />;
}

function isViewable(mimeType: string, name: string): boolean {
  const ext = name.split('.').pop()?.toLowerCase() ?? '';
  const viewableExts = ['txt', 'md', 'json', 'yaml', 'yml', 'py', 'ts', 'tsx', 'js', 'jsx', 'html', 'css', 'sh', 'env', 'toml', 'ini', 'xml', 'csv', 'log'];
  return viewableExts.includes(ext) || isImage(mimeType, name) || mimeType.startsWith('text/');
}

function isImage(mimeType: string, name: string): boolean {
  const ext = name.split('.').pop()?.toLowerCase() ?? '';
  return mimeType.startsWith('image/') || ['png', 'jpg', 'jpeg', 'webp', 'gif', 'svg'].includes(ext);
}

async function failure(res: Response, fallback: string): Promise<Error> {
  const text = await res.text();
  try { return new Error((JSON.parse(text) as { error?: string }).error ?? fallback); } catch { return new Error(fallback); }
}

/** Files and folders dropped on the browser, with each file's path inside what was dropped. */
async function droppedUploads(transfer: DataTransfer): Promise<Upload[]> {
  // Entries must be taken before the first await: the drop data is gone once the event returns.
  const entries = [...transfer.items]
    .map(item => (item.kind === 'file' ? item.webkitGetAsEntry?.() : null))
    .filter((entry): entry is FileSystemEntry => Boolean(entry));
  if (!entries.length) return [...transfer.files].map(file => ({ file }));
  const uploads: Upload[] = [];
  const walk = async (entry: FileSystemEntry, prefix: string): Promise<void> => {
    if (entry.isFile) {
      const file = await new Promise<File>((resolve, reject) => (entry as FileSystemFileEntry).file(resolve, reject));
      uploads.push({ file, relativePath: prefix + file.name });
      return;
    }
    const reader = (entry as FileSystemDirectoryEntry).createReader();
    for (;;) {
      const batch = await new Promise<FileSystemEntry[]>((resolve, reject) => reader.readEntries(resolve, reject));
      if (!batch.length) break;
      for (const child of batch) await walk(child, `${prefix}${entry.name}/`);
    }
  };
  for (const entry of entries) await walk(entry, '');
  return uploads;
}

export default function ProjectFiles({ projectId, workflowId, scope = workflowId ? 'workflow' : 'project', startInWorkflow, person }: Props) {
  const rootedAtWorkflow = scope === 'workflow' && workflowId != null;
  const home: Location = { kind: 'area', workflowId: rootedAtWorkflow ? workflowId! : null, folder: '' };
  const [location, setLocation] = useState<Location>(
    !rootedAtWorkflow && startInWorkflow && workflowId != null ? { kind: 'area', workflowId, folder: '' } : home,
  );
  const [areas, setAreas] = useState<Record<string, AreaData>>({});
  const [workflows, setWorkflows] = useState<WorkflowFolder[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const [newFolder, setNewFolder] = useState<string | null>(null);
  const [renaming, setRenaming] = useState<{ path: string; value: string } | null>(null);
  const [confirmFolder, setConfirmFolder] = useState<string | null>(null);
  const [confirmFile, setConfirmFile] = useState<number | null>(null);
  const [moving, setMoving] = useState<{ file: ProjectFile; name: string; destination: string } | null>(null);
  const [replaceFile, setReplaceFile] = useState<ProjectFile | null>(null);
  const [viewFile, setViewFile] = useState<ProjectFile | null>(null);
  const [viewContent, setViewContent] = useState<string | null>(null);
  const [historyFile, setHistoryFile] = useState<ProjectFile | null>(null);
  const [versions, setVersions] = useState<ProjectFileVersion[] | null>(null);
  const filesInput = useRef<HTMLInputElement>(null);
  const folderInput = useRef<HTMLInputElement | null>(null);
  const replaceInput = useRef<HTMLInputElement>(null);

  const areaUrl = useCallback((area: Area) => {
    if (person) return area == null ? `/api/v1/people/files/projects/${projectId}` : `/api/v1/people/files/workflows/${projectId}/${area}`;
    return area == null ? `/api/v1/projects/${projectId}/files` : `/api/v1/projects/${projectId}/workflows/${area}/files`;
  }, [person, projectId]);
  const can = (action: 'files.upload' | 'files.delete', area: Area) => !person || person.permissions(area).includes(action);

  const loadArea = useCallback(async (area: Area) => {
    const base = areaUrl(area);
    const [files, folders] = await Promise.all([
      apiFetch<ProjectFile[]>(base, { cache: 'no-store' }),
      apiFetch<{ folders: { path: string }[]; workflows?: WorkflowFolder[] }>(`${base}/folders`, { cache: 'no-store' }),
    ]);
    setAreas(current => ({ ...current, [areaKey(area)]: { files, folders: folders.folders.map(folder => folder.path) } }));
    if (folders.workflows) setWorkflows(folders.workflows);
  }, [areaUrl]);

  const reload = useCallback(async (...extra: Area[]) => {
    const wanted = new Set<Area>(extra);
    if (location.kind === 'area') wanted.add(location.workflowId);
    // The project area also lists the workflow folders.
    if (!rootedAtWorkflow) wanted.add(null);
    try {
      await Promise.all([...wanted].map(loadArea));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, [location, rootedAtWorkflow, loadArea]);

  useEffect(() => {
    // After a failed load, wait for the person to move on rather than retrying in a loop.
    if (error) return;
    const area = location.kind === 'area' ? location.workflowId : null;
    if (!areas[areaKey(area)] || (!rootedAtWorkflow && !areas.project)) void reload();
  }, [location, areas, rootedAtWorkflow, reload, error]);

  const current = location.kind === 'area' ? areas[areaKey(location.workflowId)] : undefined;
  const workflowName = (id: number) => workflows.find(workflow => workflow.id === id)?.name ?? `Workflow #${id}`;
  const loading = !error && (location.kind === 'area' ? !current : !areas.project);

  const crumbs = useMemo(() => {
    const items: { label: string; to: Location }[] = [
      { label: rootedAtWorkflow ? 'Workflow files' : 'Project files', to: home },
    ];
    if (location.kind === 'workflows' || (location.kind === 'area' && location.workflowId != null && !rootedAtWorkflow)) {
      items.push({ label: 'Workflows', to: { kind: 'workflows' } });
    }
    if (location.kind === 'area') {
      if (location.workflowId != null && !rootedAtWorkflow) {
        items.push({ label: workflowName(location.workflowId), to: { kind: 'area', workflowId: location.workflowId, folder: '' } });
      }
      const parts = location.folder.split('/').filter(Boolean);
      parts.forEach((part, index) => items.push({
        label: part,
        to: { kind: 'area', workflowId: location.workflowId, folder: parts.slice(0, index + 1).join('/') },
      }));
    }
    return items;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [location, rootedAtWorkflow, workflows]);

  const open = (to: Location) => {
    setLocation(to);
    setNewFolder(null);
    setRenaming(null);
    setConfirmFolder(null);
    setConfirmFile(null);
    setError(null);
  };

  const run = async (label: string, action: () => Promise<void>) => {
    setBusy(label);
    setError(null);
    setNotice(null);
    try {
      await action();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  const upload = (items: Upload[]) => {
    if (location.kind !== 'area' || !items.length) return;
    const { workflowId: area, folder } = location;
    void run('Uploading…', async () => {
      let versioned = 0;
      for (const [index, item] of items.entries()) {
        setBusy(`Uploading ${index + 1} of ${items.length}: ${item.file.name}`);
        const form = new FormData();
        form.append('file', item.file);
        form.append('name', item.file.name);
        const target = uploadFolder(folder, item.relativePath);
        if (target) form.append('folder', target);
        const res = await fetch(`${getApiBase()}${areaUrl(area)}`, { method: 'POST', body: form });
        if (!res.ok) {
          await reload();
          throw await failure(res, `Upload of ${item.file.name} failed (${res.status})`);
        }
        if ((await res.json() as ProjectFile).new_version) versioned++;
      }
      await reload();
      setNotice(`${items.length} file${items.length === 1 ? '' : 's'} uploaded${versioned ? `; ${versioned} added a new version of a file already there` : ''}.`);
    });
  };

  const json = async (method: string, url: string, body?: unknown) => {
    await apiFetch(url, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  };

  const createFolder = () => {
    if (location.kind !== 'area' || !newFolder?.trim()) return;
    const { workflowId: area, folder } = location;
    void run('Creating folder…', async () => {
      await json('POST', `${areaUrl(area)}/folders`, { path: joinFolder(folder, newFolder) });
      setNewFolder(null);
      await reload();
    });
  };

  const renameFolder = () => {
    if (location.kind !== 'area' || !renaming?.value.trim()) return;
    const { workflowId: area } = location;
    const { path, value } = renaming;
    void run('Renaming folder…', async () => {
      await json('PATCH', `${areaUrl(area)}/folders`, { path, new_path: joinFolder(parentFolder(path), value) });
      setRenaming(null);
      await reload();
    });
  };

  const deleteFolder = (path: string) => {
    if (location.kind !== 'area') return;
    const { workflowId: area } = location;
    void run('Deleting folder…', async () => {
      await json('DELETE', `${areaUrl(area)}/folders?path=${encodeURIComponent(path)}`);
      setConfirmFolder(null);
      await reload();
    });
  };

  const fileArea = (file: ProjectFile): Area => file.workflow_id ?? null;
  const fileUrl = (file: ProjectFile) => `${getApiBase()}${areaUrl(fileArea(file))}/${file.id}`;

  const deleteFile = (file: ProjectFile) => void run('Deleting…', async () => {
    await json('DELETE', `${areaUrl(fileArea(file))}/${file.id}`);
    setConfirmFile(null);
    await reload();
  });

  const replace = (file: ProjectFile, replacement: File) => void run(`Replacing ${file.original_name}…`, async () => {
    const form = new FormData();
    form.append('file', replacement);
    const res = await fetch(fileUrl(file), { method: 'PUT', body: form });
    if (!res.ok) throw await failure(res, `Replace failed (${res.status})`);
    await reload();
    setNotice(`Added a new version of ${file.original_name}.`);
  });

  // Where a file can go: any folder of its own place, or the top of another place in the project.
  const destinations = useMemo(() => {
    if (location.kind !== 'area' || !current) return [];
    const here = location.workflowId;
    const placeLabel = (area: Area) => (area == null ? 'Project files' : `Workflows › ${workflowName(area)}`);
    const options = [{ value: `${areaKey(here)}|`, label: `${placeLabel(here)} (top level)` }];
    for (const folder of [...new Set([...current.folders, ...current.files.map(file => file.folder).filter(Boolean)])].sort()) {
      options.push({ value: `${areaKey(here)}|${folder}`, label: `${placeLabel(here)} › ${folder.split('/').join(' › ')}` });
    }
    if (!rootedAtWorkflow) {
      const others: Area[] = [null, ...workflows.map(workflow => workflow.id)].filter(area => area !== here);
      for (const area of others) {
        if (can('files.upload', area)) options.push({ value: `${areaKey(area)}|`, label: `${placeLabel(area)} (top level)` });
      }
    }
    return options;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [location, current, workflows, rootedAtWorkflow]);

  const moveFile = () => {
    if (!moving) return;
    const { file, name, destination } = moving;
    const [key, ...rest] = destination.split('|');
    const folder = rest.join('|');
    const target: Area = key === 'project' ? null : Number(key.replace('workflow:', ''));
    void run('Moving…', async () => {
      await json('PATCH', `${areaUrl(fileArea(file))}/${file.id}`, {
        name: name.trim(),
        folder,
        ...(target !== fileArea(file) ? { workflow_id: target } : {}),
      });
      setMoving(null);
      await reload(target);
    });
  };

  const view = async (file: ProjectFile) => {
    setViewFile(file);
    setViewContent(null);
    if (isImage(file.mime_type, file.original_name)) return;
    try {
      const res = await fetch(`${fileUrl(file)}/download`);
      if (!res.ok) throw new Error(`Failed to fetch file: ${res.status}`);
      setViewContent(await res.text());
    } catch (e) {
      setViewContent(`Error loading file: ${String(e)}`);
    }
  };

  const showHistory = async (file: ProjectFile) => {
    setHistoryFile(file);
    setVersions(null);
    try {
      setVersions(await apiFetch<ProjectFileVersion[]>(`${areaUrl(fileArea(file))}/${file.id}/versions`, { cache: 'no-store' }));
    } catch (e) {
      setError(String(e));
      setHistoryFile(null);
    }
  };

  const download = (file: ProjectFile) => {
    const a = document.createElement('a');
    a.href = `${fileUrl(file)}/download`;
    a.download = file.original_name;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
  };

  const here = location.kind === 'area' ? location.workflowId : null;
  const mayUpload = location.kind === 'area' && can('files.upload', here);
  const mayDelete = location.kind === 'area' && can('files.delete', here);
  const subfolders = location.kind === 'area' && current ? childFolders(current.folders, current.files, location.folder) : [];
  const files = location.kind === 'area' && current ? filesIn(current.files, location.folder) : [];
  const showWorkflowsFolder = !rootedAtWorkflow && location.kind === 'area' && location.workflowId == null && location.folder === '';

  return (
    <div
      className={`space-y-4 rounded-xl ${dragging ? 'outline outline-2 outline-amber-400/60' : ''}`}
      onDragOver={(e) => { if (mayUpload) { e.preventDefault(); setDragging(true); } }}
      onDragLeave={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragging(false); }}
      onDrop={(e) => {
        if (!mayUpload) return;
        e.preventDefault();
        setDragging(false);
        void droppedUploads(e.dataTransfer).then(upload, (err) => setError(String(err)));
      }}
    >
      {/* Breadcrumb and actions */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <nav aria-label="Folder" className="flex min-w-0 flex-wrap items-center gap-1 text-sm">
          {crumbs.map((crumb, index) => (
            <span key={index} className="flex items-center gap-1">
              {index > 0 && <ChevronRight className="h-3.5 w-3.5 text-slate-600" />}
              {index === crumbs.length - 1
                ? <span className="font-semibold text-white">{crumb.label}</span>
                : <button className="text-slate-400 hover:text-amber-300" onClick={() => open(crumb.to)}>{crumb.label}</button>}
            </span>
          ))}
        </nav>
        {mayUpload && (
          <div className="flex flex-wrap items-center gap-2">
            {busy && <span className="text-xs text-amber-300 animate-pulse">{busy}</span>}
            <input ref={filesInput} type="file" multiple className="hidden" onChange={(e) => {
              upload([...(e.target.files ?? [])].map(file => ({ file })));
              e.target.value = '';
            }} />
            <input
              ref={(el) => { folderInput.current = el; el?.setAttribute('webkitdirectory', ''); }}
              type="file" multiple className="hidden"
              onChange={(e) => {
                upload([...(e.target.files ?? [])].map(file => ({ file, relativePath: file.webkitRelativePath })));
                e.target.value = '';
              }}
            />
            <Button variant="ghost" size="sm" onClick={() => setNewFolder('')} disabled={Boolean(busy)}>
              <FolderPlus className="w-3.5 h-3.5" /> New folder
            </Button>
            <Button variant="ghost" size="sm" onClick={() => folderInput.current?.click()} disabled={Boolean(busy)}>
              <FolderUp className="w-3.5 h-3.5" /> Upload folder
            </Button>
            <Button variant="primary" size="sm" onClick={() => filesInput.current?.click()} loading={Boolean(busy)}>
              <Upload className="w-3.5 h-3.5" /> Upload files
            </Button>
          </div>
        )}
      </div>
      <input ref={replaceInput} type="file" className="hidden" onChange={(e) => {
        const replacement = e.target.files?.[0];
        if (replacement && replaceFile) replace(replaceFile, replacement);
        setReplaceFile(null);
        e.target.value = '';
      }} />

      {error && (
        <div className="bg-red-900/30 border border-red-700 rounded-lg p-3 text-red-300 text-sm flex items-center justify-between">
          <span>{error}</span>
          <button onClick={() => setError(null)} aria-label="Dismiss"><X className="w-4 h-4" /></button>
        </div>
      )}
      {notice && (
        <div className="bg-green-900/30 border border-green-700/50 rounded-lg p-3 text-green-300 text-sm flex items-center justify-between">
          <span>{notice}</span>
          <button onClick={() => setNotice(null)} aria-label="Dismiss"><X className="w-4 h-4" /></button>
        </div>
      )}

      {newFolder !== null && (
        <form className="flex items-center gap-2" onSubmit={(e) => { e.preventDefault(); createFolder(); }}>
          <Folder className="w-4 h-4 text-amber-300" />
          <input
            autoFocus value={newFolder} onChange={(e) => setNewFolder(e.target.value)} placeholder="Folder name"
            className="rounded-lg border border-slate-700 bg-slate-900 px-3 py-1.5 text-sm text-white"
          />
          <Button size="sm" variant="primary" type="submit" disabled={!newFolder.trim()}>Create</Button>
          <Button size="sm" variant="ghost" type="button" onClick={() => setNewFolder(null)}>Cancel</Button>
        </form>
      )}

      {loading ? (
        <div className="flex items-center justify-center h-24">
          <div className="w-6 h-6 border-2 border-amber-400 border-t-transparent rounded-full animate-spin" />
        </div>
      ) : location.kind === 'workflows' ? (
        <div className="space-y-1">
          {workflows.length === 0 && <Card><div className="py-6 text-center text-sm text-slate-500">This project has no workflows.</div></Card>}
          {workflows.map(workflow => (
            <Card key={workflow.id} className="hover:border-slate-600 transition-colors">
              <button className="flex w-full items-center gap-3 text-left" onClick={() => open({ kind: 'area', workflowId: workflow.id, folder: '' })}>
                <Folder className="w-4 h-4 text-amber-300" />
                <span className="flex-1 truncate text-sm font-medium text-white">{workflow.name}</span>
                {workflow.status !== 'active' && <Badge variant="workspace">{workflow.status}</Badge>}
                <span className="text-xs text-slate-500">{workflow.file_count} file{workflow.file_count === 1 ? '' : 's'}</span>
              </button>
            </Card>
          ))}
        </div>
      ) : (
        <div className="space-y-1">
          {showWorkflowsFolder && (
            <Card className="hover:border-slate-600 transition-colors">
              <button className="flex w-full items-center gap-3 text-left" onClick={() => open({ kind: 'workflows' })}>
                <Folder className="w-4 h-4 text-amber-300" />
                <span className="flex-1 text-sm font-medium text-white">Workflows</span>
                <span className="text-xs text-slate-500">{workflows.length} workflow folder{workflows.length === 1 ? '' : 's'}</span>
              </button>
            </Card>
          )}

          {subfolders.map(folder => {
            const counts = folderContents(current!.folders, current!.files, folder);
            return (
              <Card key={folder} className="hover:border-slate-600 transition-colors">
                <div className="flex items-center gap-3">
                  <Folder className="w-4 h-4 shrink-0 text-amber-300" />
                  {renaming?.path === folder ? (
                    <form className="flex flex-1 items-center gap-2" onSubmit={(e) => { e.preventDefault(); renameFolder(); }}>
                      <input
                        autoFocus value={renaming.value} onChange={(e) => setRenaming({ path: folder, value: e.target.value })}
                        className="flex-1 rounded-lg border border-slate-700 bg-slate-900 px-3 py-1 text-sm text-white"
                      />
                      <Button size="sm" variant="primary" type="submit">Rename</Button>
                      <Button size="sm" variant="ghost" type="button" onClick={() => setRenaming(null)}>Cancel</Button>
                    </form>
                  ) : (
                    <button className="flex-1 truncate text-left text-sm font-medium text-white hover:text-amber-200"
                      onClick={() => open({ kind: 'area', workflowId: here, folder })}>
                      {folderName(folder)}
                    </button>
                  )}
                  <span className="text-xs text-slate-500 shrink-0">
                    {counts.files} file{counts.files === 1 ? '' : 's'}{counts.folders ? `, ${counts.folders} folder${counts.folders === 1 ? '' : 's'}` : ''}
                  </span>
                  {renaming?.path !== folder && (
                    <div className="flex items-center gap-1 shrink-0">
                      {mayUpload && (
                        <Button variant="ghost" size="sm" title="Rename" onClick={() => setRenaming({ path: folder, value: folderName(folder) })}>
                          <Pencil className="w-3.5 h-3.5" />
                        </Button>
                      )}
                      {mayDelete && (confirmFolder === folder ? (
                        <>
                          <span className="text-xs text-red-400">
                            Delete{counts.files ? ` with ${counts.files} file${counts.files === 1 ? '' : 's'}` : ''}?
                          </span>
                          <Button variant="ghost" size="sm" onClick={() => deleteFolder(folder)}><span className="text-red-400 text-xs">Yes</span></Button>
                          <Button variant="ghost" size="sm" onClick={() => setConfirmFolder(null)}><X className="w-3 h-3" /></Button>
                        </>
                      ) : (
                        <Button variant="ghost" size="sm" title="Delete folder" onClick={() => setConfirmFolder(folder)}>
                          <Trash2 className="w-3.5 h-3.5 text-red-400" />
                        </Button>
                      ))}
                    </div>
                  )}
                </div>
              </Card>
            );
          })}

          {files.map(file => (
            <Card key={file.id} className="hover:border-slate-600 transition-colors">
              <div className="flex items-center gap-3">
                <div className="shrink-0">{getFileIcon(file.mime_type)}</div>
                <div className="flex-1 min-w-0">
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="text-white text-sm font-medium truncate max-w-xs">{file.original_name}</span>
                    <Badge variant="workspace">{file.mime_type.split('/').pop()}</Badge>
                    <Badge variant="workspace">v{getProjectFileCurrentVersion(file)}</Badge>
                  </div>
                  <div className="text-xs text-slate-500 mt-0.5 flex gap-3 flex-wrap">
                    {getProjectFileLatestMetadata(file).map((item) => <span key={item}>{item}</span>)}
                  </div>
                  <div className="text-xs text-slate-600 mt-0.5 flex gap-3 flex-wrap">
                    {getProjectFileOriginalUploadMetadata(file).map((item) => <span key={item}>{item}</span>)}
                  </div>
                </div>
                <div className="flex items-center gap-1 shrink-0">
                  <Button variant="ghost" size="sm" onClick={() => void showHistory(file)} title="Version history">
                    <History className="w-3.5 h-3.5" />
                  </Button>
                  {mayUpload && (
                    <>
                      <Button variant="ghost" size="sm" title="Upload a new version" onClick={() => { setReplaceFile(file); replaceInput.current?.click(); }}>
                        <Replace className="w-3.5 h-3.5" />
                      </Button>
                      <Button variant="ghost" size="sm" title="Rename or move"
                        onClick={() => setMoving({ file, name: file.original_name, destination: `${areaKey(fileArea(file))}|${file.folder}` })}>
                        <FolderInput className="w-3.5 h-3.5" />
                      </Button>
                    </>
                  )}
                  {isViewable(file.mime_type, file.original_name) && (
                    <Button variant="ghost" size="sm" onClick={() => void view(file)} title="View">
                      <Eye className="w-3.5 h-3.5" />
                    </Button>
                  )}
                  <Button variant="ghost" size="sm" onClick={() => download(file)} title="Download">
                    <Download className="w-3.5 h-3.5" />
                  </Button>
                  {mayDelete && (confirmFile === file.id ? (
                    <>
                      <span className="text-xs text-red-400">Delete?</span>
                      <Button variant="ghost" size="sm" onClick={() => deleteFile(file)}><span className="text-red-400 text-xs">Yes</span></Button>
                      <Button variant="ghost" size="sm" onClick={() => setConfirmFile(null)}><X className="w-3 h-3" /></Button>
                    </>
                  ) : (
                    <Button variant="ghost" size="sm" onClick={() => setConfirmFile(file.id)} title="Delete">
                      <Trash2 className="w-3.5 h-3.5 text-red-400" />
                    </Button>
                  ))}
                </div>
              </div>
            </Card>
          ))}

          {!showWorkflowsFolder && subfolders.length === 0 && files.length === 0 && (
            <Card>
              <div className="text-center py-8 text-slate-500 text-sm">
                {mayUpload ? 'This folder is empty. Upload files or a folder, or drop them here.' : 'This folder is empty.'}
              </div>
            </Card>
          )}
          {mayUpload && (subfolders.length > 0 || files.length > 0 || showWorkflowsFolder) && (
            <p className="text-xs text-slate-600">Drop files or folders here to upload them into this folder. A file with the same name becomes a new version of it.</p>
          )}
        </div>
      )}

      {/* Rename or move */}
      {moving && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/70">
          <form
            className="w-full max-w-lg space-y-4 rounded-xl border border-slate-600 bg-slate-800 p-5 shadow-2xl"
            onSubmit={(e) => { e.preventDefault(); moveFile(); }}
          >
            <div className="flex items-center justify-between">
              <h3 className="font-semibold text-white">Rename or move {moving.file.original_name}</h3>
              <button type="button" onClick={() => setMoving(null)} aria-label="Close"><X className="w-4 h-4 text-slate-400" /></button>
            </div>
            <label className="block text-sm text-slate-300">
              Name
              <input
                value={moving.name} onChange={(e) => setMoving({ ...moving, name: e.target.value })}
                className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-sm text-white"
              />
            </label>
            <label className="block text-sm text-slate-300">
              Folder
              <select
                value={moving.destination} onChange={(e) => setMoving({ ...moving, destination: e.target.value })}
                className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-sm text-white"
              >
                {destinations.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
              </select>
            </label>
            <p className="text-xs text-slate-500">The file keeps its version history wherever it goes.</p>
            <div className="flex justify-end gap-2">
              <Button type="button" variant="ghost" size="sm" onClick={() => setMoving(null)}>Cancel</Button>
              <Button type="submit" variant="primary" size="sm" disabled={!moving.name.trim() || Boolean(busy)}>Save</Button>
            </div>
          </form>
        </div>
      )}

      {/* View */}
      {viewFile && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/70">
          <div className="bg-slate-800 border border-slate-600 rounded-xl w-full max-w-4xl max-h-[90vh] flex flex-col shadow-2xl">
            <div className="flex items-center justify-between px-4 py-3 border-b border-slate-700">
              <div className="flex items-center gap-2 min-w-0">
                {getFileIcon(viewFile.mime_type)}
                <span className="text-white font-medium truncate">{viewFile.path ?? viewFile.original_name}</span>
                <span className="text-slate-500 text-xs">{formatProjectFileBytes(viewFile.size_bytes)}</span>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <Button variant="ghost" size="sm" onClick={() => download(viewFile)}>
                  <Download className="w-3.5 h-3.5" /> Download
                </Button>
                <Button variant="ghost" size="sm" onClick={() => { setViewFile(null); setViewContent(null); }}>
                  <X className="w-4 h-4" />
                </Button>
              </div>
            </div>
            <div className="flex-1 overflow-auto p-4">
              {isImage(viewFile.mime_type, viewFile.original_name) ? (
                <div className="flex items-center justify-center">
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img src={`${fileUrl(viewFile)}/download`} alt={viewFile.original_name} className="max-w-full max-h-[70vh] object-contain rounded-lg" />
                </div>
              ) : viewContent === null ? (
                <div className="flex items-center justify-center h-32">
                  <div className="w-6 h-6 border-2 border-amber-400 border-t-transparent rounded-full animate-spin" />
                </div>
              ) : (
                <pre className="text-slate-200 text-xs font-mono whitespace-pre-wrap break-words bg-slate-900 rounded-lg p-4 overflow-auto">{viewContent}</pre>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Version history */}
      {historyFile && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/70">
          <div className="bg-slate-800 border border-slate-600 rounded-xl w-full max-w-2xl max-h-[85vh] flex flex-col shadow-2xl">
            <div className="flex items-center justify-between px-4 py-3 border-b border-slate-700">
              <div className="flex items-center gap-2 min-w-0">
                <History className="w-4 h-4 text-amber-300" />
                <span className="text-white font-medium truncate">{historyFile.path ?? historyFile.original_name}</span>
                <span className="text-slate-500 text-xs">v{getProjectFileCurrentVersion(historyFile)}</span>
              </div>
              <Button variant="ghost" size="sm" onClick={() => { setHistoryFile(null); setVersions(null); }}>
                <X className="w-4 h-4" />
              </Button>
            </div>
            <div className="flex-1 overflow-auto p-4">
              {versions === null ? (
                <div className="flex items-center justify-center h-24">
                  <div className="w-6 h-6 border-2 border-amber-400 border-t-transparent rounded-full animate-spin" />
                </div>
              ) : (
                <div className="space-y-2">
                  {versions.map((version) => (
                    <div key={version.id} className="rounded-lg border border-slate-700 bg-slate-900/40 px-3 py-2">
                      <div className="flex items-center justify-between gap-3">
                        <div className="min-w-0">
                          <div className="flex items-center gap-2">
                            <span className="text-sm font-medium text-white">Version {version.version_number}</span>
                            {version.version_number === historyFile.current_version && <Badge variant="workspace">current</Badge>}
                          </div>
                          <div className="mt-1 text-xs text-slate-500 flex gap-3 flex-wrap">
                            {getProjectFileVersionMetadata(version).map((item) => <span key={item}>{item}</span>)}
                          </div>
                        </div>
                        <div className="text-right text-xs text-slate-500 shrink-0">
                          <div>{version.mime_type}</div>
                          <div className="max-w-[12rem] truncate">{version.original_name}</div>
                        </div>
                      </div>
                    </div>
                  ))}
                  {versions.length === 0 && <div className="text-center py-8 text-slate-500 text-sm">No versions recorded.</div>}
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

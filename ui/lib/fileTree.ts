// Folder-tree helpers for project and workflow files. Folders are paths like "Research/Leads";
// '' is the top level. The API compares names without case, so these helpers do too.

export type TreeFile = { id: number; folder: string; original_name: string };

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

export function joinFolder(...parts: string[]): string {
  return parts.flatMap(part => part.split('/')).map(part => part.trim()).filter(Boolean).join('/');
}

export function parentFolder(folder: string): string {
  const index = folder.lastIndexOf('/');
  return index < 0 ? '' : folder.slice(0, index);
}

export function folderName(folder: string): string {
  return folder.slice(folder.lastIndexOf('/') + 1);
}

/** Every folder that exists, whether listed by the API or implied by a file inside it. */
export function allFolders(folders: string[], files: TreeFile[]): string[] {
  const seen = new Map<string, string>();
  const add = (folder: string) => {
    for (let current = folder; current; current = parentFolder(current)) {
      if (!seen.has(current.toLowerCase())) seen.set(current.toLowerCase(), current);
    }
  };
  folders.forEach(add);
  files.forEach(file => add(file.folder));
  return [...seen.values()].sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }));
}

/** The folders directly inside `current`. */
export function childFolders(folders: string[], files: TreeFile[], current: string): string[] {
  return allFolders(folders, files).filter(folder => same(parentFolder(folder), current) && folder !== '');
}

export function filesIn<T extends TreeFile>(files: T[], current: string): T[] {
  return files
    .filter(file => same(file.folder, current))
    .sort((a, b) => a.original_name.localeCompare(b.original_name, undefined, { sensitivity: 'base' }));
}

export function inside(folder: string, ancestor: string): boolean {
  return same(folder, ancestor) || folder.toLowerCase().startsWith(`${ancestor.toLowerCase()}/`);
}

/** How many files and folders a folder holds, at any depth. */
export function folderContents(folders: string[], files: TreeFile[], folder: string): { files: number; folders: number } {
  return {
    files: files.filter(file => inside(file.folder, folder)).length,
    folders: allFolders(folders, files).filter(other => !same(other, folder) && inside(other, folder)).length,
  };
}

/**
 * Where each uploaded file goes: `current` plus the folders of its path relative to what was
 * picked or dropped ("Specs/v1/plan.md" from a folder upload lands in current/Specs/v1).
 */
export function uploadFolder(current: string, relativePath: string | undefined): string {
  if (!relativePath || !relativePath.includes('/')) return current;
  return joinFolder(current, parentFolder(relativePath));
}

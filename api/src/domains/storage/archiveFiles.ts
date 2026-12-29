import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { constants, promises as fs, type Stats } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { sessionRoots, nativeId, validTranscript, type Transcript } from './runtimeSessions';
import { hostConfig } from './inventory';

export const inputLimit = 16 * 1024 ** 2;
export const encodedLimit = 26 * 1024 ** 2;
export const hash = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');
export function requireSafe(condition: unknown): asserts condition {
  if (!condition) throw new Error('Session archive safety check failed');
}
const segment = (name: string) => !!name && !['.', '..'].includes(name) && !/[\\/\0]/.test(name);
const identity = (s: Stats) => [s.dev, s.ino, s.size, s.mtimeMs, s.mode].join(':');

async function directory(root: string, device: number) {
  const stat = await fs.lstat(root);
  requireSafe(
    stat.isDirectory() &&
      stat.dev === device &&
      (await fs.realpath(root)) === root &&
      stat.uid === process.getuid?.() &&
      !(stat.mode & 0o022),
  );
  return stat;
}

export async function archiveHost(writing = false, sourceId = 'sessions') {
  const config = await hostConfig();
  const { sessionArchives } = config.roots;
  const profiles = sessionRoots(config);
  const profile = profiles.find((entry) => entry.id === sourceId);
  requireSafe(profile);
  const sessions = profile.root;
  const keyFile = config.archiveKeyFile;
  if (writing)
    requireSafe(config.allowSessionArchives === true && process.env.AGENT_HQ_DISABLE_ARCHIVING !== '1');
  requireSafe(
    sessions &&
      sessionArchives &&
      keyFile &&
      [sessions, sessionArchives, keyFile].every((p) => path.isAbsolute(p)),
  );
  const source = await fs.realpath(sessions);
  const vault = await fs.realpath(sessionArchives);
  const keyPath = await fs.realpath(keyFile);
  const device = Number(profile.device);
  const vaultDevice = Number(config.devices?.sessionArchives);
  const src = await directory(source, device);
  const dest = await directory(vault, vaultDevice);
  requireSafe(source !== '/' && vault !== '/' && !(dest.mode & 0o077));
  const separate = (a: string, b: string) => a !== b && !a.startsWith(b + '/') && !b.startsWith(a + '/');
  requireSafe(separate(source, vault) && !keyPath.startsWith(source + '/'));
  if (writing) {
    const locations = [
      ...profiles.filter((p) => p.id !== sourceId).map((p) => p.root),
      config.roots.workspaces,
      config.roots.databaseBackups,
      config.roots.backups,
    ];
    for (const location of locations) {
      if (!location) continue;
      const root = await fs.realpath(location);
      requireSafe(separate(root, vault) && separate(root, source) && !keyPath.startsWith(root + '/'));
    }
  }
  const keyStat = await fs.lstat(keyFile);
  requireSafe(
    keyStat.isFile() &&
      keyStat.uid === process.getuid?.() &&
      keyStat.nlink === 1 &&
      !(keyStat.mode & 0o077) &&
      !keyPath.startsWith(vault + '/') &&
      keyStat.size === 32,
  );
  const key = await readBounded(keyPath, 32);
  requireSafe(key.length === 32);
  const pinned = config.pinnedSessions ?? [];
  requireSafe(Array.isArray(pinned) && pinned.every((id) => typeof id === 'string' && !!id.trim()));
  const binding = hash(
    JSON.stringify([
      profile.id,
      profile.runtime,
      source,
      src.dev,
      src.ino,
      vault,
      dest.dev,
      dest.ino,
      hash(key),
    ]),
  );
  return {
    profile,
    source,
    vault,
    key,
    binding,
    device,
    vaultDevice,
    pinned: new Set(pinned.map((id) => id.trim().toLowerCase())),
  };
}
export type ArchiveHost = Awaited<ReturnType<typeof archiveHost>>;

export async function capacity(root: string, bytes: number) {
  const stat = await fs.statfs(root);
  requireSafe(stat.bavail * stat.bsize >= bytes + 16 * 1024 ** 2);
}

export async function readBounded(name: string, limit: number) {
  const file = await fs.open(name, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const start = await file.stat();
    requireSafe(
      start.isFile() && start.nlink === 1 && start.size <= limit && start.uid === process.getuid?.(),
    );
    const data = Buffer.alloc(start.size);
    let offset = 0;
    while (offset < data.length) {
      const { bytesRead } = await file.read(data, offset, data.length - offset, offset);
      requireSafe(bytesRead > 0);
      offset += bytesRead;
    }
    requireSafe(identity(start) === identity(await file.stat()));
    return data;
  } finally {
    await file.close();
  }
}

export async function syncDirectory(dir: string) {
  const fd = await fs.open(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    await fd.sync();
  } finally {
    await fd.close();
  }
}

// Link from a private staging file. link() refuses even an existing dangling symlink.
export async function publish(dir: string, destination: string, data: Buffer, mtime?: number) {
  const staging = path.join(dir, '.staging-' + randomUUID());
  const file = await fs.open(staging, 'wx', 0o600);
  try {
    await file.writeFile(data);
    if (mtime !== undefined) await file.utimes(mtime / 1000, mtime / 1000);
    await file.sync();
    await file.close();
    requireSafe(hash(await readBounded(staging, data.length)) === hash(data));
    await fs.link(staging, destination);
  } finally {
    await file.close();
    await fs.unlink(staging);
  }
  await syncDirectory(path.dirname(destination));
}

type Entry = { name: string; stamp: string; modified: number; data: string | null };
export type Bundle = Transcript & { version: 1; projectInode: number; entries: Entry[] };
function sidecar(t: Transcript) {
  return t.runtime === 'claude-code' ? nativeId(t.key) : null;
}

export function validateBundle(bundle: Bundle, host: ArchiveHost, key: string) {
  requireSafe(
    bundle.version === 1 &&
      bundle.key === key &&
      bundle.sourceId === host.profile.id &&
      bundle.runtime === host.profile.runtime &&
      validTranscript(bundle),
  );
  const folder = sidecar(bundle);
  const seen = new Set<string>();
  for (const { name, data } of bundle.entries) {
    const parts = name.split('/');
    requireSafe(parts.every(segment) && !seen.has(name));
    if (name === bundle.file) requireSafe(data);
    else requireSafe(folder && parts[0] === folder && (name !== folder || data === null));
    seen.add(name);
  }
  requireSafe(seen.has(bundle.file));
}

async function statIfPresent(name: string) {
  try {
    return await fs.lstat(name);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

// Read one bounded session at a time. The manifest includes empty directories,
// binary tool output, file identity and mtimes. Never follow nested aliases.
export async function snapshot(host: ArchiveHost, transcript: Transcript, quarantine?: string) {
  const { project, key, file, sourceId, runtime } = transcript;
  requireSafe(
    host.profile.id === sourceId && host.profile.runtime === runtime && validTranscript(transcript),
  );
  const dir = path.join(host.source, project);
  const projectInode = (await directory(dir, host.device)).ino;
  const root = quarantine ?? dir;
  if (quarantine) await directory(quarantine, host.device);
  const entries: Entry[] = [];
  let bytes = 0;
  async function walk(name: string) {
    const file = path.join(root, name);
    const stat = await fs.lstat(file);
    requireSafe(
      entries.length < 2048 &&
        name.length <= 1024 &&
        name.split('/').length <= 64 &&
        stat.dev === host.device &&
        stat.uid === process.getuid?.() &&
        (await fs.realpath(file)) === file,
    );
    const entry: Entry = { name, stamp: identity(stat), modified: stat.mtimeMs, data: null };
    entries.push(entry);
    if (stat.isDirectory()) {
      await directory(file, host.device);
      for (const child of (await fs.readdir(file)).sort()) {
        requireSafe(segment(child));
        await walk(name + '/' + child);
      }
    } else {
      requireSafe(stat.isFile() && stat.nlink === 1 && stat.size <= inputLimit - bytes);
      const data = await readBounded(file, inputLimit - bytes);
      bytes += data.length;
      entry.data = data.toString('base64');
    }
    requireSafe(identity(await fs.lstat(file)) === entry.stamp);
  }
  const folder = sidecar(transcript);
  if (folder && (await statIfPresent(path.join(root, folder)))) await walk(folder);
  await walk(file);
  const bundle: Bundle = { version: 1, project, projectInode, key, file, sourceId, runtime, entries };
  validateBundle(bundle, host, key);
  const encoded = Buffer.from(JSON.stringify(bundle));
  requireSafe(encoded.length <= encodedLimit);
  return { bundle, bytes, encoded, digest: hash(encoded) };
}

// Ask lsof about an open sentinel too. Empty output, permission errors and a
// missing executable must never be mistaken for evidence of no open handles.
export async function ensureClosed(root: string, bundle: Bundle) {
  const sentinel = await fs.open(root, 'r');
  try {
    const inode = String((await sentinel.stat()).ino);
    const names = bundle.entries.map((entry) => path.join(root, entry.name));
    for (let i = 0; i < names.length; i += 64) {
      const { stdout, stderr } = await promisify(execFile)(
        'lsof',
        ['-Fi', '--', root, ...names.slice(i, i + 64)],
        { timeout: 10000 },
      ).catch((error: { code?: number; stdout: string; stderr: string }) => {
        // Some lsof versions return 1 when even one requested file is closed.
        // The sentinel must still be present, with no other inodes or errors.
        if (error.code !== 1) throw error;
        return error;
      });
      const inodes = stdout.split('\n').filter((s) => s.startsWith('i'));
      requireSafe(!stderr && inodes.length && inodes.every((s) => s === 'i' + inode));
    }
  } finally {
    await sentinel.close();
  }
}

export async function retire(
  host: ArchiveHost,
  id: string,
  bundle: Bundle,
  digest: string,
  confirm: () => Promise<void>,
) {
  const { project } = bundle;
  const dir = path.join(host.source, project);
  const quarantine = path.join(dir, '.agent-hq-' + id);
  requireSafe((await directory(dir, host.device)).ino === bundle.projectInode);
  await fs.mkdir(quarantine, { mode: 0o700 });
  const moved: string[] = [];
  const folder = sidecar(bundle);
  const names = folder ? [bundle.file, folder] : [bundle.file];
  let verified = false;
  try {
    for (const name of names) {
      if (!bundle.entries.some((e) => e.name === name)) continue;
      await fs.rename(path.join(dir, name), path.join(quarantine, name));
      moved.push(name);
    }
    for (const name of names) requireSafe(!(await statIfPresent(path.join(dir, name))));
    requireSafe((await snapshot(host, bundle, quarantine)).digest === digest);
    await ensureClosed(quarantine, bundle);
    await confirm();
    verified = true;
    // Remove only the exact files verified in the private quarantine.
    for (const entry of [...bundle.entries].reverse()) {
      const file = path.join(quarantine, entry.name);
      requireSafe((await fs.realpath(file)) === file);
      if (entry.data === null) await fs.rmdir(file);
      else {
        const stat = await fs.lstat(file);
        requireSafe(stat.nlink === 1 && identity(stat) === entry.stamp);
        await fs.unlink(file);
      }
    }
    await fs.rmdir(quarantine);
    await syncDirectory(dir);
  } catch (error) {
    if (!verified) {
      for (const name of moved.reverse()) {
        const target = path.join(dir, name);
        if (!(await statIfPresent(target))) await fs.rename(path.join(quarantine, name), target);
      }
      await fs.rmdir(quarantine).catch(() => {});
    }
    throw error;
  }
}

export async function recover(host: ArchiveHost, bundle: Bundle, bytes: number) {
  const dir = path.join(host.source, bundle.project);
  requireSafe((await directory(dir, host.device)).ino === bundle.projectInode);
  await capacity(dir, bytes);
  const entries = new Map(bundle.entries.map((e) => [e.name, e]));
  // Check every conflict before promoting anything. Identical files may
  // already exist after an interrupted restore. Publish the transcript last.
  const missing: Entry[] = [];
  for (const entry of bundle.entries) {
    const file = path.join(dir, entry.name);
    const stat = await statIfPresent(file);
    if (!stat) {
      missing.push(entry);
      continue;
    }
    requireSafe(stat.dev === host.device && (await fs.realpath(file)) === file);
    if (entry.data === null) {
      await directory(file, host.device);
      for (const child of await fs.readdir(file)) requireSafe(entries.has(entry.name + '/' + child));
    } else requireSafe((await readBounded(file, inputLimit)).toString('base64') === entry.data);
  }
  const folder = sidecar(bundle);
  if (folder && !entries.has(folder)) requireSafe(!(await statIfPresent(path.join(dir, folder))));
  for (const entry of missing) {
    const file = path.join(dir, entry.name);
    const parent = path.dirname(file);
    await directory(parent, host.device);
    if (entry.data === null) {
      await fs.mkdir(file, { mode: 0o700 });
      await syncDirectory(parent);
    } else await publish(parent, file, Buffer.from(entry.data, 'base64'), entry.modified);
  }
  for (const entry of missing.reverse())
    if (entry.data === null) {
      const time = entry.modified / 1000;
      await fs.utimes(path.join(dir, entry.name), time, time);
    }
  const restored = await snapshot(host, bundle);
  requireSafe(
    restored.bundle.entries.length === entries.size &&
      restored.bundle.entries.every((e) => entries.get(e.name)?.data === e.data),
  );
}

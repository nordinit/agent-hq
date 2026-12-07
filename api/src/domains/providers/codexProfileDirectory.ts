import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { isAllowedRuntimeHome } from '../../lib/hostPathPolicy';
import { codexProviderHomeReference } from '../../runtimes/codex/auth';

function bindingFile(tenantId: number, ref: string): string {
  if (!Number.isSafeInteger(tenantId) || tenantId <= 0 || !/^codex:[0-9a-f]{12}$/.test(ref)) {
    throw new Error('Invalid Codex connection identity.');
  }
  const dataRoot = process.env.AGENT_HQ_DATA_DIR?.trim() || path.join(os.homedir(), '.agent-hq');
  return path.join(dataRoot, 'provider-profiles', String(tenantId), ref.slice('codex:'.length) + '.json');
}

export function rememberCodexDirectory(tenantId: number, ref: string, directory: string): void {
  if (ref === 'codex:default') return;
  if (!isAllowedRuntimeHome('codex', directory) || codexProviderHomeReference(directory) !== ref) {
    throw new Error('The Codex directory does not match this connection.');
  }
  const file = bindingFile(tenantId, ref);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = file + '.' + randomUUID();
  try {
    fs.writeFileSync(temporary, JSON.stringify(path.resolve(directory)), { mode: 0o600, flag: 'wx' });
    fs.renameSync(temporary, file);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

/** Only called with a reference from a tenant-owned, registered provider connection. */
export function withCodexDirectory(tenantId: number, ref: string, config: Record<string, unknown>): Record<string, unknown> {
  if (typeof config.codexHome === 'string' && config.codexHome.trim()) return config;
  if (ref === 'codex:default') {
    return { ...config, codexHome: path.join(os.homedir(), '.codex') };
  }
  const file = bindingFile(tenantId, ref);
  let directory: unknown;
  try {
    directory = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    // Older Settings registrations kept only a digest. Match the customary ~/.codex-* homes
    // by name without inspecting any profile's contents or selecting a different login.
    const home = os.homedir();
    directory = fs.readdirSync(home, { withFileTypes: true })
      .filter(entry => entry.name.startsWith('.codex-') && (entry.isDirectory() || entry.isSymbolicLink()))
      .map(entry => path.join(home, entry.name))
      .find(candidate => codexProviderHomeReference(candidate) === ref);
    if (!directory) return config; // Older linked agents can still specify codexHomeRoot or CODEX_HOME.
  }
  if (typeof directory !== 'string' || !isAllowedRuntimeHome('codex', directory) || codexProviderHomeReference(directory) !== ref) {
    throw new Error('Reconnect this Codex profile in Settings to verify its directory.');
  }
  return { ...config, codexHome: directory };
}

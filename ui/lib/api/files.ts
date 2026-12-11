import { apiFetch } from './http';
import type { ArtifactFile, ArtifactTree } from './types';

export const filesClient = {
// Artifacts / Workspaces
getArtifactTree: (agentId?: number) => {
  const qs = agentId ? `?agentId=${agentId}` : '';
  return apiFetch<ArtifactTree>(`/api/v1/artifacts/tree${qs}`);
},
getArtifactFile: (path: string, agentId?: number) => {
  const qs = agentId ? `&agentId=${agentId}` : '';
  return apiFetch<ArtifactFile>(`/api/v1/artifacts/file?path=${encodeURIComponent(path)}${qs}`);
},
saveArtifactFile: (path: string, content: string, agentId?: number) => {
  const qs = agentId ? `&agentId=${agentId}` : '';
  return apiFetch<{ ok: boolean; path: string; size: number; modified: string }>(
    `/api/v1/artifacts/file?path=${encodeURIComponent(path)}${qs}`,
    { method: 'PUT', body: JSON.stringify({ content }) }
  );
},
deleteArtifact: (path: string, agentId?: number) => {
  const qs = agentId ? `&agentId=${agentId}` : '';
  return apiFetch<{ ok: boolean; path: string }>(
    `/api/v1/artifacts/file?path=${encodeURIComponent(path)}${qs}`,
    { method: 'DELETE' }
  );
},
renameArtifact: (oldPath: string, newPath: string, agentId?: number) => {
  const qs = agentId ? `?agentId=${agentId}` : '';
  return apiFetch<{ ok: boolean; oldPath: string; newPath: string }>(
    `/api/v1/artifacts/rename${qs}`,
    { method: 'POST', body: JSON.stringify({ oldPath, newPath }) }
  );
},
createArtifactDir: (path: string, agentId?: number) => {
  const qs = agentId ? `&agentId=${agentId}` : '';
  return apiFetch<{ ok: boolean; path: string }>(
    `/api/v1/artifacts/mkdir?path=${encodeURIComponent(path)}${qs}`,
    { method: 'POST' }
  );
},
};

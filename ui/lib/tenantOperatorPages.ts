import { extensionRoutes } from './extensionRoutes.ts';

// These pages use the authenticated v1 API proxy. Workspaces and Chat enforce tenant ownership on the API.
export function isTenantOperatorPage(path: string) {
  if (path === '/settings/logs' || /^\/settings\/integrations(?:\/|$)/.test(path) || Object.hasOwn(extensionRoutes, path)) return true;
  return /^\/(workspaces|chat|agents|teams|approvals|tasks|projects|workflows|workflow-definitions|routing|model-routing|metrics|context|capabilities|skills)(?:\/|$)/.test(path);
}

// These pages use the authenticated v1 API proxy. Host administration and the chat
// gateway have separate authentication and stay behind the installation operator login.
export function isTenantOperatorPage(path: string) {
  if (path === '/settings/logs') return true;
  return /^\/(agents|teams|approvals|tasks|projects|workflows|workflow-definitions|routing|model-routing|metrics|context|capabilities|skills)(?:\/|$)/.test(path);
}

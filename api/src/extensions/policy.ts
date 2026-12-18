import type { OperationPolicy } from '../domains/access/operations';

// The default build grants no extension capabilities or additional routes.
export const extraCapabilities = [] as const;
export const tenantPaths: RegExp[] = [];
export const tenantGrants: string[] = [];
export const toolGrants: Record<string, never> = {};
export const instructions = '';
export function extraOperation(_method: string, _path: string): OperationPolicy | null {
  return null;
}

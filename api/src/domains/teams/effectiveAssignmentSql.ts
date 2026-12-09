/** Effective enabled resources for a tenant and agent list, without loading executable settings.
 * Parameters are the tenant ID, agent IDs and resource tenant ID.
 */
export function effectiveAssignmentSql(kind: 'tool' | 'mcp_server'): string {
  const assignment = kind === 'tool' ? 'tool' : 'mcp';
  const resourceTable = kind === 'tool' ? 'tools' : 'mcp_servers';
  const resourceId = kind === 'tool' ? 'tool_id' : 'mcp_server_id';
  // Direct rows win, including explicit opt-outs. Multiple enabled teams count a resource once.
  return `
    WITH scope AS (
      SELECT id, tenant_id FROM agents WHERE tenant_id = ? AND id = ANY(?::bigint[])
    ), candidates AS (
      SELECT a.id AS agent_id, d.${resourceId} AS resource_id, d.enabled, true AS direct
      FROM scope a JOIN agent_${assignment}_assignments d ON d.agent_id = a.id
      UNION ALL
      SELECT a.id, g.${resourceId}, g.enabled, false
      FROM scope a
      JOIN team_members m ON m.agent_id = a.id AND m.enabled = 1
      JOIN teams t ON t.id = m.team_id AND t.tenant_id = a.tenant_id AND t.enabled = 1 AND t.deleted_at IS NULL
      JOIN team_${assignment}_assignments g ON g.team_id = t.id AND g.enabled = 1
    ), effective AS (
      SELECT DISTINCT ON (agent_id, resource_id) agent_id, resource_id, enabled
      FROM candidates ORDER BY agent_id, resource_id, direct DESC
    )
    SELECT e.agent_id, e.resource_id, r.slug
    FROM effective e JOIN ${resourceTable} r ON r.id = e.resource_id AND r.tenant_id = ? AND r.enabled = 1
    WHERE e.enabled = 1
  `;
}

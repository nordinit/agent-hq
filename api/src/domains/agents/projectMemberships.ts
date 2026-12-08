import type { Db } from '../../db/adapter/types';

// Both agent directory queries use the alias a.
export const agentProjectsColumn = `to_jsonb(ARRAY(
  SELECT m.project_id FROM agent_project_memberships m
  WHERE m.agent_id = a.id AND m.tenant_id = a.tenant_id ORDER BY m.project_id
)) AS project_ids`;

export async function changeProjectMembership(db: Db, tenantId: number, agentId: number, projectId: number, add: boolean) {
  return db.withTransaction(async tx => {
    const project = await tx.get('SELECT id FROM projects WHERE tenant_id = ? AND id = ? FOR KEY SHARE', tenantId, projectId);
    const agent = await tx.get<{ project_id: number | null }>(
      'SELECT project_id FROM agents WHERE tenant_id = ? AND id = ? AND deleted_at IS NULL FOR UPDATE', tenantId, agentId);
    if (!project || !agent) return false;
    if (add) {
      if (agent.project_id == null) {
        await tx.run('UPDATE agents SET project_id = ? WHERE id = ?', projectId, agentId);
      } else if (agent.project_id !== projectId) {
        await tx.run(`INSERT INTO agent_additional_projects (tenant_id, agent_id, project_id)
          VALUES (?, ?, ?) ON CONFLICT DO NOTHING RETURNING agent_id`, tenantId, agentId, projectId);
      }
    } else {
      await tx.run('DELETE FROM agent_additional_projects WHERE agent_id = ? AND project_id = ?', agentId, projectId);
      if (agent.project_id === projectId) {
        const next = await tx.value<number>('SELECT MIN(project_id) FROM agent_additional_projects WHERE agent_id = ?', agentId);
        await tx.run('UPDATE agents SET project_id = ? WHERE id = ?', next ?? null, agentId);
        if (next != null) await tx.run('DELETE FROM agent_additional_projects WHERE agent_id = ? AND project_id = ?', agentId, next);
      }
    }
    return true;
  });
}

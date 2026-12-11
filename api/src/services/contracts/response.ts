import { CONTRACT_PLACEHOLDER_DEFINITIONS, getAvailableContractPlaceholders } from './transportAdapters';
import type { ResolvedWorkflowTypeContract, WorkflowTypeRef } from './workflowTypeContracts';

/**
 * What the contract endpoints return. The default template's location on disk is left out:
 * tenants see the content they inherit, not the installation's file layout.
 */
export function agentContractResponse(type: WorkflowTypeRef, contract: ResolvedWorkflowTypeContract) {
  return {
    workflow_type: type.key,
    workflow_type_name: type.name,
    project_id: type.project_id,
    content: contract.content,
    source: contract.source,
    inherited_from: contract.inheritedFrom,
    updated_at: contract.updatedAt,
    updated_by: contract.updatedBy,
    placeholders: getAvailableContractPlaceholders(),
    placeholder_definitions: CONTRACT_PLACEHOLDER_DEFINITIONS,
    format: 'plain_text_v1',
  };
}

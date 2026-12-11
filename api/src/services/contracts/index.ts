/**
 * contracts/index.ts — Public API for the template-backed workflow contract system.
 *
 * Shared workflow contract rendering and transport metadata.
 */

export {
  resolveWorkflow,
  getAllowedTaskTypesForWorkflowType,
  isTaskTypeAllowedForWorkflowType,
  getEvidenceRequirements,
  resolveEvidenceRequirements,
  PIPELINE_STAGES,
  type WorkflowPhase,
  type ResolvedWorkflow,
  type OutcomeHelpEntry,
  type EvidenceRequirements,
} from './workflowContract';

export {
  buildContractInstructions,
  buildContractInstructionsDetailed,
  type RenderedContractInstructions,
  CONTRACT_PLACEHOLDER_DEFINITIONS,
  getAvailableContractPlaceholders,
  type ContractPlaceholderDefinition,
  resolveTransportMode,
  type TransportMode,
  type TransportContext,
} from './transportAdapters';

export {
  getAgentContractRoot,
  getShippedContractRoot,
  getWorkflowTypeContractPath,
  normalizeContractTemplateKey,
  readWorkflowTypeContractTemplate,
} from './templateStore';
export {
  deleteWorkflowTypeContract,
  findWorkflowType,
  importContractFilesOnce,
  readContractContent,
  resolveWorkflowTypeContract,
  saveWorkflowTypeContract,
  type ResolvedWorkflowTypeContract,
  type WorkflowTypeRef,
} from './workflowTypeContracts';

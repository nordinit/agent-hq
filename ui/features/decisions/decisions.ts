import { apiFetch } from '@/lib/api/http';

export const kinds = {
  question: 'Question',
  approval: 'Approval',
  handoff: 'Handoff',
  work: 'Work',
} as const;

export const actions = {
  answered: ['Send answer', 'Answered'],
  approved: ['Approve', 'Approved'],
  changes_requested: ['Request changes', 'Changes requested'],
  declined: ['Decline', 'Declined'],
  cancelled: ['Cancel request', 'Cancelled'],
  completed: ['Complete handoff', 'Handoff completed'],
} as const;

export type Kind = keyof typeof kinds;
export type Action = keyof typeof actions;
export const choices: Record<Kind, Action[]> = {
  question: ['answered'],
  work: [],
  approval: ['approved', 'changes_requested', 'declined'],
  handoff: ['completed', 'declined'],
};

export interface Decision {
  id: number;
  task_id: number;
  task_title: string;
  task_status: string;
  workflow_name: string | null;
  project_name: string | null;
  prompt: string;
  kind: Kind;
  created_at: string;
  requested_by: string;
  requester_name: string;
  recipient_id: number | null;
  recipient_name: string | null;
  recipient_agent_id?: number | null;
  blocking?: boolean;
  responding_instance_id?: number | null;
  linked_task_id?: number | null;
  linked_status?: string | null;
  delivery_error?: string | null;
  run_status?: string | null;
  can_cancel?: boolean;
  action: Action | null;
  response: string | null;
  resolver_name: string | null;
  resolved_at: string | null;
  can_resolve: boolean;
}
export interface RequestOptions {
  origin?: { id: number; task_id: number };
  context_access?: { run_summaries: boolean; attachments: boolean };
  ask_agent: boolean;
  work: boolean;
  wait: boolean;
  entry_status: string | null;
  agents: { id: number; name: string; question: boolean; work: boolean }[];
}
export interface DecisionPage {
  request_options?: RequestOptions;
  decisions: Decision[];
  total: number;
}
export const decisionsApi = '/api/v1/decisions';
export const decisionsChanged = 'agent-hq:decisions-changed';
export async function postDecision(path: string, body: object) {
  await apiFetch<unknown>(decisionsApi + path, { method: 'POST', body: JSON.stringify(body) });
  window.dispatchEvent(new Event(decisionsChanged));
}

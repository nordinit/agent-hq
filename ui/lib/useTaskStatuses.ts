'use client';

import { useMemo } from 'react';
import { TaskStatusMeta } from '@/lib/api';
import { normalizeTaskStatuses, TaskStatusDefinition, getTaskBoardColumns, getDefaultVisibleTaskColumns } from '@/lib/taskStatuses';
import { useWorkflowMetadata } from '@/lib/useWorkflowMetadata';

export interface TaskStatusesState {
  workflowType: string;
  statuses: TaskStatusMeta[];
  definitions: TaskStatusDefinition[];
  allColumns: { key: string; label: string; color: string }[];
  defaultVisible: string[];
  loading: boolean;
}

export function useTaskStatuses(
  workflowId?: number | null,
  options?: { workflowType?: string | null; taskType?: string | null },
): TaskStatusesState {
  const { metadata, loading } = useWorkflowMetadata(workflowId, options);
  const statuses = metadata.statuses;
  const definitions = useMemo(() => normalizeTaskStatuses(statuses), [statuses]);
  const allColumns = useMemo(() => getTaskBoardColumns(statuses), [statuses]);
  const defaultVisible = useMemo(() => getDefaultVisibleTaskColumns(statuses), [statuses]);

  return { workflowType: metadata.workflow_type, statuses, definitions, allColumns, defaultVisible, loading };
}

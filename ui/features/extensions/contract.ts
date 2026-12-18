import type { ComponentType } from 'react';
import type { LucideIcon } from 'lucide-react';

export type NavigationLink = {
  href: `/${string}`;
  label: string;
  icon: LucideIcon;
  count?: number;
  mobile: { primary: true; shortLabel: string } | { primary: false; description: string };
};

export type McpPreset = {
  id: string;
  registration: (write: boolean) => {
    name: string;
    description: string;
    slug: string;
    url: string;
    transport: 'streamable-http';
  };
  Setup: ComponentType<{ write: boolean; onWriteChange: (enabled: boolean) => void; saving: boolean }>;
};

export interface UIExtensionsV1 {
  taskDecisionLink?: (taskId: number) => { href: string; label: string };
  workflowAction?: {
    href: (projectId?: number | string | null) => string;
    label: string;
    description: string;
    intro: string;
    nextStep: string;
  };
  ToolPicker?: ComponentType<{ onSelect: (preset: McpPreset | 'new') => void }>;
}

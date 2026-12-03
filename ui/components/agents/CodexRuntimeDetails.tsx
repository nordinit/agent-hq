import type { CodexRuntimeConfig } from '@/lib/api';

const sandboxDescriptions = {
  'workspace-write': 'Codex can write in the workspace and other configured writable directories.',
  'danger-full-access': 'Codex can read and write wherever its OS account has access.',
  'read-only': 'Codex can read files. The sandbox blocks file changes.',
};

export function CodexRuntimeDetails({ config, explain = false }: { config: CodexRuntimeConfig | null; explain?: boolean }) {
  const sandbox = config?.sandboxMode ?? 'workspace-write';
  const effort = config?.reasoningEffort;
  return (
    <dl className="mt-2 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 rounded border border-sky-500/10 bg-sky-950/20 px-2 py-1 text-xs">
      <dt className="text-slate-400">Sandbox</dt>
      <dd className="text-sky-300"><code>{sandbox}</code>
        {explain && <p className="text-slate-400">{sandboxDescriptions[sandbox]}</p>}
      </dd>
      <dt className="text-slate-400">Reasoning effort</dt>
      <dd className="text-sky-300">{effort ?? 'Runtime default'}
        {explain && <p className="text-slate-400">{effort
          ? 'Runs use this effort unless a routing rule overrides it.'
          : 'Codex chooses the effort unless a run overrides it.'}</p>}
      </dd>
    </dl>
  );
}

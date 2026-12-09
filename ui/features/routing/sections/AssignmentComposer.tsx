'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { api, type RoutingPreview, type WorkflowGraph } from '@/lib/api';
import { Button } from '@/components/ui/button';
import { getTaskTypeLabel } from '@/lib/taskTypes';
import { deleteConsequences, guardCreate, guardMutate, type GuardContext } from '@/lib/workflowGraphGuards';
import { AlertTriangle, Check, ShieldAlert, X } from 'lucide-react';
import { AssigneePicker } from '@/features/tasks/AssigneePicker';
import type { AssignmentDraft } from '@/lib/workflowGraphAssignment';

/**
 * Assign an agent to a status, or edit an existing assignment.
 *
 * Same contract as the transition composer: nothing writes until POST /routing/preview has
 * reported what the change touches. The scope choice is explicit rather than inferred, because
 * the two existing table sections disagree about it — RoutingRulesSection silently narrows a
 * shared default into a workflow override, TransitionsSection silently edits the shared
 * default — so there is no safe convention to follow.
 */

export type { AssignmentDraft } from '@/lib/workflowGraphAssignment';

const CONTROL = 'w-full rounded-lg border border-slate-700 bg-slate-800 px-2.5 py-2 text-sm text-slate-200 focus:border-amber-500 focus:outline-none';
const FIELD_LABEL = 'mb-1 text-[11px] font-medium uppercase tracking-[0.16em] text-slate-500';

export default function AssignmentComposer({
  draft,
  graph,
  taskTypes,
  context,
  onCancel,
  onCommitted,
  startRemoving = false,
}: {
  draft: AssignmentDraft;
  graph: WorkflowGraph;
  taskTypes: string[];
  context: GuardContext;
  onCancel: () => void;
  onCommitted: () => void;
  /**
   * Open straight into the remove flow — the canvas's hover ✕. It still stops at the preview:
   * the ✕ is a shortcut to "Remove…", never a delete on its own.
   */
  startRemoving?: boolean;
}) {
  const [form, setForm] = useState<AssignmentDraft>(draft);
  const [preview, setPreview] = useState<RoutingPreview | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [intent, setIntent] = useState<'save' | 'delete'>('save');
  // Clicking ✕ on one chip and then another can leave two previews in flight; only the
  // newest may land, or the confirm button would describe a different rule than it deletes.
  const previewSeq = useRef(0);
  const rootRef = useRef<HTMLDivElement>(null);

  const isCreate = form.rule_id == null;
  const guard = isCreate
    ? guardCreate(context)
    : guardMutate(intent === 'delete' ? 'delete' : 'update', { is_override: form.is_override }, context);

  const payloadFor = useCallback((source: AssignmentDraft): Record<string, unknown> => {
    const creating = source.rule_id == null;
    return {
      ...(source.rule_id != null ? { id: source.rule_id } : {}),
      project_id: context.projectId,
      workflow_type: graph.scope.workflow_type,
      // scope_kind is sent explicitly: the rules API accepts it, and inferring scope from the
      // page selection is exactly how an inherited default gets silently converted.
      ...(creating
        ? (context.workflowId != null
          ? { workflow_id: context.workflowId, scope_kind: 'workflow_override' }
          : { scope_kind: 'workflow_type_default' })
        : (source.is_override ? { workflow_id: context.workflowId } : {})),
      status: source.status,
      task_type: source.task_type,
      ...(source.person_id ? { person_id: source.person_id } : { agent_id: source.agent_id }),
      priority: source.priority,
      enabled: source.enabled ? 1 : 0,
    };
  }, [context, graph.scope.workflow_type]);

  const payload = useCallback(() => payloadFor(form), [payloadFor, form]);

  const runPreview = useCallback(async (action: 'create' | 'update' | 'delete', source: AssignmentDraft) => {
    const seq = ++previewSeq.current;
    setBusy(true);
    setError(null);
    setIntent(action === 'delete' ? 'delete' : 'save');
    try {
      const result = await api.previewRoutingChange({
        projectId: context.projectId,
        workflowType: graph.scope.workflow_type,
        workflowId: context.workflowId,
        operations: [{ entity: 'rule', action, payload: payloadFor(source) }],
      });
      if (seq === previewSeq.current) setPreview(result);
    } catch (e) {
      if (seq !== previewSeq.current) return;
      setPreview(null);
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (seq === previewSeq.current) setBusy(false);
    }
  }, [context.projectId, context.workflowId, graph.scope.workflow_type, payloadFor]);

  useEffect(() => {
    previewSeq.current += 1;
    setForm(draft);
    setPreview(null);
    setError(null);
    setBusy(false);
    const removing = startRemoving && draft.rule_id != null;
    setIntent(removing ? 'delete' : 'save');
    // The ✕ lives on the canvas and this panel can sit below the fold under the agent palette;
    // without this the click looks like it did nothing.
    if (removing) rootRef.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    // A blocked delete (an inherited default seen from one workflow) is not previewed: the
    // guard banner explains why and what to do instead.
    if (removing && guardMutate('delete', { is_override: draft.is_override }, context).allow) {
      void runPreview('delete', draft);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- reset only when a new gesture arrives
  }, [draft, startRemoving]);

  // The preview lands after that first scroll and pushes the confirm button down; follow it.
  useEffect(() => {
    if (startRemoving && preview && intent === 'delete') {
      rootRef.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    }
  }, [startRemoving, preview, intent]);

  const commit = async () => {
    setBusy(true);
    setError(null);
    try {
      if (intent === 'delete' && form.rule_id != null) {
        await api.deleteRoutingRule(
          form.rule_id,
          form.is_override ? context.workflowId ?? undefined : undefined,
          context.projectId ?? undefined,
        );
      } else if (form.rule_id != null) {
        await api.updateRoutingRule(form.rule_id, payload());
      } else {
        await api.createRoutingRule(payload());
      }
      onCommitted();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const statusLabel = graph.nodes.find(n => n.id === form.status)?.label ?? form.status;

  return (
    <div ref={rootRef} className="space-y-3">
      <div className="flex items-start justify-between gap-2">
        <div>
          <p className="text-xs font-medium uppercase tracking-[0.2em] text-slate-500">
            {isCreate ? 'Assign stage' : intent === 'delete' ? 'Remove assignment' : 'Edit assignment'}
          </p>
          <p className="mt-1 text-sm font-semibold text-white">
            {form.agent_name} <span className="text-slate-500">picks up</span> {statusLabel}
          </p>
        </div>
        <button onClick={onCancel} className="text-slate-500 hover:text-slate-300" aria-label="Cancel">
          <X className="h-4 w-4" />
        </button>
      </div>

      {!guard.allow && (
        <div className="rounded-lg border border-red-500/40 bg-red-950/30 p-2.5 text-xs text-red-200">
          <p className="flex items-start gap-1.5"><ShieldAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" />{guard.warning}</p>
          {guard.alternative && <p className="mt-1.5 pl-5 text-red-300/80">{guard.alternative}</p>}
        </div>
      )}
      {guard.allow && guard.warning && (
        <div className="rounded-lg border border-amber-500/40 bg-amber-950/25 p-2.5 text-xs text-amber-200">
          <p className="flex items-start gap-1.5"><AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />{guard.warning}</p>
        </div>
      )}

      {guard.allow && intent !== 'delete' && (
        <AssigneePicker
          rule
          project={context.projectId}
          workflow={context.workflowId}
          value={form.person_id ? 'person:' + form.person_id : 'agent:' + form.agent_id}
          onChange={(value, name) => {
            const [kind, id] = value.split(':');
            setForm((f) => ({
              ...f,
              person_id: kind === 'person' ? Number(id) : undefined,
              agent_id: kind === 'agent' ? Number(id) : 0,
              agent_name: name,
            }));
            setPreview(null);
          }}
        />
      )}
      <div className="grid grid-cols-2 gap-2">
        <div>
          <p className={FIELD_LABEL}>Task type</p>
          <select
            className={CONTROL}
            value={form.task_type ?? ''}
            onChange={e => { setForm(f => ({ ...f, task_type: e.target.value || null })); setPreview(null); }}
          >
            <option value="">all task types</option>
            {taskTypes.map(type => <option key={type} value={type}>{getTaskTypeLabel(type)}</option>)}
          </select>
        </div>
        <div>
          <p className={FIELD_LABEL}>Priority</p>
          <input
            type="number"
            className={CONTROL}
            value={form.priority}
            onChange={e => { setForm(f => ({ ...f, priority: Number(e.target.value) || 0 })); setPreview(null); }}
          />
        </div>
      </div>

      <label className="flex items-center gap-2 text-xs text-slate-300">
        <input
          type="checkbox"
          checked={form.enabled}
          onChange={e => { setForm(f => ({ ...f, enabled: e.target.checked })); setPreview(null); }}
          className="rounded border-slate-600 bg-slate-800"
        />
        Enabled
      </label>

      {error && <p className="rounded-lg border border-red-500/40 bg-red-950/30 p-2 text-xs text-red-300">{error}</p>}

      {preview && (
        <div className="space-y-2 rounded-lg border border-slate-700 bg-slate-900/70 p-2.5">
          <p className="text-[11px] font-medium uppercase tracking-[0.16em] text-slate-500">
            {intent === 'delete' ? 'Removing would' : 'Assigning would'}
          </p>
          <ul className="space-y-0.5 text-[11px] text-slate-300">
            {preview.rows_written.map(row => (
              <li key={row.table}>
                {row.delta > 0 ? `write ${row.delta}` : `remove ${Math.abs(row.delta)}`} row
                {Math.abs(row.delta) === 1 ? '' : 's'} in <code className="text-slate-400">{row.table}</code>
              </li>
            ))}
            {preview.rows_written.length === 0 && <li className="text-slate-500">change no rows</li>}
            <li className="text-slate-500">
              affect {preview.affects_workflows.total} workflow{preview.affects_workflows.total === 1 ? '' : 's'}
            </li>
          </ul>
          {preview.introduced.length > 0 && (
            <div>
              <p className="mb-1 flex items-center gap-1 text-[11px] text-amber-300">
                <AlertTriangle className="h-3 w-3" /> introduce {preview.introduced.length} new problem
                {preview.introduced.length === 1 ? '' : 's'}
              </p>
              <ul className="space-y-0.5">
                {preview.introduced.slice(0, 4).map((finding, index) => (
                  <li key={index} className="text-[11px] text-amber-200/80">{finding.message}</li>
                ))}
              </ul>
            </div>
          )}
          {preview.resolved.length > 0 && (
            <p className="flex items-center gap-1 text-[11px] text-emerald-300">
              <Check className="h-3 w-3" /> clear {preview.resolved.length} existing problem
              {preview.resolved.length === 1 ? '' : 's'}
            </p>
          )}
          {intent === 'delete' && deleteConsequences('rule').map(note => (
            <p key={note} className="text-[11px] text-slate-400">{note}</p>
          ))}
        </div>
      )}

      <div className="flex flex-wrap items-center gap-2 pt-1">
        {preview ? (
          <>
            <Button size="sm" variant="primary" onClick={commit} disabled={busy}>
              {busy ? 'Applying…' : intent === 'delete' ? 'Confirm remove' : 'Confirm assign'}
            </Button>
            <button onClick={() => setPreview(null)} className="text-xs text-slate-400 hover:text-slate-200">Back</button>
          </>
        ) : (
          <>
            <Button size="sm" variant="primary" onClick={() => runPreview(isCreate ? 'create' : 'update', form)} disabled={!guard.allow || busy}>
              {busy ? 'Checking…' : 'Preview change'}
            </Button>
            {!isCreate && (
              <button
                onClick={() => runPreview('delete', form)}
                disabled={busy || !guardMutate('delete', { is_override: form.is_override }, context).allow}
                className="rounded-lg border border-red-500/40 px-2.5 py-1.5 text-xs text-red-300 transition-colors hover:bg-red-950/30 disabled:opacity-40"
              >
                Remove…
              </button>
            )}
            <button onClick={onCancel} className="text-xs text-slate-400 hover:text-slate-200">Cancel</button>
          </>
        )}
      </div>
    </div>
  );
}

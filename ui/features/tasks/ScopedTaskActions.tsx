'use client';
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { RequestDecision } from '@/features/decisions/RequestDecision';
import { AssigneePicker } from './AssigneePicker';
import { NoteAuthor } from './NoteAuthor';
import type { TaskNote } from '@/lib/api';
import ProjectFiles from '@/components/ProjectFiles';
import { button, call, input, panel } from '@/features/people/model';
export interface Workflow {
  id: number;
  project_id: number;
  name: string;
  status: string;
  permissions: string[];
}
export interface TaskScopes {
  projects: { id: number; name: string; permissions: string[] }[];
  workflows: Workflow[];
}
interface Task {
  task_type: string | null;
  assigned_person_id: number | null;
  id: number;
  title: string;
  description: string;
  status: string;
  assigned_agent_id: number | null;
}
interface Work {
  transitions: {
    id: number;
    enabled: number;
    from_status: string;
    to_status: string;
    outcome: string;
    task_type: string | null;
  }[];
  tasks: Task[];
  notes: Pick<TaskNote, 'id' | 'task_id' | 'content' | 'author' | 'author_display_name'>[];
  agents: { id: number; name: string }[];
  runs: { id: number; task_id: number; status: string }[];
}
export function ScopedTaskActions({
  workflow,
  project,
  taskId,
  viewerId,
  refresh,
}: {
  workflow?: Workflow;
  project?: TaskScopes['projects'][number];
  taskId?: number;
  viewerId: number;
  refresh: () => void;
}) {
  const [data, setData] = useState<Work>(),
    [err, setError] = useState(''),
    [busy, setBusy] = useState(false),
    [version, setVersion] = useState(0);
  const workflowId = workflow?.id;
  useEffect(() => {
    let live = true;
    setData(undefined);
    if (!workflowId) return;
    const load = () =>
      call<Work>('work/' + workflowId + '?task_id=' + (taskId ?? 0))
        .then((result) => {
          if (live) setData(result);
        })
        .catch((e) => {
          if (live) {
            setData(undefined);
            setError(e.message);
          }
        });
    void load();
    const timer = setInterval(load, 20000);
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, [workflowId, taskId, version]);
  async function action(body: Record<string, unknown>) {
    if (!workflow) return;
    setBusy(true);
    setError('');
    try {
      await call('work/' + workflow.id + '/action', 'POST', body);
      setVersion((x) => x + 1);
      refresh();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }
  const allowed = (key: string) => workflow?.permissions.includes(key);
  return (
    <section className="space-y-3">
      {err && <p role="alert">{err}</p>}
      {workflow && (
        <section className={panel}>
          <div className="flex items-center justify-between">
            <h2 className="text-lg font-semibold">
              {workflow.name} · {workflow.status}
            </h2>
            {allowed('workflow.status') && ['active', 'paused'].includes(workflow.status) && (
              <button
                disabled={busy}
                className={button}
                onClick={() =>
                  action({
                    action: 'workflow.status',
                    status: workflow.status === 'active' ? 'paused' : 'active',
                  })
                }
              >
                {workflow.status === 'active' ? 'Pause' : 'Resume'}
              </button>
            )}
          </div>
          {allowed('tasks.create') && (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                const title = new FormData(e.currentTarget).get('title');
                void action({ action: 'tasks.create', title });
              }}
            >
              <input
                aria-label="New task title"
                className={input}
                required
                name="title"
                placeholder="New task title"
              />{' '}
              <button disabled={busy} className={button}>
                Create task
              </button>
            </form>
          )}
          {data?.tasks
            .filter((t) => t.id === taskId)
            .map((t) => (
              <details open key={t.id} className="border-t border-slate-700 py-2">
                <summary className="cursor-pointer">
                  {t.title} <span className="text-sm text-slate-400">· {t.status}</span>
                </summary>
                <div className="space-y-3 py-3">
                  <p className="whitespace-pre-wrap">{t.description}</p>
                  <RequestDecision onSaved={() => setVersion(v => v + 1)} taskId={t.id} projectId={workflow.project_id} workflowId={workflow.id} canRequest={!!allowed('tasks.note')} />
                  {allowed('tasks.edit') && (
                    <form
                      onSubmit={(e) => {
                        e.preventDefault();
                        const f = new FormData(e.currentTarget);
                        void action({
                          action: 'tasks.edit',
                          task_id: t.id,
                          title: f.get('title'),
                          description: f.get('description'),
                        });
                      }}
                    >
                      <input
                        aria-label="Task title"
                        className={input}
                        defaultValue={t.title}
                        name="title"
                        required
                      />{' '}
                      <textarea
                        aria-label="Description"
                        className={input}
                        name="description"
                        defaultValue={t.description}
                      />{' '}
                      <button className={button} disabled={busy}>
                        Save changes
                      </button>
                    </form>
                  )}
                  {allowed('tasks.assign') && (
                    <AssigneePicker
                      project={workflow.project_id}
                      workflow={workflow.id}
                      value={
                        t.assigned_person_id
                          ? 'person:' + t.assigned_person_id
                          : t.assigned_agent_id
                            ? 'agent:' + t.assigned_agent_id
                            : 'unassigned'
                      }
                      onChange={(assignee) => action({ action: 'tasks.assign', task_id: t.id, assignee })}
                    />
                  )}
                  {allowed('tasks.edit') && t.assigned_person_id === viewerId && (
                    <form
                      onSubmit={(e) => {
                        e.preventDefault();
                        const form = new FormData(e.currentTarget);
                        void action({
                          action: 'tasks.outcome',
                          task_id: t.id,
                          outcome: form.get('outcome'),
                          summary: form.get('summary'),
                        });
                      }}
                    >
                      <select
                        aria-label="Workflow decision"
                        required
                        name="outcome"
                        defaultValue=""
                        className={input}
                      >
                        <option value="">Choose outcome</option>
                        {data.transitions
                          .filter(
                            (r) =>
                              r.enabled !== 0 &&
                              r.from_status === t.status &&
                              (!r.task_type || r.task_type === t.task_type),
                          )
                          .map((r) => (
                            <option key={r.id} value={r.outcome}>
                              {r.outcome} → {r.to_status}
                            </option>
                          ))}
                      </select>
                      <input
                        name="summary"
                        aria-label="Decision summary"
                        className={input}
                        placeholder="Decision summary"
                        required
                      />
                      <button disabled={busy} className={button}>
                        Submit decision
                      </button>
                    </form>
                  )}
                  {data.notes
                    .filter((n) => n.task_id === t.id)
                    .map((n) => (
                      <p key={n.id}>
                        {n.author_display_name || n.author} · {n.content}
                      </p>
                    ))}
                  {allowed('tasks.note') && (
                    <form
                      onSubmit={(e) => {
                        e.preventDefault();
                        void action({
                          action: 'tasks.note',
                          task_id: t.id,
                          content: new FormData(e.currentTarget).get('content'),
                        });
                      }}
                    >
                      <NoteAuthor />
                      <input
                        aria-label="Task note"
                        className={input}
                        required
                        name="content"
                        placeholder="Add a note"
                      />{' '}
                      <button disabled={busy} className={button}>
                        Post note
                      </button>
                    </form>
                  )}
                </div>
              </details>
            ))}
        </section>
      )}
      {data && allowed('runs.read') && (
        <section className={panel}>
          <h3 className="font-semibold">Recent runs</h3>
          {data.runs.length
            ? data.runs.map((r) => (
                <p key={r.id}>
                  Run #{r.id} · Task #{r.task_id} · {r.status}
                </p>
              ))
            : 'No runs recorded.'}
        </section>
      )}
      {project && (allowed('files.read') || project.permissions.includes('files.read')) && (
        // One folder tree: the whole project when the role covers it, else just this workflow's folder.
        <section className={panel}>
          <h3 className="font-semibold">Files</h3>
          <ProjectFiles
            key={project.id + ':' + (workflow?.id ?? 0)}
            projectId={project.id}
            workflowId={workflow && allowed('files.read') ? workflow.id : undefined}
            scope={project.permissions.includes('files.read') ? 'project' : 'workflow'}
            startInWorkflow
            person={{ permissions: (area) => (area != null && area === workflow?.id ? workflow.permissions : project.permissions) }}
          />
        </section>
      )}
    </section>
  );
}

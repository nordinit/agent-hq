'use client';
import { useEffect, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import { TaskBoard } from './TaskBoard';
import type { BoardTask } from './TaskBoardComponents';
import { AssigneePicker } from './AssigneePicker';
import { ScopedTaskActions, type TaskScopes } from './ScopedTaskActions';
import { call, input, button } from '@/features/people/model';
import { stringFilter, usePersistentFilter } from '@/lib/persistentFilter';
import { useNamedSession } from '@/components/AppShell';

export default function ScopedTaskBoard({
  projectId,
  workflowId,
}: { projectId?: number; workflowId?: number } = {}) {
  const viewer = useNamedSession()!;
  const [scopes, setScopes] = useState<TaskScopes>(),
    [project, setProject] = useState(projectId ? String(projectId) : ''),
    [workflow, setWorkflow] = useState(workflowId ? String(workflowId) : '');
  const [assignee, setAssignee] = usePersistentFilter(
    'assignee',
    '',
    stringFilter,
    'assignee:user:' + viewer.id,
  );
  const [query, setQuery] = useState(''),
    [page, setPage] = useState(0),
    [version, setVersion] = useState(0);
  const [result, setResult] = useState<{ tasks: BoardTask[]; total: number }>(),
    [error, setError] = useState('');
  const [selected, select] = useState<BoardTask>(),
    [tools, setTools] = useState(false);
  const deepLink = useSearchParams().get('id');
  useEffect(() => {
    let live = true;
    call<TaskScopes>('work')
      .then((s) => {
        if (live) setScopes(s);
      })
      .catch((e) => {
        if (live) setError(e.message);
      });
    return () => {
      live = false;
    };
  }, [version]);
  useEffect(() => {
    if (!deepLink) return;
    let live = true;
    const params = new URLSearchParams({ id: deepLink });
    if (projectId) params.set('project_id', String(projectId));
    if (workflowId) params.set('workflow_id', String(workflowId));
    call<{ tasks: BoardTask[] }>('tasks?' + params)
      .then(({ tasks }) => {
        if (live) {
          select(tasks[0]);
          if (!tasks.length) setError('Task unavailable');
        }
      })
      .catch((e) => {
        if (live) setError(e.message);
      });
    return () => {
      live = false;
    };
  }, [deepLink, projectId, workflowId]);
  useEffect(() => {
    let live = true;
    const params = new URLSearchParams({
      assignee,
      q: query,
      project_id: project,
      workflow_id: workflow,
      limit: '100',
      offset: String(page * 100),
    });
    const load = () =>
      call<{ tasks: BoardTask[]; total: number }>('tasks?' + params)
        .then((data) => {
          if (live) {
            setResult(data);
            setError('');
          }
        })
        .catch((e) => {
          if (live) {
            setResult(undefined);
            setError(e.message);
          }
        });
    const debounce = setTimeout(load, 100),
      timer = setInterval(load, 30000);
    return () => {
      live = false;
      clearTimeout(debounce);
      clearInterval(timer);
    };
  }, [assignee, query, project, workflow, page, version]);
  const currentWorkflow = scopes?.workflows.find((w) => w.id === Number(selected?.workflow_id ?? workflow));
  const currentProject = scopes?.projects.find(
    (p) => p.id === Number(selected?.project_id ?? currentWorkflow?.project_id ?? project),
  );
  function close() {
    select(undefined);
    setTools(false);
    const url = new URL(location.href);
    url.searchParams.delete('id');
    history.replaceState(null, '', url);
  }
  const fixedWorkflow = scopes?.workflows.find((w) => w.id === workflowId);
  const fixedProject = scopes?.projects.find((p) => p.id === projectId);
  if ((projectId || workflowId) && !scopes) return <p>{error || 'Loading…'}</p>;
  if ((projectId && !fixedProject) || (workflowId && !fixedWorkflow))
    return <p>This item is unavailable in your workspace.</p>;
  return (
    <div className="flex h-full min-h-0 flex-col gap-3 p-3 md:p-6">
      <h1 className="text-xl font-semibold">{fixedWorkflow?.name ?? fixedProject?.name ?? 'Task board'}</h1>
      <div className="flex flex-wrap items-center gap-2">
        <AssigneePicker
          filter
          named
          value={assignee}
          onChange={(v) => {
            setAssignee(v);
            setPage(0);
          }}
        />
        {!projectId && !workflowId && (
          <select
            aria-label="Project"
            value={project}
            className={input}
            onChange={(e) => {
              setProject(e.target.value);
              setWorkflow('');
              setPage(0);
            }}
          >
            <option value="">All projects</option>
            {scopes?.projects.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        )}
        {!workflowId && (
          <select
            aria-label="Workflow"
            value={workflow}
            className={input}
            onChange={(e) => {
              setWorkflow(e.target.value);
              setPage(0);
            }}
          >
            <option value="">All workflows</option>
            {scopes?.workflows
              .filter((w) => !project || w.project_id === Number(project))
              .map((w) => (
                <option key={w.id} value={w.id}>
                  {w.name}
                </option>
              ))}
          </select>
        )}
        <input
          aria-label="Search tasks"
          placeholder="Search tasks"
          className={input}
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            setPage(0);
          }}
        />
        {(workflow || project) && (
          <button className={button} onClick={() => setTools(true)}>
            {workflow ? 'Workflow actions' : 'Project files'}
          </button>
        )}
      </div>
      {error && <p role="alert">{error}</p>}
      {result?.total === 0 && <p>No matching tasks.</p>}
      {result && result.total > 0 && (
        <>
          <p className="text-sm text-slate-400">{result.total} matching tasks</p>
          <TaskBoard
            tasks={result.tasks}
            storageKey={'tasks-columns-person-' + viewer.id}
            onTaskClick={select}
            scoped
            showWorkflow
          />
        </>
      )}
      {result && result.total > 100 && (
        <div>
          <button disabled={!page} onClick={() => setPage((x) => x - 1)}>
            Previous
          </button>{' '}
          · Page {page + 1} ·{' '}
          <button disabled={(page + 1) * 100 >= result.total} onClick={() => setPage((x) => x + 1)}>
            Next
          </button>
        </div>
      )}
      {(selected || tools) && (
        <section
          role="dialog"
          aria-label={selected?.title ?? 'Workflow actions'}
          className="fixed inset-y-0 right-0 z-40 w-full max-w-xl space-y-3 overflow-y-auto border-l border-slate-700 bg-slate-900 p-5 shadow-xl"
        >
          <button className={button} onClick={close}>
            Close
          </button>
          {selected && !currentWorkflow && (
            <>
              <h2>{selected.title}</h2>
              <p>{selected.description}</p>
              {currentProject?.permissions.includes('tasks.assign') && (
                <AssigneePicker
                  project={currentProject.id}
                  value={
                    selected.assigned_person_id
                      ? 'person:' + selected.assigned_person_id
                      : selected.assigned_agent_id
                        ? 'agent:' + selected.assigned_agent_id
                        : 'unassigned'
                  }
                  onChange={async (assignee) => {
                    try {
                      await call('tasks/' + selected.id + '/assignee', 'PUT', { assignee });
                      close();
                      setVersion((x) => x + 1);
                    } catch (e) {
                      setError(String(e));
                    }
                  }}
                />
              )}
            </>
          )}
          <ScopedTaskActions
            workflow={currentWorkflow}
            project={currentProject}
            taskId={selected?.id}
            viewerId={viewer.id!}
            refresh={() => setVersion((v) => v + 1)}
          />
        </section>
      )}
    </div>
  );
}

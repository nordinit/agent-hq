'use client';
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { button, call, input, panel } from '@/features/people/model';
interface Workflow {
  id: number;
  project_id: number;
  name: string;
  status: string;
  permissions: string[];
}
interface Workspace {
  projects: { id: number; name: string; permissions: string[] }[];
  workflows: Workflow[];
}
interface Task {
  id: number;
  title: string;
  description: string;
  status: string;
  assigned_agent_id: number | null;
}
interface Work {
  tasks: Task[];
  notes: { id: number; task_id: number; content: string; author: string }[];
  agents: { id: number; name: string }[];
  runs: { id: number; task_id: number; status: string }[];
}
function Files({ base, permissions, label }: { base: string; permissions: string[]; label: string }) {
  const [files, setFiles] = useState<{ id: number; original_name: string }[]>([]),
    [err, setError] = useState('');
  const load = useCallback(
    () =>
      call<typeof files>(base)
        .then(setFiles)
        .catch((e) => {
          setFiles([]);
          setError(e.message);
        }),
    [base],
  );
  useEffect(() => {
    void load();
  }, [load]);
  async function upload(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = e.currentTarget;
    try {
      const res = await fetch('/api/v1/people/' + base, { method: 'POST', body: new FormData(form) });
      if (!res.ok) throw new Error((await res.json()).error);
      form.reset();
      setError('');
      await load();
    } catch (e) {
      setError(String(e));
    }
  }
  return (
    <section className={panel}>
      <h3 className="font-semibold">{label}</h3>
      {err && <p role="alert">{err}</p>}
      {files.map((f) => (
        <div key={f.id} className="flex justify-between">
          <a className="text-amber-300 underline" href={'/api/v1/people/' + base + '/' + f.id + '/download'}>
            {f.original_name}
          </a>
          {permissions.includes('files.delete') && (
            <button
              onClick={async () => {
                if (!confirm('Delete ' + f.original_name + '?')) return;
                try {
                  await call(base + '/' + f.id, 'DELETE');
                  await load();
                } catch (e) {
                  setError(String(e));
                }
              }}
            >
              Delete
            </button>
          )}
        </div>
      ))}
      {permissions.includes('files.upload') && (
        <form onSubmit={upload}>
          <input aria-label={'Upload to ' + label} required type="file" name="file" />
          <button className={button}>Upload</button>
        </form>
      )}
    </section>
  );
}
export default function MyWork() {
  const [index, setIndex] = useState<Workspace>(),
    [me, setMe] = useState<{ name: string; manage: boolean }>(),
    [wid, setWid] = useState(0),
    [pid, setPid] = useState(0);
  const [data, setData] = useState<Work>(),
    [err, setError] = useState(''),
    [query, setQuery] = useState(''),
    [busy, setBusy] = useState(false),
    [version, setVersion] = useState(0);
  useEffect(() => {
    let live = true;
    async function load() {
      try {
        const [index, person] = await Promise.all([
          call<Workspace>('work'),
          call<{ name: string; manage: boolean }>('me'),
        ]);
        if (live) {
          setIndex(index);
          setMe(person);
        }
      } catch (e) {
        if (live) {
          setIndex(undefined);
          setData(undefined);
          setError(String(e));
        }
      }
    }
    void load();
    const timer = setInterval(load, 20000);
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, [version]);
  const project = index?.projects.find((p) => p.id === pid) ?? index?.projects[0];
  const workflows = index?.workflows.filter((w) => w.project_id === project?.id) ?? [];
  const workflow = workflows.find((w) => w.id === wid) ?? workflows[0];
  const workflowId=workflow?.id;
  useEffect(() => {
    let live = true;
    setData(undefined);
    if (!workflowId) return;
    const load = () =>
      call<Work>('work/' + workflowId)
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
  }, [workflowId, version]);
  async function action(body: Record<string, unknown>) {
    if (!workflow) return;
    setBusy(true);
    setError('');
    try {
      await call('work/' + workflow.id + '/action', 'POST', body);
      setVersion((x) => x + 1);
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }
  const allowed = (key: string) => workflow?.permissions.includes(key);
  return (
    <main className="mx-auto max-w-5xl space-y-5 p-5 md:p-8">
      <header className="flex flex-wrap justify-between border-b border-slate-700 pb-4">
        <div>
          <h1 className="text-2xl font-semibold">My workspace</h1>
          <p>{me?.name}</p>
        </div>
        <div className="flex gap-4 items-center">
          {me?.manage && (
            <a className="text-amber-300" href="/settings/people">
              Settings → People
            </a>
          )}
          <form method="post" action="/api/auth/logout">
            <button className={button}>Sign out</button>
          </form>
        </div>
      </header>
      {err && (
        <p role="alert" className="text-red-300">
          {err}
        </p>
      )}
      {index && !index.projects.length && <p>No project or workflow access has been assigned yet.</p>}
      {project && (
        <div className="flex flex-wrap gap-4">
          <label>
            Project{' '}
            <select
              className={input}
              value={project.id}
              onChange={(e) => {
                setPid(+e.target.value);
                setWid(0);
                setData(undefined);
              }}
            >
              {index!.projects.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          </label>
          {workflow && (
            <label>
              Workflow{' '}
              <select
                className={input}
                value={workflow.id}
                onChange={(e) => {
                  setWid(+e.target.value);
                  setData(undefined);
                }}
              >
                {workflows.map((w) => (
                  <option key={w.id} value={w.id}>
                    {w.name}
                  </option>
                ))}
              </select>
            </label>
          )}
        </div>
      )}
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
          <label>
            Find tasks <input className={input} value={query} onChange={(e) => setQuery(e.target.value)} />
          </label>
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
            .filter((t) => (t.title + ' ' + t.description).toLowerCase().includes(query.toLowerCase()))
            .map((t) => (
              <details key={t.id} className="border-t border-slate-700 py-2">
                <summary className="cursor-pointer">
                  {t.title} <span className="text-sm text-slate-400">· {t.status}</span>
                </summary>
                <div className="space-y-3 py-3">
                  <p className="whitespace-pre-wrap">{t.description}</p>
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
                    <form
                      onSubmit={(e) => {
                        e.preventDefault();
                        void action({
                          action: 'tasks.assign',
                          task_id: t.id,
                          agent_id: new FormData(e.currentTarget).get('agent'),
                        });
                      }}
                    >
                      <select
                        aria-label="Eligible agent"
                        className={input}
                        name="agent"
                        defaultValue={t.assigned_agent_id ?? ''}
                        required
                      >
                        <option value="">Select agent</option>
                        {data.agents.map((a) => (
                          <option key={a.id} value={a.id}>
                            {a.name}
                          </option>
                        ))}
                      </select>{' '}
                      <button className={button} disabled={busy}>
                        Assign
                      </button>
                    </form>
                  )}
                  {data.notes
                    .filter((n) => n.task_id === t.id)
                    .map((n) => (
                      <p key={n.id}>
                        {n.author} · {n.content}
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
      {project && workflow && allowed('files.read') && (
        <Files
          key={'w' + workflow.id}
          base={'files/workflows/' + project.id + '/' + workflow.id}
          permissions={workflow.permissions}
          label="Workflow files"
        />
      )}
      {project?.permissions.includes('files.read') && (
        <Files
          key={'p' + project.id}
          base={'files/projects/' + project.id}
          permissions={project.permissions}
          label="Project files"
        />
      )}
    </main>
  );
}

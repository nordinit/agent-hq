import { randomUUID } from 'node:crypto';
import { dashboardSchema } from '../domains/metrics/dashboards';
import { createDefinition, reviseDefinition } from '../domains/metrics/definitions';
import { assignTask, eligiblePeople, filterAssignee } from '../domains/tasks/assignee';
import { withNoteAuthorNames } from '../domains/tasks/actorDisplay';
import { postTaskOutcome } from '../domains/tasks/release';
import {
  listWorkflowTaskTransitions,
  resolveWorkflowTaskTransition,
} from '../domains/routing/policy/statuses';
import { updateWorkflow } from '../domains/workflows/admin';
import {
  deleteWorkflowTypeContract,
  findWorkflowType,
  readContractContent,
  resolveWorkflowTypeContract,
  saveWorkflowTypeContract,
  type WorkflowTypeRef,
} from '../services/contracts';
import { agentContractResponse } from '../services/contracts/response';
import { createTaskRecord, createTaskNoteRecord, updateTaskRecord } from '../domains/tasks/writeModel';
import workflowFiles from './workflow-files';
import projectFiles from './project-files';
import { Router, Request, Response, NextFunction } from 'express';
import { getDb } from '../db/client';
import type { Db } from '../db/adapter/types';
import { resolveTenantIdFromRequest } from '../lib/tenantContext';
import {
  authenticatePerson,
  digest,
  fail,
  login,
  normalizeEmail,
  secret,
  type Person,
} from '../domains/people/accounts';
import {
  actorGrants,
  adminPermissions,
  audit,
  can,
  checkedPermissions,
  covers,
  grantsQuery,
  permissions,
  workspace,
  type Grant,
  type Permission,
  type Scope,
} from '../domains/people/policy';

const safe =
  (handler: (req: Request, res: Response) => Promise<unknown>) =>
  (req: Request, res: Response, next: NextFunction) => {
    handler(req, res).catch(next);
  };
export function peopleError(err: any, _req: Request, res: Response, _next: NextFunction) {
  const status = err.code === '23505' || err.code === '23503' ? 409 : Number(err.status) || 500;
  res.status(status).json({
    error:
      status === 500
        ? 'Unable to complete request'
        : err.code === '23505'
          ? 'An account, role or assignment already exists'
          : err.message,
  });
}
export const publicAccountRouter = Router();
const attempts = new Map<string, { count: number; until: number }>();
let pending = 0;
publicAccountRouter.post(
  '/login',
  safe(async (req, res) => {
    const email = normalizeEmail(req.body?.email);
    const now = Date.now();
    for (const [key, item] of attempts) if (item.until <= now) attempts.delete(key);
    const bucket = attempts.get(email) ?? { count: 0, until: now + 600000 };
    if (bucket.count >= 12 || pending >= 8 || attempts.size >= 10000)
      fail(429, 'Too many attempts. Try again later.');
    bucket.count++;
    attempts.set(email, bucket);
    pending++;
    try {
      const token = await login(
        getDb(),
        email,
        String(req.body?.password ?? ''),
        req.body?.invitation ? String(req.body.invitation) : undefined,
      );
      attempts.delete(email);
      res.set('Cache-Control', 'no-store').json({ token });
    } finally {
      pending--;
    }
  }),
);
publicAccountRouter.use(peopleError);

export const peopleRouter = Router();
peopleRouter.use((req, res, next) => {
  res.set('Cache-Control', 'private, no-store');
  if (!req.person && req.apiCredential !== 'operator' && !(req.mcpIdentity && req.peopleAuthority)) {
    res.status(403).json({ error: 'Human or operator authentication required' });
    return;
  }
  next();
});
export function textField(value: unknown, label: string, max = 120) {
  if (typeof value !== 'string' || !value.trim() || value.length > max) fail(400, 'Invalid ' + label);
  return value.trim();
}
export function positive(value: unknown): number {
  const id = Number(value);
  if (!Number.isSafeInteger(id) || id < 1) fail(400, 'Invalid ID');
  return id;
}
export async function tenant(req: Request) {
  return req.person?.tenant_id ?? req.mcpIdentity?.tenantId ?? resolveTenantIdFromRequest(getDb(), req);
}
export interface Access {
  tenantId: number;
  person?: Person;
  owner: boolean;
  manageOperators: boolean;
  mcp?: Request['peopleAuthority'];
  grants: Grant[];
}
export async function access(db: Db, req: Request, write = false): Promise<Access> {
  const tenantId = await tenant(req);
  if (write) await db.get('SELECT id FROM tenants WHERE id=? FOR UPDATE', tenantId);
  const person = req.person
    ? await authenticatePerson(db, (req.get('authorization') ?? '').slice(7))
    : undefined;
  if (req.person && !person) fail(401, 'Session ended');
  return {
    person,
    tenantId,
    owner: req.apiCredential === 'operator' || !!person?.owner || !!person?.tenant_operator,
    manageOperators: req.apiCredential === 'operator' || !!person?.tenant_operator,
    mcp: req.peopleAuthority,
    grants: await actorGrants(db, person),
  };
}
export function requireAction(a: Access, key: Permission, scope = workspace) {
  if (
    (key === 'people.invite' && a.mcp === 'people.manage') ||
    (key === 'roles.manage' && a.mcp === 'people.roles_manage')
  )
    return;
  if (!can(a.owner, a.grants, key, scope)) fail(403, 'This action is outside your permissions');
}
function canDelegate(a: Access, role: number, scope: Scope) {
  return (
    a.owner ||
    a.mcp === 'people.roles_manage' ||
    a.grants.some((g) => g.delegable && g.role_id === role && covers(g, scope))
  );
}
export async function resolveScope(
  db: Db,
  tenantId: number,
  project: unknown,
  workflow: unknown,
): Promise<Scope> {
  if (workflow != null) {
    const w = await db.get<Scope>(
      'SELECT project_id,id AS workflow_id FROM workflows WHERE tenant_id=? AND id=?',
      tenantId,
      positive(workflow),
    );
    if (!w || (project != null && w.project_id !== positive(project))) fail(404, 'Workflow not found');
    return w;
  }
  if (
    project != null &&
    !(await db.get('SELECT 1 FROM projects WHERE tenant_id=? AND id=?', tenantId, positive(project)))
  )
    fail(404, 'Project not found');
  return { project_id: project == null ? null : positive(project), workflow_id: null };
}

peopleRouter.get(
  '/me',
  safe(async (req, res) => {
    const a = await access(getDb(), req);
    res.json({
      id: a.person?.id ?? null,
      tenant_operator: !!a.person?.tenant_operator,
      name: a.person?.name ?? 'Operator',
      owner: a.owner,
      tenant_id: a.tenantId,
      work: a.owner || a.grants.some(g => g.permissions.includes('work.read')),
      contracts: a.owner || a.grants.some((g) => g.permissions.includes('contracts.edit'))
        ? 'edit'
        : a.grants.some((g) => g.permissions.includes('contracts.read')) ? 'read' : null,
      manage:
        a.owner ||
        a.grants.some((g) => g.delegable || g.permissions.some((p) => adminPermissions.includes(p))),
    });
  }),
);
peopleRouter.post(
  '/logout',
  safe(async (req, res) => {
    if (req.person)
      await getDb().run(
        'DELETE FROM person_sessions WHERE person_id=? AND token_hash=?',
        req.person.id,
        digest(req.get('authorization')!.slice(7)),
      );
    res.json({ ok: true });
  }),
);

peopleRouter.get(
  '/directory',
  safe(async (req, res) => {
    const db = getDb(),
      a = await access(db, req);
    const manageRoles = can(a.owner, a.grants, 'roles.manage', workspace),
      managePeople = can(a.owner, a.grants, 'people.manage', workspace),
      invite = can(a.owner, a.grants, 'people.invite', workspace);
    if (!manageRoles && !managePeople && !invite && !a.grants.some((g) => g.delegable))
      fail(403, 'People administration is restricted');
    const grants = await db.all<Grant>(grantsQuery + ' WHERE g.tenant_id=? ORDER BY g.id', a.tenantId);
    const roles = await db.all<{ id: number; permissions: Permission[] }>(
      'SELECT id,name,description,permissions,revision FROM person_roles WHERE tenant_id=? ORDER BY name',
      a.tenantId,
    );
    const projects = await db.all<{ id: number; name: string }>(
      'SELECT id,name FROM projects WHERE tenant_id=? ORDER BY name',
      a.tenantId,
    );
    const workflows = await db.all<{ id: number; project_id: number; name: string }>(
      'SELECT id,project_id,name FROM workflows WHERE tenant_id=? ORDER BY name',
      a.tenantId,
    );
    const visible = (scope: Scope) => manageRoles || a.grants.some((g) => g.delegable && covers(g, scope));
    const shownWorkflows = workflows.filter((w) => visible({ project_id: w.project_id, workflow_id: w.id }));
    const shownGrants = grants.filter(
      (g) =>
        manageRoles ||
        canDelegate(a, g.role_id, {
          project_id: g.project_id ?? workflows.find((w) => w.id === g.workflow_id)?.project_id ?? null,
          workflow_id: g.workflow_id,
        }),
    );
    res.json({
      owner: a.owner,
      invite,
      manageOperators: a.manageOperators,
      manageRoles,
      managePeople,
      protectedAccounts: [
        ...new Set(
          grants
            .filter((g) => g.delegable || g.permissions.some((p) => adminPermissions.includes(p)))
            .map((g) => g.person_id),
        ),
      ].filter(() => managePeople),
      catalog: permissions,
      users: await db.all(
        'SELECT id,name,' +
          (manageRoles || invite || managePeople ? 'email' : 'NULL AS email') +
          ',owner,tenant_operator,disabled,password_hash IS NULL AS pending FROM people WHERE tenant_id=? ORDER BY name,id',
        a.tenantId,
      ),
      roles: roles.filter((r) => manageRoles || a.grants.some((g) => g.role_id === r.id && g.delegable)),
      grants: shownGrants,
      projects: projects.filter(
        (p) =>
          visible({ project_id: p.id, workflow_id: null }) ||
          shownWorkflows.some((w) => w.project_id === p.id),
      ),
      workflows: shownWorkflows,
      delegation: a.grants.filter((g) => g.delegable),
    });
  }),
);

type Mutation = (
  db: Db,
  a: Access,
  req: Request,
) => Promise<{ detail: Record<string, unknown>; result?: Record<string, unknown> }>;
function mutate(action: string, fn: Mutation) {
  return safe(async (req, res) => {
    const result = await getDb().withTransaction(async (db) => {
      const a = await access(db, req, true);
      const { detail, result } = await fn(db, a, req);
      await audit(db, a.tenantId, a.person, action, detail, req.mcpIdentity?.auditActor);
      return result ?? { ok: true };
    });
    res.json(result);
  });
}
async function protectedAdmin(db: Db, id: number) {
  return db.get(
    `SELECT 1 FROM person_role_assignments g JOIN person_roles r ON r.id=g.role_id
    WHERE g.person_id=? AND (g.delegable OR r.permissions && ?::text[]) LIMIT 1`,
    id,
    adminPermissions,
  );
}
const userProjection = 'id,name,email,owner,tenant_operator,disabled,password_hash IS NULL AS pending';
function mayReadDirectory(a: Access) {
  if (!a.owner && !a.mcp && !adminPermissions.some((key) => can(false, a.grants, key, workspace)))
    fail(403, 'Workspace people access required');
}
peopleRouter.get(
  '/users',
  safe(async (req, res) => {
    const db = getDb(),
      a = await access(db, req);
    mayReadDirectory(a);
    res.json(
      await db.all(
        'SELECT ' + userProjection + ' FROM people WHERE tenant_id=? ORDER BY name,id',
        a.tenantId,
      ),
    );
  }),
);
peopleRouter.get(
  '/users/:id',
  safe(async (req, res) => {
    const db = getDb(),
      a = await access(db, req);
    mayReadDirectory(a);
    const user = await db.get(
      'SELECT ' + userProjection + ' FROM people WHERE tenant_id=? AND id=?',
      a.tenantId,
      positive(req.params.id),
    );
    if (!user) fail(404, 'Person not found');
    res.json(user);
  }),
);
peopleRouter.delete(
  '/users/:id',
  mutate('user.delete', async (db, a, req) => {
    if (a.mcp !== 'people.manage') requireAction(a, 'people.manage');
    const id = positive(req.params.id);
    const target = await db.get<{ owner: boolean; tenant_operator: boolean }>(
      'SELECT owner,tenant_operator FROM people WHERE tenant_id=? AND id=?',
      a.tenantId,
      id,
    );
    if (!target) fail(404, 'Person not found');
    if (target.owner || target.tenant_operator || (!a.owner && (await protectedAdmin(db, id))))
      fail(409, 'Remove protected responsibilities before deleting this account');
    await db.run('DELETE FROM people WHERE id=?', id);
    return { detail: { id } };
  }),
);
peopleRouter.get(
  '/roles',
  safe(async (req, res) => {
    const db = getDb(),
      a = await access(db, req);
    mayReadDirectory(a);
    res.json({
      catalog: permissions,
      roles: await db.all(
        'SELECT id,name,description,permissions,revision FROM person_roles WHERE tenant_id=? ORDER BY name',
        a.tenantId,
      ),
    });
  }),
);
peopleRouter.get(
  '/assignments',
  safe(async (req, res) => {
    const db = getDb(),
      a = await access(db, req);
    mayReadDirectory(a);
    res.json(await db.all(grantsQuery + ' WHERE g.tenant_id=? ORDER BY g.id', a.tenantId));
  }),
);
peopleRouter.delete(
  '/roles/:id',
  mutate('role.delete', async (db, a, req) => {
    requireAction(a, 'roles.manage');
    const id = positive(req.params.id),
      r = await db.get<{ permissions: Permission[] }>(
        'SELECT permissions FROM person_roles WHERE id=? AND tenant_id=?',
        id,
        a.tenantId,
      );
    if (!r) fail(404, 'Role not found');
    if (!a.owner && r.permissions.some((k) => adminPermissions.includes(k))) fail(403, 'Owner required');
    if (await db.get('SELECT id FROM person_role_assignments WHERE role_id=?', id))
      fail(409, 'Remove all assignments first');
    await db.run('DELETE FROM person_roles WHERE id=?', id);
    return { detail: { id } };
  }),
);
peopleRouter.post(
  '/users',
  mutate('user.invite', async (db, a, req) => {
    requireAction(a, 'people.invite');
    const owner = req.body.owner === true;
    if (owner && !a.owner) fail(403, 'Owner access required');
    const tenantOperator = req.body.tenant_operator === true;
    if (tenantOperator && !a.manageOperators) fail(403, 'Operator access required');
    const invitation = secret();
    const row = await db.get<{ id: number }>(
      `INSERT INTO people(tenant_id,name,email,invite_hash,invite_expires_at,owner,tenant_operator)
    VALUES(?,?,?,?,now()+interval '2 days',?,?) RETURNING id`,
      a.tenantId,
      textField(req.body.name, 'name'),
      normalizeEmail(req.body.email),
      digest(invitation),
      owner,
      tenantOperator,
    );
    return {
      detail: { id: row!.id, owner, tenant_operator: tenantOperator },
      result: a.mcp ? { id: row!.id, pending: true } : { id: row!.id, invitation },
    };
  }),
);
peopleRouter.put(
  '/users/:id',
  mutate('user.update', async (db, a, req) => {
    if (a.mcp !== 'people.manage') requireAction(a, 'people.manage');
    const id = positive(req.params.id);
    const target = await db.get<Person & { disabled: boolean; password_hash: string | null }>(
      'SELECT * FROM people WHERE tenant_id=? AND id=? FOR UPDATE',
      a.tenantId,
      id,
    );
    if (!target) fail(404, 'Person not found');
    const { operation } = req.body;
    if (!a.manageOperators && (target.tenant_operator || ['make_operator', 'remove_operator'].includes(operation)))
      fail(403, 'Operator access required');
    if (
      !a.owner &&
      (!['enable', 'disable', 'rename'].includes(operation) || target.owner || (await protectedAdmin(db, id)))
    )
      fail(403, 'Human owner required');
    if (
      (operation === 'disable' || operation === 'remove_owner') &&
      target.owner &&
      !target.disabled &&
      !(await db.get(
        'SELECT id FROM people WHERE tenant_id=? AND owner AND NOT disabled AND password_hash IS NOT NULL AND id<>?',
        a.tenantId,
        id,
      ))
    )
      fail(409, 'Keep at least one active owner');
    let invitation: string | undefined;
    if (operation === 'reset') {
      invitation = secret();
      await db.run(
        "UPDATE people SET invite_hash=?,invite_expires_at=now()+interval '2 days' WHERE id=?",
        digest(invitation),
        id,
      );
    } else if (operation === 'disable' || operation === 'enable') {
      await db.run('UPDATE people SET disabled=?,invite_hash=NULL WHERE id=?', operation === 'disable', id);
    } else if (operation === 'make_owner' || operation === 'remove_owner') {
      await db.run('UPDATE people SET owner=? WHERE id=?', operation === 'make_owner', id);
    } else if (operation === 'make_operator' || operation === 'remove_operator') {
      const promote = operation === 'make_operator';
      if (promote && !target.tenant_operator) {
        if (!target.disabled && !target.password_hash) invitation = secret();
        // A previous inviter or password-reset issuer must not retain a link into an elevated account.
        await db.run(`UPDATE people SET tenant_operator=true,invite_hash=?,invite_expires_at=
        CASE WHEN ?::boolean THEN now()+interval '2 days' ELSE NULL END WHERE id=?`,
          invitation ? digest(invitation) : null, !!invitation, id);
      } else if (!promote) {
        await db.run('UPDATE people SET tenant_operator=false WHERE id=?', id);
      }
    } else if (operation === 'rename') {
      await db.run('UPDATE people SET name=? WHERE id=?', textField(req.body.name, 'name'), id);
    } else fail(400, 'Unknown account operation');
    if (operation === 'disable' || (operation === 'reset' && a.person?.id !== id)) {
      await db.run('DELETE FROM person_sessions WHERE person_id=?', id);
      if (operation === 'reset') await db.run('UPDATE people SET password_hash=NULL WHERE id=?', id);
    }
    return { detail: { id, operation }, result: invitation ? { invitation } : { ok: true } };
  }),
);

const saveRole = mutate('role.save', async (db, a, req) => {
  requireAction(a, 'roles.manage');
  const selected = checkedPermissions(req.body.permissions);
  const id = req.params.id ? positive(req.params.id) : null;
  const existing = id
    ? await db.get<{ permissions: Permission[]; revision: number }>(
        'SELECT permissions,revision FROM person_roles WHERE tenant_id=? AND id=?',
        a.tenantId,
        id,
      )
    : undefined;
  if (id && !existing) fail(404, 'Role not found');
  if (a.mcp && [...selected, ...(existing?.permissions ?? [])].some((p) => adminPermissions.includes(p)))
    fail(403, 'Human owner required');
  if (
    !a.owner &&
    !a.mcp &&
    [...selected, ...(existing?.permissions ?? [])].some(
      (p) => adminPermissions.includes(p) || !can(false, a.grants, p, workspace),
    )
  )
    fail(403, 'Only owners can define roles beyond your workspace authority');
  const name = textField(req.body.name, 'role name');
  const description = String(req.body.description ?? '').slice(0, 1000);
  if (id) {
    if (req.body.assignment_ids !== undefined) {
      const ids = await db.all<{ id: number }>(
        'SELECT id FROM person_role_assignments WHERE role_id=? ORDER BY id',
        id,
      );
      if (JSON.stringify(ids.map((i) => i.id)) !== JSON.stringify(req.body.assignment_ids))
        fail(409, 'Assignments changed. Review the role again.');
    }
    if (existing!.revision !== req.body.revision) fail(409, 'The role has changed. Reload before saving.');
    if (
      selected.some((p) => adminPermissions.includes(p)) &&
      (await db.get(
        'SELECT 1 FROM person_role_assignments WHERE role_id=? AND (project_id IS NOT NULL OR workflow_id IS NOT NULL OR delegable)',
        id,
      ))
    )
      fail(409, 'Workspace administration requires a workspace-only role without delegation');
    await db.run(
      'UPDATE person_roles SET name=?,description=?,permissions=?,revision=revision+1 WHERE id=?',
      name,
      description,
      selected,
      id,
    );
  }
  const savedId =
    id ??
    (await db.value<number>(
      'INSERT INTO person_roles(tenant_id,name,description,permissions) VALUES(?,?,?,?) RETURNING id',
      a.tenantId,
      name,
      description,
      selected,
    ));
  return {
    detail: { id: savedId, name, before: existing?.permissions ?? [], after: selected },
    result: { id: savedId },
  };
});
peopleRouter.post('/roles', saveRole);
peopleRouter.put('/roles/:id', saveRole);
peopleRouter.post(
  '/assignments',
  mutate('assignment.add', async (db, a, req) => {
    const person = positive(req.body.person_id),
      role = positive(req.body.role_id);
    const scope = await resolveScope(db, a.tenantId, req.body.project_id, req.body.workflow_id);
    if (!canDelegate(a, role, scope) || (!a.owner && req.body.delegable))
      fail(403, 'You cannot delegate this role in this scope');
    const r = await db.get<{ permissions: Permission[] }>(
      'SELECT permissions FROM person_roles WHERE tenant_id=? AND id=?',
      a.tenantId,
      role,
    );
    if (!r || !(await db.get('SELECT id FROM people WHERE tenant_id=? AND id=?', a.tenantId, person)))
      fail(404, 'Person or role not found');
    if (
      r.permissions.some((p) => adminPermissions.includes(p)) &&
      (scope.project_id != null || scope.workflow_id != null || req.body.delegable || a.mcp)
    )
      fail(400, 'Administrative roles require workspace scope without delegation');
    const project = scope.workflow_id == null ? scope.project_id : null;
    const inserted = await db.get<{ id: number }>(
      `INSERT INTO person_role_assignments(tenant_id,person_id,role_id,project_id,workflow_id,delegable)
    VALUES(?,?,?,?,?,?) ON CONFLICT DO NOTHING RETURNING id`,
      a.tenantId,
      person,
      role,
      project,
      scope.workflow_id,
      req.body.delegable === true,
    );
    if (!inserted) fail(409, 'This role is already assigned at this scope');
    return {
      detail: { person, role, ...scope, delegable: req.body.delegable === true },
      result: { id: inserted.id },
    };
  }),
);
peopleRouter.delete(
  '/assignments/:id',
  mutate('assignment.remove', async (db, a, req) => {
    const id = positive(req.params.id);
    const g = await db.get<Grant>(grantsQuery + ' WHERE g.id=? AND g.tenant_id=?', id, a.tenantId);
    if (!g) fail(404, 'Assignment not found');
    if (
      (a.mcp && g.permissions.some((p) => adminPermissions.includes(p))) ||
      !canDelegate(a, g.role_id, await resolveScope(db, a.tenantId, g.project_id, g.workflow_id)) ||
      (!a.owner && g.delegable)
    )
      fail(403, 'You cannot remove this assignment');
    await db.run('DELETE FROM person_role_assignments WHERE id=?', id);
    return {
      detail: {
        id,
        person_id: g.person_id,
        role_id: g.role_id,
        project_id: g.project_id,
        workflow_id: g.workflow_id,
      },
    };
  }),
);

function taskDashboard(raw: unknown) {
  const parsed = dashboardSchema.safeParse(raw);
  if (!parsed.success) fail(400, 'Invalid task dashboard layout');
  const page = parsed.data;
  if (
    page.metrics.length ||
    page.sections.some((s) =>
      s.columns.some((c) =>
        c.blocks.some(
          (b) => !['task_list', 'heading', 'note', 'callout', 'divider', 'link'].includes(b.type),
        ),
      ),
    )
  )
    fail(400, 'Use task lists and layout blocks on a shared task dashboard');
  return page;
}
async function dashboardScope(db: Db, a: Access, page: ReturnType<typeof taskDashboard>) {
  const scope = await resolveScope(db, a.tenantId, page.scope?.project_id, page.scope?.workflow_id);
  if (scope.project_id || scope.workflow_id) requireAction(a, 'work.read', scope);
  else if (!a.owner && !a.grants.some((g) => g.permissions.includes('work.read')))
    fail(403, 'Task access required');
  for (const section of page.sections)
    for (const col of section.columns)
      for (const b of col.blocks) {
        if (b.type === 'task_list' && b.workflow_id)
          requireAction(a, 'work.read', await resolveScope(db, a.tenantId, scope.project_id, b.workflow_id));
      }
}
peopleRouter.get(
  '/dashboards',
  safe(async (req, res) => {
    const db = getDb(),
      a = await access(db, req),
      actor = 'user:' + a.person?.id;
    const rows = await db.all<{
      id: string;
      name: string;
      latest_revision_id: string;
      definition: unknown;
      actor: string;
    }>(
      `SELECT d.id,d.name,d.latest_revision_id,r.definition,first.actor
    FROM telemetry_definitions d JOIN telemetry_definition_revisions r ON r.id=d.latest_revision_id AND r.tenant_id=d.tenant_id
    JOIN telemetry_definition_revisions first ON first.definition_id=d.id AND first.tenant_id=d.tenant_id AND first.revision=1
    WHERE d.tenant_id=? AND d.kind='dashboard' AND d.archived_at IS NULL AND (first.actor=? OR r.definition->>'share_with_people'='true') ORDER BY d.name`,
      a.tenantId,
      actor,
    );
    const dashboards = [];
    for (const row of rows) {
      try {
        const definition = taskDashboard(row.definition);
        await dashboardScope(db, a, definition);
        dashboards.push({
          id: row.id,
          name: row.name,
          definition,
          latest_revision_id: row.latest_revision_id,
          editable: row.actor === actor,
          scope: definition.scope ?? {},
        });
      } catch (err) {
        if (![400, 403, 404].includes((err as { status: number }).status)) throw err;
      }
    }
    res.json({ dashboards });
  }),
);
const saveDashboard = safe(async (req, res) => {
  const db = getDb();
  const saved = await db.withTransaction(async (tx) => {
    const a = await access(tx, req, true);
    if (!a.person || (!a.owner && !a.grants.some((g) => g.permissions.includes('work.read'))))
      fail(403, 'Task access required');
    const actor = 'user:' + a.person.id;
    const page = taskDashboard(req.body.definition);
    await dashboardScope(tx, a, page);
    if (page.share_with_people && !a.owner && !page.scope?.project_id && !page.scope?.workflow_id)
      fail(403, 'Select a project or workflow to share this dashboard');
    const auth = { actor, tenantId: a.tenantId, projectId: null };
    const name = textField(req.body.name, 'dashboard name', 200);
    if (!req.params.id)
      return createDefinition(tx, auth, 'dashboard', {
        name,
        key: 'tasks_' + randomUUID(),
        scope: page.scope ?? {},
        definition: page,
      });
    const owned = await tx.get(
      'SELECT 1 FROM telemetry_definition_revisions WHERE definition_id=? AND tenant_id=? AND revision=1 AND actor=?',
      req.params.id,
      a.tenantId,
      actor,
    );
    if (!owned) fail(403, 'Only the dashboard creator can edit it');
    return reviseDefinition(tx, auth, 'dashboard', req.params.id, {
      name,
      definition: page,
      expected_revision_id: req.body.expected_revision_id,
    });
  });
  res.json({
    id: saved.id,
    name: saved.name,
    definition: saved.definition,
    latest_revision_id: saved.latest_revision_id,
    scope: saved.scope,
    editable: true,
  });
});
peopleRouter.post('/dashboards', saveDashboard);
peopleRouter.put('/dashboards/:id', saveDashboard);

peopleRouter.get(
  '/assignees',
  safe(async (req, res) => {
    const db = getDb(),
      a = await access(db, req);
    const scope = await resolveScope(db, a.tenantId, req.query.project_id, req.query.workflow_id);
    if (req.query.for_rule === 'true' && !a.owner) fail(403, 'Routing administration requires owner access');
    const scoped = scope.project_id != null || scope.workflow_id != null;
    if (scoped) requireAction(a, 'work.read', scope);
    const filterScope = (g: Grant) => g.permissions.includes('work.read');
    const projects = a.grants
      .filter(filterScope)
      .map((g) => g.project_id)
      .filter(Boolean);
    const workflows = a.grants
      .filter(filterScope)
      .map((g) => g.workflow_id)
      .filter(Boolean);
    const all = a.owner || can(false, a.grants, 'work.read', workspace);
    const visibleProjects = await db.all<{ id: number }>(
      `SELECT p.id FROM projects p WHERE p.tenant_id=? AND p.archived_at IS NULL
    AND (? OR p.id=ANY(?::bigint[]) OR EXISTS(SELECT 1 FROM workflows w WHERE w.project_id=p.id AND w.id=ANY(?::bigint[])))
    AND (?::bigint IS NULL OR p.id=?)`,
      a.tenantId,
      all,
      projects,
      workflows,
      scope.project_id,
      scope.project_id,
    );
    const ids = visibleProjects.map((p) => p.id);
    const agents = await db.all(
      `SELECT DISTINCT a.id,a.name FROM agents a JOIN agent_project_memberships m ON m.agent_id=a.id AND m.tenant_id=a.tenant_id
    WHERE a.tenant_id=? AND m.project_id=ANY(?::bigint[]) AND a.enabled=1 AND a.agent_kind='managed' AND a.deleted_at IS NULL ORDER BY a.name,a.id`,
      a.tenantId,
      ids,
    );
    // For an assignment, require edit access in that exact scope. A board filter can also find current owners.
    const people =
      scoped || req.query.for_rule === 'true'
        ? await eligiblePeople(db, a.tenantId, scope.project_id, scope.workflow_id)
        : await db.all(
            `SELECT DISTINCT p.id,p.name FROM people p WHERE p.tenant_id=? AND (? OR p.id=? OR EXISTS
      (SELECT 1 FROM tasks t WHERE t.assigned_person_id=p.id AND (t.project_id=ANY(?::bigint[]) OR t.workflow_id=ANY(?::bigint[]))))
      ORDER BY p.name,p.id`,
            a.tenantId,
            all,
            a.person?.id ?? null,
            projects,
            workflows,
          );
    res.json({ agents, people });
  }),
);

peopleRouter.get(
  '/tasks',
  safe(async (req, res) => {
    const db = getDb(),
      a = await access(db, req);
    const conditions = ['t.tenant_id=?', 'p.archived_at IS NULL'];
    const params: unknown[] = [a.tenantId];
    if (!a.owner) {
      conditions.push(`EXISTS(SELECT 1 FROM person_role_assignments g JOIN person_roles r ON r.id=g.role_id
      WHERE g.person_id=? AND g.tenant_id=t.tenant_id AND 'work.read'=ANY(r.permissions)
      AND (g.project_id IS NULL OR g.project_id=t.project_id) AND (g.workflow_id IS NULL OR g.workflow_id=t.workflow_id))`);
      params.push(a.person!.id);
    }
    filterAssignee(req.query.assignee, conditions, params, a.person?.id);
    for (const key of ['project_id', 'workflow_id', 'id'])
      if (req.query[key]) {
        conditions.push('t.' + key + '=?');
        params.push(positive(req.query[key]));
      }
    for (const key of ['status', 'task_type'])
      if (req.query[key]) {
        conditions.push('t.' + key + '=ANY(?::text[])');
        params.push(String(req.query[key]).split(','));
      }
    if (req.query.q) {
      conditions.push('strpos(lower(t.title),lower(?))>0');
      params.push(String(req.query.q));
    }
    const limit = Math.min(500, positive(req.query.limit ?? 100)),
      offset = Math.max(0, Number(req.query.offset) || 0);
    if (!Number.isSafeInteger(offset)) fail(400, 'Invalid offset');
    const from = ' FROM tasks t JOIN projects p ON p.id=t.project_id AND p.tenant_id=t.tenant_id ';
    const where = ' WHERE ' + conditions.join(' AND ');
    const total = await db.value<number>('SELECT count(*)' + from + where, ...params);
    const tasks = await db.all(
      `SELECT t.id,t.title,t.priority,t.status,t.description,t.task_type,t.project_id,t.workflow_id,w.name AS workflow_name,
    t.created_at,t.updated_at,t.custom_fields_json::jsonb AS custom_fields,
    (SELECT j.task_outcome FROM job_instances j WHERE j.task_id=t.id AND j.tenant_id=t.tenant_id AND j.task_outcome IS NOT NULL AND j.task_outcome<>'' ORDER BY j.id DESC LIMIT 1) AS latest_task_outcome,
    t.assigned_person_id,person.name AS assigned_person_name,t.assigned_agent_id,agent.name AS assigned_agent_name` +
        from +
        ' LEFT JOIN workflows w ON w.id=t.workflow_id LEFT JOIN people person ON person.id=t.assigned_person_id LEFT JOIN agents agent ON agent.id=t.assigned_agent_id ' +
        where +
        ' ORDER BY t.created_at DESC,t.id DESC LIMIT ? OFFSET ?',
      ...params,
      limit,
      offset,
    );
    res.json({ tasks, total });
  }),
);

peopleRouter.put(
  '/tasks/:id/assignee',
  mutate('task.assign', async (db, a, req) => {
    const id = positive(req.params.id),
      task = await db.get<Scope>(
        'SELECT project_id,workflow_id FROM tasks WHERE tenant_id=? AND id=? FOR UPDATE',
        a.tenantId,
        id,
      );
    if (!task) fail(404, 'Task not found');
    requireAction(a, 'tasks.assign', task);
    await assignTask(
      db,
      id,
      a.tenantId,
      task.project_id,
      task.workflow_id,
      req.body.assignee,
      a.person ? 'user:' + a.person.id : 'operator',
    );
    return { detail: { id, assignee: req.body.assignee } };
  }),
);

peopleRouter.get(
  '/work',
  safe(async (req, res) => {
    const db = getDb(),
      a = await access(db, req);
    const projects = await db.all<{ id: number; name: string }>(
      'SELECT id,name FROM projects WHERE tenant_id=? AND archived_at IS NULL ORDER BY name',
      a.tenantId,
    );
    const workflows = await db.all<{ id: number; project_id: number; name: string; status: string; workflow_type: string; workflow_type_name: string | null }>(
      `SELECT w.id,w.project_id,w.name,w.status,w.workflow_type,wt.name AS workflow_type_name
    FROM workflows w JOIN projects p ON p.id=w.project_id AND p.tenant_id=w.tenant_id
    LEFT JOIN workflow_types wt ON wt.tenant_id=w.tenant_id AND wt.key=w.workflow_type
    WHERE w.tenant_id=? AND p.archived_at IS NULL ORDER BY w.name`,
      a.tenantId,
    );
    const effective = (scope: Scope) =>
      (Object.keys(permissions) as Permission[]).filter((p) => can(a.owner, a.grants, p, scope));
    const visible = workflows
      .map((w) => ({ ...w, permissions: effective({ project_id: w.project_id, workflow_id: w.id }) }))
      .filter((w) => w.permissions.includes('work.read'));
    if (req.query.overview === 'true' && visible.length) {
      const summaries = await db.all<{id:number}>(`SELECT w.id,w.goal,w.length_kind,w.length_value,w.started_at,w.ended_at,p.name AS project_name,
        COUNT(t.id) AS task_count,COUNT(t.id) FILTER (WHERE t.status='done') AS tasks_done,
        COALESCE(SUM(t.story_points),0) AS total_story_points,
        COALESCE(SUM(t.story_points) FILTER (WHERE t.status='done'),0) AS done_story_points,
        COALESCE(SUM(t.story_points) FILTER (WHERE t.status<>'done'),0) AS remaining_story_points
        FROM workflows w JOIN projects p ON p.id=w.project_id AND p.tenant_id=w.tenant_id
        LEFT JOIN tasks t ON t.workflow_id=w.id AND t.tenant_id=w.tenant_id AND t.project_id=w.project_id
        WHERE w.tenant_id=? AND w.id=ANY(?::bigint[]) GROUP BY w.id,p.name`, a.tenantId,visible.map(w=>w.id));
      const byId = new Map(summaries.map(w => [w.id,w]));
      for (const workflow of visible) Object.assign(workflow, byId.get(workflow.id));
    }
    res.json({
      workflows: visible,
      projects: projects
        .map((p) => ({ ...p, permissions: effective({ project_id: p.id, workflow_id: null }) }))
        .filter((p) => p.permissions.includes('work.read') || visible.some((w) => w.project_id === p.id)),
    });
  }),
);

peopleRouter.get(
  '/work/:workflow',
  safe(async (req, res) => {
    const db = getDb(),
      a = await access(db, req),
      s = await resolveScope(db, a.tenantId, null, req.params.workflow);
    requireAction(a, 'work.read', s);
    const taskFilter = req.query.task_id !== undefined;
    const taskId = String(req.query.task_id) === '0' ? 0 : taskFilter ? positive(req.query.task_id) : 0;
    const ids = taskFilter ? [taskId] : [];
    const tasks = await db.all(
      `SELECT id,title,description,status,task_type,assigned_person_id,assigned_agent_id FROM tasks WHERE tenant_id=? AND project_id=? AND workflow_id=? ${taskFilter ? 'AND id=?' : ''} ORDER BY id DESC`,
      a.tenantId,
      s.project_id,
      s.workflow_id,
      ...ids,
    );
    const notes = await db.all(
      `SELECT n.id,n.task_id,n.content,n.author FROM task_notes n JOIN tasks t ON t.id=n.task_id AND t.tenant_id=n.tenant_id
    WHERE t.tenant_id=? AND t.project_id=? AND t.workflow_id=? ${taskFilter ? 'AND t.id=?' : ''} ORDER BY n.id`,
      a.tenantId,
      s.project_id,
      s.workflow_id,
      ...ids,
    );
    const agents = can(a.owner, a.grants, 'tasks.assign', s)
      ? await db.all(
          `SELECT a.id,a.name FROM agents a JOIN agent_project_memberships m ON m.agent_id=a.id AND a.tenant_id=m.tenant_id
    WHERE m.tenant_id=? AND m.project_id=? AND a.enabled=1 AND a.agent_kind='managed' AND a.deleted_at IS NULL ORDER BY a.name`,
          a.tenantId,
          s.project_id,
        )
      : [];
    const runs = can(a.owner, a.grants, 'runs.read', s)
      ? await db.all(
          `SELECT j.id,j.task_id,j.status FROM job_instances j JOIN tasks t ON t.id=j.task_id AND t.tenant_id=j.tenant_id
    WHERE t.tenant_id=? AND t.project_id=? AND t.workflow_id=? ORDER BY j.id DESC LIMIT 100`,
          a.tenantId,
          s.project_id,
          s.workflow_id,
        )
      : [];
    res.json({
      tasks,
      notes: await withNoteAuthorNames(db, a.tenantId, notes),
      agents,
      runs,
      transitions: await listWorkflowTaskTransitions(db, s.workflow_id),
      people: can(a.owner, a.grants, 'tasks.assign', s)
        ? await eligiblePeople(db, a.tenantId, s.project_id, s.workflow_id)
        : [],
    });
  }),
);

peopleRouter.post(
  '/work/:workflow/action',
  mutate('work.change', async (db, a, req) => {
    const workflow = await db.get<{ project_id: number; workflow_id: number; status: string }>(
      `SELECT w.id AS workflow_id,w.project_id,w.status FROM workflows w
    JOIN projects p ON p.id=w.project_id AND p.tenant_id=w.tenant_id WHERE w.id=? AND w.tenant_id=? AND p.archived_at IS NULL FOR UPDATE OF w`,
      positive(req.params.workflow),
      a.tenantId,
    );
    if (!workflow) fail(404, 'Workflow not found');
    const decision = req.body.action === 'tasks.outcome';
    const action = decision ? 'tasks.edit' : (req.body.action as Permission);
    if (!['tasks.create', 'tasks.edit', 'tasks.note', 'tasks.assign', 'workflow.status'].includes(action))
      fail(400, 'Unknown work action');
    requireAction(a, action, workflow);
    const actor = a.person ? 'user:' + a.person.id : 'operator';
    let taskId: number | null = null;
    if (action === 'workflow.status') {
      const status = req.body.status;
      if (
        !(
          (workflow.status === 'active' && status === 'paused') ||
          (workflow.status === 'paused' && status === 'active')
        )
      )
        fail(409, 'Only active and paused workflows can switch state');
      await updateWorkflow(db, workflow.workflow_id, { status }, actor);
    } else if (action === 'tasks.create') {
      const task = await createTaskRecord(
        db,
        {
          title: textField(req.body.title, 'title', 500),
          tenant_id: a.tenantId,
          project_id: workflow.project_id,
          workflow_id: workflow.workflow_id,
        },
        actor,
      );
      taskId = Number(task.id);
    } else {
      taskId = positive(req.body.task_id);
      if (
        !(await db.get(
          'SELECT id FROM tasks WHERE id=? AND tenant_id=? AND workflow_id=? AND project_id=? FOR UPDATE',
          taskId,
          a.tenantId,
          workflow.workflow_id,
          workflow.project_id,
        ))
      )
        fail(404, 'Task not found');
      if (decision) {
        const task = await db.get<{
          status: string;
          assigned_person_id: number | null;
          task_type: string | null;
        }>('SELECT status,assigned_person_id,task_type FROM tasks WHERE id=?', taskId);
        if (!task?.assigned_person_id || task.assigned_person_id !== a.person?.id)
          fail(403, 'Only the assigned person can submit this decision');
        const outcome = textField(req.body.outcome, 'outcome');
        if (
          !(await resolveWorkflowTaskTransition(
            db,
            workflow.workflow_id,
            task.status,
            outcome,
            task.task_type,
          ))
        )
          fail(409, 'This outcome is unavailable for the current stage');
        const result = await postTaskOutcome(
          db,
          taskId,
          { outcome, summary: textField(req.body.summary, 'summary', 2000) },
          actor,
        );
        if (!result.applied) fail(409, 'The outcome was not applied');
      } else if (action === 'tasks.note')
        await createTaskNoteRecord(db, taskId, actor, textField(req.body.content, 'note', 10000));
      else {
        const fields: { agent_id?: number; title?: string; description?: string } = {};
        if (action === 'tasks.assign') {
          await assignTask(
            db,
            taskId,
            a.tenantId,
            workflow.project_id,
            workflow.workflow_id,
            req.body.assignee ?? 'agent:' + positive(req.body.agent_id),
            actor,
          );
          return { detail: { action, task_id: taskId } };
        } else {
          fields.title = textField(req.body.title, 'title', 500);
          if (typeof req.body.description === 'string')
            fields.description = req.body.description.slice(0, 20000);
        }
        await updateTaskRecord(db, taskId, fields, {
          changedBy: actor,
          authorityBy: actor,
          isManualOverride: false,
        });
      }
    }
    return {
      detail: { action, workflow_id: workflow.workflow_id, project_id: workflow.project_id, task_id: taskId },
    };
  }),
);

const fileGate = (req: Request, res: Response, next: NextFunction) => {
  // Uploading, replacing, renaming, moving and creating folders all count as upload.
  const action =
    req.method === 'GET'
      ? 'files.read'
      : ['POST', 'PUT', 'PATCH'].includes(req.method)
        ? 'files.upload'
        : req.method === 'DELETE'
          ? 'files.delete'
          : null;
  if (!action) {
    res.sendStatus(405);
    return;
  }
  const db = getDb();
  access(db, req)
    .then(async (a) => {
      const s = await resolveScope(
        db,
        a.tenantId,
        req.params.projectId ?? req.params.id,
        req.params.workflowId,
      );
      requireAction(a, action, s);
      // A move to another workflow's folder, or to the project's own files, needs upload there too.
      const body = req.body as { workflow_id?: unknown } | undefined;
      if (req.method === 'PATCH' && body && typeof body === 'object' && 'workflow_id' in body) {
        const target = await resolveScope(db, a.tenantId, s.project_id, body.workflow_id ?? null);
        requireAction(a, 'files.upload', target);
      }
      if (req.method !== 'GET') await audit(db, a.tenantId, a.person, 'files.authorize', { action, ...s });
      next();
    })
    .catch(next);
};
// Agent contracts, one per workflow type. A type owned by a project is covered by grants on that
// project; a tenant-wide type only by workspace grants. Workflow-scoped grants cover no type.
const contractScope = (type: { project_id: number | null }): Scope => ({ project_id: type.project_id, workflow_id: null });
async function contractType(db: Db, a: Access, key: string, action: Permission): Promise<WorkflowTypeRef> {
  const type = await findWorkflowType(db, a.tenantId, key);
  if (!type) fail(404, 'Workflow type not found');
  requireAction(a, action, contractScope(type!));
  return type!;
}
async function contractBody(db: Db, a: Access, type: WorkflowTypeRef) {
  return {
    ...agentContractResponse(type, await resolveWorkflowTypeContract(db, type.tenant_id, type.key)),
    can_edit: can(a.owner, a.grants, 'contracts.edit', contractScope(type)),
  };
}
peopleRouter.get(
  '/agent-contracts',
  safe(async (req, res) => {
    const db = getDb();
    const a = await access(db, req);
    if (!a.owner && !a.grants.some((g) => g.permissions.includes('contracts.read')))
      fail(403, 'This action is outside your permissions');
    const types = await db.all<{ key: string; name: string; project_id: number | null; has_contract: boolean }>(
      `SELECT t.key, t.name, t.project_id,
        EXISTS (SELECT 1 FROM workflow_type_contracts c WHERE c.workflow_type_id = t.id) AS has_contract
      FROM workflow_types t WHERE t.tenant_id = ? ORDER BY t.name, t.key`,
      a.tenantId,
    );
    // For the page's project filter: the active projects whose workflows use each type, plus the
    // project that owns it, limited to projects the person's contract grants reach.
    const projects = await db.all<{ id: number; name: string }>(
      `SELECT id, name FROM projects WHERE tenant_id = ? AND archived_at IS NULL ORDER BY name, id`,
      a.tenantId,
    );
    const visibleProject = new Set(
      projects.filter((p) => can(a.owner, a.grants, 'contracts.read', { project_id: p.id, workflow_id: null })).map((p) => p.id),
    );
    const usedIn = new Map<string, Set<number>>();
    for (const use of await db.all<{ workflow_type: string; project_id: number }>(
      `SELECT DISTINCT w.workflow_type, w.project_id FROM workflows w JOIN projects p ON p.id = w.project_id
      WHERE p.tenant_id = ? AND p.archived_at IS NULL`,
      a.tenantId,
    )) {
      if (!usedIn.has(use.workflow_type)) usedIn.set(use.workflow_type, new Set());
      usedIn.get(use.workflow_type)!.add(Number(use.project_id));
    }
    const workflowTypes = types
      .filter((t) => can(a.owner, a.grants, 'contracts.read', contractScope(t)))
      .map((t) => ({
        key: t.key,
        name: t.name,
        project_id: t.project_id,
        project_ids: [...new Set([...(t.project_id == null ? [] : [Number(t.project_id)]), ...(usedIn.get(t.key) ?? [])])]
          .filter((id) => visibleProject.has(id))
          .sort((x, y) => x - y),
        has_contract: !!t.has_contract,
        can_edit: can(a.owner, a.grants, 'contracts.edit', contractScope(t)),
      }));
    const listed = new Set(workflowTypes.flatMap((t) => t.project_ids));
    res.json({ workflow_types: workflowTypes, projects: projects.filter((p) => listed.has(p.id)) });
  }),
);
peopleRouter.get(
  '/agent-contracts/:key',
  safe(async (req, res) => {
    const db = getDb();
    const a = await access(db, req);
    const type = await contractType(db, a, req.params.key, 'contracts.read');
    res.json(await contractBody(db, a, type));
  }),
);
peopleRouter.put(
  '/agent-contracts/:key',
  safe(async (req, res) => {
    const db = getDb();
    const a = await access(db, req);
    const type = await contractType(db, a, req.params.key, 'contracts.edit');
    const content = readContractContent(req.body?.content);
    await saveWorkflowTypeContract(db, type, content, a.person ? 'user:' + a.person.id : 'operator');
    await audit(db, a.tenantId, a.person, 'agent_contract.save', { workflow_type: type.key, characters: content.length });
    res.json(await contractBody(db, a, type));
  }),
);
peopleRouter.delete(
  '/agent-contracts/:key',
  safe(async (req, res) => {
    const db = getDb();
    const a = await access(db, req);
    const type = await contractType(db, a, req.params.key, 'contracts.edit');
    const deleted = await deleteWorkflowTypeContract(db, type);
    if (deleted) await audit(db, a.tenantId, a.person, 'agent_contract.delete', { workflow_type: type.key });
    res.json({ ...(await contractBody(db, a, type)), deleted });
  }),
);
peopleRouter.use('/files/projects/:id', fileGate, projectFiles);
peopleRouter.use('/files/workflows/:projectId/:workflowId', fileGate, workflowFiles);
peopleRouter.use(peopleError);

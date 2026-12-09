import { z } from 'zod';
import type { McpDomainContext } from '../registrar';
export function registerPeopleTools({ api, registerTool, wrap }: McpDomainContext) {
  const id = z.number().int().positive(),
    text = z.string().min(1);
  registerTool(
    ['agent_hq_list_users'],
    'List named human accounts in this tenant.',
    {},
    () => wrap(() => api.listUsers())(),
    { domain: 'people', rest_paths: ['/api/v1/people/users'] },
  );
  registerTool(
    ['agent_hq_get_user'],
    'Read one human account and its status.',
    { id },
    ({ id }) => wrap(() => api.getUser(id))(),
    { domain: 'people', rest_paths: ['/api/v1/people/users/:id'] },
  );
  registerTool(
    ['agent_hq_create_user'],
    'Create a pending user. A human owner issues the private activation link.',
    { name: text, email: z.string().email() },
    ({ name, email }) => wrap(() => api.createUser({ name, email }))(),
    { domain: 'people', rest_paths: ['/api/v1/people/users'] },
  );
  registerTool(
    ['agent_hq_update_user'],
    'Rename, enable or disable an ordinary user.',
    { id, operation: z.enum(['rename', 'enable', 'disable']), name: text.optional() },
    ({ id, operation, name }) => wrap(() => api.updateUser(id, { operation, name }))(),
    { domain: 'people', rest_paths: ['/api/v1/people/users/:id'] },
  );
  registerTool(
    ['agent_hq_delete_user'],
    'Delete an ordinary user and revoke their assignments and sessions.',
    { id },
    ({ id }) => wrap(() => api.deleteUser(id))(),
    { domain: 'people', rest_paths: ['/api/v1/people/users/:id'] },
  );
  registerTool(
    ['agent_hq_list_people_roles'],
    'List human role definitions and selectable permissions.',
    {},
    () => wrap(() => api.listPeopleRoles())(),
    { domain: 'people', rest_paths: ['/api/v1/people/roles'] },
  );
  registerTool(
    ['agent_hq_create_people_role'],
    'Create a configurable work role.',
    { name: text, description: z.string().optional(), permissions: z.array(text) },
    ({ name, description, permissions }) =>
      wrap(() => api.createPeopleRole({ name, description, permissions }))(),
    { domain: 'people', rest_paths: ['/api/v1/people/roles'] },
  );
  registerTool(
    ['agent_hq_update_people_role'],
    'Update a work role at its current revision.',
    { id, name: text, description: z.string().optional(), permissions: z.array(text), revision: id },
    ({ id, name, description, permissions, revision }) =>
      wrap(() => api.updatePeopleRole(id, { name, description, permissions, revision }))(),
    { domain: 'people', rest_paths: ['/api/v1/people/roles/:id'] },
  );
  registerTool(
    ['agent_hq_delete_people_role'],
    'Delete an unassigned work role.',
    { id },
    ({ id }) => wrap(() => api.deletePeopleRole(id))(),
    { domain: 'people', rest_paths: ['/api/v1/people/roles/:id'] },
  );
  registerTool(
    ['agent_hq_list_people_assignments'],
    'List human role assignments and their scopes.',
    {},
    () => wrap(() => api.listPeopleAssignments())(),
    { domain: 'people', rest_paths: ['/api/v1/people/assignments'] },
  );
  registerTool(
    ['agent_hq_assign_people_role'],
    'Assign a work role to a person in this tenant.',
    { person_id: id, role_id: id, project_id: id.optional(), workflow_id: id.optional() },
    ({ person_id, role_id, project_id, workflow_id }) =>
      wrap(() => api.assignPeopleRole({ person_id, role_id, project_id, workflow_id }))(),
    { domain: 'people', rest_paths: ['/api/v1/people/assignments'] },
  );
  registerTool(
    ['agent_hq_remove_people_assignment'],
    'Remove one scoped assignment.',
    { id },
    ({ id }) => wrap(() => api.removePeopleAssignment(id))(),
    { domain: 'people', rest_paths: ['/api/v1/people/assignments/:id'] },
  );
}

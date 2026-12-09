# People and roles

Each human account has a display name, a unique login email, personal password, and a home tenant. Manage accounts in **Settings → People → Users** and shared role definitions in the adjacent **Roles** tab. Each grant applies to the workspace, a project and its workflows, or one workflow. Grants add together. A delegable assignment lets its holder assign the same role within that scope. Owners control delegation and ownership.

## API and MCP

All paths below begin with `/api/v1/people`. MCP checks the presented credential's tenant and requires an explicitly enabled capability. New and existing credentials receive these capabilities only when an administrator grants them.

| REST operation | MCP tool | Required MCP capability |
|---|---|---|
| GET /users | agent_hq_list_users | people.read |
| GET /users/{id} | agent_hq_get_user | people.read |
| POST /users | agent_hq_create_user | people.manage |
| PUT /users/{id} | agent_hq_update_user | people.manage |
| DELETE /users/{id} | agent_hq_delete_user | people.manage |
| GET /roles | agent_hq_list_people_roles | people.read |
| POST /roles | agent_hq_create_people_role | people.roles_manage |
| PUT /roles/{id} | agent_hq_update_people_role | people.roles_manage |
| DELETE /roles/{id} | agent_hq_delete_people_role | people.roles_manage |
| GET /assignments | agent_hq_list_people_assignments | people.read |
| POST /assignments | agent_hq_assign_people_role | people.roles_manage |
| DELETE /assignments/{id} | agent_hq_remove_people_assignment | people.roles_manage |

Create a pending account with `{"name":"Jamie Lee","email":"jamie@example.org"}`. Human invitations return a single-use setup secret. MCP creation returns the pending account ID. A human owner issues its setup link using **New sign-in link**. Account reads expose name, email, status and ownership. MCP updates accept `rename`, `enable` and `disable`. Password recovery and ownership changes require a human owner or recovery operator. Deleting a user removes their sessions and grants and retains their historical audit ID.

List roles to retrieve the supported permission keys. Create one with `{"name":"Lead reviewer","permissions":["work.read","tasks.note"]}`. Update with the current `revision`. The UI also submits the assignment IDs it previewed so a concurrent assignment change requires another review. Delete an unused role after its assignments have been removed.

Assign with `{"person_id":12,"role_id":4,"workflow_id":37}`. Supply `project_id` for a project grant, or omit both selectors for workspace scope. Only workspace-scoped human roles can include people or role administration. Grant `people.invite` to issue invitations and `people.manage` to rename, enable, disable or delete ordinary accounts. Owners retain control of recovery, ownership and administrative accounts. MCP role management is tenant-wide authority over ordinary work roles. It cannot grant ownership, edit administrative roles or delegate role administration.

Named users sign in through the regular sign-in page. A workspace owner sees the full navigation. Tabs requiring the installation operator appear dimmed. Users with work access can open **Projects** and **Workflows**, select a permitted item, and use its task board, workflow actions, files, and run history according to their grants. A workflow grant exposes the parent project name and the workflows granted to that person. Interactive agent chat, host configuration, credentials, and the operator console retain their separate authorization. Owners can recover an account through a new link. Sessions expire after 12 hours and are revoked on sign-out, disablement, deletion or owner-initiated recovery. When an owner requests a link for their own account, existing sign-in continues until they use the link. [First sign-in and invitations](getting-started.md#give-a-teammate-access)

## Assigning tasks to people

Open a task and choose **Assignee**. Assignment requires **Assign tasks to people or agents**. The picker offers activated people with **Edit task details** in that task’s scope. A workflow assignment rule can target the same people. A person holds the current stage until they submit a configured outcome, someone changes the assignment, or the task moves to another stage. The dispatcher releases a handoff if the recipient loses access.

Filter **Tasks** by **Me**, **Unassigned**, a person, or an agent. A dashboard **Task list** uses the same filter. Saving **Me** makes the filter relative to each signed-in viewer. Named users can save a private task dashboard or share it with people who have access to its scope.

Named sessions can list their visible tasks with `GET /api/v1/people/tasks?assignee=me` and list available recipients with `GET /api/v1/people/assignees?workflow_id=37`. To assign, send `PUT /api/v1/people/tasks/{id}/assignee` with `{"assignee":"person:12"}`, `{"assignee":"agent:7"}`, or `{"assignee":"unassigned"}`. Routing administrators can supply `person_id` in REST assignment rules or the MCP create and update assignment-rule tools.

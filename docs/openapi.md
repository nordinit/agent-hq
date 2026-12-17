# Agent HQ OpenAPI Document

The API serves the self-hosted OpenAPI document from:

- `/openapi.json`
- `/api/v1/openapi.json`

The in-product API console lives at Settings > API (`/settings/api`). Legacy `/docs` traffic redirects there.

The document is written by hand in `api/src/openapi/document.ts`. A proposed convention for generating it from route-local Zod schemas was not adopted.

The document covers a public subset of the API. Internal callback hooks, logs, browser controls, metrics, artifact file access, credential registries, gateway tokens, and other deferred route groups stay out of the published spec until their auth, redaction, and examples are approved.

Workflow endpoints are the board/operating-cycle surface in the published document.

The [unique task fields guide](task-uniqueness-plan.md) covers the workflow rule, preview token, and `POST /tasks` responses for creation (201), reuse (200), and conflicts (409).

## Tenant Context

Agent HQ supports logical tenants through tenant-owned rows in the shared database. Existing installations are backfilled into a default tenant, and new tenants are created through the canonical tenant API:

- `GET /api/v1/tenants` — list tenants and the active tenant id.
- `POST /api/v1/tenants` — create a tenant with a payload such as `{ "name": "Acme", "slug": "acme", "set_active": true, "start_blank": true }`. Repeating a slug returns the existing tenant and preserves its configuration.
- `GET /api/v1/tenants/active` — resolve the active tenant.
- `PUT /api/v1/tenants/active` — select an active tenant with `{ "tenant_id": 123 }`.
- `POST /api/v1/tenants/:id/select` — select an active tenant by id.
- `DELETE /api/v1/tenants/:id` — permanently delete a non-default tenant with `{ "confirmation": "<exact tenant name>" }`. Execution audit events retain their original tenant ID. The operation removes the tenant’s executable revisions, stored credentials, and bindings. Deleting the active tenant switches the active context to a remaining tenant.

Tenant context for normal browser/API requests comes from the active tenant in `app_settings`, falling back to the default tenant. Use `PUT /api/v1/tenants/active` or `POST /api/v1/tenants/:id/select` to switch that context. Tenant selector query parameters and headers (`tenant_id`, legacy `company_id`, `X-Agent-HQ-Tenant-ID`, `X-Tenant-ID`) are not accepted for normal requests; they are reserved for trusted cross-tenant MCP/admin access. Tenant-owned data includes projects, workflows, tasks, agents, routing rules, model routing, tools, MCP servers, recurring task series, sessions, and external event mappings. Host-global provider/runtime configuration remains global unless a product decision explicitly scopes it later.

Named tenant operators authenticate with their own session bearer token. Tenant-scoped console requests use the tenant assigned to the person, including when a different tenant is active for the installation operator. The installation operator or an existing tenant operator can set `tenant_operator: true` on `POST /api/v1/people/users`, or send `{"operation":"make_operator"}` or `{"operation":"remove_operator"}` to `PUT /api/v1/people/users/:id`. Promoting a pending invitee returns a fresh invitation. The previous invitation expires. `GET /api/v1/people/me` reports the role on the current session. Workspace file operations and Chat use the named operator’s assigned tenant. Browser chat sockets authenticate the personal session cookie and bind to the selected agent and conversation. Host provisioning, cross-tenant administration and grants of host authority require the installation operator.


By default, a new tenant gets a `Default Project` with Backlog, Development, Operations, and Lead Generation workflows, starter agents, and their routing. Select **Start with a blank tenant** in **Settings → Tenants** or pass `"start_blank": true` to start with only the **Agent HQ MCP Server** and the **agent-hq-admin** skill in Capabilities. Both are available to assign when you add agents.

Legacy `/api/v1/companies` routes and request-body aliases such as `company_id` remain available for existing clients, but they are compatibility-only. New clients and public examples should use `/api/v1/tenants` and `tenant_id`.

## Adding Future Routes

1. Classify the route as public, internal-deferred, unsafe-to-document, or deprecated compatibility. Only public routes belong in the document.
2. Add or tighten reusable schemas in `components.schemas` first.
3. Add the route operation under `paths` with request bodies, path/query parameters, status-code responses, and safe examples.
4. Keep examples free of secrets, runtime tokens, local filesystem paths, hook auth headers, real repo/task data, private transcript content, and raw logs.
5. Add schema descriptions for sensitive self-hosted fields that are intentionally returned, and document whether secret-like fields are omitted, masked, or placeholders.
6. Add focused test expectations in `api/src/openapi/openapi.test.ts` when the route introduces a new core schema, sensitive exclusion rule, or promoted deferred category.
7. Run `npm test -- --runInBand src/openapi/openapi.test.ts` and `npm run build` from `api/`.

The **People** tag publishes the REST operations for named users, role definitions and scoped assignments. [People API and MCP operations](people.md)

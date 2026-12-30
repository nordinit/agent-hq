import { z } from 'zod';
import { workflowDefinitionSchema } from '../domains/workflow-creation/schema';
import { extensionPaths } from '../extensions/openapi';

type JsonSchema = Record<string, unknown>;

type OpenApiOperation = {
  tags: string[];
  summary: string;
  description?: string;
  operationId: string;
  parameters?: JsonSchema[];
  requestBody?: JsonSchema;
  responses: Record<string, JsonSchema>;
  security?: Array<Record<string, string[]>>;
};

type OpenApiDocument = {
  openapi: string;
  info: {
    title: string;
    version: string;
    description: string;
    license: { name: string; url: string };
  };
  servers: Array<{ url: string; description: string }>;
  tags: Array<{ name: string; description: string }>;
  security?: Array<Record<string, string[]>>;
  paths: Record<string, Record<string, OpenApiOperation>>;
  components: {
    securitySchemes: Record<string, JsonSchema>;
    parameters: Record<string, JsonSchema>;
    schemas: Record<string, JsonSchema>;
    responses: Record<string, JsonSchema>;
  };
};

const jsonContent = (schema: JsonSchema, example?: unknown): JsonSchema => ({
  content: {
    'application/json': {
      schema,
      ...(example === undefined ? {} : { example }),
    },
  },
});

const response = (description: string, schema: JsonSchema, example?: unknown): JsonSchema => ({
  description,
  ...jsonContent(schema, example),
});

const requestBody = (schema: JsonSchema, example?: unknown, required = true): JsonSchema => ({
  required,
  ...jsonContent(schema, example),
});

const ref = (name: string): JsonSchema => ({ $ref: `#/components/schemas/${name}` });
const arrayOf = (schema: JsonSchema): JsonSchema => ({ type: 'array', items: schema });

const idParam = (name: string, description: string): JsonSchema => ({
  name,
  in: 'path',
  required: true,
  description,
  schema: { type: 'integer', minimum: 1 },
});

const stringQuery = (name: string, description: string): JsonSchema => ({
  name,
  in: 'query',
  required: false,
  description,
  schema: { type: 'string' },
});

const intQuery = (name: string, description: string): JsonSchema => ({
  name,
  in: 'query',
  required: false,
  description,
  schema: { type: 'integer', minimum: 0 },
});

const boolQuery = (name: string, description: string): JsonSchema => ({
  name,
  in: 'query',
  required: false,
  description,
  schema: { type: 'boolean' },
});

const humanSecurity: Array<Record<string, string[]>> = [{ OperatorToken: [] }, { PersonalSession: [] }];
const decisionFilters = [
  stringQuery('status', 'Filter by pending or resolved.'),
  intQuery('limit', 'Defaults to 30, maximum 100. Use 0 to return the count only.'),
  intQuery('offset', 'Number of results to skip.'),
];
const peopleSecurity: Array<Record<string, string[]>> = [{ OperatorToken: [] }, { PersonalSession: [] }, { McpApiKey: [] }, { BearerApiKey: [] }];
const okResponse = response('Operation succeeded.', ref('OkResponse'), { ok: true });
const errorResponseRef = { $ref: '#/components/responses/Error' };
const documentation = { intQuery, ref, response, requestBody, arrayOf, errorResponseRef, humanSecurity };
export type ApiDocumentation = typeof documentation;
const notFoundResponseRef = { $ref: '#/components/responses/NotFound' };

// OpenAPI source of truth for the initial self-hosted public API surface.
// Add future public routes by extending the component schemas first, then adding
// operations under paths. Keep routes listed as internal/deferred in
// docs/api-public-scope-inventory.md and docs/api-public-docs-policy.md out of
// this document until their redaction, auth, and examples are approved.
export const openApiDocument: OpenApiDocument = {
  openapi: '3.0.3',
  info: {
    title: 'Agent HQ API',
    version: '1.0.0',
    description: [
      'Public self-hosted REST API for Agent HQ operator workflows.',
      'The document intentionally excludes runtime callback hooks, local filesystem artifact routes, logs, gateway tokens, credential registries, and other internal-only endpoints.',
    ].join(' '),
    license: { name: 'MIT', url: 'https://opensource.org/license/mit' },
  },
  servers: [
    { url: '/', description: 'Same-origin Agent HQ API server' },
  ],
  security: [{ OperatorToken: [] }, { McpApiKey: [] }, { BearerApiKey: [] }],
  tags: [
    { name: 'People', description: 'Named users, custom roles, and scoped assignments' },
    { name: 'Health', description: 'Service health and discovery.' },
    { name: 'Setup', description: 'First-run setup state.' },
    { name: 'Providers', description: 'AI provider configuration with masked secret responses.' },
    { name: 'Tenants', description: 'Tenant isolation context. Tenant endpoints are canonical; company endpoints remain deprecated compatibility aliases.' },
    { name: 'Projects', description: 'Project configuration and project metrics.' },
    { name: 'Project Files', description: 'Project-scoped file metadata and uploads.' },
    { name: 'Workflow Files', description: 'Workflow-scoped file metadata, uploads, and version history.' },
    { name: 'Workflows', description: 'Workflow lifecycle and workflow metadata. These are the preferred endpoints for boards and operating cycles.' },
    { name: 'Workflow Definitions', description: 'Workflow type, status, field schema, relationship, and outcome definitions. Workflow type routes remain legacy aliases during compatibility.' },
    { name: 'Tasks', description: 'Task records, workflow outcomes, evidence, notes, blockers, attachments, and history.' },
    { name: 'Agents', description: 'Agent configuration, skills, tool assignments, and routing config.' },
    { name: 'Runtime Drivers', description: 'Read-only runtime prerequisite diagnostics that do not launch a model.' },
    { name: 'Skills', description: 'Installed Agent HQ skill definitions.' },
    { name: 'Tools', description: 'Reusable local tool definitions and agent assignments.' },
    { name: 'Routing', description: 'Workflow assignment rules, statuses, transitions, and event mappings.' },
    { name: 'Chat', description: 'Self-hosted chat attachment and session-message APIs.' },
    { name: 'Sessions', description: 'Captured runtime session metadata and messages.' },
  ],
  paths: {
    ...extensionPaths(documentation),
    '/workflow-definitions/validate': {
      post: {
        tags: ['Workflows'], operationId: 'validateWorkflowDefinition', security: humanSecurity,
        summary: 'Validate assignments and simulate paths without dispatching work. Requires operator access.',
        requestBody: requestBody(ref('WorkflowDefinitionInput')),
        responses: { '200': response('Validated definition.', { type: 'object', properties: {
          normalized: ref('WorkflowDefinitionInput'), project_name: {type:'string'}, agents: arrayOf(ref('DefinitionParticipant')),
          fingerprint: {type:'string'}, warnings: arrayOf({type:'string'}), paths: arrayOf(ref('DefinitionPath')),
        }}), '400': errorResponseRef, '403': errorResponseRef, '409': errorResponseRef },
      },
    },
    '/workflows/planning': {
      post: {
        tags: ['Workflows'], operationId: 'createPlanningWorkflow', security: humanSecurity,
        summary: 'Create a reviewed workflow in planning mode. Requires operator access.',
        requestBody: requestBody({ type: 'object', required: ['definition','fingerprint','idempotency_key'], properties: {
          definition: ref('WorkflowDefinitionInput'), idempotency_key: {type:'string',minLength:1,maxLength:120}, fingerprint: {type:'string',pattern:'^[0-9a-f]{64}$'},
        }}),
        responses: { '201': response('New planning workflow.', {type:'object', properties:{workflow_id:{type:'integer'},status:{type:'string',enum:['planning']}}}),
          '400': errorResponseRef, '403': errorResponseRef, '409': errorResponseRef },
      },
    },
    '/decisions': {
      get: {
        tags: ['Tasks'], operationId: 'listDecisions', security: humanSecurity,
        summary: 'List visible human decision requests within current permissions.',
        parameters: [...decisionFilters, stringQuery('recipient','Use me for requests addressed to the signed-in person.')],
        responses: { '200': response('Visible decision page.', ref('DecisionPage')), '403': errorResponseRef },
      },
    },
    '/decisions/task/{taskId}': {
      get: {
        tags: ['Tasks'], operationId: 'listTaskDecisions', security: peopleSecurity,
        summary: 'Read human requests and responses on one task.',
        parameters: [idParam('taskId','Task ID.'), ...decisionFilters],
        responses: { '200': response('Task decisions.', ref('DecisionPage')), '403': errorResponseRef },
      },
      post: {
        tags: ['Tasks'], operationId: 'requestTaskDecision', security: peopleSecurity,
        summary: 'Request a human decision and record a note without changing the task status.',
        parameters: [idParam('taskId','Task ID.')],
        requestBody: requestBody({ type:'object', required:['kind','prompt'], additionalProperties:false, properties:{
          kind:{type:'string',enum:['question','approval','handoff']}, prompt:{type:'string',maxLength:2000},
          recipient_id:{type:'integer', minimum:1}, request_key:{type:'string',maxLength:120},
        }}),
        responses: { '201': response('Created.',ref('TaskDecision')), '200':response('Existing request.',ref('TaskDecision')),
          '400':errorResponseRef, '403':errorResponseRef, '409':errorResponseRef },
      },
    },
    '/decisions/{id}/resolve': {
      post: {
        tags: ['Tasks'], operationId: 'resolveTaskDecision', security: humanSecurity,
        summary: 'Record one human response without changing the task status.',
        parameters: [idParam('id','Decision ID.')],
        requestBody: requestBody({type:'object', required:['action'], additionalProperties:false, properties:{
          action:{type:'string',enum:['answered','approved','changes_requested','declined','completed']},
          response:{type:'string',maxLength:4000,description:'Required for answered and changes_requested.'},
        }}),
        responses: { '200': response('Recorded response.',ref('TaskDecision')),
          '400':errorResponseRef, '403':errorResponseRef, '409':errorResponseRef },
      },
    },
    '/people/tasks': {
      get: {
        tags: ['People', 'Tasks'],
        operationId: 'listVisibleTasks',
        summary: 'List tasks within the signed-in viewer’s grants.',
        security: [{ PersonalSession: [] }, { OperatorToken: [] }],
        parameters: [
          stringQuery('assignee', 'me, unassigned, person:<id>, or agent:<id>.'),
          intQuery('project_id', 'Project ID.'),
          intQuery('workflow_id', 'Workflow ID.'),
          intQuery('limit', 'Page size.'),
          intQuery('offset', 'Rows to skip.'),
        ],
        responses: {
          '200': response('Matching tasks and total.', ref('TaskListResponse')),
          default: errorResponseRef,
        },
      },
    },
    '/people/tasks/{id}/assignee': {
      put: {
        tags: ['People', 'Tasks'],
        operationId: 'assignTaskRecipient',
        summary: 'Set the current task assignee with scoped tasks.assign permission.',
        security: [{ PersonalSession: [] }, { OperatorToken: [] }],
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'integer' } }],
        requestBody: requestBody(
          {
            type: 'object',
            required: ['assignee'],
            properties: {
              assignee: { type: 'string', pattern: '^(unassigned|(person|agent):[1-9][0-9]*)$' },
            },
          },
          { assignee: 'person:12' },
        ),
        responses: {
          '200': response('Task assigned.', { type: 'object' }),
          '409': errorResponseRef,
          default: errorResponseRef,
        },
      },
    },
    '/people/assignees': {
      get: {
        tags: ['People', 'Tasks'],
        operationId: 'listTaskAssignees',
        summary: 'List available people and agents for the requested scope.',
        security: [{ PersonalSession: [] }, { OperatorToken: [] }],
        parameters: [intQuery('project_id', 'Project ID.'), intQuery('workflow_id', 'Workflow ID.')],
        responses: { '200': response('People and agents.', { type: 'object' }), default: errorResponseRef },
      },
    },
    '/people/users': {
      get: {
        tags: ['People'],
        operationId: 'listUsers',
        summary: 'List named human accounts in this tenant.',
        description: 'MCP credentials require the people.read capability in their home tenant.',
        security: peopleSecurity,
        responses: {
          '200': response('User directory', arrayOf(ref('Person'))),
          '400': errorResponseRef,
          '401': errorResponseRef,
          '403': errorResponseRef,
          '404': errorResponseRef,
          '409': errorResponseRef,
        },
      },
      post: {
        tags: ['People'],
        operationId: 'createUser',
        summary: 'Invite a named user or create a pending account through MCP.',
        description: 'MCP credentials require the people.manage capability in their home tenant.',
        security: peopleSecurity,
        requestBody: requestBody({
          type: 'object',
          properties: {
            name: { type: 'string', minLength: 1 },
            email: { type: 'string', format: 'email' },
            tenant_operator: { type: 'boolean', description: 'Tenant-wide console access. Only a tenant or installation operator can grant this role.' },
            owner: {
              type: 'boolean',
              description: 'Only an owner or recovery operator may invite another owner.',
            },
          },
          required: ['name', 'email'],
        }),
        responses: {
          '200': response('Account created', {
            oneOf: [
              {
                type: 'object',
                required: ['id', 'invitation'],
                properties: {
                  id: { type: 'integer' },
                  invitation: { type: 'string', description: 'One-time secret for the invited person.' },
                },
              },
              {
                type: 'object',
                required: ['id', 'pending'],
                properties: { id: { type: 'integer' }, pending: { type: 'boolean' } },
              },
            ],
          }),
          '400': errorResponseRef,
          '401': errorResponseRef,
          '403': errorResponseRef,
          '404': errorResponseRef,
          '409': errorResponseRef,
        },
      },
    },
    '/people/users/{id}': {
      get: {
        tags: ['People'],
        operationId: 'getUser',
        summary: 'Read one human account and its status.',
        description: 'MCP credentials require the people.read capability in their home tenant.',
        security: peopleSecurity,
        parameters: [idParam('id', 'Record ID')],
        responses: {
          '200': response('Account metadata', ref('Person')),
          '400': errorResponseRef,
          '401': errorResponseRef,
          '403': errorResponseRef,
          '404': errorResponseRef,
          '409': errorResponseRef,
        },
      },
      put: {
        tags: ['People'],
        operationId: 'updateUser',
        summary: 'Update a named account or issue a new sign-in link.',
        description:
          'Owners may reset credentials or change ownership. MCP requires people.manage and permits rename, enable and disable for ordinary accounts.',
        security: peopleSecurity,
        parameters: [idParam('id', 'Record ID')],
        requestBody: requestBody({
          type: 'object',
          properties: {
            operation: {
              type: 'string',
              enum: ['rename', 'enable', 'disable', 'reset', 'make_owner', 'remove_owner', 'make_operator', 'remove_operator'],
            },
            name: { type: 'string', minLength: 1 },
          },
          required: ['operation'],
        }),
        responses: {
          '200': response('Success', { type: 'object' }),
          '400': errorResponseRef,
          '401': errorResponseRef,
          '403': errorResponseRef,
          '404': errorResponseRef,
          '409': errorResponseRef,
        },
      },
      delete: {
        tags: ['People'],
        operationId: 'deleteUser',
        summary: 'Delete an ordinary user and revoke their assignments and sessions.',
        description: 'MCP credentials require the people.manage capability in their home tenant.',
        security: peopleSecurity,
        parameters: [idParam('id', 'Record ID')],
        responses: {
          '200': response('Success', { type: 'object' }),
          '400': errorResponseRef,
          '401': errorResponseRef,
          '403': errorResponseRef,
          '404': errorResponseRef,
          '409': errorResponseRef,
        },
      },
    },
    '/people/roles': {
      get: {
        tags: ['People'],
        operationId: 'listPeopleRoles',
        summary: 'List human role definitions and selectable permissions.',
        description: 'MCP credentials require the people.read capability in their home tenant.',
        security: peopleSecurity,
        responses: {
          '200': response('Success', { type: 'object' }),
          '400': errorResponseRef,
          '401': errorResponseRef,
          '403': errorResponseRef,
          '404': errorResponseRef,
          '409': errorResponseRef,
        },
      },
      post: {
        tags: ['People'],
        operationId: 'createPeopleRole',
        summary: 'Create a configurable work role.',
        description: 'MCP credentials require the people.roles_manage capability in their home tenant.',
        security: peopleSecurity,
        requestBody: requestBody({
          type: 'object',
          properties: {
            name: { type: 'string', minLength: 1 },
            description: { type: 'string' },
            permissions: { type: 'array', items: { type: 'string' } },
          },
          required: ['name', 'permissions'],
        }),
        responses: {
          '200': response('Success', { type: 'object' }),
          '400': errorResponseRef,
          '401': errorResponseRef,
          '403': errorResponseRef,
          '404': errorResponseRef,
          '409': errorResponseRef,
        },
      },
    },
    '/people/roles/{id}': {
      put: {
        tags: ['People'],
        operationId: 'updatePeopleRole',
        summary: 'Update a work role at its current revision.',
        description: 'MCP credentials require the people.roles_manage capability in their home tenant.',
        security: peopleSecurity,
        parameters: [idParam('id', 'Record ID')],
        requestBody: requestBody({
          type: 'object',
          properties: {
            name: { type: 'string', minLength: 1 },
            description: { type: 'string' },
            permissions: { type: 'array', items: { type: 'string' } },
            revision: { type: 'integer', minimum: 1 },
            assignment_ids: arrayOf({ type: 'integer', minimum: 1 }),
          },
          required: ['name', 'permissions', 'revision'],
        }),
        responses: {
          '200': response('Success', { type: 'object' }),
          '400': errorResponseRef,
          '401': errorResponseRef,
          '403': errorResponseRef,
          '404': errorResponseRef,
          '409': errorResponseRef,
        },
      },
      delete: {
        tags: ['People'],
        operationId: 'deletePeopleRole',
        summary: 'Delete an unassigned work role.',
        description: 'MCP credentials require the people.roles_manage capability in their home tenant.',
        security: peopleSecurity,
        parameters: [idParam('id', 'Record ID')],
        responses: {
          '200': response('Success', { type: 'object' }),
          '400': errorResponseRef,
          '401': errorResponseRef,
          '403': errorResponseRef,
          '404': errorResponseRef,
          '409': errorResponseRef,
        },
      },
    },
    '/people/assignments': {
      get: {
        tags: ['People'],
        operationId: 'listPeopleAssignments',
        summary: 'List human role assignments and their scopes.',
        description: 'MCP credentials require the people.read capability in their home tenant.',
        security: peopleSecurity,
        responses: {
          '200': response('Success', { type: 'array', items: { type: 'object' } }),
          '400': errorResponseRef,
          '401': errorResponseRef,
          '403': errorResponseRef,
          '404': errorResponseRef,
          '409': errorResponseRef,
        },
      },
      post: {
        tags: ['People'],
        operationId: 'assignPeopleRole',
        summary: 'Assign a work role to a person in this tenant.',
        description: 'MCP credentials require the people.roles_manage capability in their home tenant.',
        security: peopleSecurity,
        requestBody: requestBody({
          type: 'object',
          properties: {
            person_id: { type: 'integer', minimum: 1 },
            role_id: { type: 'integer', minimum: 1 },
            project_id: { type: 'integer', minimum: 1 },
            workflow_id: { type: 'integer', minimum: 1 },
            delegable: { type: 'boolean', description: 'Only owners may grant delegation.' },
          },
          required: ['person_id', 'role_id'],
        }),
        responses: {
          '200': response('Success', { type: 'object' }),
          '400': errorResponseRef,
          '401': errorResponseRef,
          '403': errorResponseRef,
          '404': errorResponseRef,
          '409': errorResponseRef,
        },
      },
    },
    '/people/assignments/{id}': {
      delete: {
        tags: ['People'],
        operationId: 'removePeopleAssignment',
        summary: 'Remove one scoped assignment.',
        description: 'MCP credentials require the people.roles_manage capability in their home tenant.',
        security: peopleSecurity,
        parameters: [idParam('id', 'Record ID')],
        responses: {
          '200': response('Success', { type: 'object' }),
          '400': errorResponseRef,
          '401': errorResponseRef,
          '403': errorResponseRef,
          '404': errorResponseRef,
          '409': errorResponseRef,
        },
      },
    },
    '/health': {
      get: {
        tags: ['Health'],
        summary: 'Read API process health.',
        operationId: 'getHealth',
        security: [],
        responses: {
          '200': response('The API process is healthy.', ref('HealthResponse'), {
            ok: true,
            service: 'Agent HQ API',
            ts: '2026-05-21T16:00:00.000Z',
          }),
        },
      },
    },
    '/mcp/catalog': {
      get: {
        tags: ['Health'],
        summary: 'Read the Agent HQ MCP catalog.',
        operationId: 'getMcpCatalog',
        responses: {
          '200': response('MCP catalog.', ref('McpCatalog')),
          default: errorResponseRef,
        },
      },
    },
    '/mcp/catalog/health': {
      get: {
        tags: ['Health'],
        summary: 'Read MCP catalog summary health.',
        operationId: 'getMcpCatalogHealth',
        responses: {
          '200': response('MCP catalog summary.', ref('McpCatalogHealth'), {
            ok: true,
            server: 'agent-hq',
            tool_count: 12,
            resource_count: 2,
            domains: ['tasks', 'routing'],
          }),
          default: errorResponseRef,
        },
      },
    },
    '/setup/status': {
      get: {
        tags: ['Setup'],
        summary: 'Read first-run setup status.',
        operationId: 'getSetupStatus',
        responses: {
          '200': response('Setup status.', ref('SetupStatus')),
          default: errorResponseRef,
        },
      },
    },
    '/setup/onboarding/complete': {
      post: {
        tags: ['Setup'],
        summary: 'Mark onboarding complete after the provider gate passes.',
        operationId: 'completeOnboarding',
        requestBody: requestBody(ref('EmptyObject'), {}, false),
        responses: {
          '200': response('Onboarding completed.', ref('OnboardingCompleteResponse')),
          '422': errorResponseRef,
          default: errorResponseRef,
        },
      },
    },
    '/setup/onboarding/skip': {
      post: {
        tags: ['Setup'],
        summary: 'Skip the guided wizard for manual setup and mark onboarding complete without the provider gate.',
        operationId: 'skipOnboarding',
        requestBody: requestBody(ref('EmptyObject'), {}, false),
        responses: {
          '200': response('Onboarding skipped for manual setup.', ref('OnboardingSkipResponse')),
          default: errorResponseRef,
        },
      },
    },
    '/providers': {
      get: {
        tags: ['Providers'],
        summary: 'List configured AI providers.',
        operationId: 'listProviders',
        responses: {
          '200': response('Provider list.', ref('ProviderListResponse')),
          default: errorResponseRef,
        },
      },
      post: {
        tags: ['Providers'],
        summary: 'Create and validate an AI provider configuration.',
        operationId: 'createProvider',
        requestBody: requestBody(ref('ProviderCreateRequest'), {
          slug: 'openai',
          display_name: 'OpenAI',
          config: { api_key: 'sk-...' },
        }),
        responses: {
          '201': response('Created provider with masked config.', ref('ProviderMutationResponse')),
          '400': errorResponseRef,
          default: errorResponseRef,
        },
      },
    },
    '/providers/gate': {
      get: {
        tags: ['Providers'],
        summary: 'Read provider onboarding gate status.',
        operationId: 'getProviderGate',
        responses: {
          '200': response('Provider gate summary.', ref('ProviderGate')),
          default: errorResponseRef,
        },
      },
    },
    '/providers/{slug}/models': {
      get: {
        tags: ['Providers'],
        summary: 'List assignable model options for a connected provider.',
        operationId: 'listProviderModels',
        parameters: [{
          name: 'slug',
          in: 'path',
          required: true,
          description: 'Provider slug.',
          schema: { type: 'string' },
        }],
        responses: {
          '200': response('Provider-scoped agent model options.', ref('ModelListResponse')),
          '400': errorResponseRef,
          '404': notFoundResponseRef,
          default: errorResponseRef,
        },
      },
    },
    '/providers/{id}': {
      get: {
        tags: ['Providers'],
        summary: 'Read a provider configuration.',
        operationId: 'getProvider',
        parameters: [idParam('id', 'Provider ID.')],
        responses: {
          '200': response('Provider with masked config.', ref('Provider')),
          '404': notFoundResponseRef,
          default: errorResponseRef,
        },
      },
      put: {
        tags: ['Providers'],
        summary: 'Update and revalidate a provider configuration.',
        operationId: 'updateProvider',
        parameters: [idParam('id', 'Provider ID.')],
        requestBody: requestBody(ref('ProviderUpdateRequest'), {
          display_name: 'OpenAI production',
          config: { api_key: 'sk-...' },
        }),
        responses: {
          '200': response('Updated provider with masked config.', ref('ProviderMutationResponse')),
          '400': errorResponseRef,
          '404': notFoundResponseRef,
          default: errorResponseRef,
        },
      },
      delete: {
        tags: ['Providers'],
        summary: 'Delete a provider configuration.',
        operationId: 'deleteProvider',
        parameters: [idParam('id', 'Provider ID.')],
        responses: {
          '200': response('Provider deleted.', ref('ProviderDeleteResponse')),
          '404': notFoundResponseRef,
          default: errorResponseRef,
        },
      },
    },
    '/providers/{id}/validate': {
      post: {
        tags: ['Providers'],
        summary: 'Validate a stored provider configuration.',
        operationId: 'validateProvider',
        parameters: [idParam('id', 'Provider ID.')],
        requestBody: requestBody(ref('EmptyObject'), {}, false),
        responses: {
          '200': response('Provider validation result.', ref('ProviderValidationResponse')),
          '404': notFoundResponseRef,
          default: errorResponseRef,
        },
      },
    },
    '/tenants': {
      get: {
        tags: ['Tenants'],
        summary: 'List tenants and the active tenant context.',
        description: 'Canonical tenant list endpoint. `/api/v1/companies` remains available as a deprecated compatibility alias for existing clients.',
        operationId: 'listTenants',
        responses: {
          '200': response('Tenant list.', ref('TenantListResponse'), {
            tenants: [
              { id: 1, name: 'Default Tenant', slug: 'default', is_default: 1, project_count: 1, task_count: 0, agent_count: 1 },
            ],
            active_tenant_id: 1,
          }),
          default: errorResponseRef,
        },
      },
      post: {
        tags: ['Tenants'],
        summary: 'Create a tenant with a starter or blank workspace.',
        description: 'Canonical tenant creation endpoint. `/api/v1/companies` remains available as a deprecated compatibility alias for existing clients.',
        operationId: 'createTenant',
        requestBody: requestBody(ref('TenantCreateRequest'), {
          name: 'Acme Ops',
          slug: 'acme-ops',
          set_active: true,
        }),
        responses: {
          '201': response('Created tenant.', ref('TenantMutationResponse'), {
            tenant: { id: 2, name: 'Acme Ops', slug: 'acme-ops', is_default: 0 },
            active_tenant_id: 2,
          }),
          '400': errorResponseRef,
          default: errorResponseRef,
        },
      },
    },
    '/tenants/active': {
      get: {
        tags: ['Tenants'],
        summary: 'Read the active tenant context.',
        operationId: 'getActiveTenant',
        responses: {
          '200': response('Active tenant.', ref('TenantMutationResponse')),
          default: errorResponseRef,
        },
      },
      put: {
        tags: ['Tenants'],
        summary: 'Set the active tenant context.',
        description: '`tenant_id` is canonical. `company_id` remains accepted as a deprecated request-body alias for existing clients.',
        operationId: 'setActiveTenant',
        requestBody: requestBody(ref('TenantSelectRequest'), { tenant_id: 2 }),
        responses: {
          '200': response('Active tenant selected.', ref('TenantMutationResponse')),
          '400': errorResponseRef,
          '404': notFoundResponseRef,
          default: errorResponseRef,
        },
      },
    },
    '/tenants/{id}/select': {
      post: {
        tags: ['Tenants'],
        summary: 'Select an active tenant by id.',
        operationId: 'selectTenant',
        parameters: [idParam('id', 'Tenant ID.')],
        requestBody: requestBody(ref('EmptyObject'), {}, false),
        responses: {
          '200': response('Tenant selected.', ref('TenantMutationResponse')),
          '404': notFoundResponseRef,
          default: errorResponseRef,
        },
      },
    },
    '/tenants/{id}': {
      delete: {
        tags: ['Tenants'],
        summary: 'Delete a non-default tenant.',
        description: 'Deletes tenant-owned records. `confirmation` must match the tenant name exactly. `company_name` remains accepted as a deprecated request-body alias for existing clients.',
        operationId: 'deleteTenant',
        parameters: [idParam('id', 'Tenant ID.')],
        requestBody: requestBody(ref('TenantDeleteRequest'), { confirmation: 'Acme Ops' }),
        responses: {
          '200': response('Tenant deleted.', ref('TenantDeleteResponse')),
          '400': errorResponseRef,
          '404': notFoundResponseRef,
          '409': errorResponseRef,
          default: errorResponseRef,
        },
      },
    },
    '/projects': {
      get: {
        tags: ['Projects'],
        summary: 'List projects.',
        operationId: 'listProjects',
        responses: {
          '200': response('Project list.', arrayOf(ref('Project'))),
          default: errorResponseRef,
        },
      },
      post: {
        tags: ['Projects'],
        summary: 'Create a project and starter backlog/routing. Repository configuration is workflow-owned.',
        operationId: 'createProject',
        requestBody: requestBody(ref('ProjectCreateRequest'), {
          name: 'Agent HQ Docs Site',
          description: 'Documentation and SDK readiness work.',
        }),
        responses: {
          '201': response('Created project.', ref('Project')),
          '400': errorResponseRef,
          default: errorResponseRef,
        },
      },
    },
    '/projects/default': {
      get: {
        tags: ['Projects'],
        summary: 'Read the default project.',
        operationId: 'getDefaultProject',
        responses: {
          '200': response('Default project.', ref('DefaultProjectResponse')),
          default: errorResponseRef,
        },
      },
    },
    '/projects/{id}': {
      get: {
        tags: ['Projects'],
        summary: 'Read project details.',
        operationId: 'getProject',
        parameters: [idParam('id', 'Project ID.')],
        responses: {
          '200': response('Project.', ref('Project')),
          '404': notFoundResponseRef,
          default: errorResponseRef,
        },
      },
      put: {
        tags: ['Projects'],
        summary: 'Update project metadata. Repository configuration is workflow-owned.',
        operationId: 'updateProject',
        parameters: [idParam('id', 'Project ID.')],
        requestBody: requestBody(ref('ProjectUpdateRequest'), {
          name: 'Agent HQ Docs Site',
        }),
        responses: {
          '200': response('Updated project.', ref('Project')),
          '400': errorResponseRef,
          '404': notFoundResponseRef,
          default: errorResponseRef,
        },
      },
      delete: {
        tags: ['Projects'],
        summary: 'Delete a project.',
        operationId: 'deleteProject',
        parameters: [
          idParam('id', 'Project ID.'),
          boolQuery('force', 'Force deletion of dependent records when supported.'),
        ],
        responses: {
          '200': response('Project deleted.', ref('ProjectDeleteResponse')),
          '409': errorResponseRef,
          default: errorResponseRef,
        },
      },
    },
    '/projects/{id}/default': {
      put: {
        tags: ['Projects'],
        summary: 'Set the default project.',
        operationId: 'setDefaultProject',
        parameters: [idParam('id', 'Project ID.')],
        responses: {
          '200': response('Default project set.', ref('DefaultProjectResponse')),
          '404': notFoundResponseRef,
          default: errorResponseRef,
        },
      },
    },
    '/projects/{id}/metrics': {
      get: {
        tags: ['Projects'],
        summary: 'Read project aggregate metrics.',
        operationId: 'getProjectMetrics',
        parameters: [idParam('id', 'Project ID.')],
        responses: {
          '200': response('Project metrics.', ref('ProjectMetrics')),
          '404': notFoundResponseRef,
          default: errorResponseRef,
        },
      },
    },
    '/projects/{id}/files': {
      get: {
        tags: ['Project Files'],
        summary: 'List uploaded project files.',
        operationId: 'listProjectFiles',
        parameters: [idParam('id', 'Project ID.')],
        responses: {
          '200': response('Project files.', arrayOf(ref('ProjectFile'))),
          default: errorResponseRef,
        },
      },
      post: {
        tags: ['Project Files'],
        summary: 'Upload a project file.',
        operationId: 'uploadProjectFile',
        parameters: [idParam('id', 'Project ID.')],
        requestBody: {
          required: true,
          content: {
            'multipart/form-data': {
              schema: {
                type: 'object',
                required: ['file'],
                properties: { file: { type: 'string', format: 'binary' } },
              },
            },
          },
        },
        responses: {
          '201': response('Uploaded project file metadata.', ref('ProjectFile')),
          '400': errorResponseRef,
          default: errorResponseRef,
        },
      },
    },
    '/projects/{id}/files/{fileId}': {
      get: {
        tags: ['Project Files'],
        summary: 'Read uploaded project file metadata.',
        operationId: 'getProjectFile',
        parameters: [
          idParam('id', 'Project ID.'),
          idParam('fileId', 'Project file ID.'),
        ],
        responses: {
          '200': response('Project file metadata.', ref('ProjectFile')),
          '404': notFoundResponseRef,
          default: errorResponseRef,
        },
      },
      put: {
        tags: ['Project Files'],
        summary: 'Replace the current project file content and record a new version.',
        operationId: 'replaceProjectFile',
        parameters: [
          idParam('id', 'Project ID.'),
          idParam('fileId', 'Project file ID.'),
        ],
        requestBody: {
          required: true,
          content: {
            'multipart/form-data': {
              schema: {
                type: 'object',
                required: ['file'],
                properties: {
                  file: { type: 'string', format: 'binary' },
                  uploaded_by: { type: 'string' },
                  updated_by: { type: 'string' },
                },
              },
            },
          },
        },
        responses: {
          '200': response('Updated project file metadata.', ref('ProjectFile')),
          '400': errorResponseRef,
          '404': notFoundResponseRef,
          default: errorResponseRef,
        },
      },
      delete: {
        tags: ['Project Files'],
        summary: 'Delete an uploaded project file.',
        operationId: 'deleteProjectFile',
        parameters: [
          idParam('id', 'Project ID.'),
          idParam('fileId', 'Project file ID.'),
        ],
        responses: {
          '200': okResponse,
          '404': notFoundResponseRef,
          default: errorResponseRef,
        },
      },
    },
    '/projects/{id}/files/{fileId}/versions': {
      get: {
        tags: ['Project Files'],
        summary: 'List project file version history.',
        operationId: 'listProjectFileVersions',
        parameters: [
          idParam('id', 'Project ID.'),
          idParam('fileId', 'Project file ID.'),
        ],
        responses: {
          '200': response('Project file versions.', arrayOf(ref('ProjectFileVersion'))),
          '404': notFoundResponseRef,
          default: errorResponseRef,
        },
      },
    },
    '/projects/{id}/files/{fileId}/download': {
      get: {
        tags: ['Project Files'],
        summary: 'Download uploaded project file content.',
        operationId: 'downloadProjectFile',
        parameters: [
          idParam('id', 'Project ID.'),
          idParam('fileId', 'Project file ID.'),
        ],
        responses: {
          '200': {
            description: 'Project file bytes.',
            content: {
              'application/octet-stream': {
                schema: { type: 'string', format: 'binary' },
              },
            },
          },
          '404': notFoundResponseRef,
          default: errorResponseRef,
        },
      },
    },
    '/projects/{projectId}/workflows/{workflowId}/files': {
      get: {
        tags: ['Workflow Files'],
        summary: 'List uploaded workflow files.',
        operationId: 'listWorkflowFiles',
        parameters: [
          idParam('projectId', 'Project ID that owns the workflow.'),
          idParam('workflowId', 'Workflow ID.'),
        ],
        responses: {
          '200': response('Workflow files.', arrayOf(ref('WorkflowFile'))),
          '404': notFoundResponseRef,
          default: errorResponseRef,
        },
      },
      post: {
        tags: ['Workflow Files'],
        summary: 'Upload a workflow-scoped file.',
        operationId: 'uploadWorkflowFile',
        parameters: [
          idParam('projectId', 'Project ID that owns the workflow.'),
          idParam('workflowId', 'Workflow ID.'),
        ],
        requestBody: {
          required: true,
          content: {
            'multipart/form-data': {
              schema: {
                type: 'object',
                required: ['file'],
                properties: {
                  file: { type: 'string', format: 'binary' },
                  uploaded_by: { type: 'string' },
                },
              },
            },
          },
        },
        responses: {
          '201': response('Uploaded workflow file metadata.', ref('WorkflowFile')),
          '400': errorResponseRef,
          '404': notFoundResponseRef,
          default: errorResponseRef,
        },
      },
    },
    '/projects/{projectId}/workflows/{workflowId}/files/{fileId}': {
      get: {
        tags: ['Workflow Files'],
        summary: 'Read uploaded workflow file metadata.',
        operationId: 'getWorkflowFile',
        parameters: [
          idParam('projectId', 'Project ID that owns the workflow.'),
          idParam('workflowId', 'Workflow ID.'),
          idParam('fileId', 'Workflow file ID.'),
        ],
        responses: {
          '200': response('Workflow file metadata.', ref('WorkflowFile')),
          '404': notFoundResponseRef,
          default: errorResponseRef,
        },
      },
      put: {
        tags: ['Workflow Files'],
        summary: 'Replace the current workflow file content and record a new version.',
        operationId: 'replaceWorkflowFile',
        parameters: [
          idParam('projectId', 'Project ID that owns the workflow.'),
          idParam('workflowId', 'Workflow ID.'),
          idParam('fileId', 'Workflow file ID.'),
        ],
        requestBody: {
          required: true,
          content: {
            'multipart/form-data': {
              schema: {
                type: 'object',
                required: ['file'],
                properties: {
                  file: { type: 'string', format: 'binary' },
                  uploaded_by: { type: 'string' },
                  updated_by: { type: 'string' },
                },
              },
            },
          },
        },
        responses: {
          '200': response('Updated workflow file metadata.', ref('WorkflowFile')),
          '400': errorResponseRef,
          '404': notFoundResponseRef,
          default: errorResponseRef,
        },
      },
      delete: {
        tags: ['Workflow Files'],
        summary: 'Delete an uploaded workflow file.',
        operationId: 'deleteWorkflowFile',
        parameters: [
          idParam('projectId', 'Project ID that owns the workflow.'),
          idParam('workflowId', 'Workflow ID.'),
          idParam('fileId', 'Workflow file ID.'),
        ],
        responses: {
          '200': okResponse,
          '404': notFoundResponseRef,
          default: errorResponseRef,
        },
      },
    },
    '/projects/{projectId}/workflows/{workflowId}/files/{fileId}/versions': {
      get: {
        tags: ['Workflow Files'],
        summary: 'List workflow file version history.',
        operationId: 'listWorkflowFileVersions',
        parameters: [
          idParam('projectId', 'Project ID that owns the workflow.'),
          idParam('workflowId', 'Workflow ID.'),
          idParam('fileId', 'Workflow file ID.'),
        ],
        responses: {
          '200': response('Workflow file versions.', arrayOf(ref('WorkflowFileVersion'))),
          '404': notFoundResponseRef,
          default: errorResponseRef,
        },
      },
    },
    '/projects/{projectId}/workflows/{workflowId}/files/{fileId}/download': {
      get: {
        tags: ['Workflow Files'],
        summary: 'Download uploaded workflow file content.',
        operationId: 'downloadWorkflowFile',
        parameters: [
          idParam('projectId', 'Project ID that owns the workflow.'),
          idParam('workflowId', 'Workflow ID.'),
          idParam('fileId', 'Workflow file ID.'),
        ],
        responses: {
          '200': {
            description: 'Workflow file bytes.',
            content: {
              'application/octet-stream': {
                schema: { type: 'string', format: 'binary' },
              },
            },
          },
          '404': notFoundResponseRef,
          default: errorResponseRef,
        },
      },
    },

    '/workflows': {
      get: {
        tags: ['Workflows'],
        summary: 'List workflows.',
        operationId: 'listWorkflows',
        parameters: [
          intQuery('project_id', 'Filter by project ID.'),
          stringQuery('status', 'Filter by workflow status.'),
        ],
        responses: {
          '200': response('Workflow list.', arrayOf(ref('Workflow'))),
          default: errorResponseRef,
        },
      },
      post: {
        tags: ['Workflows'],
        summary: 'Create a workflow.',
        operationId: 'createWorkflow',
        requestBody: requestBody(ref('WorkflowCreateRequest'), {
          project_id: 1,
          name: 'Docs Site Workflow',
          goal: 'Publish self-hosting docs',
          workflow_type: 'dev',
        }),
        responses: {
          '201': response('Created workflow.', ref('Workflow')),
          '400': errorResponseRef,
          default: errorResponseRef,
        },
      },
    },
    '/workflows/{id}': {
      get: {
        tags: ['Workflows'],
        summary: 'Read workflow details.',
        operationId: 'getWorkflow',
        parameters: [idParam('id', 'Workflow ID.')],
        responses: {
          '200': response('Workflow.', ref('Workflow')),
          '404': notFoundResponseRef,
          default: errorResponseRef,
        },
      },
      put: {
        tags: ['Workflows'],
        summary: 'Update a workflow.',
        operationId: 'updateWorkflow',
        parameters: [idParam('id', 'Workflow ID.')],
        requestBody: requestBody(ref('WorkflowUpdateRequest'), { status: 'active' }),
        responses: {
          '200': response('Updated workflow.', ref('Workflow')),
          '400': errorResponseRef,
          '404': notFoundResponseRef,
          default: errorResponseRef,
        },
      },
      delete: {
        tags: ['Workflows'],
        summary: 'Delete a workflow.',
        operationId: 'deleteWorkflow',
        parameters: [idParam('id', 'Workflow ID.')],
        responses: {
          '200': okResponse,
          '404': notFoundResponseRef,
          default: errorResponseRef,
        },
      },
    },
    '/workflows/types/{key}/task-uniqueness': {
      get: {
        tags: ['Workflows'], operationId: 'listTaskUniquenessRules',
        summary: 'List configured rules for a workflow type.',
        parameters: [{ name: 'key', in: 'path', required: true, schema: { type: 'string' } }],
        responses: {
          '200': response('Rules by task type.', { type: 'array', items: { allOf: [ref('TaskUniquenessRule'), {
            type: 'object', properties: { task_type: { type: 'string' } },
          }] } }),
          default: errorResponseRef,
        },
      },
    },
    '/workflows/types/{key}/task-uniqueness/{taskType}': {
      get: {
        tags: ['Workflows'], operationId: 'getTaskUniqueness',
        summary: 'Read all resolved task fields and current workflow type rule.',
        parameters: [{ name: 'key', in: 'path', required: true, schema: { type: 'string' } }, { name: 'taskType', in: 'path', required: true, schema: { type: 'string' } }],
        responses: {
          '200': response('Rule and all resolved task fields.', { allOf: [ref('TaskUniquenessRule'), {
            type: 'object', properties: { fields: { type: 'array', items: { type: 'object' } } },
          }] }),
          default: errorResponseRef,
        },
      },
      put: {
        tags: ['Workflows'], operationId: 'setTaskUniqueness',
        summary: 'Apply to every workflow of this type. An empty key disables the rule.',
        parameters: [{ name: 'key', in: 'path', required: true, schema: { type: 'string' } }, { name: 'taskType', in: 'path', required: true, schema: { type: 'string' } }],
        requestBody: requestBody({ allOf: [ref('TaskUniquenessRule'), {
          type: 'object', required: ['preview_token'], properties: { preview_token: { type: 'string' } },
        }] }),
        responses: {
          '200': response('Applied.', ref('TaskUniquenessPreview')), '409': errorResponseRef, default: errorResponseRef,
        },
      },
    },
    '/workflows/types/{key}/task-uniqueness/{taskType}/preview': {
      post: {
        tags: ['Workflows'], operationId: 'previewTaskUniqueness',
        summary: 'Preview all workflows of this type. Detect duplicates independently per workflow, including closed tasks.',
        parameters: [{ name: 'key', in: 'path', required: true, schema: { type: 'string' } }, { name: 'taskType', in: 'path', required: true, schema: { type: 'string' } }],
        requestBody: requestBody(ref('TaskUniquenessRule')),
        responses: {
          '200': response('Counts and token for activation.', ref('TaskUniquenessPreview')), default: errorResponseRef,
        },
      },
    },
    '/workflows/{id}/metrics': {
      get: {
        tags: ['Workflows'],
        summary: 'Read workflow aggregate metrics.',
        operationId: 'getWorkflowMetrics',
        parameters: [idParam('id', 'Workflow ID.')],
        responses: {
          '200': response('Workflow metrics.', ref('WorkflowMetrics')),
          default: errorResponseRef,
        },
      },
    },
    '/workflows/{id}/close': {
      post: {
        tags: ['Workflows'],
        summary: 'Close a workflow.',
        operationId: 'closeWorkflow',
        parameters: [idParam('id', 'Workflow ID.')],
        requestBody: requestBody(ref('EmptyObject'), {}, false),
        responses: {
          '200': response('Closed workflow result.', ref('WorkflowLifecycleResponse')),
          default: errorResponseRef,
        },
      },
    },
    '/workflows/{id}/complete': {
      post: {
        tags: ['Workflows'],
        summary: 'Complete a workflow if completion criteria pass.',
        operationId: 'completeWorkflow',
        parameters: [idParam('id', 'Workflow ID.')],
        requestBody: requestBody(ref('EmptyObject'), {}, false),
        responses: {
          '200': response('Completed workflow result.', ref('WorkflowLifecycleResponse')),
          '409': errorResponseRef,
          default: errorResponseRef,
        },
      },
    },
    '/workflows/types/list': {
      get: {
        tags: ['Workflow Definitions'],
        summary: 'List workflow type definitions.',
        description: 'Lists reusable workflow definitions. This route is a workflow-type compatibility path until workflow-definition routes are added.',
        operationId: 'listWorkflowTypes',
        responses: {
          '200': response('Workflow type list.', arrayOf(ref('WorkflowTypeDefinition'))),
          default: errorResponseRef,
        },
      },
    },
    '/workflows/types/{key}': {
      get: {
        tags: ['Workflow Definitions'],
        summary: 'Read a workflow type definition.',
        description: 'Reads a reusable workflow definition. This route is a workflow-type compatibility path until workflow-definition routes are added.',
        operationId: 'getWorkflowType',
        parameters: [{ name: 'key', in: 'path', required: true, schema: { type: 'string' } }],
        responses: {
          '200': response('Workflow type definition.', ref('WorkflowTypeDefinition')),
          '404': notFoundResponseRef,
          default: errorResponseRef,
        },
      },
    },
    '/workflows/types/{key}/field-schemas': {
      get: {
        tags: ['Workflow Definitions'],
        summary: 'List task field schemas for a workflow type.',
        description: 'Lists task field schemas for a reusable workflow definition. This route is a workflow-type compatibility path until workflow-definition routes are added.',
        operationId: 'listWorkflowTypeFieldSchemas',
        parameters: [{ name: 'key', in: 'path', required: true, schema: { type: 'string' } }],
        responses: {
          '200': response('Field schemas.', arrayOf(ref('TaskFieldSchema'))),
          default: errorResponseRef,
        },
      },
      post: {
        tags: ['Workflow Definitions'],
        summary: 'Create a task field schema for a workflow type.',
        description: 'Creates a task field schema for a reusable workflow definition. This route is a workflow-type compatibility path until workflow-definition routes are added.',
        operationId: 'createWorkflowTypeFieldSchema',
        parameters: [{ name: 'key', in: 'path', required: true, schema: { type: 'string' } }],
        requestBody: requestBody(ref('TaskFieldSchemaCreateRequest'), {
          task_type: 'backend',
          schema: { fields: [{ key: 'component', type: 'text', label: 'Component' }] },
        }),
        responses: {
          '201': response('Created field schema.', ref('TaskFieldSchema')),
          '400': errorResponseRef,
          default: errorResponseRef,
        },
      },
    },
    '/tasks/board': {
      get: {
        tags: ['Tasks'],
        summary: 'List the task board: the newest tasks of each workflow and status column, with column totals.',
        operationId: 'listTaskBoard',
        parameters: [
          stringQuery('assignee', 'Filter by unassigned, person:<id>, or agent:<id>.'),
          intQuery('project_id', 'Project ID.'),
          stringQuery('workflow_id', 'Workflow ID, or a comma-separated list.'),
          stringQuery('q', 'Title substring or exact task id, searched across every task.'),
          stringQuery('task_type', 'Task type.'),
          boolQuery('live_instances_only', 'Only tasks with a live run.'),
          intQuery('per_status_limit', 'Newest tasks per column (default 30, max 500).'),
          stringQuery('expand', 'Larger limits for expanded columns: workflowId:status:limit, comma-separated; "none" for tasks with no workflow.'),
        ],
        responses: {
          '200': response('Board columns.', {
            type: 'object',
            properties: {
              tasks: arrayOf({ type: 'object', additionalProperties: true }),
              buckets: arrayOf({
                type: 'object',
                properties: {
                  workflow_id: { type: 'integer', nullable: true },
                  status: { type: 'string' },
                  total: { type: 'integer' },
                  loaded: { type: 'integer' },
                },
              }),
              total: { type: 'integer' },
              per_status_limit: { type: 'integer' },
            },
          }),
          default: errorResponseRef,
        },
      },
    },
    '/tasks': {
      get: {
        tags: ['Tasks'],
        summary: 'List tasks.',
        operationId: 'listTasks',
        parameters: [
          stringQuery('assignee', 'Filter by unassigned, person:<id>, or agent:<id>.'),
          intQuery('project_id', 'Filter by project ID.'),
          intQuery('workflow_id', 'Filter by workflow ID.'),
          intQuery('limit', 'Maximum rows to return.'),
          intQuery('offset', 'Rows to skip.'),
          boolQuery('exclude_done', 'Exclude completed tasks.'),
        ],
        responses: {
          '200': response('Task list or paginated task list.', {
            oneOf: [arrayOf(ref('Task')), ref('TaskListResponse')],
          }),
          default: errorResponseRef,
        },
      },
      post: {
        tags: ['Tasks'],
        summary: 'Create a task.',
        operationId: 'createTask',
        requestBody: requestBody(ref('TaskCreateRequest'), {
          title: 'Generate OpenAPI document',
          description: 'Expose a self-hosted OpenAPI document for docs tooling.',
          project_id: 1,
          workflow_id: 2,
          task_type: 'backend',
          priority: 'high',
        }),
        responses: {
          '200': response('Unchanged existing task.', {
            type: 'object', required: ['id', 'status', 'created'],
            properties: { id: { type: 'integer' }, status: { type: 'string' }, created: { type: 'boolean', enum: [false] } },
          }),
          '201': response('Created task with created=true.', ref('Task')),
          '409': errorResponseRef,
          '400': errorResponseRef,
          default: errorResponseRef,
        },
      },
    },
    '/tasks/search': {
      get: {
        tags: ['Tasks'],
        summary: 'Search tasks for lightweight pickers.',
        operationId: 'searchTasks',
        parameters: [
          stringQuery('q', 'Search query.'),
          intQuery('exclude_id', 'Task ID to exclude.'),
          intQuery('limit', 'Maximum rows to return.'),
        ],
        responses: {
          '200': response('Task search results.', arrayOf(ref('TaskSearchResult'))),
          default: errorResponseRef,
        },
      },
    },
    '/tasks/project-search': {
      post: {
        tags: ['Tasks'],
        summary: 'Search tasks in the authenticated MCP agent project.',
        description: 'Read-only MCP endpoint for safe follow-up deduplication. The project scope is resolved from the authenticated agent identity; caller-supplied project scope is not accepted.',
        operationId: 'searchProjectTasks',
        requestBody: requestBody(ref('ProjectTaskSearchRequest'), {
          workflow_id: 501,
          nonterminal_only: true,
          task_type: 'lead_generation',
          custom_fields: { crm_lead_id: 'crm-123' },
          limit: 10,
        }),
        responses: {
          '200': response('Project-scoped task search results.', ref('ProjectTaskSearchResponse')),
          '400': errorResponseRef,
          '401': errorResponseRef,
          '403': errorResponseRef,
          default: errorResponseRef,
        },
      },
    },
    '/tasks/completed-recent': {
      get: {
        tags: ['Tasks'],
        summary: 'List recently completed tasks.',
        operationId: 'listRecentlyCompletedTasks',
        parameters: [intQuery('hours', 'Lookback window in hours.')],
        responses: {
          '200': response('Recently completed tasks.', arrayOf(ref('Task'))),
          default: errorResponseRef,
        },
      },
    },
    '/tasks/field-schema/resolve': {
      get: {
        tags: ['Tasks'],
        summary: 'Resolve task field schema for a workflow/task type.',
        operationId: 'resolveTaskFieldSchema',
        parameters: [
          intQuery('workflow_id', 'Workflow ID.'),
          stringQuery('task_type', 'Task type key.'),
          stringQuery('workflow_type', 'Workflow type key.'),
        ],
        responses: {
          '200': response('Resolved task field schema.', ref('ResolvedTaskFieldSchema')),
          default: errorResponseRef,
        },
      },
    },
    '/tasks/{id}': {
      get: {
        tags: ['Tasks'],
        summary: 'Read task details.',
        operationId: 'getTask',
        parameters: [idParam('id', 'Task ID.')],
        responses: {
          '200': response('Task.', ref('Task')),
          '404': notFoundResponseRef,
          default: errorResponseRef,
        },
      },
      put: {
        tags: ['Tasks'],
        summary: 'Update task fields.',
        description: 'Generic status moves may be rejected by workflow policy; use /tasks/{id}/outcome for semantic workflow handoffs.',
        operationId: 'updateTask',
        parameters: [idParam('id', 'Task ID.')],
        requestBody: requestBody(ref('TaskUpdateRequest'), {
          title: 'Generate and serve Agent HQ OpenAPI document',
          status: 'in_progress',
        }),
        responses: {
          '200': response('Updated task.', ref('Task')),
          '400': errorResponseRef,
          '404': notFoundResponseRef,
          default: errorResponseRef,
        },
      },
      delete: {
        tags: ['Tasks'],
        summary: 'Delete a task.',
        operationId: 'deleteTask',
        parameters: [
          idParam('id', 'Task ID.'),
          stringQuery('deleted_by', 'Actor label recorded for deletion.'),
        ],
        responses: {
          '200': okResponse,
          '404': notFoundResponseRef,
          default: errorResponseRef,
        },
      },
    },
    '/tasks/{id}/context': {
      get: {
        tags: ['Tasks'],
        summary: 'Build task context for an operator or scoped MCP agent.',
        operationId: 'getTaskContext',
        parameters: [
          idParam('id', 'Task ID.'),
          stringQuery('mode', 'Context mode: summary or full.'),
          intQuery('limit', 'Optional per-section limit.'),
        ],
        responses: {
          '200': response('Task context.', ref('TaskContext')),
          '404': notFoundResponseRef,
          default: errorResponseRef,
        },
      },
    },
    '/tasks/{id}/outcome': {
      post: {
        tags: ['Tasks'],
        summary: 'Apply a workflow outcome with optional evidence atomically.',
        operationId: 'applyTaskOutcome',
        parameters: [idParam('id', 'Task ID.')],
        requestBody: requestBody(ref('TaskOutcomeRequest'), {
          outcome: 'completed_for_review',
          changed_by: 'example-backend',
          payload: {
            review_branch: 'example-backend/task-42-add-csv-export',
            review_commit: 'abc1234',
            review_url: 'https://review.example.com',
          },
        }),
        responses: {
          '200': response('Task outcome result.', ref('TaskOutcomeResponse')),
          '400': errorResponseRef,
          '409': errorResponseRef,
          default: errorResponseRef,
        },
      },
    },
    '/tasks/{id}/review-evidence': {
      put: {
        tags: ['Tasks'],
        summary: 'Store review handoff evidence.',
        operationId: 'recordTaskReviewEvidence',
        parameters: [idParam('id', 'Task ID.')],
        requestBody: requestBody(ref('ReviewEvidenceRequest'), {
          review_branch: 'feature/openapi',
          review_commit: 'abc1234',
          review_url: 'https://review.example.com',
          summary: 'OpenAPI endpoint ready for QA.',
        }),
        responses: {
          '200': response('Updated task evidence.', ref('Task')),
          '400': errorResponseRef,
          default: errorResponseRef,
        },
      },
    },
    '/tasks/{id}/notes': {
      get: {
        tags: ['Tasks'],
        summary: 'List task notes.',
        operationId: 'listTaskNotes',
        parameters: [idParam('id', 'Task ID.'), intQuery('limit', 'Page size; without it the full list is returned as an array.'), intQuery('before_id', 'Return rows older than this id.')],
        responses: {
          '200': response('Task notes.', arrayOf(ref('TaskNote'))),
          default: errorResponseRef,
        },
      },
      post: {
        tags: ['Tasks'],
        summary: 'Add a task note as the authenticated caller.',
        operationId: 'addTaskNote',
        parameters: [idParam('id', 'Task ID.')],
        requestBody: requestBody(ref('TaskNoteCreateRequest'), {
          content: 'Summary: implementation completed and tests passed.',
        }),
        responses: {
          '201': response('Created note.', ref('TaskNote')),
          '400': errorResponseRef,
          '401': errorResponseRef,
          default: errorResponseRef,
        },
      },
    },
    '/tasks/{id}/blockers': {
      post: {
        tags: ['Tasks'],
        summary: 'Add a task blocker.',
        operationId: 'addTaskBlocker',
        parameters: [idParam('id', 'Task ID.')],
        requestBody: requestBody(ref('TaskBlockerRequest'), { blocker_id: 41 }),
        responses: {
          '200': okResponse,
          '400': errorResponseRef,
          default: errorResponseRef,
        },
      },
    },
    '/tasks/{id}/history': {
      get: {
        tags: ['Tasks'],
        summary: 'List task history.',
        operationId: 'listTaskHistory',
        parameters: [idParam('id', 'Task ID.'), intQuery('limit', 'Page size; without it the full list is returned as an array.'), intQuery('before_id', 'Return rows older than this id.'), boolQuery('exclude_internal', 'Hide run bookkeeping rows.'), stringQuery('field', 'Only these fields, comma-separated.')],
        responses: {
          '200': response('Task history entries.', arrayOf(ref('TaskHistoryEntry'))),
          default: errorResponseRef,
        },
      },
    },
    '/agents': {
      get: {
        tags: ['Agents'],
        summary: 'List agents.',
        operationId: 'listAgents',
        parameters: [boolQuery('include_deleted', 'Include archived agents.')],
        responses: {
          '200': response('Agent list.', arrayOf(ref('Agent'))),
          default: errorResponseRef,
        },
      },
      post: {
        tags: ['Agents'],
        summary: 'Create an agent.',
        operationId: 'createAgent',
        requestBody: requestBody(ref('AgentCreateRequest'), {
          name: 'Example Backend',
          role: 'backend engineer',
          runtime_type: 'openclaw',
          project_id: 1,
        }),
        responses: {
          '201': response('Created agent.', ref('Agent')),
          '400': errorResponseRef,
          default: errorResponseRef,
        },
      },
    },
    '/runtime-drivers/diagnose': {
      post: {
        tags: ['Runtime Drivers'],
        summary: 'Diagnose runtime launch prerequisites without starting a model.',
        description: 'Checks runtime configuration, local CLI resolution/version, workspace access, and isolated config-home readiness. The endpoint never submits a prompt or launches an agent turn.',
        operationId: 'diagnoseRuntimeDriver',
        requestBody: requestBody(ref('RuntimeDriverDiagnosticRequest'), {
          agent_id: 42,
        }),
        responses: {
          '200': response('Runtime prerequisite diagnostic.', ref('RuntimeDriverDiagnostic')),
          '400': errorResponseRef,
          '404': notFoundResponseRef,
          default: errorResponseRef,
        },
      },
    },
    '/agents/{id}/job-instructions': {
      get: {
        tags: ['Agents'],
        summary: 'Read stored job instructions and their revision.',
        operationId: 'getAgentJobInstructions',
        parameters: [idParam('id', 'Agent ID.')],
        responses: {
          '200': response('Stored instructions.', {
            type: 'object',
            required: ['agent_id', 'job_instructions', 'instructions_version', 'job_instructions_updated_at'],
            properties: {
              agent_id: { type: 'integer' },
              job_instructions: { type: 'string', nullable: true },
              instructions_version: { type: 'integer' },
              job_instructions_updated_at: { type: 'string', nullable: true },
            },
          }),
          '403': errorResponseRef,
          '404': notFoundResponseRef,
          default: errorResponseRef,
        },
      },
    },
    '/agents/{id}': {
      get: {
        tags: ['Agents'],
        summary: 'Read agent details.',
        operationId: 'getAgent',
        parameters: [
          idParam('id', 'Agent ID.'),
          boolQuery('include_deleted', 'Allow archived agent lookup.'),
        ],
        responses: {
          '200': response('Agent.', ref('Agent')),
          '404': notFoundResponseRef,
          default: errorResponseRef,
        },
      },
      put: {
        tags: ['Agents'],
        summary: 'Update an agent.',
        operationId: 'updateAgent',
        parameters: [idParam('id', 'Agent ID.')],
        requestBody: requestBody(ref('AgentUpdateRequest'), {
          role: 'backend/API/runtime engineer',
          enabled: true,
        }),
        responses: {
          '200': response('Updated agent.', ref('Agent')),
          '400': errorResponseRef,
          '404': notFoundResponseRef,
          default: errorResponseRef,
        },
      },
      delete: {
        tags: ['Agents'],
        summary: 'Delete or archive an idle agent.',
        operationId: 'deleteAgent',
        parameters: [idParam('id', 'Agent ID.')],
        responses: {
          '200': okResponse,
          '404': notFoundResponseRef,
          default: errorResponseRef,
        },
      },
    },
    '/agents/{id}/skills': {
      get: {
        tags: ['Agents'],
        summary: 'List skills assigned to an agent.',
        operationId: 'listAgentSkills',
        parameters: [idParam('id', 'Agent ID.')],
        responses: {
          '200': response('Assigned skills.', arrayOf(ref('Skill'))),
          default: errorResponseRef,
        },
      },
      post: {
        tags: ['Agents'],
        summary: 'Assign a skill to an agent.',
        operationId: 'assignAgentSkill',
        parameters: [idParam('id', 'Agent ID.')],
        requestBody: requestBody(ref('AgentSkillAssignRequest'), { skill_name: 'github' }),
        responses: {
          '200': response('Updated skill assignment state.', ref('AgentSkillAssignmentResponse')),
          '400': errorResponseRef,
          default: errorResponseRef,
        },
      },
    },
    '/skills': {
      get: {
        tags: ['Skills'],
        summary: 'List installed skill definitions.',
        operationId: 'listSkills',
        responses: {
          '200': response('Skill list.', arrayOf(ref('Skill'))),
          default: errorResponseRef,
        },
      },
      post: {
        tags: ['Skills'],
        summary: 'Create a skill definition.',
        operationId: 'createSkill',
        requestBody: requestBody(ref('SkillCreateRequest'), {
          name: 'release-notes',
          description: 'Generate release notes from task history.',
          content: '# Release notes skill\n',
        }),
        responses: {
          '201': response('Created skill.', ref('Skill')),
          '400': errorResponseRef,
          default: errorResponseRef,
        },
      },
    },
    '/tools': {
      get: {
        tags: ['Tools'],
        summary: 'List reusable local tool definitions.',
        operationId: 'listTools',
        responses: {
          '200': response('Tool list.', arrayOf(ref('Tool'))),
          default: errorResponseRef,
        },
      },
      post: {
        tags: ['Tools'],
        summary: 'Create a reusable local tool definition.',
        operationId: 'createTool',
        requestBody: requestBody(ref('ToolCreateRequest'), {
          name: 'Read docs',
          slug: 'read-docs',
          implementation_type: 'shell',
          input_schema: { type: 'object', properties: { path: { type: 'string' } } },
        }),
        responses: {
          '201': response('Created tool.', ref('Tool')),
          '400': errorResponseRef,
          default: errorResponseRef,
        },
      },
    },
    '/routing/rules': {
      get: {
        tags: ['Routing'],
        summary: 'List assignment rules.',
        operationId: 'listRoutingRules',
        responses: {
          '200': response('Assignment rules.', arrayOf(ref('RoutingRule'))),
          default: errorResponseRef,
        },
      },
      post: {
        tags: ['Routing'],
        summary: 'Create an assignment rule.',
        operationId: 'createRoutingRule',
        requestBody: requestBody(ref('RoutingRuleCreateRequest'), {
          project_id: 1,
          task_type: 'backend',
          agent_id: 94,
          priority: 10,
        }),
        responses: {
          '201': response('Created assignment rule.', ref('RoutingRule')),
          '400': errorResponseRef,
          default: errorResponseRef,
        },
      },
    },
    '/routing/assignment-rules': {
      get: {
        tags: ['Routing'],
        summary: 'List assignment rules. Alias for /routing/rules.',
        operationId: 'listAssignmentRules',
        responses: {
          '200': response('Assignment rules.', arrayOf(ref('RoutingRule'))),
          default: errorResponseRef,
        },
      },
      post: {
        tags: ['Routing'],
        summary: 'Create an assignment rule. Alias for /routing/rules.',
        operationId: 'createAssignmentRule',
        requestBody: requestBody(ref('RoutingRuleCreateRequest'), {
          project_id: 1,
          task_type: 'backend',
          agent_id: 94,
          priority: 10,
        }),
        responses: {
          '201': response('Created assignment rule.', ref('RoutingRule')),
          '400': errorResponseRef,
          default: errorResponseRef,
        },
      },
    },
    '/routing/statuses': {
      get: {
        tags: ['Routing'],
        summary: 'List workflow statuses.',
        operationId: 'listWorkflowStatuses',
        responses: {
          '200': response('Workflow statuses.', arrayOf(ref('WorkflowStatus'))),
          default: errorResponseRef,
        },
      },
    },
    '/routing/transitions': {
      get: {
        tags: ['Routing'],
        summary: 'List workflow transitions.',
        operationId: 'listWorkflowTransitions',
        responses: {
          '200': response('Workflow transitions.', arrayOf(ref('WorkflowTransition'))),
          default: errorResponseRef,
        },
      },
    },
    '/routing/transition-requirements': {
      get: {
        tags: ['Routing'],
        summary: 'List workflow transition gate requirements.',
        operationId: 'listTransitionRequirements',
        responses: {
          '200': response('Transition requirements.', arrayOf(ref('TransitionRequirement'))),
          default: errorResponseRef,
        },
      },
    },
    '/routing/workflow-event-mappings': {
      get: {
        tags: ['Routing'],
        summary: 'List workflow event mappings.',
        operationId: 'listWorkflowEventMappings',
        parameters: [
          intQuery('project_id', 'Filter by project ID.'),
          stringQuery('source', 'Filter by event source.'),
          stringQuery('event_name', 'Filter by event name.'),
          stringQuery('task_type', 'Filter by task type.'),
        ],
        responses: {
          '200': response('Workflow event mappings.', ref('WorkflowEventMappingListResponse')),
          default: errorResponseRef,
        },
      },
    },
    '/chat/attachments': {
      post: {
        tags: ['Chat'],
        summary: 'Upload a chat attachment.',
        operationId: 'uploadChatAttachment',
        requestBody: {
          required: true,
          content: {
            'multipart/form-data': {
              schema: {
                type: 'object',
                required: ['file'],
                properties: {
                  file: { type: 'string', format: 'binary' },
                  instance_id: { type: 'integer' },
                  agent_id: { type: 'integer' },
                  uploaded_by: { type: 'string' },
                },
              },
            },
          },
        },
        responses: {
          '201': response('Uploaded chat attachment.', ref('ChatAttachmentUploadResponse')),
          '400': errorResponseRef,
          default: errorResponseRef,
        },
      },
    },
    '/chat/instances/{id}/send': {
      post: {
        tags: ['Chat'],
        summary: 'Send a message or attachment references into an instance session.',
        operationId: 'sendChatInstanceMessage',
        parameters: [idParam('id', 'Instance ID.')],
        requestBody: requestBody(ref('ChatSendRequest'), {
          message: 'Please summarize the current task state.',
          attachment_ids: [101],
        }),
        responses: {
          '200': okResponse,
          '502': errorResponseRef,
          default: errorResponseRef,
        },
      },
    },
    '/chat/sessions': {
      get: {
        tags: ['Chat'],
        summary: 'List chat sessions.',
        operationId: 'listChatSessions',
        parameters: [
          intQuery('agent_id', 'Filter by agent ID.'),
          intQuery('limit', 'Maximum rows to return.'),
        ],
        responses: {
          '200': response('Chat sessions.', arrayOf(ref('ChatSession'))),
          default: errorResponseRef,
        },
      },
    },
    '/sessions': {
      get: {
        tags: ['Sessions'],
        summary: 'List captured runtime sessions.',
        operationId: 'listSessions',
        parameters: [
          intQuery('agent_id', 'Filter by agent ID.'),
          intQuery('task_id', 'Filter by task ID.'),
          intQuery('limit', 'Maximum rows to return.'),
          intQuery('offset', 'Rows to skip.'),
        ],
        responses: {
          '200': response('Runtime sessions.', arrayOf(ref('Session'))),
          default: errorResponseRef,
        },
      },
    },
    '/sessions/{id}': {
      get: {
        tags: ['Sessions'],
        summary: 'Read captured runtime session detail.',
        operationId: 'getSession',
        parameters: [idParam('id', 'Session ID.')],
        responses: {
          '200': response('Runtime session.', ref('Session')),
          '404': notFoundResponseRef,
          default: errorResponseRef,
        },
      },
    },
  },
  components: {
    securitySchemes: {
      PersonalSession: {
        type: 'http',
        scheme: 'bearer',
        description:
          'A named user session issued by POST /api/v1/account/login. People operations evaluate current role assignments.',
      },
      OperatorToken: {
        type: 'http',
        scheme: 'bearer',
        description: 'The operator token (AGENT_HQ_OPERATOR_TOKEN) as Authorization: Bearer <token>. Full operator access; the UI proxy and the CLI use it.',
      },
      McpApiKey: {
        type: 'apiKey',
        in: 'header',
        name: 'x-api-key',
        description: 'An agent MCP API key. The request runs as that agent and is limited to its capability grants.',
      },
      BearerApiKey: {
        type: 'http',
        scheme: 'bearer',
        description: 'An agent MCP API key sent as Authorization: Bearer <key>. Send one credential per request.',
      },
    },
    parameters: {
      Id: idParam('id', 'Numeric resource ID.'),
    },
    responses: {
      Error: {
        description: 'Error response. Many existing handlers return a loose shape while route-specific validation is being tightened.',
        ...jsonContent(ref('ErrorResponse'), { error: 'Validation failed' }),
      },
      NotFound: {
        description: 'Resource was not found.',
        ...jsonContent(ref('ErrorResponse'), { error: 'Not found' }),
      },
    },
    schemas: {
      WorkflowDefinitionInput: z.toJSONSchema(workflowDefinitionSchema, { target:'openapi-3.0', io:'input' }),
      DefinitionParticipant: { type:'object', properties:{id:{type:'integer'},name:{type:'string'}} },
      DefinitionPath: { type:'object', properties:{statuses:arrayOf({type:'string'}),outcomes:arrayOf({type:'string'})} },
      TaskDecision: {
        type:'object', properties:{
          id:{type:'integer'},task_id:{type:'integer'},kind:{type:'string'},prompt:{type:'string'},
          requested_by:{type:'string'},recipient_id:{type:'integer',nullable:true},created_at:{type:'string',format:'date-time'},
          action:{type:'string',nullable:true},response:{type:'string',nullable:true},resolved_by:{type:'string',nullable:true},
          resolved_at:{type:'string',format:'date-time',nullable:true},can_resolve:{type:'boolean'},
        },
      },
      DecisionPage: {type:'object',properties:{total:{type:'integer'},decisions:arrayOf(ref('TaskDecision'))}},
      Person: {
        type: 'object',
        required: ['id', 'name', 'email', 'owner', 'disabled', 'pending'],
        properties: {
          id: { type: 'integer' },
          name: { type: 'string' },
          email: { type: 'string', format: 'email' },
          owner: { type: 'boolean' },
          tenant_operator: { type: 'boolean' },
          disabled: { type: 'boolean' },
          pending: { type: 'boolean' },
        },
      },
      EmptyObject: { type: 'object', additionalProperties: false },
      OkResponse: {
        type: 'object',
        required: ['ok'],
        properties: { ok: { type: 'boolean' } },
      },
      ErrorResponse: {
        type: 'object',
        description: 'Shared loose error shape used across current handlers.',
        properties: {
          ok: { type: 'boolean' },
          code: { type: 'string' },
          error: { type: 'string' },
          details: {},
        },
        additionalProperties: true,
      },
      HealthResponse: {
        type: 'object',
        required: ['ok', 'service', 'ts'],
        properties: {
          ok: { type: 'boolean' },
          service: { type: 'string' },
          ts: { type: 'string', format: 'date-time' },
        },
      },
      McpCatalog: {
        type: 'object',
        required: ['server', 'tools', 'resources'],
        properties: {
          server: { type: 'string' },
          tools: { type: 'array', items: { type: 'object', additionalProperties: true } },
          resources: { type: 'array', items: { type: 'object', additionalProperties: true } },
          domains: { type: 'array', items: { type: 'string' } },
        },
        additionalProperties: true,
      },
      McpCatalogHealth: {
        type: 'object',
        required: ['ok', 'server', 'tool_count', 'resource_count', 'domains'],
        properties: {
          ok: { type: 'boolean' },
          server: { type: 'string' },
          tool_count: { type: 'integer' },
          resource_count: { type: 'integer' },
          domains: { type: 'array', items: { type: 'string' } },
        },
      },
      SetupStatus: {
        type: 'object',
        required: ['hasProjects', 'hasAgents', 'onboarding_completed', 'onboarding_provider_gate_passed', 'connected_provider_count'],
        properties: {
          hasProjects: { type: 'boolean' },
          hasAgents: { type: 'boolean' },
          onboarding_completed: { type: 'boolean' },
          onboarding_provider_gate_passed: { type: 'boolean' },
          connected_provider_count: { type: 'integer' },
        },
      },
      OnboardingCompleteResponse: {
        type: 'object',
        required: ['ok', 'onboarding_completed', 'onboarding_provider_gate_passed', 'connected_provider_count'],
        properties: {
          ok: { type: 'boolean' },
          onboarding_completed: { type: 'boolean' },
          onboarding_provider_gate_passed: { type: 'boolean' },
          connected_provider_count: { type: 'integer' },
        },
      },
      OnboardingSkipResponse: {
        type: 'object',
        required: ['ok', 'onboarding_completed', 'onboarding_provider_gate_passed', 'connected_provider_count'],
        properties: {
          ok: { type: 'boolean' },
          onboarding_completed: { type: 'boolean' },
          onboarding_provider_gate_passed: { type: 'boolean' },
          connected_provider_count: { type: 'integer' },
        },
      },
      ProviderSlug: {
        type: 'string',
        enum: ['anthropic', 'openai', 'google', 'openrouter', 'ollama', 'openai-codex', 'mlx-studio', 'minimax'],
      },
      Provider: {
        type: 'object',
        required: ['id', 'slug', 'display_name', 'config'],
        properties: {
          id: { type: 'integer' },
          slug: ref('ProviderSlug'),
          display_name: { type: 'string' },
          status: { type: 'string', nullable: true },
          config: {
            type: 'object',
            description: 'Masked provider configuration. Secret values are not returned in full.',
            additionalProperties: true,
          },
          validation_error: { type: 'string', nullable: true },
          created_at: { type: 'string', nullable: true },
          updated_at: { type: 'string', nullable: true },
        },
        additionalProperties: true,
      },
      ProviderCreateRequest: {
        type: 'object',
        required: ['slug', 'config'],
        properties: {
          slug: ref('ProviderSlug'),
          display_name: { type: 'string' },
          config: { type: 'object', additionalProperties: true },
        },
      },
      ProviderUpdateRequest: {
        type: 'object',
        properties: {
          display_name: { type: 'string' },
          config: { type: 'object', additionalProperties: true },
        },
      },
      ProviderGate: {
        type: 'object',
        required: ['onboarding_provider_gate_passed', 'connected_count'],
        properties: {
          onboarding_provider_gate_passed: { type: 'boolean' },
          connected_count: { type: 'integer' },
        },
      },
      ProviderListResponse: {
        type: 'object',
        required: ['providers', 'onboarding_provider_gate_passed', 'connected_count'],
        properties: {
          providers: arrayOf(ref('Provider')),
          onboarding_provider_gate_passed: { type: 'boolean' },
          connected_count: { type: 'integer' },
        },
      },
      ProviderMutationResponse: {
        type: 'object',
        properties: {
          provider: ref('Provider'),
          validation: { type: 'object', additionalProperties: true },
          reload: { type: 'object', additionalProperties: true },
          onboarding_provider_gate_passed: { type: 'boolean' },
          connected_count: { type: 'integer' },
        },
        additionalProperties: true,
      },
      ProviderValidationResponse: {
        type: 'object',
        required: ['ok', 'status', 'onboarding_provider_gate_passed'],
        properties: {
          ok: { type: 'boolean' },
          status: { type: 'string' },
          error: { type: 'string', nullable: true },
          onboarding_provider_gate_passed: { type: 'boolean' },
        },
      },
      ProviderDeleteResponse: {
        type: 'object',
        required: ['ok', 'onboarding_provider_gate_passed'],
        properties: {
          ok: { type: 'boolean' },
          onboarding_provider_gate_passed: { type: 'boolean' },
        },
      },
      ModelListResponse: {
        type: 'object',
        required: ['models'],
        properties: {
          models: {
            type: 'array',
            items: {
              type: 'object',
              required: ['id', 'label'],
              properties: { id: { type: 'string' }, label: { type: 'string' } },
            },
          },
        },
      },
      Project: {
        type: 'object',
        required: ['id', 'name'],
        properties: {
          id: { type: 'integer' },
          name: { type: 'string' },
          description: { type: 'string', nullable: true },
          context_md: { type: 'string', nullable: true },
          repo_path: { type: 'string', nullable: true, readOnly: true, deprecated: true, description: 'Legacy project-level repository path retained for migration compatibility. Configure repository access on workflows.' },
          repo_url: { type: 'string', nullable: true, readOnly: true, deprecated: true, description: 'Legacy project-level repository URL retained for migration compatibility. Configure repository access on workflows.' },
          repo_access_mode: { type: 'string', enum: ['worktree', 'clone'], nullable: true, readOnly: true, deprecated: true, description: 'Legacy project-level repository mode retained for migration compatibility. Configure repository access on workflows.' },
          is_default: { type: 'boolean' },
          created_at: { type: 'string', nullable: true },
          updated_at: { type: 'string', nullable: true },
        },
        additionalProperties: true,
      },
      Tenant: {
        type: 'object',
        required: ['id', 'name', 'slug', 'is_default'],
        properties: {
          id: { type: 'integer' },
          name: { type: 'string' },
          slug: { type: 'string' },
          is_default: { type: 'integer', enum: [0, 1] },
          created_at: { type: 'string', nullable: true },
          updated_at: { type: 'string', nullable: true },
          project_count: { type: 'integer' },
          task_count: { type: 'integer' },
          agent_count: { type: 'integer' },
        },
        additionalProperties: true,
      },
      TenantCreateRequest: {
        type: 'object',
        required: ['name'],
        properties: {
          name: { type: 'string' },
          slug: { type: 'string' },
          set_active: { type: 'boolean' },
          start_blank: { type: 'boolean', default: false, description: 'Create only the Agent HQ MCP Server and agent-hq-admin skill. Reusing a slug preserves its existing workspace.' },
        },
        additionalProperties: false,
      },
      TenantSelectRequest: {
        type: 'object',
        description: 'Provide tenant_id. company_id is accepted only as a deprecated compatibility alias.',
        properties: {
          tenant_id: { type: 'integer', minimum: 1 },
          company_id: {
            type: 'integer',
            minimum: 1,
            deprecated: true,
            description: 'Deprecated compatibility alias. Prefer tenant_id.',
          },
        },
        additionalProperties: false,
      },
      TenantDeleteRequest: {
        type: 'object',
        description: 'Provide confirmation with the exact tenant name. company_name is accepted only as a deprecated compatibility alias.',
        properties: {
          confirmation: { type: 'string', description: 'Exact tenant name required to confirm deletion.' },
          company_name: {
            type: 'string',
            deprecated: true,
            description: 'Deprecated compatibility alias. Prefer confirmation.',
          },
        },
        additionalProperties: false,
      },
      TenantListResponse: {
        type: 'object',
        required: ['tenants', 'active_tenant_id'],
        properties: {
          tenants: arrayOf(ref('Tenant')),
          active_tenant_id: { type: 'integer' },
        },
      },
      TenantMutationResponse: {
        type: 'object',
        required: ['tenant', 'active_tenant_id'],
        properties: {
          tenant: ref('Tenant'),
          active_tenant_id: { type: 'integer' },
        },
      },
      TenantDeleteResponse: {
        type: 'object',
        required: ['ok', 'deleted_tenant', 'active_tenant_id', 'active_tenant_changed', 'deletion_semantics', 'deleted_counts', 'tenants'],
        properties: {
          ok: { type: 'boolean' },
          deleted_tenant: ref('Tenant'),
          active_tenant_id: { type: 'integer' },
          active_tenant_changed: { type: 'boolean' },
          deletion_semantics: { type: 'string', enum: ['hard_delete_tenant_owned_records'] },
          deleted_counts: { type: 'object', additionalProperties: { type: 'integer' } },
          tenants: arrayOf(ref('Tenant')),
        },
      },
      ProjectCreateRequest: {
        type: 'object',
        required: ['name'],
        properties: {
          name: { type: 'string' },
          description: { type: 'string' },
          context_md: { type: 'string' },
        },
      },
      ProjectUpdateRequest: {
        type: 'object',
        description: 'Any subset of project metadata fields. Repository fields are rejected; configure repository access on workflows.',
        properties: {
          name: { type: 'string' },
          description: { type: 'string' },
          context_md: { type: 'string' },
        },
      },
      DefaultProjectResponse: {
        type: 'object',
        required: ['project', 'default_project_id'],
        properties: {
          project: ref('Project'),
          default_project_id: { type: 'integer' },
        },
      },
      ProjectDeleteResponse: {
        type: 'object',
        required: ['ok', 'deleted', 'project_id', 'forced'],
        properties: {
          ok: { type: 'boolean' },
          deleted: { type: 'boolean' },
          project_id: { type: 'integer' },
          forced: { type: 'boolean' },
        },
      },
      ProjectMetrics: {
        type: 'object',
        additionalProperties: {
          anyOf: [
            { type: 'integer' },
            { type: 'number' },
            { type: 'string' },
            { type: 'boolean' },
            { type: 'string', nullable: true },
          ],
        },
      },
      ProjectFile: {
        type: 'object',
        required: ['id', 'filename'],
        properties: {
          id: { type: 'integer' },
          project_id: { type: 'integer' },
          filename: { type: 'string' },
          original_name: { type: 'string', nullable: true },
          mime_type: { type: 'string', nullable: true },
          size_bytes: { type: 'integer', nullable: true },
          created_at: { type: 'string', nullable: true },
          uploaded_by: { type: 'string', nullable: true },
          updated_at: { type: 'string', nullable: true },
          updated_by: { type: 'string', nullable: true },
          current_version: { type: 'integer', nullable: true },
          current_version_id: { type: 'integer', nullable: true },
        },
        additionalProperties: true,
      },
      ProjectFileVersion: {
        type: 'object',
        required: ['id', 'project_id', 'file_id', 'version_number'],
        properties: {
          id: { type: 'integer' },
          tenant_id: { type: 'integer' },
          project_id: { type: 'integer' },
          file_id: { type: 'integer' },
          version_number: { type: 'integer' },
          filename: { type: 'string' },
          original_name: { type: 'string', nullable: true },
          mime_type: { type: 'string', nullable: true },
          size_bytes: { type: 'integer', nullable: true },
          created_by: { type: 'string', nullable: true },
          created_at: { type: 'string', nullable: true },
          change_source: { type: 'string', nullable: true },
        },
        additionalProperties: true,
      },
      WorkflowFile: {
        type: 'object',
        required: ['id', 'tenant_id', 'project_id', 'workflow_id', 'filename', 'scope'],
        properties: {
          id: { type: 'integer' },
          tenant_id: { type: 'integer' },
          project_id: { type: 'integer' },
          workflow_id: { type: 'integer' },
          scope: { type: 'string', enum: ['workflow'] },
          filename: { type: 'string' },
          original_name: { type: 'string', nullable: true },
          mime_type: { type: 'string', nullable: true },
          size_bytes: { type: 'integer', nullable: true },
          created_at: { type: 'string', nullable: true },
          uploaded_by: { type: 'string', nullable: true },
          updated_at: { type: 'string', nullable: true },
          updated_by: { type: 'string', nullable: true },
          current_version: { type: 'integer', nullable: true },
          current_version_id: { type: 'integer', nullable: true },
        },
        additionalProperties: true,
      },
      WorkflowFileVersion: {
        type: 'object',
        required: ['id', 'tenant_id', 'project_id', 'workflow_id', 'file_id', 'version_number', 'scope'],
        properties: {
          id: { type: 'integer' },
          tenant_id: { type: 'integer' },
          project_id: { type: 'integer' },
          workflow_id: { type: 'integer' },
          scope: { type: 'string', enum: ['workflow'] },
          file_id: { type: 'integer' },
          version_number: { type: 'integer' },
          filename: { type: 'string' },
          original_name: { type: 'string', nullable: true },
          mime_type: { type: 'string', nullable: true },
          size_bytes: { type: 'integer', nullable: true },
          created_by: { type: 'string', nullable: true },
          created_at: { type: 'string', nullable: true },
          change_source: { type: 'string', nullable: true },
        },
        additionalProperties: true,
      },
      EnvironmentSetup: {
        oneOf: [
          { type: 'object', required: ['mode'], additionalProperties: false, properties: { mode: { type: 'string', enum: ['off'] } } },
          { type: 'object', required: ['mode'], additionalProperties: false, properties: {
            mode: { type: 'string', enum: ['auto'] }, roots: { type: 'array', minItems: 1, maxItems: 20, items: { type: 'string' }, default: ['.'] },
            timeoutSeconds: { type: 'integer', minimum: 1, maximum: 3600, default: 600 },
          } },
          { type: 'object', required: ['mode', 'steps'], additionalProperties: false, properties: {
            mode: { type: 'string', enum: ['custom'] }, timeoutSeconds: { type: 'integer', minimum: 1, maximum: 3600, default: 600 },
            steps: { type: 'array', minItems: 1, maxItems: 20, items: { type: 'object', required: ['command'], additionalProperties: false, properties: {
              command: { type: 'array', minItems: 1, maxItems: 100, items: { type: 'string' } }, cwd: { type: 'string', default: '.' },
            } } },
          } },
        ],
        description: 'Preparation is independent of repository access and defaults to off. Paths must stay inside the repository. Custom commands are executable/argument arrays, not implicit shell strings.',
      },
      Workflow: {
        type: 'object',
        required: ['id', 'name'],
        properties: {
          id: { type: 'integer' },
          project_id: { type: 'integer', nullable: true },
          name: { type: 'string' },
          goal: { type: 'string', nullable: true },
          workflow_type: { type: 'string', nullable: true },
          workflow_id: { type: 'integer', nullable: true },

          status: { type: 'string', nullable: true },
          length_kind: { type: 'string', nullable: true },
          length_value: { type: 'integer', nullable: true },
          environment_setup: ref('EnvironmentSetup'),
          repo_path: { type: 'string', nullable: true, description: 'Workflow-owned local repository path for worktree mode.' },
          repo_url: { type: 'string', nullable: true, description: 'Workflow-owned git URL for clone mode.' },
          repo_access_mode: { type: 'string', enum: ['worktree', 'clone'], nullable: true, description: 'Workflow-owned repository access mode. Dev workflow dispatch requires this workflow-level repo config.' },
          created_at: { type: 'string', nullable: true },
          updated_at: { type: 'string', nullable: true },
        },
        additionalProperties: true,
      },
      WorkflowCreateRequest: {
        type: 'object',
        required: ['project_id', 'name'],
        properties: {
          project_id: { type: 'integer' },
          name: { type: 'string' },
          goal: { type: 'string' },
          workflow_type: { type: 'string' },

          source_workflow_id: { type: 'integer' },

          status: { type: 'string' },
          length_kind: { type: 'string' },
          length_value: { type: 'integer' },
          environment_setup: ref('EnvironmentSetup'),
          repo_path: { type: 'string', nullable: true },
          repo_url: { type: 'string', nullable: true },
          repo_access_mode: { type: 'string', enum: ['worktree', 'clone'], nullable: true },
        },
      },
      WorkflowUpdateRequest: {
        type: 'object',
        properties: {
          name: { type: 'string' },
          goal: { type: 'string' },
          workflow_type: { type: 'string' },

          status: { type: 'string' },
          length_kind: { type: 'string' },
          length_value: { type: 'integer' },
          environment_setup: ref('EnvironmentSetup'),
          repo_path: { type: 'string', nullable: true },
          repo_url: { type: 'string', nullable: true },
          repo_access_mode: { type: 'string', enum: ['worktree', 'clone'], nullable: true },
        },
      },
      WorkflowMetrics: {
        type: 'object',
        additionalProperties: true,
      },

      WorkflowLifecycleResponse: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          workflow: ref('Workflow'),
          message: { type: 'string' },
        },
        additionalProperties: true,
      },

      WorkflowTypeDefinition: {
        type: 'object',
        required: ['key', 'label'],
        properties: {
          key: { type: 'string' },
          label: { type: 'string' },
          description: { type: 'string', nullable: true },
          statuses: { type: 'array', items: ref('WorkflowStatus') },
          outcomes: { type: 'array', items: ref('WorkflowOutcome') },
        },
        additionalProperties: true,
      },
      TaskFieldSchema: {
        type: 'object',
        required: ['id', 'workflow_type_key', 'schema'],
        properties: {
          id: { type: 'integer' },
          workflow_type_key: { type: 'string' },
          task_type: { type: 'string', nullable: true },
          schema: { type: 'object', additionalProperties: true },
        },
        additionalProperties: true,
      },
      TaskFieldSchemaCreateRequest: {
        type: 'object',
        required: ['schema'],
        properties: {
          task_type: { type: 'string' },
          schema: { type: 'object', additionalProperties: true },
        },
      },
      Task: {
        type: 'object',
        required: ['id', 'title', 'status', 'workflow_id'],
        properties: {
          created: { type: 'boolean', readOnly: true },
          id: { type: 'integer' },
          title: { type: 'string' },
          description: { type: 'string', nullable: true },
          status: { type: 'string' },
          priority: { type: 'string', nullable: true },
          task_type: { type: 'string', nullable: true },
          project_id: { type: 'integer', nullable: true },
          workflow_id: { type: 'integer' },
          assigned_agent_id: { type: 'integer', nullable: true },
          agent_id: { type: 'integer', nullable: true },
          assigned_agent_name: { type: 'string', nullable: true },
          active_agent_name: { type: 'string', nullable: true },
          active_instance_id: { type: 'integer', nullable: true },
          recurring_series_id: { type: 'integer', nullable: true, readOnly: true, description: 'Recurring series that generated this occurrence.' },
          scheduled_for: { type: 'string', nullable: true, readOnly: true, description: 'Scheduled occurrence timestamp.' },
          schedule_run_id: { type: 'integer', nullable: true, readOnly: true, description: 'Recurring scheduler run that generated this task.' },
          generated_from: { type: 'string', nullable: true, readOnly: true, description: 'Generation source, such as recurring_task_series.' },
          story_points: { type: 'integer', nullable: true },
          custom_fields: {
            type: 'object',
            nullable: true,
            additionalProperties: true,
            description: 'Workflow-defined task fields, including lifecycle evidence such as review_commit or qa_verified_commit when configured by the resolved field schema.',
          },
          resolved_custom_field_schema: {
            type: 'object',
            nullable: true,
            additionalProperties: true,
            description: 'Resolved field schema metadata for custom_fields.',
          },
          resolved_workflow_type: { type: 'string', nullable: true },
          created_at: { type: 'string', nullable: true },
          updated_at: { type: 'string', nullable: true },
        },
        additionalProperties: true,
      },
      TaskUniquenessRule: {
        type: 'object', required: ['key_fields'],
        properties: {
          key_fields: { type: 'array', maxItems: 8, uniqueItems: true, items: { type: 'string' } },
          check_fields: { type: 'array', maxItems: 8, uniqueItems: true, items: { type: 'string' } },
        },
      },
      TaskUniquenessPreview: {
        type: 'object',
        properties: {
          workflow_count: { type: 'integer' }, invalid_count: { type: 'integer' }, task_count: { type: 'integer' },
          duplicate_groups: { type: 'integer' }, inconsistent_groups: { type: 'integer' },
          example_ids: { type: 'array', items: { type: 'integer' } },
          can_apply: { type: 'boolean' }, applied: { type: 'boolean' }, preview_token: { type: 'string' },
        },
      },
      TaskCreateRequest: {
        type: 'object',
        required: ['title', 'workflow_id'],
        properties: {
          on_duplicate: { type: 'string', enum: ['error', 'reuse'], default: 'error', description: 'Reuse requires a configured key, matching check fields and project task read access.' },
          title: { type: 'string' },
          description: { type: 'string' },
          project_id: { type: 'integer' },
          workflow_id: { type: 'integer' },
          task_type: { type: 'string' },
          priority: { type: 'string' },
          story_points: { type: 'integer' },
          custom_fields: { type: 'object', additionalProperties: true },
        },
        additionalProperties: true,
      },
      TaskUpdateRequest: {
        type: 'object',
        properties: {
          title: { type: 'string' },
          description: { type: 'string' },
          status: { type: 'string' },
          priority: { type: 'string' },
          task_type: { type: 'string' },
          workflow_id: { type: 'integer' },
          agent_id: { type: 'integer', nullable: true },
          custom_fields: { type: 'object', additionalProperties: true },
        },
        additionalProperties: true,
      },
      TaskListResponse: {
        type: 'object',
        required: ['tasks', 'total', 'hasMore', 'limit', 'offset'],
        properties: {
          tasks: arrayOf(ref('Task')),
          total: { type: 'integer' },
          hasMore: { type: 'boolean' },
          limit: { type: 'integer' },
          offset: { type: 'integer' },
        },
      },
      TaskSearchResult: {
        type: 'object',
        required: ['id', 'title', 'status'],
        properties: {
          id: { type: 'integer' },
          title: { type: 'string' },
          status: { type: 'string' },
        },
      },
      ProjectTaskSearchRequest: {
        type: 'object',
        properties: {
          workflow_id: { type: 'integer', description: 'Optional workflow ID filter.' },

          statuses: { type: 'array', items: { type: 'string' } },
          active_only: { type: 'boolean', description: 'Alias for nonterminal_only.' },
          nonterminal_only: { type: 'boolean', description: 'Exclude terminal tasks such as done, cancelled, and failed.' },
          task_type: { type: 'string' },
          custom_fields: {
            type: 'object',
            additionalProperties: {
              oneOf: [
                { type: 'string' },
                { type: 'number' },
                { type: 'boolean' },
              ],
            },
            description: 'Exact custom-field matches such as crm_lead_id or external_project_id.',
          },
          limit: { type: 'integer', minimum: 1, maximum: 50 },
          offset: { type: 'integer', minimum: 0 },
        },
        additionalProperties: false,
      },
      ProjectTaskSearchSummary: {
        type: 'object',
        required: ['id', 'title', 'project_id', 'matched_custom_fields'],
        properties: {
          id: { type: 'integer' },
          title: { type: 'string' },
          status: { type: 'string', nullable: true },
          task_type: { type: 'string', nullable: true },
          project_id: { type: 'integer' },
          workflow_id: { type: 'integer', nullable: true },
          workflow_name: { type: 'string', nullable: true },
          agent_id: { type: 'integer', nullable: true },
          agent_name: { type: 'string', nullable: true },
          active_instance_id: { type: 'integer', nullable: true },
          updated_at: { type: 'string', nullable: true },
          matched_custom_fields: { type: 'object', additionalProperties: true },
        },
        additionalProperties: false,
      },
      ProjectTaskSearchResponse: {
        type: 'object',
        required: ['tasks', 'total', 'hasMore', 'limit', 'offset', 'project_id'],
        properties: {
          tasks: arrayOf(ref('ProjectTaskSearchSummary')),
          total: { type: 'integer' },
          hasMore: { type: 'boolean' },
          limit: { type: 'integer' },
          offset: { type: 'integer' },
          project_id: { type: 'integer' },
        },
      },
      ResolvedTaskFieldSchema: {
        type: 'object',
        properties: {
          workflow_type: { type: 'string', nullable: true },
          allowed_task_types: { type: 'array', items: { type: 'string' } },
          fields: { type: 'array', items: { type: 'object', additionalProperties: true } },
          schema: { type: 'object', additionalProperties: true },
        },
        additionalProperties: true,
      },
      TaskContext: {
        type: 'object',
        additionalProperties: true,
        description: 'Task context may include private notes, history, run output, and lease/evidence details. Treat as self-hosted admin-scoped data.',
      },
      TaskOutcomeRequest: {
        type: 'object',
        required: ['outcome'],
        description: 'Apply a configured workflow outcome. Scoped MCP keys require active-run ownership or tasks.write_project_lifecycle within their assigned project. Project-wide outcomes require a nonblank summary/reason and audit the authenticated actor and capability. Evidence gates always apply. Workflow evidence and custom task fields must be sent in payload; top-level evidence fields are rejected.',
        properties: {
          outcome: { type: 'string' },
          changed_by: { type: 'string' },
          summary: { type: 'string', description: 'Required and nonblank for project-wide supervisory outcomes.' },
          dry_run: { type: 'boolean' },
          instance_id: { type: 'integer' },
          failure_detail: { type: 'string' },
          blocker_reason: { type: 'string' },
          payload: {
            type: 'object',
            additionalProperties: true,
            description: 'Workflow-defined evidence and custom task fields, for example review_commit or qa_verified_commit when configured by the resolved field schema.',
          },
        },
        additionalProperties: true,
      },
      TaskOutcomeResponse: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          task: ref('Task'),
          result: { type: 'object', additionalProperties: true },
        },
        additionalProperties: true,
      },
      ReviewEvidenceRequest: {
        type: 'object',
        required: ['review_branch', 'review_commit'],
        properties: {
          review_branch: { type: 'string' },
          review_commit: { type: 'string' },
          review_url: { type: 'string' },
          summary: { type: 'string' },
          changed_by: { type: 'string' },
        },
      },
      TaskNote: {
        type: 'object',
        required: ['id', 'task_id', 'content'],
        properties: {
          id: { type: 'integer' },
          task_id: { type: 'integer' },
          author: { type: 'string', nullable: true, description: 'Stored actor, including user:<id> for a named login or operator for the installation operator.' },
          author_display_name: { type: 'string', description: 'Display label for signed-in viewers.' },
          content: { type: 'string' },
          created_at: { type: 'string', nullable: true },
        },
        additionalProperties: true,
      },
      TaskNoteCreateRequest: {
        type: 'object',
        required: ['content'],
        properties: {
          content: { type: 'string' },
        },
      },
      TaskBlockerRequest: {
        type: 'object',
        required: ['blocker_id'],
        properties: { blocker_id: { type: 'integer' } },
      },
      TaskHistoryEntry: {
        type: 'object',
        properties: {
          id: { type: 'integer' },
          task_id: { type: 'integer' },
          actor: { type: 'string', nullable: true },
          event_type: { type: 'string', nullable: true },
          changes: { type: 'object', nullable: true, additionalProperties: true },
          created_at: { type: 'string', nullable: true },
        },
        additionalProperties: true,
      },
      Agent: {
        type: 'object',
        required: ['id', 'name'],
        properties: {
          id: { type: 'integer' },
          agent_kind: { type: 'string', enum: ['managed', 'external'], description: 'Managed agents run in HQ. External identities authenticate into their assigned project.' },
          oauth_selectable: { type: 'boolean', description: 'Operator-controlled eligibility for the connector consent screen.' },
          name: { type: 'string' },
          role: { type: 'string', nullable: true },
          job_title: { type: 'string', nullable: true },
          session_key: { type: 'string', nullable: true },
          workspace_path: { type: 'string', nullable: true },
          runtime_type: {
            type: 'string',
            enum: ['openclaw', 'claude-code', 'codex', 'hermes', 'webhook'],
            nullable: true,
          },
          runtime_config: { type: 'object', nullable: true, additionalProperties: true },
          project_id: { type: 'integer', nullable: true },
          provider_id: { type: 'integer', nullable: true },
          model: { type: 'string', nullable: true },
          enabled: { type: 'boolean' },
          deleted_at: { type: 'string', nullable: true },
        },
        additionalProperties: true,
      },
      AgentCreateRequest: {
        type: 'object',
        required: ['name'],
        properties: {
          agent_kind: { type: 'string', enum: ['managed', 'external'], description: 'Managed agents run in HQ. External identities authenticate into their assigned project.' },
          oauth_selectable: { type: 'boolean', description: 'Operator-controlled eligibility for the connector consent screen.' },
          name: { type: 'string' },
          role: { type: 'string' },
          session_key: { type: 'string' },
          workspace_path: { type: 'string' },
          runtime_type: {
            type: 'string',
            enum: ['openclaw', 'claude-code', 'codex', 'hermes', 'webhook'],
          },
          runtime_config: { type: 'object', additionalProperties: true },
          project_id: { type: 'integer' },
          provider_id: { type: 'integer' },
          model: { type: 'string' },
          enabled: { type: 'boolean' },
        },
        additionalProperties: true,
      },
      AgentUpdateRequest: {
        allOf: [ref('AgentCreateRequest')],
        description: 'Agent kind is immutable. External identities support name, role, project_id, enabled and oauth_selectable. Repository settings belong to workflows.',
      },
      RuntimeDriverDiagnosticRequest: {
        type: 'object',
        properties: {
          agent_id: { type: 'integer', minimum: 1 },
          runtime_type: {
            type: 'string',
            enum: ['openclaw', 'claude-code', 'codex', 'hermes', 'webhook'],
          },
          runtime_config: { type: 'object', nullable: true, additionalProperties: true },
          workspace_path: { type: 'string', nullable: true },
        },
        description: 'Provide agent_id to diagnose stored settings, or runtime_type plus optional config/workspace to diagnose a draft.',
      },
      RuntimeDiagnosticCheck: {
        type: 'object',
        required: ['key', 'label', 'status', 'message'],
        properties: {
          key: { type: 'string', enum: ['config', 'command', 'version', 'workspace', 'config_home'] },
          label: { type: 'string' },
          status: { type: 'string', enum: ['pass', 'warn', 'fail', 'skipped'] },
          message: { type: 'string' },
          details: { type: 'object', additionalProperties: true },
        },
      },
      RuntimeDriverDiagnostic: {
        type: 'object',
        required: ['ok', 'runtime_type', 'agent_id', 'checked_at', 'duration_ms', 'checks'],
        properties: {
          ok: { type: 'boolean' },
          runtime_type: {
            type: 'string',
            enum: ['openclaw', 'claude-code', 'codex', 'hermes', 'webhook'],
          },
          agent_id: { type: 'integer', nullable: true },
          checked_at: { type: 'string', format: 'date-time' },
          duration_ms: { type: 'integer', minimum: 0 },
          command: { type: 'string', nullable: true },
          executable_path: { type: 'string', nullable: true },
          version: { type: 'string', nullable: true },
          workspace_path: { type: 'string', nullable: true },
          checks: arrayOf(ref('RuntimeDiagnosticCheck')),
        },
      },
      AgentSkillAssignRequest: {
        type: 'object',
        properties: {
          skill_name: { type: 'string' },
          skill_id: { type: 'integer' },
        },
      },
      AgentSkillAssignmentResponse: {
        type: 'object',
        additionalProperties: true,
      },
      Skill: {
        type: 'object',
        required: ['name'],
        properties: {
          id: { type: 'integer' },
          name: { type: 'string' },
          description: { type: 'string', nullable: true },
          content: { type: 'string', nullable: true },
        },
        additionalProperties: true,
      },
      SkillCreateRequest: {
        type: 'object',
        required: ['name'],
        properties: {
          name: { type: 'string' },
          description: { type: 'string' },
          content: { type: 'string' },
        },
        additionalProperties: true,
      },
      Tool: {
        type: 'object',
        required: ['id', 'name', 'slug', 'implementation_type'],
        properties: {
          id: { type: 'integer' },
          name: { type: 'string' },
          slug: { type: 'string' },
          description: { type: 'string', nullable: true },
          implementation_type: { type: 'string' },
          input_schema: { type: 'object', nullable: true, additionalProperties: true },
          permissions: { type: 'object', nullable: true, additionalProperties: true },
          tags: { type: 'array', items: { type: 'string' } },
          enabled: { type: 'boolean' },
        },
        additionalProperties: true,
      },
      ToolCreateRequest: {
        type: 'object',
        required: ['name', 'slug', 'implementation_type'],
        properties: {
          name: { type: 'string' },
          slug: { type: 'string' },
          description: { type: 'string' },
          implementation_type: { type: 'string' },
          implementation_body: { type: 'string', description: 'May contain local commands; do not include secrets.' },
          input_schema: { type: 'object', additionalProperties: true },
          permissions: { type: 'object', additionalProperties: true },
          tags: { type: 'array', items: { type: 'string' } },
          enabled: { type: 'boolean' },
        },
      },
      RoutingRule: {
        type: 'object',
        required: ['id'],
        properties: {
          id: { type: 'integer' },
          project_id: { type: 'integer', nullable: true },
          workflow_id: { type: 'integer', nullable: true },
          task_type: { type: 'string', nullable: true },
          person_id: { type: 'integer', nullable: true, description: 'Named user target, mutually exclusive with the agent target.' },
          agent_id: { type: 'integer', nullable: true },
          priority: { type: 'integer', nullable: true },
          enabled: { type: 'boolean' },
        },
        additionalProperties: true,
      },
      RoutingRuleCreateRequest: {
        type: 'object',
        properties: {
          project_id: { type: 'integer' },
          workflow_id: { type: 'integer' },
          task_type: { type: 'string' },
          person_id: { type: 'integer', nullable: true, description: 'Named user target, mutually exclusive with the agent target.' },
          agent_id: { type: 'integer' },
          priority: { type: 'integer' },
          enabled: { type: 'boolean' },
        },
        additionalProperties: true,
      },
      WorkflowStatus: {
        type: 'object',
        required: ['key'],
        properties: {
          key: { type: 'string' },
          label: { type: 'string' },
          category: { type: 'string', nullable: true },
          color: { type: 'string', nullable: true },
        },
        additionalProperties: true,
      },
      WorkflowOutcome: {
        type: 'object',
        required: ['outcome'],
        properties: {
          outcome: { type: 'string' },
          label: { type: 'string' },
          from_status: { type: 'string', nullable: true },
          to_status: { type: 'string', nullable: true },
        },
        additionalProperties: true,
      },
      WorkflowTransition: {
        type: 'object',
        required: ['id', 'outcome'],
        properties: {
          id: { type: 'integer' },
          outcome: { type: 'string' },
          from_status: { type: 'string' },
          to_status: { type: 'string' },
        },
        additionalProperties: true,
      },
      TransitionRequirement: {
        type: 'object',
        required: ['id', 'field_key'],
        properties: {
          id: { type: 'integer' },
          transition_id: { type: 'integer' },
          field_key: { type: 'string' },
          required: { type: 'boolean' },
        },
        additionalProperties: true,
      },
      WorkflowEventMapping: {
        type: 'object',
        required: ['id', 'event_name'],
        properties: {
          id: { type: 'integer' },
          project_id: { type: 'integer', nullable: true },
          source: { type: 'string', nullable: true },
          event_name: { type: 'string' },
          task_type: { type: 'string', nullable: true },
          action_kind: { type: 'string', nullable: true },
          action_target: { type: 'string', nullable: true },
          enabled: { type: 'boolean' },
          priority: { type: 'integer' },
        },
        additionalProperties: true,
      },
      WorkflowEventMappingListResponse: {
        type: 'object',
        required: ['mappings'],
        properties: {
          mappings: arrayOf(ref('WorkflowEventMapping')),
        },
        additionalProperties: true,
      },
      ChatAttachmentUploadResponse: {
        type: 'object',
        required: ['ok', 'attachment'],
        properties: {
          ok: { type: 'boolean' },
          attachment: {
            type: 'object',
            properties: {
              id: { type: 'integer' },
              filename: { type: 'string' },
              url: { type: 'string' },
            },
            additionalProperties: true,
          },
        },
      },
      ChatSendRequest: {
        type: 'object',
        properties: {
          message: { type: 'string' },
          attachment_ids: { type: 'array', items: { type: 'integer' } },
        },
      },
      ChatSession: {
        type: 'object',
        properties: {
          session_key: { type: 'string' },
          agent_id: { type: 'integer', nullable: true },
          channel: { type: 'string', nullable: true },
          last_message_at: { type: 'string', nullable: true },
        },
        additionalProperties: true,
      },
      Session: {
        type: 'object',
        properties: {
          id: { type: 'integer' },
          session_key: { type: 'string' },
          agent_id: { type: 'integer', nullable: true },
          task_id: { type: 'integer', nullable: true },
          instance_id: { type: 'integer', nullable: true },
          created_at: { type: 'string', nullable: true },
          updated_at: { type: 'string', nullable: true },
        },
        additionalProperties: true,
      },
    },
  },
};

function withVersionedApiPaths(paths: OpenApiDocument['paths']): OpenApiDocument['paths'] {
  return Object.fromEntries(Object.entries(paths).map(([path, operations]) => [
    path === '/health' ? path : `/api/v1${path}`,
    operations,
  ]));
}

export function getOpenApiDocument(): OpenApiDocument {
  return {
    ...openApiDocument,
    paths: withVersionedApiPaths(openApiDocument.paths),
  };
}

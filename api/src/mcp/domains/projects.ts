import { z } from 'zod';
import { McpDomainContext } from '../registrar';

export function registerProjectsTools(ctx: McpDomainContext) {
  const { api, registerTool, wrap } = ctx;
  const requirePath = (path: string | undefined): string => {
    if (!path?.trim()) throw new Error('Give file_id or path');
    return path;
  };

  registerTool(
    ['agent_hq_list_projects'],
    'List Agent HQ projects with clean summary fields.',
    {},
    () => wrap(() => api.listProjects())(),
    { domain: 'projects', rest_paths: ['/api/v1/projects'] },
  );

  registerTool(
    ['agent_hq_get_project'],
    'Get a project by ID, including metrics.',
    { project_id: z.number().int().positive().describe('Project ID') },
    ({ project_id }) => wrap(() => api.getProject(project_id))(),
    { domain: 'projects', rest_paths: ['/api/v1/projects/:id'] },
  );

  registerTool(
    ['agent_hq_create_project'],
    'Create a project in Agent HQ.',
    {
      name: z.string().min(1).describe('Project name'),
      description: z.string().optional().describe('Project description'),
      context_md: z.string().optional().describe('Project context markdown'),
    },
    ({ name, description, context_md }) => wrap(() => api.createProject({ name, description, context_md }))(),
    { domain: 'projects', rest_paths: ['/api/v1/projects'] },
  );

  registerTool(
    ['agent_hq_update_project'],
    'Update a project in Agent HQ.',
    {
      project_id: z.number().int().positive().describe('Project ID'),
      name: z.string().min(1).optional().describe('Project name'),
      description: z.string().optional().describe('Project description'),
      context_md: z.string().optional().describe('Project context markdown'),
    },
    ({ project_id, name, description, context_md }) => wrap(() => api.updateProject(project_id, { name, description, context_md }))(),
    { domain: 'projects', rest_paths: ['/api/v1/projects/:id'] },
  );

  registerTool(
    ['agent_hq_delete_project'],
    'Delete a project. Returns truthful validation errors when active work blocks deletion unless force=true is passed.',
    {
      project_id: z.number().int().positive().describe('Project ID'),
      force: z.boolean().optional().describe('Force delete even if active work exists'),
    },
    ({ project_id, force }) => wrap(() => api.deleteProject(project_id, force))(),
    { domain: 'projects', rest_paths: ['/api/v1/projects/:id'] },
  );

  registerTool(
    ['agent_hq_list_project_files'],
    'List a project\'s own files (each workflow\'s files are in its workflow folder: use agent_hq_list_workflow_files). Files sit in folders: each result has folder and path (folder/name). With no folder, lists every file; folder lists one folder (recursive=true includes its subfolders).',
    {
      project_id: z.number().int().positive().describe('Project ID'),
      folder: z.string().optional().describe('Folder to list, e.g. "research/leads"; "" is the top level'),
      recursive: z.boolean().optional().describe('With folder, include files in its subfolders'),
    },
    ({ project_id, folder, recursive }) => wrap(() => api.listProjectFiles(project_id, { folder, recursive }))(),
    { domain: 'project_files', rest_paths: ['/api/v1/projects/:id/files'] },
  );

  registerTool(
    ['agent_hq_get_project_file'],
    'Read project-file metadata by file ID or by path (folder/name).',
    {
      project_id: z.number().int().positive().describe('Project ID'),
      file_id: z.number().int().positive().optional().describe('Project file ID'),
      path: z.string().optional().describe('Instead of file_id: the file\'s path, e.g. "research/leads.md"'),
    },
    ({ project_id, file_id, path }) => wrap(async () => file_id
      ? api.getProjectFile(project_id, file_id)
      : api.findProjectFile(project_id, requirePath(path)))(),
    { domain: 'project_files', rest_paths: ['/api/v1/projects/:id/files/:fileId', '/api/v1/projects/:id/files'] },
  );

  registerTool(
    ['agent_hq_list_project_file_versions'],
    'List version history for a project file, including version number, timestamp, actor, size, MIME type, and stored snapshot filename.',
    {
      project_id: z.number().int().positive().describe('Project ID'),
      file_id: z.number().int().positive().describe('Project file ID'),
    },
    ({ project_id, file_id }) => wrap(() => api.listProjectFileVersions(project_id, file_id))(),
    { domain: 'project_files', rest_paths: ['/api/v1/projects/:id/files/:fileId/versions'] },
  );

  registerTool(
    ['agent_hq_download_project_file'],
    'Download a project file as agent-usable base64 content, with UTF-8 text included for text-like MIME types by default.',
    {
      project_id: z.number().int().positive().describe('Project ID'),
      file_id: z.number().int().positive().optional().describe('Project file ID'),
      path: z.string().optional().describe('Instead of file_id: the file\'s path, e.g. "research/leads.md"'),
      include_text: z.boolean().optional().describe('Include UTF-8 text when the MIME type is text-like; defaults to true'),
    },
    ({ project_id, file_id, path, include_text }) => wrap(async () => api.downloadProjectFile(
      project_id,
      file_id ?? (await api.findProjectFile(project_id, requirePath(path))).id,
      include_text ?? true,
    ))(),
    { domain: 'project_files', rest_paths: ['/api/v1/projects/:id/files/:fileId/download'] },
  );

  registerTool(
    ['agent_hq_upload_project_file'],
    'Upload a file to the project\'s own files, in a folder (created when missing). If that folder already has a file with this name (ignoring case), the upload becomes a new version of that file and the result has new_version=true.',
    {
      project_id: z.number().int().positive().describe('Project ID'),
      filename: z.string().min(1).describe('File name to store; may include folders, e.g. "research/leads.md"'),
      folder: z.string().optional().describe('Folder to upload into; defaults to the top level'),
      content_base64: z.string().min(1).describe('File content encoded as base64'),
      mime_type: z.string().optional().describe('MIME type; defaults to application/octet-stream'),
      uploaded_by: z.string().optional().describe('Audit/display actor for the upload'),
    },
    ({ project_id, filename, folder, content_base64, mime_type, uploaded_by }) => wrap(() => api.uploadProjectFile(project_id, { filename, folder, content_base64, mime_type, uploaded_by }))(),
    { domain: 'project_files', rest_paths: ['/api/v1/projects/:id/files'] },
  );

  registerTool(
    ['agent_hq_delete_project_file'],
    'Delete a project file by project and file ID.',
    {
      project_id: z.number().int().positive().describe('Project ID'),
      file_id: z.number().int().positive().describe('Project file ID'),
    },
    ({ project_id, file_id }) => wrap(() => api.deleteProjectFile(project_id, file_id))(),
    { domain: 'project_files', rest_paths: ['/api/v1/projects/:id/files/:fileId'] },
  );

  registerTool(
    ['agent_hq_replace_project_file'],
    'Replace the current content for a project file in place. The current file ID is retained and a new version-history entry is recorded.',
    {
      project_id: z.number().int().positive().describe('Project ID'),
      file_id: z.number().int().positive().describe('Existing project file ID to delete before upload'),
      filename: z.string().min(1).describe('Original filename for the replacement file'),
      content_base64: z.string().min(1).describe('Replacement file content encoded as base64'),
      mime_type: z.string().optional().describe('MIME type; defaults to application/octet-stream'),
      uploaded_by: z.string().optional().describe('Audit/display actor for the replacement upload'),
    },
    ({ project_id, file_id, filename, content_base64, mime_type, uploaded_by }) => wrap(() => api.replaceProjectFile(project_id, file_id, { filename, content_base64, mime_type, uploaded_by }))(),
    { domain: 'project_files', rest_paths: ['/api/v1/projects/:id/files/:fileId'] },
  );

  registerTool(
    ['agent_hq_move_project_file'],
    'Rename a project file and/or move it to another folder. workflow_id moves it into that workflow\'s folder of the same project. The file keeps its ID and version history.',
    {
      project_id: z.number().int().positive().describe('Project ID'),
      file_id: z.number().int().positive().describe('Project file ID'),
      name: z.string().optional().describe('New file name'),
      folder: z.string().optional().describe('Destination folder; "" is the top level'),
      workflow_id: z.number().int().positive().optional().describe('Move into this workflow\'s folder'),
    },
    ({ project_id, file_id, name, folder, workflow_id }) => wrap(() => api.moveProjectFile(project_id, file_id, {
      ...(name !== undefined ? { name } : {}),
      ...(folder !== undefined ? { folder } : {}),
      ...(workflow_id !== undefined ? { workflow_id } : {}),
    }))(),
    { domain: 'project_files', rest_paths: ['/api/v1/projects/:id/files/:fileId'] },
  );

  registerTool(
    ['agent_hq_list_workflow_files'],
    'List the files in a workflow\'s folder of its project. Results include scope=workflow, folder and path (folder/name) plus tenant, project, workflow, file, version, size/type, and timestamps. With no folder, lists every file; folder lists one subfolder (recursive=true includes the folders below it).',
    {
      project_id: z.number().int().positive().describe('Project ID that owns the workflow'),
      workflow_id: z.number().int().positive().describe('Workflow ID (legacy workflow_id)'),
      folder: z.string().optional().describe('Subfolder to list; "" is the top of the workflow folder'),
      recursive: z.boolean().optional().describe('With folder, include files in its subfolders'),
    },
    ({ project_id, workflow_id, folder, recursive }) => wrap(() => api.listWorkflowFiles(project_id, workflow_id, { folder, recursive }))(),
    { domain: 'workflow_files', rest_paths: ['/api/v1/projects/:projectId/workflows/:workflowId/files'] },
  );

  registerTool(
    ['agent_hq_get_workflow_file'],
    'Read workflow-file metadata by file ID or by path (folder/name) within the workflow folder.',
    {
      project_id: z.number().int().positive().describe('Project ID that owns the workflow'),
      workflow_id: z.number().int().positive().describe('Workflow ID (legacy workflow_id)'),
      file_id: z.number().int().positive().optional().describe('Workflow file ID'),
      path: z.string().optional().describe('Instead of file_id: the file\'s path in the workflow folder'),
    },
    ({ project_id, workflow_id, file_id, path }) => wrap(async () => file_id
      ? api.getWorkflowFile(project_id, workflow_id, file_id)
      : api.findWorkflowFile(project_id, workflow_id, requirePath(path)))(),
    { domain: 'workflow_files', rest_paths: ['/api/v1/projects/:projectId/workflows/:workflowId/files/:fileId', '/api/v1/projects/:projectId/workflows/:workflowId/files'] },
  );

  registerTool(
    ['agent_hq_list_workflow_file_versions'],
    'List version history for a workflow file, preserving canonical file identity across replacements.',
    {
      project_id: z.number().int().positive().describe('Project ID that owns the workflow'),
      workflow_id: z.number().int().positive().describe('Workflow ID (legacy workflow_id)'),
      file_id: z.number().int().positive().describe('Workflow file ID'),
    },
    ({ project_id, workflow_id, file_id }) => wrap(() => api.listWorkflowFileVersions(project_id, workflow_id, file_id))(),
    { domain: 'workflow_files', rest_paths: ['/api/v1/projects/:projectId/workflows/:workflowId/files/:fileId/versions'] },
  );

  registerTool(
    ['agent_hq_download_workflow_file'],
    'Download a workflow file as agent-usable base64 content, with UTF-8 text included for text-like MIME types by default.',
    {
      project_id: z.number().int().positive().describe('Project ID that owns the workflow'),
      workflow_id: z.number().int().positive().describe('Workflow ID (legacy workflow_id)'),
      file_id: z.number().int().positive().optional().describe('Workflow file ID'),
      path: z.string().optional().describe('Instead of file_id: the file\'s path in the workflow folder'),
      include_text: z.boolean().optional().describe('Include UTF-8 text when the MIME type is text-like; defaults to true'),
    },
    ({ project_id, workflow_id, file_id, path, include_text }) => wrap(async () => api.downloadWorkflowFile(
      project_id,
      workflow_id,
      file_id ?? (await api.findWorkflowFile(project_id, workflow_id, requirePath(path))).id,
      include_text ?? true,
    ))(),
    { domain: 'workflow_files', rest_paths: ['/api/v1/projects/:projectId/workflows/:workflowId/files/:fileId/download'] },
  );

  registerTool(
    ['agent_hq_upload_workflow_file'],
    'Upload a file to a workflow\'s folder, in a subfolder (created when missing). If that folder already has a file with this name (ignoring case), the upload becomes a new version of that file and the result has new_version=true.',
    {
      project_id: z.number().int().positive().describe('Project ID that owns the workflow'),
      workflow_id: z.number().int().positive().describe('Workflow ID (legacy workflow_id)'),
      filename: z.string().min(1).describe('File name to store; may include folders, e.g. "drafts/plan.md"'),
      folder: z.string().optional().describe('Subfolder to upload into; defaults to the top of the workflow folder'),
      content_base64: z.string().min(1).describe('File content encoded as base64'),
      mime_type: z.string().optional().describe('MIME type; defaults to application/octet-stream'),
      uploaded_by: z.string().optional().describe('Audit/display actor for the upload'),
    },
    ({ project_id, workflow_id, filename, folder, content_base64, mime_type, uploaded_by }) => wrap(() => api.uploadWorkflowFile(project_id, workflow_id, { filename, folder, content_base64, mime_type, uploaded_by }))(),
    { domain: 'workflow_files', rest_paths: ['/api/v1/projects/:projectId/workflows/:workflowId/files'] },
  );

  registerTool(
    ['agent_hq_delete_workflow_file'],
    'Delete a workflow file by project, workflow, and file ID.',
    {
      project_id: z.number().int().positive().describe('Project ID that owns the workflow'),
      workflow_id: z.number().int().positive().describe('Workflow ID (legacy workflow_id)'),
      file_id: z.number().int().positive().describe('Workflow file ID'),
    },
    ({ project_id, workflow_id, file_id }) => wrap(() => api.deleteWorkflowFile(project_id, workflow_id, file_id))(),
    { domain: 'workflow_files', rest_paths: ['/api/v1/projects/:projectId/workflows/:workflowId/files/:fileId'] },
  );

  registerTool(
    ['agent_hq_replace_workflow_file'],
    'Replace the current content for a workflow file in place. The workflow file ID is retained and a new version-history entry is recorded.',
    {
      project_id: z.number().int().positive().describe('Project ID that owns the workflow'),
      workflow_id: z.number().int().positive().describe('Workflow ID (legacy workflow_id)'),
      file_id: z.number().int().positive().describe('Existing workflow file ID to replace'),
      filename: z.string().min(1).describe('Original filename for the replacement file'),
      content_base64: z.string().min(1).describe('Replacement file content encoded as base64'),
      mime_type: z.string().optional().describe('MIME type; defaults to application/octet-stream'),
      uploaded_by: z.string().optional().describe('Audit/display actor for the replacement upload'),
    },
    ({ project_id, workflow_id, file_id, filename, content_base64, mime_type, uploaded_by }) => wrap(() => api.replaceWorkflowFile(project_id, workflow_id, file_id, { filename, content_base64, mime_type, uploaded_by }))(),
    { domain: 'workflow_files', rest_paths: ['/api/v1/projects/:projectId/workflows/:workflowId/files/:fileId'] },
  );

  registerTool(
    ['agent_hq_move_workflow_file'],
    'Rename a workflow file and/or move it to another folder. to_project_files=true moves it out to the project\'s own files; target_workflow_id moves it into another workflow\'s folder of the same project. The file keeps its ID and version history.',
    {
      project_id: z.number().int().positive().describe('Project ID that owns the workflow'),
      workflow_id: z.number().int().positive().describe('Workflow ID the file is in now'),
      file_id: z.number().int().positive().describe('Workflow file ID'),
      name: z.string().optional().describe('New file name'),
      folder: z.string().optional().describe('Destination folder; "" is the top level'),
      to_project_files: z.boolean().optional().describe('Move to the project\'s own files'),
      target_workflow_id: z.number().int().positive().optional().describe('Move into this workflow\'s folder'),
    },
    ({ project_id, workflow_id, file_id, name, folder, to_project_files, target_workflow_id }) => wrap(() => api.moveWorkflowFile(project_id, workflow_id, file_id, {
      ...(name !== undefined ? { name } : {}),
      ...(folder !== undefined ? { folder } : {}),
      ...(to_project_files ? { workflow_id: null } : target_workflow_id !== undefined ? { workflow_id: target_workflow_id } : {}),
    }))(),
    { domain: 'workflow_files', rest_paths: ['/api/v1/projects/:projectId/workflows/:workflowId/files/:fileId'] },
  );
}

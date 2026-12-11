import { Router } from 'express';
import { registerProjectFileRoutes } from './projectFileRoutes';

// A workflow's files are the workflow's folder in its project's file tree, mounted at
// /projects/:projectId/workflows/:workflowId/files.
const router = Router({ mergeParams: true });
registerProjectFileRoutes(router, 'workflow');

export default router;

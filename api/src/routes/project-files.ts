import { Router } from 'express';
import { registerProjectFileRoutes } from './projectFileRoutes';

// The project's own files and folders, mounted at /projects/:id/files.
const router = Router({ mergeParams: true });
registerProjectFileRoutes(router, 'project');

export default router;

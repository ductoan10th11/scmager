import { Router, type NextFunction, type Request, type Response } from 'express';
import {
  getMyConnection,
  getOrganizationSetting,
  listConnections,
  listMyCalls,
  revokeConnection,
  revokeMyConnection,
  updateOrganizationSetting,
} from '../controllers/mcp-connection.controller';
import { requireAuth } from '../middlewares/auth.middleware';
import { createPersonalKey } from '../oauth/personal-key';
import { HttpError } from '../utils/http-error';

/**
 * Mutations need JSON plus `X-Requested-With: ework` (spine Conventions, same
 * rule as the consent API): a cross-site form cannot set either.
 */
export const requireJsonCsrf = (req: Request, _res: Response, next: NextFunction) => {
  if (req.get('x-requested-with') !== 'ework') {
    next(new HttpError(403, 'Thiếu header bảo vệ X-Requested-With.', undefined, 'CSRF_REJECTED'));
    return;
  }
  if (!/^application\/json\s*(;|$)/i.test(req.get('content-type') ?? '')) {
    next(new HttpError(415, 'Yêu cầu phải là application/json.', undefined, 'UNSUPPORTED_MEDIA_TYPE'));
    return;
  }
  next();
};

/** `/api/mcp-connections` (Stories 8.11–8.12, 8.17). */
const router = Router();
router.use(requireAuth);
router.get('/mine', getMyConnection);
router.post('/mine/revoke', requireJsonCsrf, revokeMyConnection);
// Story 8.17: personal MCP key for Claude Code / Claude Desktop, shown once.
router.post('/mine/key', requireJsonCsrf, createPersonalKey);
router.get('/mine/calls', listMyCalls);
router.get('/settings/:organizationId', getOrganizationSetting);
router.put('/settings/:organizationId', requireJsonCsrf, updateOrganizationSetting);
router.get('/', listConnections);
router.post('/:id/revoke', requireJsonCsrf, revokeConnection);
export default router;

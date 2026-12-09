import { Router } from 'express';
import { getAdminConfig, getAdminExtensionVersion, getDocumentFormScoreTable, updateAdminConfig, updateAdminExtensionVersion, updateDocumentFormScoreTable } from '../controllers/config.controller';
import { requireAuth } from '../middlewares/auth.middleware';

const router = Router();
router.use(requireAuth);
router.get('/extension-version', getAdminExtensionVersion);
router.put('/extension-version', updateAdminExtensionVersion);
router.get('/document-form-scores', getDocumentFormScoreTable);
router.put('/document-form-scores', updateDocumentFormScoreTable);
router.route('/:key').get(getAdminConfig).put(updateAdminConfig);

export default router;

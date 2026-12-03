import express, { Router, type NextFunction, type Request, type Response } from 'express';
import { requireAuth } from '../middlewares/auth.middleware';
import { isUnexpectedError, toErrorShape } from '../utils/http-error';
import { authorize } from './authorize';
import { getConsent, postConsent, requireConsentCsrf } from './consent';
import { oauthEnvelope, sendOAuthError } from './http';
import { registerClient } from './register';
import { revokeEndpoint, tokenEndpoint } from './token';

export const OAUTH_BODY_LIMIT = '16kb';

const asyncRoute = (handler: (req: Request, res: Response, next: NextFunction) => Promise<unknown>) =>
  (req: Request, res: Response, next: NextFunction) => {
    handler(req, res, next).catch(next);
  };

/**
 * `/api/oauth/*` (AD-54, AD-58), mounted in `app.ts` before `cors()`,
 * `express.json()` and the API routes, so none of the global middleware
 * (wildcard CORS, 50 MB parsers) applies. Own parsers ≤ 16 KB, no-store and
 * anti-framing headers, HTTPS and Host checks; 404 for everything when
 * `MCP_ENABLED` is not `true`.
 */
export const createOAuthRouter = () => {
  const router = Router();
  router.use(...oauthEnvelope);
  router.use(express.json({ limit: OAUTH_BODY_LIMIT }));
  router.use(express.urlencoded({ limit: OAUTH_BODY_LIMIT, extended: false }));

  router.post('/register', asyncRoute(registerClient));
  router.get('/authorize', asyncRoute(authorize));
  router.post('/token', asyncRoute(tokenEndpoint));
  router.post('/revoke', asyncRoute(revokeEndpoint));

  router.get('/consent/:requestId', requireAuth, getConsent);
  router.post('/consent/:requestId', requireConsentCsrf, requireAuth, postConsent);

  // Anything else under /api/oauth ends here (no CORS preflight answers).
  router.use((req: Request, res: Response) => {
    sendOAuthError(res, 404, 'not_found', 'Không tìm thấy endpoint OAuth.');
  });

  router.use((err: unknown, req: Request, res: Response, next: NextFunction) => {
    if (res.headersSent) {
      next(err);
      return;
    }
    const parserStatus = (err as { status?: number; type?: string } | null)?.type
      ? Number((err as { status?: number }).status) || 400
      : null;
    const isConsent = req.path.startsWith('/consent/');

    if (!isConsent) {
      if (parserStatus) {
        sendOAuthError(res, parserStatus, 'invalid_request', parserStatus === 413 ? 'Yêu cầu quá lớn.' : 'Thân yêu cầu không hợp lệ.');
        return;
      }
      const shape = toErrorShape(err);
      if (isUnexpectedError(err)) console.error('OAuth endpoint error:', { traceId: (req as any).traceId, message: (err as Error)?.message });
      sendOAuthError(res, shape.statusCode >= 500 ? 503 : shape.statusCode, shape.statusCode >= 500 ? 'temporarily_unavailable' : 'invalid_request', shape.statusCode >= 500 ? 'Máy chủ tạm thời không xử lý được yêu cầu.' : shape.message);
      return;
    }

    if (parserStatus) {
      res.status(parserStatus).json({
        error: { code: parserStatus === 413 ? 'PAYLOAD_TOO_LARGE' : 'VALIDATION_ERROR', message: parserStatus === 413 ? 'Yêu cầu quá lớn.' : 'Dữ liệu không hợp lệ.' },
      });
      return;
    }
    const shape = toErrorShape(err);
    if (isUnexpectedError(err)) console.error('OAuth consent error:', { traceId: (req as any).traceId, message: (err as Error)?.message });
    const details = shape.details as { retryAfterSeconds?: number } | undefined;
    if (shape.statusCode === 429 && details?.retryAfterSeconds) res.set('Retry-After', String(details.retryAfterSeconds));
    res.status(shape.statusCode).json({
      error: {
        code: shape.code,
        message: shape.message,
        ...(shape.details !== undefined ? { details: shape.details } : {}),
      },
    });
  });
  return router;
};

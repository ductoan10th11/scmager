import cors from 'cors';
import { Router, type NextFunction, type Request, type Response } from 'express';
import { mcpAuthMetadataRouter } from '@modelcontextprotocol/express';
import { buildOAuthProtectedResourceMetadata, type OAuthMetadata } from '@modelcontextprotocol/server';
import { getOAuthUrls } from '../configs/mcp';
import { oauthEnvelope } from './http';

export const MCP_SCOPES_SUPPORTED = ['mcp'] as const;
export const AS_SCOPES_SUPPORTED = ['mcp', 'offline_access'] as const;

/**
 * The single Authorization Server metadata object (RFC 8414, AD-54). Served
 * only through `mcpAuthMetadataRouter`; nothing else answers
 * `/.well-known/oauth-authorization-server`. Never advertises
 * `client_id_metadata_document_supported` (CIMD is deferred).
 */
export const buildAuthorizationServerMetadata = (): OAuthMetadata => {
  const { issuer } = getOAuthUrls();
  return {
    issuer,
    authorization_endpoint: `${issuer}/api/oauth/authorize`,
    token_endpoint: `${issuer}/api/oauth/token`,
    registration_endpoint: `${issuer}/api/oauth/register`,
    revocation_endpoint: `${issuer}/api/oauth/revoke`,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none'],
    scopes_supported: [...AS_SCOPES_SUPPORTED],
    authorization_response_iss_parameter_supported: true,
  } as OAuthMetadata;
};

const metadataOptions = () => {
  const { mcpUrl } = getOAuthUrls();
  return {
    oauthMetadata: buildAuthorizationServerMetadata(),
    resourceServerUrl: new URL(mcpUrl),
    scopesSupported: [...MCP_SCOPES_SUPPORTED],
  };
};

/** RFC 9728 document for the canonical MCP URL (same object at both PRM paths). */
export const buildProtectedResourceMetadata = () => buildOAuthProtectedResourceMetadata(metadataOptions());

// The SDK router captures its documents at construction; rebuild when the
// configured URLs change (tests, config reload).
let sdkRouter: { key: string; router: Router } | null = null;

const sdkMetadataRouter = (req: Request, res: Response, next: NextFunction) => {
  const { issuer, mcpUrl } = getOAuthUrls();
  const key = `${issuer}|${mcpUrl}`;
  if (!sdkRouter || sdkRouter.key !== key) {
    sdkRouter = { key, router: mcpAuthMetadataRouter(metadataOptions()) };
  }
  sdkRouter.router(req, res, next);
};

/**
 * Discovery routes, mounted at the app root before `cors()` (AD-54):
 * - `/.well-known/oauth-protected-resource/api/mcp` and
 *   `/.well-known/oauth-authorization-server` come from `mcpAuthMetadataRouter`;
 * - `/.well-known/oauth-protected-resource` (root) is served here with the
 *   same document.
 * Active only when `MCP_ENABLED=true`; URLs come from `PUBLIC_BASE_URL` only.
 */
const WELL_KNOWN_PATHS = ['/.well-known/oauth-protected-resource', '/.well-known/oauth-authorization-server'];
const ROOT_PRM_PATH = '/.well-known/oauth-protected-resource';

export const createWellKnownRouter = () => {
  const router = Router();
  router.use(WELL_KNOWN_PATHS, ...oauthEnvelope);
  router.options(ROOT_PRM_PATH, cors());
  router.get(ROOT_PRM_PATH, cors(), (req: Request, res: Response) => {
    res.status(200).json(buildProtectedResourceMetadata());
  });
  router.all(ROOT_PRM_PATH, (req: Request, res: Response) => {
    res.set('Allow', 'GET, OPTIONS');
    res.status(405).json({ error: 'method_not_allowed', error_description: 'Chỉ hỗ trợ GET.' });
  });
  router.use(WELL_KNOWN_PATHS, (req: Request, res: Response, next: NextFunction) => {
    // Sub-mount strips the prefix; the SDK router matches on the full path.
    const url = req.url;
    req.url = req.originalUrl;
    sdkMetadataRouter(req, res, (err?: unknown) => {
      req.url = url;
      next(err as any);
    });
  });
  return router;
};

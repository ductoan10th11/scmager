import { randomBytes } from 'node:crypto';
import { BlockList } from 'node:net';
import type { Request, Response } from 'express';
import { getAllowedCidrs, getRedirectAllowlist, type Cidr } from '../configs/mcp';
import { McpOAuthClientModel } from '../models/mcp-oauth-client.model';
import { HttpError } from '../utils/http-error';
import { clientDisplayName } from '../mcp/untrusted';
import { hitRateLimit, OAUTH_REGISTER_TRUSTED_LIMIT } from '../utils/rate-limit';
import { oauthNow } from './clock';
import { clientIp, rateLimitIpKey, sendOAuthError } from './http';

export const MAX_CLIENT_NAME_LENGTH = 64;
export const MAX_REDIRECT_URIS = 2;
const ALLOWED_GRANT_TYPES = ['authorization_code', 'refresh_token'];

let cidrCache: { key: string; list: BlockList | null } | null = null;

const allowedCidrList = (): BlockList | null => {
  const key = process.env.MCP_ALLOWED_CIDRS ?? '';
  if (cidrCache && cidrCache.key === key) return cidrCache.list;
  const cidrs: Cidr[] = getAllowedCidrs();
  let list: BlockList | null = null;
  if (cidrs.length) {
    list = new BlockList();
    for (const cidr of cidrs) list.addSubnet(cidr.address, cidr.prefix, cidr.family);
  }
  cidrCache = { key, list };
  return list;
};

/** True when `MCP_ALLOWED_CIDRS` is unset (no restriction) or contains `ip`. */
export const isIpInAllowedCidrs = (ip: string): { configured: boolean; inside: boolean } => {
  const list = allowedCidrList();
  if (!list) return { configured: false, inside: false };
  const family = ip.includes(':') ? 'ipv6' : 'ipv4';
  try {
    return { configured: true, inside: list.check(ip, family) };
  } catch {
    return { configured: true, inside: false };
  }
};

/** Exact string match against the allowlist; also refuses fragments and non-HTTPS. */
export const isAllowedRedirectUri = (value: unknown, allowlist = getRedirectAllowlist()): value is string => {
  if (typeof value !== 'string' || !value || value.includes('#')) return false;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol !== 'https:') return false;
  return allowlist.includes(value);
};

const invalidMetadata = (res: Response, description: string) =>
  sendOAuthError(res, 400, 'invalid_client_metadata', description);

/**
 * `POST /api/oauth/register` — RFC 7591 dynamic registration of a public
 * client (AD-54). `redirect_uris` must match `OAUTH_REDIRECT_ALLOWLIST`
 * exactly; every URL field other than `redirect_uris` is ignored and never
 * stored. Rate limited per IP (`oauth-register`, fail closed).
 */
export const registerClient = async (req: Request, res: Response) => {
  const ip = clientIp(req);
  const cidr = isIpInAllowedCidrs(ip);
  if (cidr.configured && !cidr.inside) {
    sendOAuthError(res, 403, 'access_denied', 'Địa chỉ nguồn không được phép đăng ký client.');
    return;
  }

  try {
    const now = oauthNow().getTime();
    const rate = await hitRateLimit('oauth-register', rateLimitIpKey(ip), cidr.inside ? { limit: OAUTH_REGISTER_TRUSTED_LIMIT, now } : { now });
    if (!rate.allowed) {
      res.set('Retry-After', String(rate.retryAfterSeconds));
      sendOAuthError(res, 429, 'too_many_requests', 'Quá nhiều yêu cầu đăng ký. Vui lòng thử lại sau.');
      return;
    }
  } catch (error) {
    const status = error instanceof HttpError ? error.statusCode : 503;
    sendOAuthError(res, status, 'temporarily_unavailable', 'Không kiểm tra được giới hạn tần suất. Vui lòng thử lại sau.');
    return;
  }

  if (!req.is('application/json')) {
    invalidMetadata(res, 'Yêu cầu đăng ký phải là application/json.');
    return;
  }
  const body = req.body;
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    invalidMetadata(res, 'Thân yêu cầu không hợp lệ.');
    return;
  }

  const redirectUris = body.redirect_uris;
  if (!Array.isArray(redirectUris) || redirectUris.length < 1 || redirectUris.length > MAX_REDIRECT_URIS) {
    sendOAuthError(res, 400, 'invalid_redirect_uri', `redirect_uris phải có từ 1 đến ${MAX_REDIRECT_URIS} địa chỉ.`);
    return;
  }
  const allowlist = getRedirectAllowlist();
  if (!redirectUris.every((uri: unknown) => isAllowedRedirectUri(uri, allowlist))) {
    sendOAuthError(res, 400, 'invalid_redirect_uri', 'redirect_uri không thuộc danh sách được phép.');
    return;
  }

  if (body.token_endpoint_auth_method !== undefined && body.token_endpoint_auth_method !== 'none') {
    invalidMetadata(res, 'Chỉ hỗ trợ client công khai (token_endpoint_auth_method = none).');
    return;
  }
  if (body.grant_types !== undefined
    && (!Array.isArray(body.grant_types) || !body.grant_types.every((type: unknown) => ALLOWED_GRANT_TYPES.includes(type as string)))) {
    invalidMetadata(res, 'grant_types không được hỗ trợ.');
    return;
  }
  if (body.response_types !== undefined
    && (!Array.isArray(body.response_types) || !body.response_types.every((type: unknown) => type === 'code'))) {
    invalidMetadata(res, 'response_types chỉ hỗ trợ code.');
    return;
  }
  let clientName: string | null = null;
  if (body.client_name !== undefined && body.client_name !== null) {
    if (typeof body.client_name !== 'string' || body.client_name.trim().length > MAX_CLIENT_NAME_LENGTH) {
      invalidMetadata(res, `client_name tối đa ${MAX_CLIENT_NAME_LENGTH} ký tự.`);
      return;
    }
    // Review M4: stored only as a sanitised display name (no URL/email/IP/invisible characters).
    clientName = clientDisplayName(body.client_name);
  }

  const clientId = `ewk_client_${randomBytes(18).toString('base64url')}`;
  const client: any = await McpOAuthClientModel.create({
    clientId,
    clientName,
    redirectUris: [...new Set(redirectUris as string[])],
    tokenEndpointAuthMethod: 'none',
  });

  res.status(201).json({
    client_id: client.clientId,
    client_id_issued_at: Math.floor(new Date(client.createdAt).getTime() / 1000),
    ...(client.clientName ? { client_name: client.clientName } : {}),
    redirect_uris: client.redirectUris,
    grant_types: ALLOWED_GRANT_TYPES,
    response_types: ['code'],
    token_endpoint_auth_method: 'none',
  });
};

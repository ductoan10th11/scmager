import type { NextFunction, Request, Response } from 'express';
import { isIP } from 'node:net';
import { validateHostHeader } from '@modelcontextprotocol/server';
import { getOAuthUrls, isMcpEnabled } from '../configs/mcp';

/**
 * Transport envelope shared by `/api/oauth/*` and `/.well-known/oauth-*`
 * (AD-54, AD-58): kill switch, no-store and anti-framing headers, HTTPS and a
 * Host header equal to the `PUBLIC_BASE_URL` host.
 */

/** RFC 6749 error body (AD-50 for OAuth endpoints). */
export const sendOAuthError = (res: Response, status: number, error: string, description?: string) => {
  res.status(status).json({ error, ...(description ? { error_description: description } : {}) });
};

/**
 * MCP off: answers the app's plain 404 here, for every method (an OPTIONS
 * preflight must not fall through to the global CORS, review L1).
 */
export const requireMcpEnabled = (req: Request, res: Response, next: NextFunction) => {
  if (!isMcpEnabled()) {
    res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Route not found.' } });
    return;
  }
  next();
};

export const OAUTH_SECURITY_HEADERS: Record<string, string> = {
  'Cache-Control': 'no-store',
  Pragma: 'no-cache',
  'Content-Security-Policy': "frame-ancestors 'none'",
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
};

export const oauthSecurityHeaders = (req: Request, res: Response, next: NextFunction) => {
  res.set(OAUTH_SECURITY_HEADERS);
  next();
};

/** The Host header must name the `PUBLIC_BASE_URL` host (port-agnostic); 403 otherwise. */
export const requirePublicHost = (req: Request, res: Response, next: NextFunction) => {
  let hostname: string;
  try {
    hostname = getOAuthUrls().publicHostname;
  } catch {
    sendOAuthError(res, 503, 'temporarily_unavailable', 'Máy chủ chưa cấu hình PUBLIC_BASE_URL.');
    return;
  }
  const result = validateHostHeader(req.headers.host, [hostname]);
  if (!result.ok) {
    sendOAuthError(res, 403, 'invalid_request', 'Tên miền truy cập không hợp lệ.');
    return;
  }
  next();
};

/** HTTPS only; behind a proxy this relies on `trust proxy` (`TRUST_PROXY`, `TRUST_PROXY_HOPS`). */
export const requireSecure = (req: Request, res: Response, next: NextFunction) => {
  if (!req.secure) {
    sendOAuthError(res, 403, 'invalid_request', 'Chỉ chấp nhận kết nối HTTPS.');
    return;
  }
  next();
};

export const oauthEnvelope = [requireMcpEnabled, oauthSecurityHeaders, requirePublicHost, requireSecure];

/** Client IP after `trust proxy`; IPv4-mapped IPv6 is reduced to IPv4. */
export const clientIp = (req: Request): string => {
  const ip = req.ip || req.socket?.remoteAddress || 'unknown';
  return ip.startsWith('::ffff:') && ip.includes('.') ? ip.slice(7) : ip;
};

/**
 * Rate-limit subject for an address: IPv4 as is, IPv6 reduced to its /64
 * (one subscriber usually holds a whole /64, review M1).
 */
export const rateLimitIpKey = (ip: string): string => {
  const address = ip.split('%')[0]!;
  if (isIP(address) !== 6) return ip;
  let groups: string[];
  const [head, tail] = address.split('::');
  const toGroups = (part: string | undefined) => (part ? part.split(':') : []).flatMap((group) => {
    if (!group.includes('.')) return [group];
    const octets = group.split('.').map(Number); // embedded IPv4 tail
    return [((octets[0]! << 8) | octets[1]!).toString(16), ((octets[2]! << 8) | octets[3]!).toString(16)];
  });
  if (tail === undefined) {
    groups = toGroups(head);
  } else {
    const left = toGroups(head);
    const right = toGroups(tail);
    groups = [...left, ...Array(8 - left.length - right.length).fill('0'), ...right];
  }
  return `${groups.slice(0, 4).map((group) => parseInt(group, 16).toString(16)).join(':')}::/64`;
};

/** `clientIp` as a rate-limit subject (IPv6 per /64). */
export const clientRateKey = (req: Request): string => rateLimitIpKey(clientIp(req));

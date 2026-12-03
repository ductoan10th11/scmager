/**
 * MCP configuration. Read lazily from env so that importing this module never
 * fails; startup calls `assertMcpConfig()` (through `assertRuntimeConfig`).
 *
 * Env:
 * - `MCP_ENABLED`: `true` turns the MCP layer on (default off).
 * - `MCP_TOKEN_PEPPER`: current HMAC pepper for codes, tokens and request ids,
 *   at least 32 characters. Required when `MCP_ENABLED=true`.
 * - `MCP_TOKEN_PEPPER_VERSION`: positive integer version of that pepper (default 1).
 * - `MCP_TOKEN_PEPPER_PREVIOUS`: optional, comma-separated `version:pepper`
 *   entries kept during rotation so hashes made with an older pepper still verify.
 * - `PUBLIC_BASE_URL`: public HTTPS origin of eWork, e.g. `https://ework.example.vn`
 *   (no path, query or fragment). Issuer = this origin; MCP resource =
 *   `<origin>/api/mcp`. Never derived from request headers. Required when
 *   `MCP_ENABLED=true`.
 * - `OAUTH_REDIRECT_ALLOWLIST`: optional, comma-separated exact HTTPS redirect
 *   URIs accepted by dynamic client registration. Default: the Claude callbacks
 *   `https://claude.ai/api/mcp/auth_callback,https://claude.com/api/mcp/auth_callback`.
 * - `TRUST_PROXY`: comma-separated Express trust-proxy address list: the names
 *   `loopback`, `linklocal`, `uniquelocal`, IP addresses or `address/prefix`
 *   CIDRs, or `none`. Default `loopback`. `X-Forwarded-For`/`-Proto` are only
 *   believed from a peer in this list (a direct client elsewhere is seen as
 *   itself, over HTTP). Behind Docker the host Nginx reaches the container from
 *   the bridge gateway, e.g. `TRUST_PROXY=loopback,172.18.0.1` (use the
 *   gateway of the compose network; keep the published port on 127.0.0.1).
 * - `TRUST_PROXY_HOPS`: optional integer 0–10, extra cap on how many trusted
 *   proxies are walked (`0` = trust nothing). Only valid together with an
 *   explicit `TRUST_PROXY`: a hop count alone used to trust any peer, so
 *   startup refuses `TRUST_PROXY_HOPS>0` without `TRUST_PROXY`.
 *   Behind a CDN that terminates TLS in front of Nginx (e.g. Cloudflare), the
 *   client address is only right when Nginx restores it (`real_ip`) or the CDN
 *   ranges are listed here too; check with smoke 8.DP-E2E-001.
 * - `MCP_ALLOWED_CIDRS`: optional, comma-separated IPv4/IPv6 CIDRs (Anthropic
 *   egress `160.79.104.0/21`). When set, `/api/oauth/register`,
 *   `/api/oauth/token` and `/api/mcp` only accept those addresses;
 *   register gets the higher `oauth-register` limit (AD-44, AD-47).
 * - `MCP_WAVE`: `1` (default) or `2`; tools with `wave <= MCP_WAVE` are served.
 *   Must be identical on every API instance (AD-57).
 * - `MCP_ALLOWED_ORIGINS`: optional, comma-separated origins
 *   (`https://host[:port]`) allowed in the `Origin` header of `/api/mcp`.
 *   A request without `Origin` is always allowed (Claude calls server-side);
 *   unset → every request that carries an `Origin` is refused (AD-47).
 * - `MCP_CURSOR_SECRET`: HMAC key (at least 32 characters) signing list
 *   cursors (AD-51). Required when `MCP_ENABLED=true`.
 *
 * Deployment (Story 8.16): every variable above is passed to the `api` and
 * `worker` services by `docker-compose.yml`; placeholders and how to compute
 * `TRUST_PROXY` are in `apps/api/.env.mcp.example`. At startup the API logs
 * one line from `describeMcpStartup` (no secrets).
 */

import { BlockList, isIP } from 'node:net';

export const MIN_PEPPER_LENGTH = 32;

export type McpConfig = {
  enabled: boolean;
  pepperVersion: number;
  /** version → pepper; contains the current version when a pepper is set. */
  peppers: Map<number, string>;
};

export const isMcpEnabled = (env: NodeJS.ProcessEnv = process.env) => env.MCP_ENABLED === 'true';

const parseVersion = (raw: string | undefined, name: string): number => {
  if (raw === undefined || raw.trim() === '') return 1;
  if (!/^\d+$/.test(raw.trim()) || Number(raw) < 1) throw new Error(`${name} must be a positive integer.`);
  return Number(raw);
};

const assertPepper = (value: string, name: string) => {
  if (value.length < MIN_PEPPER_LENGTH) throw new Error(`${name} must be at least ${MIN_PEPPER_LENGTH} characters.`);
};

export const getMcpConfig = (env: NodeJS.ProcessEnv = process.env): McpConfig => {
  const enabled = isMcpEnabled(env);
  const pepperVersion = parseVersion(env.MCP_TOKEN_PEPPER_VERSION, 'MCP_TOKEN_PEPPER_VERSION');
  const peppers = new Map<number, string>();

  for (const entry of (env.MCP_TOKEN_PEPPER_PREVIOUS ?? '').split(',').map((item) => item.trim()).filter(Boolean)) {
    const separator = entry.indexOf(':');
    if (separator < 1) throw new Error('MCP_TOKEN_PEPPER_PREVIOUS entries must be version:pepper.');
    const version = parseVersion(entry.slice(0, separator), 'MCP_TOKEN_PEPPER_PREVIOUS version');
    const pepper = entry.slice(separator + 1);
    assertPepper(pepper, 'MCP_TOKEN_PEPPER_PREVIOUS pepper');
    if (version === pepperVersion) throw new Error('MCP_TOKEN_PEPPER_PREVIOUS must not repeat the current version.');
    peppers.set(version, pepper);
  }

  const current = env.MCP_TOKEN_PEPPER?.trim();
  if (current) {
    assertPepper(current, 'MCP_TOKEN_PEPPER');
    peppers.set(pepperVersion, current);
  }

  return { enabled, pepperVersion, peppers };
};

/** Fails startup when MCP is enabled without its secrets. */
export const assertMcpConfig = (env: NodeJS.ProcessEnv = process.env): McpConfig => {
  const config = getMcpConfig(env);
  if (config.enabled && !config.peppers.has(config.pepperVersion)) {
    throw new Error('MCP_TOKEN_PEPPER is required when MCP_ENABLED=true.');
  }
  if (config.enabled || env.MCP_CURSOR_SECRET) parseCursorSecret(env.MCP_CURSOR_SECRET);
  assertOAuthConfig(env);
  return config;
};

/** `MCP_CURSOR_SECRET` (AD-51): at least 32 characters. */
export const parseCursorSecret = (raw: string | undefined): string => {
  const value = raw?.trim();
  if (!value) throw new Error('MCP_CURSOR_SECRET is required when MCP_ENABLED=true.');
  assertPepper(value, 'MCP_CURSOR_SECRET');
  return value;
};

// ---------------------------------------------------------------------------
// OAuth / transport settings (Stories 8.3–8.4)
// ---------------------------------------------------------------------------

export const DEFAULT_OAUTH_REDIRECT_ALLOWLIST = [
  'https://claude.ai/api/mcp/auth_callback',
  'https://claude.com/api/mcp/auth_callback',
] as const;

export const MAX_TRUST_PROXY_HOPS = 10;

export type OAuthUrls = {
  /** `https://<host>`; also the `iss` value of every authorization response. */
  issuer: string;
  /** Canonical MCP resource `https://<host>/api/mcp`. */
  mcpUrl: string;
  /** Hostname (no port) accepted in the Host header. */
  publicHostname: string;
};

/**
 * Parses `PUBLIC_BASE_URL` into the canonical issuer and MCP URL: lowercase,
 * HTTPS, no default port, no path/query/fragment/credentials.
 */
export const parsePublicBaseUrl = (raw: string | undefined): OAuthUrls => {
  const value = raw?.trim();
  if (!value) throw new Error('PUBLIC_BASE_URL is required when MCP_ENABLED=true.');
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error('PUBLIC_BASE_URL must be an absolute URL.');
  }
  if (url.protocol !== 'https:') throw new Error('PUBLIC_BASE_URL must use https.');
  if (url.username || url.password) throw new Error('PUBLIC_BASE_URL must not contain credentials.');
  if (url.search || url.hash || value.includes('#') || value.includes('?')) {
    throw new Error('PUBLIC_BASE_URL must not contain a query or fragment.');
  }
  if (url.pathname !== '/') throw new Error('PUBLIC_BASE_URL must be an origin without a path.');
  const issuer = url.origin.toLowerCase();
  return { issuer, mcpUrl: `${issuer}/api/mcp`, publicHostname: url.hostname.toLowerCase() };
};

/** Exact redirect URIs accepted by DCR; each must be HTTPS without a fragment. */
export const parseRedirectAllowlist = (raw: string | undefined): string[] => {
  const entries = (raw ?? '').split(',').map((item) => item.trim()).filter(Boolean);
  const list = entries.length ? entries : [...DEFAULT_OAUTH_REDIRECT_ALLOWLIST];
  for (const entry of list) {
    let url: URL;
    try {
      url = new URL(entry);
    } catch {
      throw new Error('OAUTH_REDIRECT_ALLOWLIST entries must be absolute URLs.');
    }
    if (url.protocol !== 'https:') throw new Error('OAUTH_REDIRECT_ALLOWLIST entries must use https.');
    if (entry.includes('#')) throw new Error('OAUTH_REDIRECT_ALLOWLIST entries must not contain a fragment.');
  }
  return [...new Set(list)];
};

/** `TRUST_PROXY_HOPS`: unset → null (no cap); otherwise an integer 0–10 (`true` is refused). */
export const parseTrustProxyHops = (raw: string | undefined): number | null => {
  if (raw === undefined || raw.trim() === '') return null;
  const value = raw.trim();
  if (!/^\d+$/.test(value) || Number(value) > MAX_TRUST_PROXY_HOPS) {
    throw new Error(`TRUST_PROXY_HOPS must be an integer between 0 and ${MAX_TRUST_PROXY_HOPS}.`);
  }
  return Number(value);
};

export type Cidr = { address: string; prefix: number; family: 'ipv4' | 'ipv6' };

/** `MCP_ALLOWED_CIDRS`: optional comma-separated `address/prefix` list. */
export const parseAllowedCidrs = (raw: string | undefined): Cidr[] => {
  return (raw ?? '').split(',').map((item) => item.trim()).filter(Boolean).map((entry) => {
    const [address, prefixRaw, extra] = entry.split('/');
    const version = isIP(address ?? '');
    const max = version === 4 ? 32 : 128;
    if (!version || extra !== undefined || !prefixRaw || !/^\d+$/.test(prefixRaw) || Number(prefixRaw) > max) {
      throw new Error('MCP_ALLOWED_CIDRS entries must be address/prefix CIDRs.');
    }
    return { address: address!, prefix: Number(prefixRaw), family: version === 4 ? 'ipv4' : 'ipv6' };
  });
};

export const getOAuthUrls = (env: NodeJS.ProcessEnv = process.env): OAuthUrls => parsePublicBaseUrl(env.PUBLIC_BASE_URL);
export const getRedirectAllowlist = (env: NodeJS.ProcessEnv = process.env): string[] =>
  parseRedirectAllowlist(env.OAUTH_REDIRECT_ALLOWLIST);
export const getAllowedCidrs = (env: NodeJS.ProcessEnv = process.env): Cidr[] => parseAllowedCidrs(env.MCP_ALLOWED_CIDRS);

export const DEFAULT_TRUST_PROXY = 'loopback';

// Express/proxy-addr names accepted in `TRUST_PROXY`.
const TRUST_PROXY_NAMES: Record<string, string[]> = {
  loopback: ['127.0.0.0/8', '::1/128'],
  linklocal: ['169.254.0.0/16', 'fe80::/10'],
  uniquelocal: ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', 'fc00::/7'],
};

const toCidr = (entry: string): Cidr | null => {
  const [address, prefixRaw, extra] = entry.split('/');
  const version = isIP(address ?? '');
  if (!version || extra !== undefined) return null;
  const max = version === 4 ? 32 : 128;
  if (prefixRaw !== undefined && (!/^\d+$/.test(prefixRaw) || Number(prefixRaw) > max)) return null;
  return { address: address!, prefix: prefixRaw === undefined ? max : Number(prefixRaw), family: version === 4 ? 'ipv4' : 'ipv6' };
};

/** `TRUST_PROXY`: unset → `loopback`; `none` → trust nothing; otherwise names, IPs or CIDRs. */
export const parseTrustProxy = (raw: string | undefined): Cidr[] => {
  const entries = (raw ?? '').split(',').map((item) => item.trim().toLowerCase()).filter(Boolean);
  const list = entries.length ? entries : [DEFAULT_TRUST_PROXY];
  if (list.length === 1 && list[0] === 'none') return [];
  return list.flatMap((entry) => {
    const cidrs = (TRUST_PROXY_NAMES[entry] ?? [entry]).map(toCidr);
    if (cidrs.some((cidr) => !cidr)) {
      throw new Error('TRUST_PROXY entries must be loopback, linklocal, uniquelocal, an IP address or address/prefix (or exactly none).');
    }
    return cidrs as Cidr[];
  });
};

export type TrustProxyConfig = { cidrs: Cidr[]; hops: number | null };

/** Both trust variables; a hop count without an explicit address list is refused (H2). */
export const parseTrustProxyConfig = (env: NodeJS.ProcessEnv = process.env): TrustProxyConfig => {
  const hops = parseTrustProxyHops(env.TRUST_PROXY_HOPS);
  if (hops !== null && hops > 0 && !env.TRUST_PROXY?.trim()) {
    throw new Error('TRUST_PROXY_HOPS requires TRUST_PROXY (proxy address list, e.g. loopback,172.18.0.1): a hop count alone would trust any client.');
  }
  return { cidrs: parseTrustProxy(env.TRUST_PROXY), hops };
};

let trustProxyCache: { key: string; list: BlockList | null; hops: number | null } | null = null;

const trustProxyState = (env: NodeJS.ProcessEnv) => {
  const key = `${env.TRUST_PROXY ?? ''}|${env.TRUST_PROXY_HOPS ?? ''}`;
  if (trustProxyCache && trustProxyCache.key === key) return trustProxyCache;
  let list: BlockList | null = null;
  let hops: number | null = 0;
  try {
    const config = parseTrustProxyConfig(env);
    hops = config.hops;
    if (config.cidrs.length) {
      list = new BlockList();
      for (const cidr of config.cidrs) list.addSubnet(cidr.address, cidr.prefix, cidr.family);
    }
  } catch {
    list = null; // invalid settings (refused at startup) trust nothing
  }
  trustProxyCache = { key, list, hops };
  return trustProxyCache;
};

/**
 * Express `trust proxy` function (AD-47): the peer at `hop` is believed only
 * when its address is in `TRUST_PROXY` and, if set, `hop < TRUST_PROXY_HOPS`.
 */
export const isTrustedProxy = (address: string, hop: number, env: NodeJS.ProcessEnv = process.env): boolean => {
  const { list, hops } = trustProxyState(env);
  if (!list || (hops !== null && hop >= hops)) return false;
  let ip = String(address ?? '').split('%')[0]!;
  if (ip.toLowerCase().startsWith('::ffff:') && isIP(ip.slice(7)) === 4) ip = ip.slice(7);
  const version = isIP(ip);
  if (!version) return false;
  return list.check(ip, version === 4 ? 'ipv4' : 'ipv6');
};

export const MCP_WAVES = [1, 2] as const;
export type McpWave = (typeof MCP_WAVES)[number];

/** `MCP_WAVE`: unset → 1; otherwise exactly `1` or `2`. */
export const parseMcpWave = (raw: string | undefined): McpWave => {
  if (raw === undefined || raw.trim() === '') return 1;
  const value = raw.trim();
  if (value !== '1' && value !== '2') throw new Error('MCP_WAVE must be 1 or 2.');
  return Number(value) as McpWave;
};

/** Current wave; an invalid value counts as 1 here (startup already refused it). */
export const getMcpWave = (env: NodeJS.ProcessEnv = process.env): McpWave => {
  try {
    return parseMcpWave(env.MCP_WAVE);
  } catch {
    return 1;
  }
};

/** `MCP_ALLOWED_ORIGINS`: comma-separated `http(s)://host[:port]` origins, normalised (lowercase, no default port). */
export const parseAllowedOrigins = (raw: string | undefined): string[] => {
  const entries = (raw ?? '').split(',').map((item) => item.trim()).filter(Boolean);
  return [...new Set(entries.map((entry) => {
    let url: URL;
    try {
      url = new URL(entry);
    } catch {
      throw new Error('MCP_ALLOWED_ORIGINS entries must be absolute origins.');
    }
    if (!['https:', 'http:'].includes(url.protocol) || url.origin.toLowerCase() !== entry.replace(/\/$/, '').toLowerCase()) {
      throw new Error('MCP_ALLOWED_ORIGINS entries must be origins without path, query or fragment.');
    }
    return url.origin.toLowerCase();
  }))];
};

let allowedOriginsCache: { raw: string | undefined; list: string[] } | null = null;

/** Current origin allowlist; an invalid value counts as empty (startup already refused it). */
export const getAllowedOrigins = (env: NodeJS.ProcessEnv = process.env): string[] => {
  const raw = env.MCP_ALLOWED_ORIGINS;
  if (allowedOriginsCache && allowedOriginsCache.raw === raw) return allowedOriginsCache.list;
  let list: string[] = [];
  try {
    list = parseAllowedOrigins(raw);
  } catch {
    list = [];
  }
  allowedOriginsCache = { raw, list };
  return list;
};

/** Validates every OAuth/transport variable; part of `assertMcpConfig`. */
export const assertOAuthConfig = (env: NodeJS.ProcessEnv = process.env) => {
  parseMcpWave(env.MCP_WAVE);
  parseAllowedOrigins(env.MCP_ALLOWED_ORIGINS);
  parseTrustProxyConfig(env);
  parseAllowedCidrs(env.MCP_ALLOWED_CIDRS);
  parseRedirectAllowlist(env.OAUTH_REDIRECT_ALLOWLIST);
  if (isMcpEnabled(env) || env.PUBLIC_BASE_URL?.trim()) parsePublicBaseUrl(env.PUBLIC_BASE_URL);
};

/** What `describeMcpStartup` needs from a registry entry. */
export type StartupToolInfo = { mode: string; wave: number; confirmAction?: boolean };

const describeOr = (read: () => string, fallback: string): string => {
  try {
    return read();
  } catch {
    return fallback;
  }
};

/**
 * One startup log line about MCP (Story 8.16), without secrets: enabled flag,
 * wave, public host, tool counts by mode for the served wave, trusted proxies
 * and how many CIDRs/origins are allowed. Never throws.
 */
export const describeMcpStartup = (tools: readonly StartupToolInfo[], env: NodeJS.ProcessEnv = process.env): string => {
  const wave = getMcpWave(env);
  const host = env.PUBLIC_BASE_URL?.trim()
    ? describeOr(() => parsePublicBaseUrl(env.PUBLIC_BASE_URL).publicHostname, 'invalid')
    : 'unset';
  const counts = { read: 0, direct: 0, confirm: 0, confirm_action: 0 };
  for (const tool of tools) {
    if (tool.wave > wave) continue;
    if (tool.mode === 'confirm' && tool.confirmAction) counts.confirm_action += 1;
    else if (tool.mode === 'read' || tool.mode === 'direct' || tool.mode === 'confirm') counts[tool.mode] += 1;
  }
  const served = counts.read + counts.direct + counts.confirm + counts.confirm_action;
  const trustProxy = env.TRUST_PROXY?.trim() || `${DEFAULT_TRUST_PROXY}(default)`;
  const hops = describeOr(() => String(parseTrustProxyHops(env.TRUST_PROXY_HOPS) ?? 'unset'), 'invalid');
  const cidrs = describeOr(() => String(parseAllowedCidrs(env.MCP_ALLOWED_CIDRS).length), 'invalid');
  const origins = describeOr(() => String(parseAllowedOrigins(env.MCP_ALLOWED_ORIGINS).length), 'invalid');
  return `[mcp] enabled=${isMcpEnabled(env)} wave=${wave} publicHost=${host} tools=${served}`
    + ` (read=${counts.read} direct=${counts.direct} confirm=${counts.confirm} confirm_action=${counts.confirm_action})`
    + ` trustProxy=${trustProxy} trustProxyHops=${hops} allowedCidrs=${cidrs} allowedOrigins=${origins}`;
};

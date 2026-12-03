import { randomUUID } from 'node:crypto';
import express, { Router, type NextFunction, type Request, type Response } from 'express';
import { requireBearerAuth } from '@modelcontextprotocol/express';
import { toNodeHandler } from '@modelcontextprotocol/node';
import { createMcpHandler, getOAuthProtectedResourceMetadataUrl } from '@modelcontextprotocol/server';
import { getAllowedOrigins, getMcpWave, getOAuthUrls, isMcpEnabled } from '../configs/mcp';
import { clientIp } from '../oauth/http';
import { isIpInAllowedCidrs } from '../oauth/register';
import { recordAuthFailure, verifyMcpAccessToken, type McpAuthExtra } from '../oauth/verifier';
import { isMcpEnabledForOrganization } from '../services/mcp-org-setting.service';
import { HttpError } from '../utils/http-error';
import { hitRateLimit, RATE_LIMITED_MESSAGE, type RateScope } from '../utils/rate-limit';
import { runWithRequestContext, type RequestContext } from '../utils/request-context';
import { attachCallState, finishCall, markOutcome, redactArgs, type CallState } from './call-log';
import { findTool, rateScopeOfTool, TOOL_REGISTRY, validateRegistry, type ToolDefinition } from './registry';
import { createMcpServerFactory } from './server';
import { checkWaveGate, SERVICE_READINESS, type ServiceReadiness } from './service-readiness';

/** 1 MiB for the router's JSON parser and both SDK body limits (AD-47). */
export const MCP_MAX_BODY_BYTES = 1024 * 1024;

const RPC_PARSE_ERROR = -32700;
const RPC_INVALID_REQUEST = -32600;
const RPC_SERVER_ERROR = -32000;

type McpLocals = { context: RequestContext; call: CallState };
const locals = (res: Response) => res.locals as unknown as McpLocals;

const rpcId = (body: unknown) => {
  const id = (body as { id?: unknown } | null | undefined)?.id;
  return typeof id === 'string' || typeof id === 'number' ? id : null;
};

/**
 * Transport refusals before dispatch: JSON-RPC error body whose `data` carries
 * the shared shape `{statusCode, code, message}` (AD-50).
 */
const sendRpcError = (
  req: Request,
  res: Response,
  status: number,
  code: string,
  message: string,
  rpcCode = RPC_SERVER_ERROR,
) => {
  res.set('Cache-Control', 'no-store');
  res.status(status).json({
    jsonrpc: '2.0',
    id: rpcId(req.body),
    error: { code: rpcCode, message, data: { statusCode: status, code, message } },
  });
};

/** `MCP_ENABLED` is read per request: when off the endpoint answers 403 and nothing else runs (AD-48). */
const requireMcpEnabled = (req: Request, res: Response, next: NextFunction) => {
  if (!isMcpEnabled()) {
    sendRpcError(req, res, 403, 'MCP_DISABLED', 'Kết nối MCP đang tắt trên hệ thống eWork.');
    return;
  }
  next();
};

/** Endpoint of an API started with MCP off and a refused wave gate: 403 while off, 503 if MCP is turned on without a restart. */
const gateRefusedRouter = () => {
  const router = Router();
  router.use(requireMcpEnabled);
  router.use((req: Request, res: Response) => {
    sendRpcError(req, res, 503, 'MCP_GATE_REFUSED', 'Kết nối MCP chưa sẵn sàng trên hệ thống eWork (cổng đợt từ chối khi khởi động).');
  });
  return router;
};

/** `als.run` with `{via: 'mcp'}` before authentication (AD-45) and the call-log hook (AD-46). */
const openRequestContext = (req: Request, res: Response, next: NextFunction) => {
  const traceId: string = (req as any).traceId ?? randomUUID();
  const context: RequestContext = { via: 'mcp', actorId: null, traceId };
  const call = attachCallState(context, {
    startedAt: Date.now(),
    ip: clientIp(req),
    traceId,
    method: null,
    tool: null,
  });
  Object.assign(res.locals, { context, call } satisfies McpLocals);
  res.once('finish', () => finishCall(call, res.statusCode));
  // `close` without `finish`: the client went away while the request was still running (review M1).
  res.once('close', () => finishCall(call, res.statusCode, { clientClosed: !res.writableFinished }));
  runWithRequestContext(context, () => next());
};

/** A declared length over the limit is refused before reading the body, whatever its type. */
const rejectOversized = (req: Request, res: Response, next: NextFunction) => {
  const declared = Number(req.headers['content-length']);
  if (Number.isFinite(declared) && declared > MCP_MAX_BODY_BYTES) {
    res.set('Connection', 'close');
    sendRpcError(req, res, 413, 'PAYLOAD_TOO_LARGE', 'Yêu cầu quá lớn (tối đa 1 MiB).', RPC_INVALID_REQUEST);
    return;
  }
  next();
};

const jsonParser = express.json({ limit: MCP_MAX_BODY_BYTES, type: ['application/json', 'application/*+json'] });

/** Records the JSON-RPC method and tool name for the call log and the rate limit. */
const readRpcShape = (tools: readonly ToolDefinition[]) => (req: Request, res: Response, next: NextFunction) => {
  if (Array.isArray(req.body)) {
    sendRpcError(req, res, 400, 'BATCH_NOT_SUPPORTED', 'Không hỗ trợ JSON-RPC batch.', RPC_INVALID_REQUEST);
    return;
  }
  const body = req.body as { method?: unknown; params?: { name?: unknown; arguments?: unknown } } | undefined;
  const { call, context } = locals(res);
  if (body && typeof body === 'object' && typeof body.method === 'string') {
    call.method = body.method.slice(0, 100);
    if (body.method === 'tools/call' && typeof body.params?.name === 'string') {
      const name = body.params.name.slice(0, 64);
      const tool = findTool(name, tools);
      call.tool = name;
      call.args = tool ? redactArgs(body.params.arguments, tool.redact) : null;
      context.tool = name;
    }
  }
  next();
};

/** `Origin` must be in `MCP_ALLOWED_ORIGINS` when present; a request without it passes (AD-47). */
const checkOrigin = (req: Request, res: Response, next: NextFunction) => {
  const origin = req.headers.origin;
  if (origin === undefined) {
    next();
    return;
  }
  let normalized: string | null = null;
  try {
    normalized = new URL(origin).origin.toLowerCase();
  } catch {
    normalized = null;
  }
  if (!normalized || normalized === 'null' || !getAllowedOrigins().includes(normalized)) {
    sendRpcError(req, res, 403, 'ORIGIN_NOT_ALLOWED', 'Nguồn gọi (Origin) không được phép.');
    return;
  }
  next();
};

/** HTTPS only; behind Nginx `req.secure` relies on the app's `trust proxy` setting (AD-47). */
const requireHttps = (req: Request, res: Response, next: NextFunction) => {
  if (!req.secure) {
    sendRpcError(req, res, 403, 'HTTPS_REQUIRED', 'Chỉ chấp nhận kết nối HTTPS.');
    return;
  }
  next();
};

/** `MCP_ALLOWED_CIDRS`, when set, also restricts `/api/mcp` (AD-47). */
const checkCidr = (req: Request, res: Response, next: NextFunction) => {
  const cidr = isIpInAllowedCidrs(clientIp(req));
  if (cidr.configured && !cidr.inside) {
    sendRpcError(req, res, 403, 'IP_NOT_ALLOWED', 'Địa chỉ gọi không được phép.');
    return;
  }
  next();
};

/**
 * `requireMcpToken` (AD-59): `requireBearerAuth` with the single verifier,
 * scope `mcp`, the canonical resource and its PRM URL. Failures answer 401
 * with `WWW-Authenticate: Bearer … resource_metadata="…"`. The verifier counts
 * its own failures in `auth-fail`; a missing or malformed header (the SDK
 * refuses it before the verifier) is counted here.
 */
const requireMcpToken = (req: Request, res: Response, next: NextFunction) => {
  let mcpUrl: URL;
  try {
    mcpUrl = new URL(getOAuthUrls().mcpUrl);
  } catch {
    sendRpcError(req, res, 503, 'MCP_NOT_CONFIGURED', 'Máy chủ chưa cấu hình PUBLIC_BASE_URL.');
    return;
  }
  const ip = clientIp(req);
  let verifierCalled = false;
  res.once('finish', () => {
    if (!verifierCalled && res.statusCode === 401) void recordAuthFailure(ip);
  });
  const middleware = requireBearerAuth({
    verifier: {
      verifyAccessToken: (token: string) => {
        verifierCalled = true;
        return verifyMcpAccessToken(token, { ip });
      },
    },
    requiredScopes: ['mcp'],
    expectedResource: mcpUrl,
    resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(mcpUrl),
  });
  void middleware(req, res, next);
};

/** Copies the verified principal into the request context and the call log (AD-37, AD-46). */
const copyPrincipal = (req: Request, res: Response, next: NextFunction) => {
  const extra = req.auth?.extra as McpAuthExtra | undefined;
  if (!extra?.authUser || !extra.grantId) {
    sendRpcError(req, res, 401, 'UNAUTHORIZED', 'Phiên kết nối không hợp lệ.');
    return;
  }
  const { context, call } = locals(res);
  context.actorId = extra.authUser.id;
  context.grantId = extra.grantId;
  call.principal = {
    grantId: extra.grantId,
    userId: extra.authUser.id,
    organization: extra.authUser.organization,
    clientId: extra.clientId ?? null,
  };
  next();
};

/** Per-organization kill switch (AD-48): missing or unreadable setting = off. */
const killSwitch = async (req: Request, res: Response, next: NextFunction) => {
  const extra = req.auth?.extra as McpAuthExtra;
  if (!(await isMcpEnabledForOrganization(extra.authUser.organization))) {
    markOutcome('denied', 'MCP_ORG_DISABLED', locals(res).context);
    sendRpcError(req, res, 403, 'MCP_ORG_DISABLED', 'Tổ chức của bạn đang tắt kết nối MCP.');
    return;
  }
  next();
};

/** Client notifications of the MCP protocol: the only id-less messages with their own, cheaper bucket (review M2). */
export const MCP_CLIENT_NOTIFICATIONS: ReadonlySet<string> = new Set([
  'notifications/initialized',
  'notifications/cancelled',
  'notifications/progress',
  'notifications/roots/list_changed',
]);

/**
 * Rate scope of this request (AD-44): a `tools/call` counts once by its
 * tool's fixed mode (read → `grant-read`; direct tools and confirm-mode
 * previews → `grant-write`; `confirm_action` → `grant-confirm`); a known
 * client notification (no `id`) counts in `grant-notify` (review M2);
 * anything else, with or without `id`, as a read. Every request counts once.
 */
export const rateScopeFor = (body: unknown, tools: readonly ToolDefinition[] = TOOL_REGISTRY): RateScope => {
  const message = body as { method?: unknown; id?: unknown; params?: { name?: unknown } } | undefined;
  if (message && typeof message === 'object' && typeof message.method === 'string') {
    if (message.method === 'tools/call') return rateScopeOfTool(findTool(message.params?.name, tools));
    if ((message.id === undefined || message.id === null) && MCP_CLIENT_NOTIFICATIONS.has(message.method)) return 'grant-notify';
  }
  return 'grant-read';
};

/** Grant quotas (AD-44): each request counts once; 429 with `Retry-After`; write scopes fail closed (503). */
const grantRateLimit = (tools: readonly ToolDefinition[]) => async (req: Request, res: Response, next: NextFunction) => {
  const scope = rateScopeFor(req.body, tools);
  const { context } = locals(res);
  try {
    const result = await hitRateLimit(scope, context.grantId!);
    if (!result.allowed) {
      markOutcome('denied', 'RATE_LIMITED', context);
      res.set('Retry-After', String(result.retryAfterSeconds));
      sendRpcError(req, res, 429, 'RATE_LIMITED', RATE_LIMITED_MESSAGE);
      return;
    }
  } catch (error) {
    const status = error instanceof HttpError ? error.statusCode : 503;
    const code = error instanceof HttpError ? error.code : 'RATE_LIMIT_UNAVAILABLE';
    markOutcome('error', code, context);
    sendRpcError(req, res, status, code, (error as Error).message);
    return;
  }
  next();
};

/** Parser and unexpected errors of the router: never the HTML default page (AD-50). */
const routerErrorHandler = (err: unknown, req: Request, res: Response, next: NextFunction) => {
  if (res.headersSent) {
    next(err);
    return;
  }
  const parser = err as { type?: string; status?: number } | null;
  if (parser?.type) {
    const status = Number(parser.status) || 400;
    if (status === 413) sendRpcError(req, res, 413, 'PAYLOAD_TOO_LARGE', 'Yêu cầu quá lớn (tối đa 1 MiB).', RPC_INVALID_REQUEST);
    else if (status === 415) sendRpcError(req, res, 415, 'UNSUPPORTED_MEDIA_TYPE', 'Kiểu nội dung không được hỗ trợ.', RPC_INVALID_REQUEST);
    else sendRpcError(req, res, 400, 'PARSE_ERROR', 'Thân yêu cầu không phải JSON hợp lệ.', RPC_PARSE_ERROR);
    return;
  }
  console.error('MCP endpoint error:', { traceId: (req as any).traceId, message: (err as Error)?.message });
  sendRpcError(req, res, 500, 'INTERNAL_ERROR', 'Máy chủ gặp lỗi khi xử lý yêu cầu.');
};

/**
 * `/api/mcp` (AD-47), mounted in `app.ts` before `cors()`, the 50 MB parsers
 * and the API routes. Order: MCP_ENABLED → `als.run` (+ call log) → 1 MiB
 * length check and JSON parser → batch refusal → Origin → HTTPS → CIDR →
 * bearer token → principal → kill switch → grant rate limit →
 * `toNodeHandler(createMcpHandler(factory))`. Startup fails here when the
 * registry is malformed, or when the wave gate refuses it (AD-57) while
 * `MCP_ENABLED=true`. With MCP off a refused gate only logs a warning and the
 * endpoint refuses every call (review L8): the web API still starts, and the
 * registry test still fails CI.
 */
export const createMcpRouter = (startup: {
  tools?: readonly ToolDefinition[];
  readiness?: Readonly<Record<string, ServiceReadiness>>;
  env?: NodeJS.ProcessEnv;
} = {}) => {
  const tools = startup.tools ?? TOOL_REGISTRY;
  const problems = validateRegistry(tools);
  if (problems.length) throw new Error(`MCP tool registry is invalid:\n- ${problems.join('\n- ')}`);
  const wave = getMcpWave(startup.env);
  const refused = checkWaveGate(tools, startup.readiness ?? SERVICE_READINESS, wave);
  if (refused.length) {
    const message = `MCP wave gate refused MCP_WAVE=${wave}:\n- ${refused.join('\n- ')}`;
    if (isMcpEnabled(startup.env)) throw new Error(message);
    console.warn(`[mcp] ${message}\n(MCP_ENABLED is off: the API starts, /api/mcp refuses every call.)`);
    return gateRefusedRouter();
  }

  const onerror = (error: Error) => {
    console.error('MCP transport error:', { message: error?.message });
  };
  const handler = toNodeHandler(
    createMcpHandler(createMcpServerFactory(tools), { maxRequestBodySize: MCP_MAX_BODY_BYTES, onerror }),
    { maxRequestBodySize: MCP_MAX_BODY_BYTES, onerror },
  );

  const router = Router();
  router.use(requireMcpEnabled);
  router.use(openRequestContext);
  router.use(rejectOversized);
  router.use(jsonParser);
  router.use(readRpcShape(tools));
  router.use(checkOrigin);
  router.use(requireHttps);
  router.use(checkCidr);
  router.use(requireMcpToken);
  router.use(copyPrincipal);
  router.use((req, res, next) => { killSwitch(req, res, next).catch(next); });
  const rateLimit = grantRateLimit(tools);
  router.use((req, res, next) => { rateLimit(req, res, next).catch(next); });
  router.all('/', (req: Request, res: Response, next: NextFunction) => {
    res.set('Cache-Control', 'no-store');
    const handling = handler(req as any, res as any, req.body);
    locals(res).call.handling = handling;
    handling.catch(next);
  });
  router.use((req: Request, res: Response) => {
    sendRpcError(req, res, 404, 'NOT_FOUND', 'Không tìm thấy endpoint MCP.');
  });
  router.use(routerErrorHandler);
  return router;
};

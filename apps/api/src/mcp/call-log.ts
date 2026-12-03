import { McpCallLogModel, type McpCallOutcome } from '../models/mcp-call-log.model';
import { mcpGrantService } from '../services/mcp-grant.service';
import { getRequestContext, type RequestContext } from '../utils/request-context';
import { getToolTimeoutMs } from './result';

/**
 * `McpCallLog` writer (AD-46): exactly one permanent row per authenticated
 * `/api/mcp` request, written once after the response ends (finish or close).
 * Unauthenticated requests write nothing here; they only count in the
 * `auth-fail` bucket. The dispatcher and guards report the outcome through
 * `markOutcome`, keyed by the request context.
 */
export type CallPrincipal = {
  grantId: string;
  userId: string;
  organization: string | null;
  clientId: string | null;
};

export type CallState = {
  startedAt: number;
  ip: string | null;
  traceId: string;
  method: string | null;
  tool: string | null;
  args?: Record<string, unknown> | null;
  principal?: CallPrincipal;
  outcome?: McpCallOutcome;
  code?: string | null;
  written?: boolean;
  /** The SDK handler of this request (set by the router when it hands the request over). */
  handling?: Promise<unknown>;
  /** True once `dispatchTool` started; `dispatch` settles when it returns (review M1). */
  dispatched?: boolean;
  dispatch?: Promise<void>;
};

const states = new WeakMap<RequestContext, CallState>();

export const attachCallState = (context: RequestContext, state: CallState) => {
  states.set(context, state);
  return state;
};

export const getCallState = (context: RequestContext | undefined = getRequestContext()) =>
  (context ? states.get(context) : undefined);

/** Records the outcome of the current request (first `denied`/`error` wins over a later `ok`). */
export const markOutcome = (outcome: McpCallOutcome, code: string | null = null, context = getRequestContext()) => {
  if (!context) return;
  const state = states.get(context);
  if (state?.outcome && state.outcome !== 'ok' && outcome === 'ok') return;
  context.outcome = outcome;
  if (state) {
    state.outcome = outcome;
    state.code = outcome === 'ok' ? null : code;
  }
};

const MAX_ARGS_BYTES = 2048;
export const REDACTED = '[REDACTED]';

/** Arguments for the log: listed keys redacted at any depth, oversized payloads replaced by a marker. */
export const redactArgs = (args: unknown, redact: readonly string[] = []): Record<string, unknown> | null => {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return null;
  const keys = new Set(redact);
  const walk = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(walk);
    if (!value || typeof value !== 'object') return value;
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([key, item]) => [
      key,
      keys.has(key) ? REDACTED : walk(item),
    ]));
  };
  const redacted = walk(args) as Record<string, unknown>;
  if (Buffer.byteLength(JSON.stringify(redacted), 'utf8') > MAX_ARGS_BYTES) return { truncated: true };
  return redacted;
};

// lastUsedAt: skip the DB write when this instance touched the grant recently;
// the service filter also throttles across instances.
export const LAST_USED_THROTTLE_MS = 60_000;
const lastTouched = new Map<string, number>();

const touchGrant = async (grantId: string, now: number) => {
  const previous = lastTouched.get(grantId);
  if (previous !== undefined && now - previous < LAST_USED_THROTTLE_MS) return;
  if (lastTouched.size > 10_000) lastTouched.clear();
  lastTouched.set(grantId, now);
  await mcpGrantService.touchLastUsed(grantId, new Date(now), LAST_USED_THROTTLE_MS);
};

const pending = new Set<Promise<void>>();

/** How long a log row waits for a tool still running after the client went away. */
export const clientClosedWaitMs = () => getToolTimeoutMs() + 1000;

const settledWithin = async (work: Promise<unknown> | undefined, deadline: number) => {
  if (!work) return true;
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), Math.max(0, deadline - Date.now()));
    timer.unref?.();
  });
  try {
    return await Promise.race([work.then(() => true, () => true), timeout]);
  } finally {
    clearTimeout(timer);
  }
};

/**
 * Review M1: the client closed the connection before the response finished.
 * The SDK handler and the tool keep running, so wait for them (capped at the
 * tool timeout + 1 s) before deciding the outcome. Returns false on the cap.
 */
const waitForWork = async (state: CallState) => {
  const deadline = Date.now() + clientClosedWaitMs();
  if (!(await settledWithin(state.handling, deadline))) return false;
  return settledWithin(state.dispatch, deadline);
};

/** Final outcome when no guard or tool reported one. */
const resolveOutcome = (
  state: CallState,
  httpStatus: number,
  closed: { early: boolean; settled: boolean },
): { outcome: McpCallOutcome; code: string | null } => {
  if (state.outcome) return { outcome: state.outcome, code: state.code ?? null };
  if (!closed.settled) return { outcome: 'error', code: 'CLIENT_CLOSED' };
  if (httpStatus >= 400) return { outcome: 'error', code: `HTTP_${httpStatus}` };
  if (state.method === 'tools/call') {
    // Once dispatched, the dispatcher reports the outcome; never call it an invalid call.
    if (state.dispatched || (closed.early && !state.handling)) return { outcome: 'error', code: 'CLIENT_CLOSED' };
    // A tools/call the dispatcher never saw: unknown tool or invalid arguments (SDK).
    return { outcome: 'error', code: 'INVALID_TOOL_CALL' };
  }
  return { outcome: 'ok', code: null };
};

/**
 * Writes the row once; safe to call from both `finish` and `close`. With
 * `clientClosed` (close before the response finished) the row waits for the
 * running handler and tool first (review M1).
 */
export const finishCall = (state: CallState, httpStatus: number, options: { clientClosed?: boolean } = {}) => {
  if (state.written || !state.principal) return;
  state.written = true;
  const principal = state.principal;
  const work = (async () => {
    const settled = options.clientClosed ? await waitForWork(state) : true;
    const now = Date.now();
    const { outcome, code } = resolveOutcome(state, httpStatus, { early: options.clientClosed === true, settled });
    try {
      await McpCallLogModel.create({
        grant: principal.grantId,
        user: principal.userId,
        organization: principal.organization,
        clientId: principal.clientId,
        method: state.method,
        tool: state.tool,
        args: state.args ?? null,
        outcome,
        code,
        httpStatus,
        durationMs: Math.max(0, now - state.startedAt),
        ipAddress: state.ip,
        traceId: state.traceId,
      });
    } catch (error) {
      console.error('McpCallLog write failed:', { traceId: state.traceId, message: (error as Error)?.message });
    }
    try {
      await touchGrant(principal.grantId, now);
    } catch (error) {
      console.error('McpGrant lastUsedAt update failed:', { traceId: state.traceId, message: (error as Error)?.message });
    }
  })();
  pending.add(work);
  void work.finally(() => pending.delete(work));
};

/** Test hook: waits for every call-log write started so far; also resets the lastUsedAt throttle. */
export const flushCallLogs = async (options: { resetThrottle?: boolean } = {}) => {
  while (pending.size) await Promise.all([...pending]);
  if (options.resetThrottle) lastTouched.clear();
};

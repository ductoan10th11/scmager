import { AsyncLocalStorage } from 'node:async_hooks';

/** `ai`: a write confirmed in the eWork assistant (Epic 10), executed for the logged-in user. */
export type RequestVia = 'web' | 'mcp' | 'ai';

/**
 * Per-request context (AD-45). The object is writable on purpose: the MCP
 * dispatcher fills `tool` and `outcome` after the context is opened.
 */
export type RequestContext = {
  via: RequestVia;
  actorId: string | null;
  grantId?: string;
  tool?: string;
  outcome?: string;
  traceId: string;
};

const storage = new AsyncLocalStorage<RequestContext>();

export const runWithRequestContext = <T>(context: RequestContext, fn: () => T): T => storage.run(context, fn);

export const getRequestContext = (): RequestContext | undefined => storage.getStore();

/** Fields the AuditLog hook merges into `metadata`; undefined values are omitted. */
export const auditContextFields = (context = getRequestContext()): Record<string, string> | null => {
  if (!context) return null;
  const fields: Record<string, string> = { via: context.via };
  if (context.grantId) fields.grantId = context.grantId;
  if (context.tool) fields.tool = context.tool;
  return fields;
};

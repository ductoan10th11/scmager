import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { McpWave } from '../configs/mcp';
import { MCP_PENDING_ACTION_RETENTION_MS, McpPendingActionModel } from '../models/mcp-pending-action.model';
import type { AuthUser } from '../types/auth';
import { runWithRequestContext } from '../utils/request-context';
import { mcpNow } from '../mcp/clock';
import { confirmRequiredError } from '../mcp/ownership';
import { REFUSED_FINGERPRINT_PREFIX } from '../mcp/pending-action';
import { TOOL_REGISTRY, isConfirmAction, isConfirmTool, visibleTools } from '../mcp/registry';
import { dispatchTool } from '../mcp/server';
import { SERVICE_READINESS, checkWaveGate } from '../mcp/service-readiness';
import { confirmActionTool } from '../mcp/tools/confirm-action';
import {
  CONFIRM_PREVIEW_SHAPE,
  type ConfirmToolDefinition,
  type DirectToolDefinition,
  type ToolDefinition,
  type ToolPrincipal,
} from '../mcp/tool-types';
import type { LlmToolSpec } from './llm-client';

/**
 * Tool adapter of the eWork assistant (Story 10.1): the MCP registry run
 * in-process for the logged-in web user, without an OAuth grant.
 *
 * - Principal: the session `AuthUser`, with `grantId = ai:<userId>`. Every
 *   store keyed by grant (pending actions, idempotency claims) binds that key
 *   in its `channel` field instead, so MCP and the assistant never share them.
 * - Tools: the registry filtered by role and `AI_TOOL_WAVE` exactly like
 *   `tools/list` (`visibleTools`), behind the same wave gate. `confirm_action`
 *   is never offered to the model.
 * - Writes (Story 10.2): every write becomes a preview. Confirm-mode tools are
 *   used as they are; each direct tool is wrapped into a confirm-mode tool of
 *   the same name (ownership checked at preview and again at confirm). Only
 *   `POST /api/assistant/actions/:id/confirm` runs `confirm_action`.
 * - Execution goes through `dispatchTool`: envelope, deny scanner, output
 *   schema, timeout and error shape are those of `/api/mcp`. Audits carry
 *   `via: 'ai'` and the tool name.
 */

export const ASSISTANT_CLIENT_ID = 'ework-assistant';
export const aiChannelOf = (userId: string) => `ai:${userId}`;

export const assistantPrincipal = (authUser: AuthUser): ToolPrincipal => ({
  authUser,
  grantId: aiChannelOf(authUser.id),
  clientId: ASSISTANT_CLIENT_ID,
  clientName: 'Trợ lý eWork',
  grantExpiresAt: '',
});

/** The `ctx.http.authInfo` a tool handler reads, built from the web session. */
const toolContextOf = (authUser: AuthUser) => ({
  http: { authInfo: { token: '', clientId: ASSISTANT_CLIENT_ID, scopes: [], extra: assistantPrincipal(authUser) } },
});

/** Runs `work` in an `ai` request context (AuditLog `via: 'ai'`, no grant). */
const inAiContext = <T>(authUser: AuthUser, traceId: string | undefined, work: () => Promise<T>) =>
  runWithRequestContext({ via: 'ai', actorId: authUser.id, traceId: traceId ?? randomUUID() }, work);

// ---------------------------------------------------------------------------
// Direct tools as previews
// ---------------------------------------------------------------------------

const DirectPreviewSchema = z.object({
  summary: z.string(),
  ...CONFIRM_PREVIEW_SHAPE,
});

export const directPreviewSummary = (title: string) => `Bạn sắp thực hiện thao tác "${title}" với nội dung bên dưới.`;

const OWNER_FINGERPRINT = 'direct:owner';

/** A direct tool as a confirm-mode tool of the same name (Story 10.2). */
export const wrapDirectTool = (tool: DirectToolDefinition): ConfirmToolDefinition => {
  const inputSchema = (tool.inputSchema as z.ZodObject).omit({ idempotencyKey: true } as any) as z.ZodObject;
  const owned = async (ctx: ToolPrincipal, args: any) => (await tool.ownerOf(ctx, args)) === true;
  return {
    name: tool.name,
    title: tool.title,
    description: tool.description,
    wave: tool.wave,
    roles: tool.roles,
    ownRolePaths: tool.ownRolePaths,
    redact: tool.redact,
    services: tool.services,
    mode: 'confirm',
    annotations: { ...tool.annotations, readOnlyHint: false, destructiveHint: true },
    inputSchema,
    outputSchema: DirectPreviewSchema,
    resultSchema: tool.outputSchema,
    // Ownership read through the tool's own service (AD-55); a change before the confirm is STALE_PREVIEW.
    async fingerprint(ctx, args) {
      return (await owned(ctx, args)) ? OWNER_FINGERPRINT : `${REFUSED_FINGERPRINT_PREFIX}not-owner`;
    },
    async preview(ctx, args) {
      if (!(await owned(ctx, args))) throw confirmRequiredError(tool);
      const id = (args as Record<string, unknown>).id;
      return { entityId: typeof id === 'string' ? id : null, preview: { summary: directPreviewSummary(tool.title) } };
    },
    async execute(ctx, args) {
      return tool.execute(ctx, args as any);
    },
  };
};

const wrapped = new Map<ToolDefinition, ToolDefinition>();
const asAssistantTool = (tool: ToolDefinition): ToolDefinition => {
  if (tool.mode !== 'direct') return tool;
  let entry = wrapped.get(tool);
  if (!entry) {
    entry = wrapDirectTool(tool as DirectToolDefinition) as unknown as ToolDefinition;
    wrapped.set(tool, entry);
  }
  return entry;
};

// ---------------------------------------------------------------------------
// Tool set of a user
// ---------------------------------------------------------------------------

const gateCache = new Map<McpWave, boolean>();

/** Wave gate (AD-57) for the assistant's wave; a refused gate leaves the assistant read-only. */
export const assistantWritesOpen = (wave: McpWave, tools: readonly ToolDefinition[] = TOOL_REGISTRY) => {
  if (tools !== TOOL_REGISTRY) return checkWaveGate(tools, SERVICE_READINESS, wave).length === 0;
  let open = gateCache.get(wave);
  if (open === undefined) {
    const refused = checkWaveGate(tools, SERVICE_READINESS, wave);
    open = refused.length === 0;
    if (!open) console.warn(`[ai] wave gate refused AI_TOOL_WAVE=${wave}; the assistant is read-only:\n- ${refused.join('\n- ')}`);
    gateCache.set(wave, open);
  }
  return open;
};

export type AssistantToolSet = {
  wave: McpWave;
  /** Tools offered to the model (no `confirm_action`). */
  offered: ToolDefinition[];
  /** Registry handed to `dispatchTool` (offered + `confirm_action`). */
  dispatch: ToolDefinition[];
  byName: Map<string, ToolDefinition>;
};

export const assistantToolSet = (
  authUser: AuthUser,
  wave: McpWave,
  registry: readonly ToolDefinition[] = TOOL_REGISTRY,
): AssistantToolSet => {
  const writes = assistantWritesOpen(wave, registry);
  const all = registry
    .filter((tool) => !isConfirmAction(tool))
    .filter((tool) => writes || tool.mode === 'read')
    .map(asAssistantTool);
  const dispatch = [...all, confirmActionTool];
  // `whoami` is not offered: the system prompt already carries the user's name, role and department, and the model
  // otherwise spends a whole round on it (measured against the real gateway, 2026-12-03).
  const offered = visibleTools(authUser, wave, dispatch).filter((tool) => !isConfirmAction(tool) && tool.name !== 'whoami');
  return { wave, offered, dispatch, byName: new Map(offered.map((tool) => [tool.name, tool])) };
};

export const isAssistantWriteTool = (tool: ToolDefinition) => isConfirmTool(tool);

// ---------------------------------------------------------------------------
// Tool specs for the model
// ---------------------------------------------------------------------------

const MCP_ONLY_HINTS = /confirm_action|idempotencyKey|confirmToken/;

/** The MCP description without sentences about `confirm_action`/keys (the assistant confirms with a button). */
export const assistantDescription = (tool: ToolDefinition) => {
  const sentences = tool.description.split(/(?<=[.;])\s+/).filter((sentence) => !MCP_ONLY_HINTS.test(sentence));
  const text = sentences.join(' ').trim() || tool.title;
  return isConfirmTool(tool)
    ? `[Thao tác ghi: chỉ tạo thẻ xem trước, người dùng tự bấm Xác nhận] ${text}`
    : text;
};

const parametersOf = (tool: ToolDefinition): Record<string, unknown> => {
  const schema = z.toJSONSchema(tool.inputSchema, { io: 'input', unrepresentable: 'any' }) as Record<string, unknown>;
  delete schema.$schema;
  return schema;
};

const specCache = new WeakMap<ToolDefinition, LlmToolSpec>();
export const toolSpecOf = (tool: ToolDefinition): LlmToolSpec => {
  let spec = specCache.get(tool);
  if (!spec) {
    spec = { type: 'function', function: { name: tool.name, description: assistantDescription(tool), parameters: parametersOf(tool) } };
    specCache.set(tool, spec);
  }
  return spec;
};

// ---------------------------------------------------------------------------
// Running tools
// ---------------------------------------------------------------------------

export type ToolErrorBody = { statusCode: number; code: string; message: string; details?: unknown };

export type ToolRun =
  | { ok: true; kind: 'data'; tool: ToolDefinition; data: Record<string, unknown> }
  | { ok: true; kind: 'preview'; tool: ToolDefinition; preview: Record<string, unknown>; args: Record<string, unknown> }
  | { ok: false; tool: ToolDefinition | null; error: ToolErrorBody };

const failure = (tool: ToolDefinition | null, statusCode: number, code: string, message: string, details?: unknown): ToolRun => ({
  ok: false,
  tool,
  error: { statusCode, code, message, ...(details !== undefined ? { details } : {}) },
});

/** Models often send `null` or `""` for optional fields; strict schemas refuse both. */
const dropEmptyArguments = (args: Record<string, unknown>) =>
  Object.fromEntries(Object.entries(args).filter(([key, value]) => value !== null && value !== ''
    // The assistant makes its own keys; a model used to MCP may still send one.
    && key !== 'idempotencyKey'));

const issuesOf = (error: z.ZodError) => error.issues.slice(0, 10).map((issue) => ({
  path: issue.path.join('.') || '(gốc)',
  message: issue.message,
}));

/** Parses the model's JSON arguments and runs one tool for `authUser`. */
export const runAssistantTool = async (
  set: AssistantToolSet,
  authUser: AuthUser,
  name: string,
  rawArguments: string,
  traceId?: string,
): Promise<ToolRun> => {
  const tool = set.byName.get(name) ?? null;
  if (!tool) return failure(null, 404, 'UNKNOWN_TOOL', `Không có công cụ "${String(name).slice(0, 64)}" cho người dùng này.`);
  let args: unknown;
  try {
    args = rawArguments && rawArguments.trim() ? JSON.parse(rawArguments) : {};
  } catch {
    return failure(tool, 400, 'INVALID_ARGUMENTS', 'Tham số công cụ không phải JSON hợp lệ.');
  }
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    return failure(tool, 400, 'INVALID_ARGUMENTS', 'Tham số công cụ phải là một object JSON.');
  }
  const parsed = tool.inputSchema.safeParse(dropEmptyArguments(args as Record<string, unknown>));
  if (!parsed.success) return failure(tool, 400, 'VALIDATION_ERROR', 'Tham số công cụ không hợp lệ.', issuesOf(parsed.error));

  const result: any = await inAiContext(authUser, traceId, () =>
    dispatchTool(tool, parsed.data, toolContextOf(authUser) as any, { tools: set.dispatch, wave: set.wave }));
  const body = (result?.structuredContent ?? {}) as Record<string, unknown>;
  if (result?.isError) {
    return {
      ok: false,
      tool,
      error: {
        statusCode: Number(body.statusCode) || 500,
        code: String(body.code ?? 'TOOL_ERROR'),
        message: String(body.message ?? 'Công cụ gặp lỗi.'),
        ...(body.details !== undefined ? { details: body.details } : {}),
      },
    };
  }
  if (isConfirmTool(tool)) return { ok: true, kind: 'preview', tool, preview: body, args: parsed.data as Record<string, unknown> };
  return { ok: true, kind: 'data', tool, data: body };
};

/** `confirm_action` for an assistant action (Story 10.2): once per action, whatever the number of clicks. */
export const confirmAssistantAction = async (set: AssistantToolSet, authUser: AuthUser, actionId: string, traceId?: string) => {
  const result: any = await inAiContext(authUser, traceId, () => dispatchTool(
    confirmActionTool,
    { confirmToken: actionId, idempotencyKey: `ai-confirm-${actionId}` },
    toolContextOf(authUser) as any,
    { tools: set.dispatch, wave: set.wave },
  ));
  return { isError: Boolean(result?.isError), body: (result?.structuredContent ?? {}) as Record<string, unknown> };
};

/** Binding of an assistant action to its user. */
export const assistantActionFilter = (authUser: AuthUser, actionId: string) => ({
  _id: actionId,
  user: authUser.id,
  grant: null,
  channel: aiChannelOf(authUser.id),
});

export type ActionLookup = { tool: string; status: string; error: ToolErrorBody | null; expiresAt: Date } | null;

export const findAssistantAction = async (authUser: AuthUser, actionId: string): Promise<ActionLookup> => {
  if (!/^[a-f0-9]{24}$/i.test(actionId)) return null;
  return McpPendingActionModel.findOne(assistantActionFilter(authUser, actionId))
    .select('tool status error expiresAt')
    .lean<ActionLookup>();
};

/** Cancels a still pending action: it can no longer be confirmed. Returns false when it was not pending. */
export const cancelAssistantAction = async (authUser: AuthUser, actionId: string) => {
  if (!/^[a-f0-9]{24}$/i.test(actionId)) return false;
  const now = mcpNow();
  const result = await McpPendingActionModel.updateOne(
    { ...assistantActionFilter(authUser, actionId), status: 'PENDING', expiresAt: { $gt: now } },
    { $set: { expiresAt: now, purgeAt: new Date(now.getTime() + MCP_PENDING_ACTION_RETENTION_MS) } },
  );
  return result.modifiedCount === 1;
};

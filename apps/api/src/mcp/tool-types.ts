import { z } from 'zod';
import type { McpWave } from '../configs/mcp';
import type { AuthUser } from '../types/auth';

/**
 * Shapes of the static tool registry (AD-40). Every tool is declared once with a fixed
 * mode, wave, Vietnamese title, annotations, strict input schema, object-root
 * output schema and its hooks. No generic or dynamic tools; blocked areas
 * are never registered. `tools/list` shows only tools with `wave <= MCP_WAVE`
 * that the caller's role can use.
 *
 * Modes (Story 8.13):
 * - `read`: `execute(args, principal)`.
 * - `direct` (AD-43, AD-55): input has `idempotencyKey` (`IDEMPOTENCY_KEY_SCHEMA`);
 *   the dispatcher claims the key, runs `ownerOf(ctx, args)` (false →
 *   409 `CONFIRM_REQUIRED`, nothing written), then `execute(ctx, args)`.
 *   Hooks receive the arguments without `idempotencyKey`.
 * - `confirm` (AD-42, AD-53): calling the tool writes nothing but an
 *   `McpPendingAction`: `fingerprint(ctx, args)` then `preview(ctx, args)`
 *   (reads through services), answered with `confirmToken` + `expiresAt`.
 *   Only `confirm_action` runs `execute(ctx, canonicalArgs, stored)`, after
 *   rechecking role and fingerprint; its result is projected by `resultSchema`.
 */
export type ToolMode = 'read' | 'direct' | 'confirm';

export type ToolAnnotations = {
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
};

/** Principal handed to executors: the `AuthUser` rebuilt by the verifier plus the grant. */
export type ToolPrincipal = {
  authUser: AuthUser;
  grantId: string;
  clientId: string;
  clientName: string | null;
  grantExpiresAt: string;
};

/** Context of write hooks: the caller (fresh from the verifier on every request). */
export type ToolContext = ToolPrincipal;

type ToolBase<Input extends z.ZodObject, Output extends z.ZodObject> = {
  name: string;
  title: string;
  description: string;
  wave: McpWave;
  annotations: ToolAnnotations;
  inputSchema: Input;
  outputSchema: Output;
  /** Role codes that can ever use the tool; omitted = every role allowed on MCP. */
  roles?: readonly string[];
  /** Output paths where a `role` key is the caller's own role (deny scanner, AD-41). */
  ownRolePaths?: readonly string[];
  /** Argument keys replaced by `[REDACTED]` in `McpCallLog`. */
  redact?: readonly string[];
  /** Write tools: `service-readiness.ts` keys of the service functions they call (AD-57). */
  services?: readonly string[];
};

export type ReadToolDefinition<Input extends z.ZodObject = z.ZodObject, Output extends z.ZodObject = z.ZodObject> =
  ToolBase<Input, Output> & {
    mode: 'read';
    execute(args: z.output<Input>, principal: ToolPrincipal): Promise<z.output<Output>>;
  };

/** Arguments of a write tool as its hooks see them: parsed, without `idempotencyKey`. */
export type WriteArgs<Input extends z.ZodObject> = Omit<z.output<Input>, 'idempotencyKey'>;

export type DirectToolDefinition<Input extends z.ZodObject = z.ZodObject, Output extends z.ZodObject = z.ZodObject> =
  ToolBase<Input, Output> & {
    mode: 'direct';
    /** Confirm-mode sibling named in `CONFIRM_REQUIRED` (tool-catalog: actions with two levels are two tools). */
    confirmTool?: string;
    /**
     * AD-55: true only when the record belongs to the caller (owner or
     * assignee as the tool defines it), read through a service. Runs after the
     * idempotency claim and before `execute`.
     */
    ownerOf(ctx: ToolContext, args: WriteArgs<Input>): Promise<boolean>;
    /** Calls one service function that audits inside `runMutation` (AD-45). */
    execute(ctx: ToolContext, args: WriteArgs<Input>): Promise<z.output<Output>>;
  };

/** What `confirm_action` hands back to the executor besides the stored arguments. */
export type StoredActionInfo = {
  actionId: string;
  entityId: string | null;
  /** Fingerprint stored at preview and just recomputed equal (AD-53); e.g. the entity `revision`. */
  fingerprint: string;
  roleCode: string;
};

/** Preview fields of a confirm tool: its output without the two fields the dispatcher adds. */
export type PreviewPayload<Output extends z.ZodObject> = Omit<z.output<Output>, 'confirmToken' | 'expiresAt'>;

export type ConfirmToolDefinition<
  Input extends z.ZodObject = z.ZodObject,
  Output extends z.ZodObject = z.ZodObject,
  Result extends z.ZodObject = z.ZodObject,
> = ToolBase<Input, Output> & {
  mode: 'confirm';
  confirmAction?: false;
  /** Projection (object root) of the executor result returned by `confirm_action`. */
  resultSchema: Result;
  /**
   * Server-written preview (fixed sentence template, target record,
   * before/after, people affected) read through services only. Writes nothing.
   */
  preview(ctx: ToolContext, args: z.output<Input>): Promise<{ entityId?: string | null; preview: PreviewPayload<Output> }>;
  /** AD-53: `revision` where one exists, otherwise `canonicalHash` of the fields read or written; never `updatedAt`. */
  fingerprint(ctx: ToolContext, args: z.output<Input>): Promise<string>;
  /** Runs with the stored canonical arguments only, after role and fingerprint were rechecked. */
  execute(ctx: ToolContext, canonicalArgs: z.output<Input>, stored: StoredActionInfo): Promise<z.output<Result>>;
};

/** `confirm_action`: the only executor of confirm-mode tools (AD-40, AD-42). */
export type ConfirmActionDefinition<Input extends z.ZodObject = z.ZodObject, Output extends z.ZodObject = z.ZodObject> =
  ToolBase<Input, Output> & {
    mode: 'confirm';
    confirmAction: true;
  };

export type ToolDefinition =
  | ReadToolDefinition
  | DirectToolDefinition
  | ConfirmToolDefinition
  | ConfirmActionDefinition;

export const isConfirmAction = (tool: ToolDefinition): tool is ConfirmActionDefinition =>
  tool.mode === 'confirm' && (tool as ConfirmActionDefinition).confirmAction === true;

export const isConfirmTool = (tool: ToolDefinition): tool is ConfirmToolDefinition =>
  tool.mode === 'confirm' && !isConfirmAction(tool);

/** Erases the generic parameters so tools of different shapes share one list. */
export const defineTool = <Input extends z.ZodObject, Output extends z.ZodObject>(
  tool: ReadToolDefinition<Input, Output>,
): ToolDefinition => tool as unknown as ToolDefinition;

export const defineDirectTool = <Input extends z.ZodObject, Output extends z.ZodObject>(
  tool: DirectToolDefinition<Input, Output>,
): ToolDefinition => tool as unknown as ToolDefinition;

export const defineConfirmTool = <Input extends z.ZodObject, Output extends z.ZodObject, Result extends z.ZodObject>(
  tool: ConfirmToolDefinition<Input, Output, Result>,
): ToolDefinition => tool as unknown as ToolDefinition;

/** Idempotency key (Conventions "Tool shape"): 8–64 visible ASCII characters, e.g. a UUID. */
export const IDEMPOTENCY_KEY_SCHEMA = z
  .string()
  .regex(/^[\x21-\x7e]{8,64}$/, 'idempotencyKey: 8–64 ký tự ASCII không có khoảng trắng.')
  .describe('Khóa chống lặp do bạn tạo cho thao tác này (8–64 ký tự, ví dụ UUID). Khi thử lại đúng thao tác đó, dùng lại đúng khóa; thao tác mới dùng khóa mới.');

/** `confirmToken` + `expiresAt` that every confirm-mode tool returns with its preview. */
export const CONFIRM_PREVIEW_SHAPE = {
  confirmToken: z.string().describe('Mã để gọi confirm_action sau khi người dùng đồng ý; hết hạn sau 5 phút.'),
  expiresAt: z.string(),
};

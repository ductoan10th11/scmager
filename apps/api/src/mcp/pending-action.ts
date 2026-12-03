import { Types } from 'mongoose';
import {
  MCP_PENDING_ACTION_RETENTION_MS,
  MCP_PENDING_ACTION_TTL_MS,
  McpPendingActionModel,
} from '../models/mcp-pending-action.model';
import { canonicalJson } from '../utils/canonical-hash';
import { HttpError, serviceUnavailable, type ErrorShape } from '../utils/http-error';
import { getRequestContext } from '../utils/request-context';
import type { MutationTracker } from '../utils/run-mutation';
import { mcpNow } from './clock';
import { toVietnamIso } from './dates';
import {
  classifyWriteFailure,
  inProgressError,
  markReleaseClaim,
  releaseUnlessClientError,
  runIdempotent,
  storableError,
  unknownOutcomeError,
} from './idempotency';
import { splitIdempotencyKey } from './ownership';
import { getWriteLeaseMs } from './result';
import { isConfirmTool, type ConfirmToolDefinition, type ToolContext, type ToolDefinition } from './tool-types';

/**
 * Preview → confirm through `McpPendingAction` (AD-42, AD-53).
 *
 * Preview (`createPendingAction`, a confirm-mode tool call): fingerprint
 * first, then the server-written preview, both read through services; the
 * only write is the pending action binding `{user, grant, organization, tool,
 * entityId, canonicalArgs, fingerprint, roleCode}` for 5 minutes. The action
 * id is the opaque `confirmToken`.
 *
 * Confirm (`runConfirmAction`, tool `confirm_action`): idempotency claim →
 * PENDING → EXECUTING (lease) filtered on the binding and the deadline →
 * role and fingerprint recomputed (409 `STALE_PREVIEW` on change) → executor
 * with the stored `canonicalArgs` only → USED (result stored) or FAILED.
 * The same user and grant repeating a settled token get the stored outcome;
 * another grant of the same user repeating the same key gets
 * `CONFIRM_TOKEN_INVALID` (review L1). Failures end like direct writes
 * (`classifyWriteFailure`): any error after a commit is `UNKNOWN_OUTCOME`.
 */

export const CONFIRM_MESSAGES = {
  invalid: 'Mã xác nhận không hợp lệ, không thuộc kết nối này hoặc đã bị xóa. Hãy xem trước lại thao tác.',
  expired: 'Bản xem trước đã hết hạn (5 phút). Hãy gọi lại công cụ để xem trước.',
  stale: 'Dữ liệu hoặc vai trò của bạn đã thay đổi sau bản xem trước nên thao tác không được thực hiện. Hãy xem trước lại.',
  unavailable: 'Không lưu được bản xem trước. Vui lòng thử lại sau.',
  toolUnavailable: 'Thao tác của mã xác nhận này hiện không dùng được qua kết nối.',
} as const;

export const confirmTokenInvalid = () => new HttpError(404, CONFIRM_MESSAGES.invalid, undefined, 'CONFIRM_TOKEN_INVALID');
export const confirmTokenExpired = () => new HttpError(410, CONFIRM_MESSAGES.expired, undefined, 'CONFIRM_TOKEN_EXPIRED');
/** Prefix of a fingerprint standing for a refusal of the preview service (`fingerprintFrom`); never a real fingerprint. */
export const REFUSED_FINGERPRINT_PREFIX = 'refused:';

export const stalePreview = () => new HttpError(409, CONFIRM_MESSAGES.stale, undefined, 'STALE_PREVIEW');

/**
 * Epic 10: what binds an action to its caller's connection. An MCP grant id
 * (ObjectId) binds `grant`; the eWork assistant passes `ai:<userId>` instead,
 * stored in `channel` with no grant, so neither can confirm the other's actions.
 */
export const grantBinding = (grantId: string): { grant: string | null; channel?: string } =>
  (/^[a-f0-9]{24}$/i.test(grantId) ? { grant: grantId } : { grant: null, channel: grantId });

/** Arguments in canonical JSON form (sorted keys, no undefined) — what is stored and executed. */
export const toCanonicalArgs = (args: unknown): Record<string, unknown> => JSON.parse(canonicalJson(args ?? {}));

/** Preview path of a confirm-mode tool: returns the preview plus `confirmToken` and `expiresAt`. */
export const createPendingAction = async (tool: ConfirmToolDefinition, args: unknown, ctx: ToolContext) => {
  const canonicalArgs = toCanonicalArgs(args);
  // The executor re-parses the stored arguments: they must survive JSON unchanged.
  const reparsed = tool.inputSchema.safeParse(canonicalArgs);
  if (!reparsed.success || canonicalJson(reparsed.data) !== canonicalJson(canonicalArgs)) {
    throw new Error(`Confirm tool ${tool.name}: input is not JSON-stable.`);
  }
  // Fingerprint before the preview read: a change in between makes the confirm stale, never silent.
  const fingerprint = await tool.fingerprint(ctx, args as any);
  if (typeof fingerprint !== 'string' || !fingerprint) throw new Error(`Confirm tool ${tool.name}: empty fingerprint.`);
  const { preview, entityId } = await tool.preview(ctx, args as any);
  // Review L10: a refusal marker is never stored. The state refused when the fingerprint was read and allowed
  // when the preview was: it changed in between, so this preview is already stale.
  if (fingerprint.startsWith(REFUSED_FINGERPRINT_PREFIX)) throw stalePreview();

  const now = mcpNow();
  const expiresAt = new Date(now.getTime() + MCP_PENDING_ACTION_TTL_MS);
  let action: any;
  try {
    action = await McpPendingActionModel.create({
      user: ctx.authUser.id,
      ...grantBinding(ctx.grantId),
      organization: ctx.authUser.organization,
      tool: tool.name,
      entityId: entityId ?? null,
      canonicalArgs,
      fingerprint,
      roleCode: ctx.authUser.role.code,
      status: 'PENDING',
      expiresAt,
      purgeAt: expiresAt,
    });
  } catch {
    throw serviceUnavailable(CONFIRM_MESSAGES.unavailable, 'PENDING_ACTION_UNAVAILABLE');
  }
  return { ...(preview as Record<string, unknown>), confirmToken: String(action._id), expiresAt: toVietnamIso(expiresAt) };
};

type ActionDoc = {
  _id: Types.ObjectId;
  tool: string;
  entityId: string | null;
  canonicalArgs: Record<string, unknown> | null;
  fingerprint: string;
  roleCode: string;
  status: string;
  leaseUntil: Date | null;
  resultJson: string | null;
  error: ErrorShape | null;
  expiresAt: Date;
};

const storedError = (error: ErrorShape) => new HttpError(error.statusCode, error.message, error.details, error.code);

const settleAction = async (
  id: Types.ObjectId,
  outcome: { kind: 'used'; payload: Record<string, unknown> } | { kind: 'failed'; error: ErrorShape } | { kind: 'pending' } | { kind: 'unknown' },
) => {
  const now = mcpNow();
  const filter = { _id: id, status: 'EXECUTING' };
  const retained = new Date(now.getTime() + MCP_PENDING_ACTION_RETENTION_MS);
  try {
    if (outcome.kind === 'pending') {
      // Nothing was written: the token can be confirmed again before its deadline.
      await McpPendingActionModel.updateOne(filter, { $set: { status: 'PENDING', leaseUntil: null } });
      return;
    }
    const set: Record<string, unknown> = { leaseUntil: null, purgeAt: retained, executedAt: now };
    if (outcome.kind === 'used') Object.assign(set, { status: 'USED', resultJson: JSON.stringify(outcome.payload) });
    else if (outcome.kind === 'failed') Object.assign(set, { status: 'FAILED', error: outcome.error });
    else set.status = 'UNKNOWN_OUTCOME';
    await McpPendingActionModel.updateOne(filter, { $set: set });
  } catch (error) {
    console.error('McpPendingAction settle failed:', { id: String(id), message: (error as Error)?.message });
  }
};

/** Answer for a token that could not be moved to EXECUTING (exported for tests). */
export const answerSettledAction = async (binding: Record<string, unknown>, now: Date): Promise<Record<string, unknown>> => {
  const action = await McpPendingActionModel.findOne(binding).lean<ActionDoc>();
  if (!action) throw confirmTokenInvalid();
  switch (action.status) {
    case 'USED':
      return JSON.parse(action.resultJson ?? '{}');
    case 'FAILED':
      throw storedError(action.error ?? { statusCode: 409, code: 'CONFLICT', message: CONFIRM_MESSAGES.invalid });
    case 'EXECUTING':
      if (action.leaseUntil && action.leaseUntil > now) throw markReleaseClaim(inProgressError());
      await McpPendingActionModel.updateOne(
        { _id: action._id, status: 'EXECUTING', leaseUntil: { $lte: now } },
        { $set: { status: 'UNKNOWN_OUTCOME', leaseUntil: null, purgeAt: new Date(now.getTime() + MCP_PENDING_ACTION_RETENTION_MS) } },
      );
      throw unknownOutcomeError();
    case 'UNKNOWN_OUTCOME':
      throw unknownOutcomeError();
    default:
      // Review L7: a PENDING action still within its deadline was EXECUTING a moment ago and was
      // released (nothing written): answer IN_PROGRESS and free the key so a retry executes it.
      if (action.expiresAt > now) throw markReleaseClaim(inProgressError());
      // PENDING past its deadline (the TTL monitor has not removed it yet).
      throw confirmTokenExpired();
  }
};

/** The confirm-mode tool an action points to, if it is still offered to this caller in this wave. */
const confirmToolFor = (name: string, tools: readonly ToolDefinition[], visible: (tool: ToolDefinition) => boolean) => {
  const tool = tools.find((entry) => entry.name === name);
  return tool && isConfirmTool(tool) && visible(tool) ? tool : null;
};

/** Executes a PENDING action that this call moved to EXECUTING. */
const executeAction = async (
  action: ActionDoc,
  ctx: ToolContext,
  tool: ConfirmToolDefinition | null,
  tracker: MutationTracker,
): Promise<Record<string, unknown>> => {
  let phase: 'check' | 'execute' = 'check';
  try {
    if (ctx.authUser.role.code !== action.roleCode) throw stalePreview();
    if (!tool) throw new HttpError(403, CONFIRM_MESSAGES.toolUnavailable, undefined, 'FORBIDDEN');
    const parsed = tool.inputSchema.safeParse(action.canonicalArgs ?? {});
    if (!parsed.success) throw new HttpError(400, CONFIRM_MESSAGES.stale, undefined, 'VALIDATION_ERROR');
    const args = parsed.data;
    const fingerprint = await tool.fingerprint(ctx, args);
    if (fingerprint !== action.fingerprint) throw stalePreview();

    phase = 'execute';
    const context = getRequestContext();
    if (context) context.tool = tool.name; // audits name the confirmed action (AD-45)
    const result = await tool.execute(ctx, args, {
      actionId: String(action._id),
      entityId: action.entityId ?? null,
      fingerprint: action.fingerprint,
      roleCode: action.roleCode,
    });
    const payload = { tool: tool.name, status: 'USED', result: tool.resultSchema.parse(result) as Record<string, unknown> };
    await settleAction(action._id, { kind: 'used', payload });
    return payload;
  } catch (error) {
    const marked = phase === 'check' ? releaseUnlessClientError(error) : error;
    const failure = classifyWriteFailure(marked, tracker);
    if (failure === 'done') await settleAction(action._id, { kind: 'failed', error: storableError(marked) });
    else if (failure === 'release') await settleAction(action._id, { kind: 'pending' });
    else await settleAction(action._id, { kind: 'unknown' });
    throw marked;
  }
};

export type ConfirmActionOptions = {
  tools: readonly ToolDefinition[];
  /** Whether a confirm-mode tool is offered to this caller now (wave and role). */
  visible: (tool: ToolDefinition) => boolean;
};

/** `confirm_action(confirmToken, idempotencyKey)`. */
export const runConfirmAction = async (args: unknown, ctx: ToolContext, options: ConfirmActionOptions) => {
  const { idempotencyKey, rest } = splitIdempotencyKey(args);
  const confirmToken = String((rest as { confirmToken?: unknown }).confirmToken ?? '');
  return runIdempotent(
    { userId: ctx.authUser.id, grantId: ctx.grantId, tool: 'confirm_action', idempotencyKey, args: rest, otherGrantError: confirmTokenInvalid },
    async (tracker) => {
      if (!/^[a-f0-9]{24}$/i.test(confirmToken)) throw confirmTokenInvalid();
      const now = mcpNow();
      const binding = {
        _id: new Types.ObjectId(confirmToken),
        user: ctx.authUser.id,
        ...grantBinding(ctx.grantId),
        organization: ctx.authUser.organization,
      };
      let action: ActionDoc | null;
      try {
        action = await McpPendingActionModel.findOneAndUpdate(
          { ...binding, status: 'PENDING', expiresAt: { $gt: now } },
          {
            $set: {
              status: 'EXECUTING',
              leaseUntil: new Date(now.getTime() + getWriteLeaseMs()),
              // Never purged by TTL while executing or before a replay can read its outcome.
              purgeAt: new Date(now.getTime() + MCP_PENDING_ACTION_RETENTION_MS),
            },
          },
          { returnDocument: 'after' },
        ).lean<ActionDoc>();
      } catch {
        throw markReleaseClaim(serviceUnavailable(CONFIRM_MESSAGES.unavailable, 'PENDING_ACTION_UNAVAILABLE'));
      }
      if (!action) {
        try {
          return await answerSettledAction(binding, now);
        } catch (error) {
          throw releaseUnlessClientError(error);
        }
      }
      return executeAction(action, ctx, confirmToolFor(action.tool, options.tools, options.visible), tracker);
    },
  );
};

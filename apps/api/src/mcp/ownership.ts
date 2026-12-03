import { HttpError } from '../utils/http-error';
import { releaseUnlessClientError, runIdempotent } from './idempotency';
import type { DirectToolDefinition, ToolContext } from './tool-types';

/**
 * Ownership guard for direct tools (AD-55) and the direct-tool pipeline:
 * idempotency claim (AD-43) → `ownerOf` on a service read → executor.
 * A record that is not the caller's answers 409 `CONFIRM_REQUIRED` and
 * nothing is written; the 4xx is stored on the claim like any other.
 */
export const confirmRequiredError = (tool: Pick<DirectToolDefinition, 'confirmTool'>) => new HttpError(
  409,
  tool.confirmTool
    ? `Bản ghi này không thuộc về bạn nên không thể ghi trực tiếp. Hãy dùng công cụ ${tool.confirmTool} để xem trước và xác nhận.`
    : 'Bản ghi này không thuộc về bạn nên không thể ghi trực tiếp; thao tác này cần xem trước và xác nhận.',
  tool.confirmTool ? { confirmTool: tool.confirmTool } : undefined,
  'CONFIRM_REQUIRED',
);

/** Throws `CONFIRM_REQUIRED` unless `ownerOf` answers exactly `true`. A failed read releases the claim. */
export const assertOwnership = async (tool: DirectToolDefinition, ctx: ToolContext, args: Record<string, unknown>) => {
  let owned: unknown;
  try {
    owned = await tool.ownerOf(ctx, args as any);
  } catch (error) {
    throw releaseUnlessClientError(error);
  }
  if (owned !== true) throw confirmRequiredError(tool);
};

/** Arguments without `idempotencyKey` (what the hooks and `argsHash` see). */
export const splitIdempotencyKey = (args: unknown) => {
  const { idempotencyKey, ...rest } = (args ?? {}) as Record<string, unknown>;
  return { idempotencyKey: String(idempotencyKey ?? ''), rest };
};

/** Runs a direct tool: claim → ownership guard → executor; returns the projected payload. */
export const runDirectTool = async (tool: DirectToolDefinition, args: unknown, ctx: ToolContext) => {
  const { idempotencyKey, rest } = splitIdempotencyKey(args);
  return runIdempotent(
    { userId: ctx.authUser.id, grantId: ctx.grantId, tool: tool.name, idempotencyKey, args: rest },
    async () => {
      await assertOwnership(tool, ctx, rest);
      return (await tool.execute(ctx, rest as any)) as Record<string, unknown>;
    },
  );
};

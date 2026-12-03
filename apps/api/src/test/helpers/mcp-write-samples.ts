/**
 * TEST-ONLY write tools for Story 8.13 (never registered in `TOOL_REGISTRY`):
 * a tiny model with `revision`, a service that audits inside `runMutation`,
 * one direct tool and one confirm tool following the registry contract that
 * Stories 8.14/8.15 use for real tools. `noteFaults` injects failures.
 */
import { Schema, Types, model, models } from 'mongoose';
import { z } from 'zod';
import { AuditLogModel } from '../../models/audit-log.model';
import { TOOL_REGISTRY } from '../../mcp/registry';
import { SERVICE_READINESS, type ServiceReadiness } from '../../mcp/service-readiness';
import {
  CONFIRM_PREVIEW_SHAPE,
  IDEMPOTENCY_KEY_SCHEMA,
  defineConfirmTool,
  defineDirectTool,
  type ToolDefinition,
} from '../../mcp/tool-types';
import { untrusted, untrustedSchema } from '../../mcp/untrusted';
import type { AuthUser } from '../../types/auth';
import { HttpError, notFound } from '../../utils/http-error';
import { runMutation } from '../../utils/run-mutation';

const noteSchema = new Schema(
  {
    organization: { type: Schema.Types.ObjectId, required: true },
    owner: { type: Schema.Types.ObjectId, required: true },
    text: { type: String, required: true },
    status: { type: String, enum: ['OPEN', 'APPROVED'], default: 'OPEN' },
    revision: { type: Number, default: 0 },
  },
  { timestamps: true },
);

export const McpTestNoteModel = models.McpTestNote || model('McpTestNote', noteSchema);

/** Failure injection points and an execution counter (each call that reached the service). */
export const noteFaults: {
  /** Awaited before the transaction starts (slow service / held request). */
  beforeWrite?: () => Promise<void> | void;
  /** Throws inside the transaction after the note changed (→ abort). */
  insideTransaction?: () => void;
  /** Throws after commit (→ unknown outcome). */
  afterCommit?: () => void;
  /** Awaited inside `fingerprint` / `ownerOf` reads (lets tests fail a read). */
  onRead?: () => Promise<void> | void;
} = {};
export const noteCounters = { renames: 0, approvals: 0, commits: 0 };

export const resetNoteFaults = () => {
  for (const key of Object.keys(noteFaults)) delete (noteFaults as any)[key];
  noteCounters.renames = 0;
  noteCounters.approvals = 0;
  noteCounters.commits = 0;
};

/** Sample service (stands in for a business service): org check, revision CAS, audit inside runMutation. */
export const mcpTestNoteService = {
  async get(actor: AuthUser, id: string) {
    await noteFaults.onRead?.();
    if (!Types.ObjectId.isValid(id)) throw new HttpError(400, 'Mã ghi chú không hợp lệ.', undefined, 'VALIDATION_ERROR');
    const note: any = await McpTestNoteModel.findById(id).lean();
    if (!note || String(note.organization) !== actor.organization) throw notFound('Không tìm thấy ghi chú.');
    return note;
  },

  async rename(actor: AuthUser, id: string, text: string, expectedRevision?: number) {
    await this.get(actor, id);
    noteCounters.renames += 1;
    await noteFaults.beforeWrite?.();
    const updated = await runMutation(async (session) => {
      const note: any = await McpTestNoteModel.findOneAndUpdate(
        { _id: id, ...(expectedRevision === undefined ? {} : { revision: expectedRevision }) },
        { $set: { text }, $inc: { revision: 1 } },
        { session, returnDocument: 'after' },
      );
      if (!note) throw new HttpError(409, 'Ghi chú đã thay đổi.', undefined, 'CONFLICT');
      noteFaults.insideTransaction?.();
      await AuditLogModel.create([{
        actor: actor.id, action: 'TEST_NOTE_RENAMED', entityModel: 'McpTestNote', entityId: note._id, organization: actor.organization,
      }], { session });
      return note;
    });
    noteCounters.commits += 1;
    noteFaults.afterCommit?.();
    return updated;
  },

  async approve(actor: AuthUser, id: string, expectedRevision: number) {
    await this.get(actor, id);
    noteCounters.approvals += 1;
    await noteFaults.beforeWrite?.();
    const updated = await runMutation(async (session) => {
      const note: any = await McpTestNoteModel.findOneAndUpdate(
        { _id: id, organization: actor.organization, revision: expectedRevision, status: 'OPEN' },
        { $set: { status: 'APPROVED' }, $inc: { revision: 1 } },
        { session, returnDocument: 'after' },
      );
      if (!note) throw new HttpError(409, 'Ghi chú đã thay đổi.', undefined, 'CONFLICT');
      noteFaults.insideTransaction?.();
      await AuditLogModel.create([{
        actor: actor.id, action: 'TEST_NOTE_APPROVED', entityModel: 'McpTestNote', entityId: note._id, organization: actor.organization,
      }], { session });
      return note;
    });
    noteCounters.commits += 1;
    noteFaults.afterCommit?.();
    return updated;
  },
};

const noteResult = z.object({ id: z.string(), status: z.string(), revision: z.number().int() });
const projectNote = (note: any) => ({ id: String(note._id), status: String(note.status), revision: Number(note.revision) });

/** Direct tool on the caller's own note. */
export const sampleRenameMyNoteTool = defineDirectTool({
  name: 'sample_rename_my_note',
  title: 'Đổi nội dung ghi chú của tôi (mẫu test)',
  description: 'Chỉ dùng trong test 8.13.',
  mode: 'direct',
  wave: 1,
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  inputSchema: z.strictObject({
    noteId: z.string().regex(/^[a-f0-9]{24}$/i),
    text: z.string().trim().min(1).max(200),
    idempotencyKey: IDEMPOTENCY_KEY_SCHEMA,
  }),
  outputSchema: noteResult,
  redact: ['text'],
  services: ['mcpTestNoteService.rename'],
  confirmTool: 'sample_approve_note',
  async ownerOf(ctx, args) {
    const note = await mcpTestNoteService.get(ctx.authUser, args.noteId);
    return String(note.owner) === ctx.authUser.id;
  },
  async execute(ctx, args) {
    return projectNote(await mcpTestNoteService.rename(ctx.authUser, args.noteId, args.text));
  },
});

/** Confirm tool: approve someone's note (fingerprint = revision). */
export const sampleApproveNoteTool = defineConfirmTool({
  name: 'sample_approve_note',
  title: 'Duyệt ghi chú (mẫu test)',
  description: 'Chỉ dùng trong test 8.13.',
  mode: 'confirm',
  wave: 1,
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  inputSchema: z.strictObject({ noteId: z.string().regex(/^[a-f0-9]{24}$/i) }),
  outputSchema: z.object({
    summary: z.string(),
    note: z.object({ id: z.string(), revision: z.number().int(), untrusted: untrustedSchema(['text']) }),
    before: z.object({ status: z.string() }),
    after: z.object({ status: z.string() }),
    ...CONFIRM_PREVIEW_SHAPE,
  }),
  resultSchema: noteResult,
  services: ['mcpTestNoteService.approve'],
  async preview(ctx, args) {
    const note = await mcpTestNoteService.get(ctx.authUser, args.noteId);
    if (note.status !== 'OPEN') throw new HttpError(409, 'Ghi chú đã được duyệt.', undefined, 'CONFLICT');
    return {
      entityId: String(note._id),
      preview: {
        summary: 'Bạn sắp duyệt ghi chú này. Trạng thái sẽ chuyển từ "Mở" sang "Đã duyệt".',
        note: { id: String(note._id), revision: Number(note.revision), untrusted: untrusted({ text: note.text }) },
        before: { status: 'OPEN' },
        after: { status: 'APPROVED' },
      },
    };
  },
  async fingerprint(ctx, args) {
    const note = await mcpTestNoteService.get(ctx.authUser, args.noteId);
    return String(note.revision);
  },
  async execute(ctx, args, stored) {
    return projectNote(await mcpTestNoteService.approve(ctx.authUser, args.noteId, Number(stored.fingerprint)));
  },
});

/** Exact test titles in `mcp-write-infra.test.ts` that prove the four readiness points. */
export const SAMPLE_PROOFS = {
  auditInRunMutation: '8.WG sample service: audit is written inside runMutation and rolls back with the mutation',
  previewRead: '8.CF-INT-001: preview returns the server-written preview and a confirmToken and writes nothing else',
  fingerprint: '8.CF-INT-002: STALE_PREVIEW when the record changed after the preview; updatedAt alone is not stale',
  orgCheck: '8.WG sample service: a note of another organization is not found',
} as const;

const sampleReadiness = (): ServiceReadiness => ({
  auditInRunMutation: { ready: true, test: { file: 'mcp-write-infra.test.ts', name: SAMPLE_PROOFS.auditInRunMutation } },
  previewRead: { ready: true, test: { file: 'mcp-write-infra.test.ts', name: SAMPLE_PROOFS.previewRead } },
  fingerprint: { ready: true, test: { file: 'mcp-write-infra.test.ts', name: SAMPLE_PROOFS.fingerprint } },
  orgCheck: { ready: true, test: { file: 'mcp-write-infra.test.ts', name: SAMPLE_PROOFS.orgCheck } },
});

/** Real readiness (the real registry is part of `SAMPLE_TOOLS`) plus the two sample services. */
export const SAMPLE_READINESS: Record<string, ServiceReadiness> = {
  ...SERVICE_READINESS,
  'mcpTestNoteService.rename': sampleReadiness(),
  'mcpTestNoteService.approve': sampleReadiness(),
};

/** Real registry + the two test-only tools. */
export const SAMPLE_TOOLS: readonly ToolDefinition[] = [...TOOL_REGISTRY, sampleRenameMyNoteTool, sampleApproveNoteTool];

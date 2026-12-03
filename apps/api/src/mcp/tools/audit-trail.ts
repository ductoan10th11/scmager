import { z } from 'zod';
import { UserModel } from '../../models/user.model';
import { listAuditLogsForEntityService } from '../../services/audit-log.service';
import { cursorSchema, limitSchema } from '../cursor';
import { DATE_INPUT_HINT, DATE_INPUT_PATTERN, toVietnamIso, vietnamFromInstant, vietnamToInstant } from '../dates';
import { DEFAULT_LIST_LIMIT, listMetaShape, offsetList } from '../list';
import { cleanPersonName, listItemsSchema } from '../projection';
import { defineTool } from '../tool-types';
import { READ_ANNOTATIONS, idInput, objectIdOrNull, plain, textOrNull } from './common';

/**
 * `get_audit_trail(entityModel, entityId)` (tool-catalog "Đọc"): the history
 * of ONE record through `listAuditLogsForEntityService`, which checks the
 * caller can see that record (`ensureEntityAccess`). There is no global audit
 * list. Each entry is only `{action, at, actor{fullName, position}, via}`;
 * `via` comes from `metadata.via` written by the request-context hook (AD-45),
 * `web` for entries written before it existed.
 */

/** `SUPPORTED_ENTITY_MODELS` of audit-log.service (brownfield "Audit"). */
export const AUDIT_ENTITY_MODELS = ['IncomingDocument', 'Task', 'WorkDeclaration'] as const;

const dateInput = z.string().trim().regex(DATE_INPUT_PATTERN, DATE_INPUT_HINT);

const EntrySchema = z.object({
  action: z.string(),
  at: z.string().nullable(),
  actor: z.object({ fullName: z.string(), position: z.string().nullable() }).nullable(),
  via: z.enum(['web', 'mcp']),
});

const viaOf = (metadata: unknown): 'web' | 'mcp' =>
  (metadata && typeof metadata === 'object' && (metadata as any).via === 'mcp' ? 'mcp' : 'web');

/** Positions of the actors the service returned (its populate omits them); nothing else is read. */
const positionsOf = async (rows: any[]) => {
  const ids = [...new Set(rows.map((row) => objectIdOrNull(row?.actor)).filter((id): id is string => Boolean(id)))];
  if (!ids.length) return new Map<string, string | null>();
  const users = await UserModel.find({ _id: { $in: ids } }).select('_id position').lean();
  return new Map(users.map((user: any) => [String(user._id), textOrNull(user.position)]));
};

export const projectAuditEntry = (value: any, positions: Map<string, string | null>): z.infer<typeof EntrySchema> => {
  const row = plain(value);
  const actorId = objectIdOrNull(row.actor);
  const fullName = row.actor && typeof row.actor === 'object' ? cleanPersonName(row.actor.fullName, [row.actor.username].filter(Boolean)) : '';
  return {
    action: String(row.action ?? ''),
    at: toVietnamIso(row.createdAt ?? null),
    actor: actorId || fullName ? { fullName, position: actorId ? positions.get(actorId) ?? null : null } : null,
    via: viaOf(row.metadata),
  };
};

export const getAuditTrailTool = defineTool({
  name: 'get_audit_trail',
  title: 'Lịch sử thao tác của một bản ghi',
  description:
    'Lịch sử thao tác (audit) của MỘT bản ghi trong phạm vi quyền: văn bản đến (IncomingDocument), nhiệm vụ (Task) hoặc '
    + 'khai báo công việc (WorkDeclaration), mới nhất trước. Mỗi dòng gồm hành động, thời điểm (+07:00), người thực hiện '
    + '(họ tên, chức vụ) và kênh (web hoặc mcp = qua Claude). Không có danh sách audit toàn hệ thống. '
    + `Lọc theo hành động và khoảng thời gian (${DATE_INPUT_HINT} Ngày không có giờ tính cả ngày). Phân trang bằng nextCursor.`,
  mode: 'read',
  wave: 1,
  annotations: READ_ANNOTATIONS,
  inputSchema: z.strictObject({
    entityModel: z.enum(AUDIT_ENTITY_MODELS).describe('Loại bản ghi.'),
    entityId: idInput.describe('Id bản ghi (24 ký tự hex).'),
    action: z.string().trim().min(1).max(100).optional().describe('Chỉ hành động này, ví dụ WORK_DECLARATION_APPROVED.'),
    dateFrom: dateInput.optional().describe('Từ thời điểm (giờ Việt Nam nếu không ghi múi giờ).'),
    dateTo: dateInput.optional().describe('Đến thời điểm (ngày không có giờ = hết ngày đó, giờ Việt Nam).'),
    limit: limitSchema.optional().describe(`Số dòng mỗi trang, tối đa 50 (mặc định ${DEFAULT_LIST_LIMIT}).`),
    cursor: cursorSchema.optional().describe('nextCursor của trang trước; giữ nguyên các bộ lọc khác.'),
  }),
  outputSchema: z.object({ items: listItemsSchema(EntrySchema), ...listMetaShape }),
  async execute(args, principal) {
    const query: Record<string, unknown> = {};
    if (args.action) query.action = args.action;
    if (args.dateFrom) query.dateFrom = vietnamFromInstant(args.dateFrom).toISOString();
    if (args.dateTo) query.dateTo = vietnamToInstant(args.dateTo).toISOString();
    let positions = new Map<string, string | null>();
    return offsetList({
      principal,
      tool: 'get_audit_trail',
      args,
      project: (row: any) => projectAuditEntry(row, positions),
      async fetch(page, limit) {
        const result: any = await listAuditLogsForEntityService(principal.authUser, args.entityModel, args.entityId, {
          ...query,
          page: String(page),
          limit: String(limit),
        });
        positions = await positionsOf(result.data);
        return { rows: result.data, total: result.pagination.total };
      },
    });
  },
});

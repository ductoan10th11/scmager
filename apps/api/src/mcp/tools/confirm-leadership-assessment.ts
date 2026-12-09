import { z } from 'zod';
import {
  LEADERSHIP_ASSESSMENT_STALE_CODE,
  LEADERSHIP_SCORE_FIELDS,
  listLeadershipAssessmentsService,
  previewLeadershipAssessmentUpsertService,
  upsertLeadershipAssessmentService,
  type LeadershipScoreField,
} from '../../services/leadership-assessment.service';
import { HttpError } from '../../utils/http-error';
import { stalePreview } from '../pending-action';
import { PersonRefSchema, personRef } from '../projection';
import { CONFIRM_PREVIEW_SHAPE, defineConfirmTool, type ToolContext } from '../tool-types';
import { UNTRUSTED_NOTE, untrusted, untrustedSchema } from '../untrusted';
import { PERIOD_INPUT, idOf, iso, numberOrNull, plain } from './common';
import { AssessmentSchema, projectAssessment } from './kpi';
import { assertNotTruncatedCopy } from './write-work-declarations';

/**
 * Story 9.6: `upsert_leadership_assessment` (tool-catalog "Ghi", wave 2,
 * confirm). Wraps `POST /performance/leadership-assessments`
 * (`upsertLeadershipAssessmentService`) with two differences the catalog asks
 * for: a criterion or note left out keeps the stored value (the web would
 * write null over it), and the preview shows the field-level diff and the
 * previous rater (`PersonRef`) so a rating by someone else is never
 * overwritten unseen. The merge runs in the service
 * (`keepExistingWhenEmpty`) on the record it reads, at preview and again
 * inside the write's transaction; the fingerprint covers that record, so the
 * merged values cannot differ from the preview without `STALE_PREVIEW`.
 * No PL4 import/export tool exists (file operations stay on eWork).
 */

export const LEADERSHIP_RATER_ROLES = ['OFFICE_CHIEF', 'SUPERVISOR', 'COMMUNE_LEADER'] as const;
export const LEADERSHIP_ASSESSMENT_SERVICE = 'leadershipAssessmentService.upsert';

const CONFIRM_ANNOTATIONS = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false } as const;

const OBJECT_ID = z.string().regex(/^[a-f0-9]{24}$/i, 'Id không hợp lệ (24 ký tự hex).');
const SCORE = z.number().finite().min(0, 'Điểm tiêu chí từ 0 đến 1.').max(1, 'Điểm tiêu chí từ 0 đến 1.');

/** Fixed labels of the three PL4 criteria (d, đ, e). */
export const CRITERION_LABELS: Record<LeadershipScoreField, string> = {
  fieldResultScore: 'Kết quả lĩnh vực phụ trách',
  executionScore: 'Năng lực tổ chức thực hiện',
  cohesionScore: 'Khả năng đoàn kết, tập hợp',
};

const ScoresSchema = z.object({
  fieldResultScore: z.number().nullable(),
  executionScore: z.number().nullable(),
  cohesionScore: z.number().nullable(),
});

/** Review M2: fixed server sentences; people stay in `PersonRef` fields, typed text in `untrusted`. */
export const LEADERSHIP_PREVIEW_SUMMARIES = {
  created: 'Bạn sắp tạo đánh giá ba tiêu chí lãnh đạo của trưởng phòng (xem person) cho kỳ ở trường period; '
    + 'kỳ này chưa có ai chấm. Giá trị sẽ ghi xem ở after.',
  updated: 'Bạn sắp ghi đè đánh giá tiêu chí lãnh đạo đã có của trưởng phòng (xem person) cho kỳ ở trường period. '
    + 'Người chấm cũ (xem previousRater) sẽ được thay bằng bạn; thay đổi từng trường xem ở changes, '
    + 'trường bạn bỏ trống giữ giá trị hiện có (xem keptFromCurrent).',
} as const;

const PreviewSchema = z.object({
  summary: z.string().describe('Câu mô tả cố định do eWork viết (không chứa tên hay nội dung do người dùng nhập).'),
  period: z.string(),
  person: PersonRefSchema.describe('Trưởng phòng được đánh giá.'),
  created: z.boolean().describe('true: kỳ này chưa có đánh giá, sẽ tạo mới.'),
  previousRater: PersonRefSchema.nullable().describe('Người chấm hiện tại của đánh giá sẽ bị ghi đè (null khi tạo mới).'),
  previousRatedAt: z.string().nullable(),
  before: ScoresSchema.nullable().describe('Điểm đang lưu (null khi tạo mới).'),
  after: ScoresSchema.describe('Điểm sẽ lưu.'),
  changes: z.array(z.object({
    field: z.enum(['fieldResultScore', 'executionScore', 'cohesionScore']),
    label: z.string(),
    before: z.number().nullable(),
    after: z.number().nullable(),
  })).describe('Các tiêu chí đổi giá trị.'),
  noteChanged: z.boolean(),
  keptFromCurrent: z.array(z.enum(['fieldResultScore', 'executionScore', 'cohesionScore', 'note']))
    .describe('Trường bạn bỏ trống nên giữ giá trị đang lưu.'),
  untrusted: untrustedSchema(['noteBefore', 'noteAfter'] as const).describe('Nhận xét đang lưu và nhận xét sẽ lưu.'),
  ...CONFIRM_PREVIEW_SHAPE,
});

const ResultSchema = z.object({ assessment: AssessmentSchema });

type Args = {
  userId: string;
  period: string;
  fieldResultScore?: number;
  executionScore?: number;
  cohesionScore?: number;
  note?: string;
};

const FIELDS = [...LEADERSHIP_SCORE_FIELDS, 'note'] as const;

/** The web body for these arguments; fields left out stay absent (the service keeps the stored value). */
const bodyOf = (args: Args): Record<string, unknown> => {
  if (FIELDS.every((field) => args[field] === undefined)) {
    throw new HttpError(400, 'Hãy nêu ít nhất một điểm tiêu chí hoặc nhận xét cần ghi.', undefined, 'VALIDATION_ERROR');
  }
  return Object.fromEntries(Object.entries(args).filter(([, value]) => value !== undefined));
};

const MERGE = { keepExistingWhenEmpty: true } as const;

/** Preview read shared by `fingerprint` and `preview`: the service checks, then the truncated-copy guard on the note. */
const previewOf = async (ctx: ToolContext, args: Args) => {
  const checked: any = await previewLeadershipAssessmentUpsertService(ctx.authUser, bodyOf(args), MERGE);
  assertNotTruncatedCopy('note', args.note, checked.data.current?.note);
  return checked;
};

const scoresOf = (record: any) => ({
  fieldResultScore: numberOrNull(record?.fieldResultScore),
  executionScore: numberOrNull(record?.executionScore),
  cohesionScore: numberOrNull(record?.cohesionScore),
});

export const upsertLeadershipAssessmentTool = defineConfirmTool({
  name: 'upsert_leadership_assessment',
  title: 'Đánh giá tiêu chí lãnh đạo của trưởng phòng',
  description:
    'Lãnh đạo xã/Chánh văn phòng chấm ba tiêu chí lãnh đạo (Phụ lục 4: kết quả lĩnh vực, tổ chức thực hiện, đoàn kết; thang 0–1) '
    + 'cho một trưởng phòng trong một tháng, như trang Hiệu suất của eWork. Chỉ gửi trường cần ghi: trường bỏ trống giữ giá trị đang lưu '
    + '(không xóa). Nếu kỳ đó đã có người chấm, bản xem trước cho biết người chấm cũ và thay đổi từng trường; ghi xong bạn là người chấm. '
    + 'Gọi công cụ này chỉ trả bản xem trước và confirmToken, chưa ghi gì; thao tác chỉ thực hiện khi gọi confirm_action sau khi người dùng '
    + 'đồng ý. Đánh giá đổi sau bản xem trước thì confirm_action bị từ chối (STALE_PREVIEW). Không nhập/xuất file Phụ lục 4. '
    + 'Không gửi lại nhận xét đã bị cắt (kết thúc bằng "…"). ' + UNTRUSTED_NOTE,
  mode: 'confirm',
  wave: 2,
  roles: LEADERSHIP_RATER_ROLES,
  annotations: CONFIRM_ANNOTATIONS,
  inputSchema: z.strictObject({
    userId: OBJECT_ID.describe('Id trưởng phòng được đánh giá (lấy từ list_leadership_assessments, get_kpi_overview hoặc list_assignment_participants).'),
    period: PERIOD_INPUT.describe('Tháng YYYY-MM (giờ Việt Nam).'),
    fieldResultScore: SCORE.optional().describe(`${CRITERION_LABELS.fieldResultScore} (0–1); bỏ trống để giữ giá trị đang lưu.`),
    executionScore: SCORE.optional().describe(`${CRITERION_LABELS.executionScore} (0–1); bỏ trống để giữ giá trị đang lưu.`),
    cohesionScore: SCORE.optional().describe(`${CRITERION_LABELS.cohesionScore} (0–1); bỏ trống để giữ giá trị đang lưu.`),
    note: z.string().trim().min(1).max(2000).optional().describe('Nhận xét (tối đa 2000 ký tự); bỏ trống để giữ nhận xét đang lưu.'),
  }),
  outputSchema: PreviewSchema,
  resultSchema: ResultSchema,
  redact: ['note'],
  services: [LEADERSHIP_ASSESSMENT_SERVICE],
  async fingerprint(ctx, args) {
    return (await previewOf(ctx, args)).fingerprint;
  },
  async preview(ctx, args) {
    const checked = await previewOf(ctx, args);
    const current = plain(checked.data.current);
    const { next, previous, created } = checked.change;
    const before = previous ? scoresOf(previous) : null;
    const after = scoresOf(next);
    const changes = LEADERSHIP_SCORE_FIELDS
      .filter((field) => (before ? before[field] : null) !== after[field])
      .map((field) => ({ field, label: CRITERION_LABELS[field], before: before ? before[field] : null, after: after[field] }));
    const keptFromCurrent = created ? [] : FIELDS.filter((field) => args[field] === undefined);
    return {
      entityId: current ? idOf(current) : null,
      preview: {
        summary: created ? LEADERSHIP_PREVIEW_SUMMARIES.created : LEADERSHIP_PREVIEW_SUMMARIES.updated,
        period: checked.data.period,
        person: personRef(plain(checked.data.user)) ?? { id: args.userId, fullName: '', position: null, departmentName: null },
        created,
        previousRater: current ? personRef(plain(current.ratedBy)) : null,
        previousRatedAt: current ? iso(current.ratedAt) : null,
        before,
        after,
        changes,
        noteChanged: (previous?.note ?? '') !== next.note,
        keptFromCurrent,
        untrusted: untrusted({ noteBefore: previous?.note ?? '', noteAfter: next.note }),
      },
    };
  },
  async execute(ctx, args, stored) {
    let written: any;
    try {
      written = await upsertLeadershipAssessmentService(ctx.authUser, bodyOf(args), { ...MERGE, expectedFingerprint: stored.fingerprint });
    } catch (error) {
      // The record changed between the fingerprint recheck and the transaction's read.
      if (error instanceof HttpError && error.code === LEADERSHIP_ASSESSMENT_STALE_CODE) throw stalePreview();
      throw error;
    }
    const id = idOf(written.data);
    // Same projection as list_leadership_assessments (people as PersonRef, read through the list service).
    const listed: any = await listLeadershipAssessmentsService(ctx.authUser, { period: args.period });
    const row = (listed.data ?? []).find((item: any) => idOf(item) === id) ?? written.data;
    return { assessment: projectAssessment(row) };
  },
});

export const LEADERSHIP_ASSESSMENT_CONFIRM_TOOLS = [upsertLeadershipAssessmentTool] as const;

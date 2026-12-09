import { createHash } from 'node:crypto';
import ExcelJS from 'exceljs';
import { isValidObjectId } from 'mongoose';
import { OfficeDocumentContextModel, UserModel, WorkDeclarationModel } from '../models';
import type { AuthUser } from '../types/auth';
import { badRequest, forbidden } from '../utils/http-error';
import { assertSafeKpiWorkbookBuffer } from '../utils/kpi-import-upload';
import { handSetOfficeDocumentScore } from './office-document-completion.service';
import { effectiveOfficeDocumentOwnerId } from './office-document-owner.service';
import { isSupervisor, worksAsSpecialist } from '../utils/roles';

const FIRST_DATA_ROW = 8;
const REQUIRED_HEADERS: Array<[string, string]> = [
  ['A4', 'STT'], ['B4', 'Nội dung nhiệm vụ'], ['C5', 'Ngày hết hạn'],
  ['D5', 'Sản phẩm công việc'], ['E5', 'Hệ số quy đổi'], ['F5', 'Số lượng giao'],
  ['H6', 'Số lượng hoàn thành thực tế'], ['J6', 'Ngày hoàn thành'],
  ['M6', 'Số lần yêu cầu làm lại'],
];
const REQUIRED_HEADER_MERGES = [
  'A4:A6', 'B4:B6', 'C4:G4', 'H4:N4', 'C5:C6', 'D5:D6',
  'E5:E6', 'F5:F6', 'G5:G6', 'H5:I5', 'J5:L5', 'M5:N5',
];
const LEGACY_NOTE_MERGE = 'O4:O5';
const MAX_IMPORT_ROWS = 500;
const IMPORT_ROLES = new Set(['ADMIN', 'OFFICE_CHIEF', 'SUPERVISOR', 'COMMUNE_LEADER', 'DEPARTMENT_LEADER', 'SPECIALIST']);
// A supervisor importing its own sheet does so as the specialist it is (I3).
const importsAsSpecialist = (actor: AuthUser, target: any) =>
  actor.role.code === 'SPECIALIST' || (isSupervisor(actor.role) && String(target?._id ?? '') === actor.id);

type ImportRow = {
  row: number;
  order: number;
  content: string;
  deadline: Date;
  deadlineKey: string;
  product: string;
  point: number;
  assignedQuantity: number;
  completedQuantity: number;
  completedAt: Date | null;
  reworkCount: number;
};

const asText = (value: unknown) => {
  if (value === null || value === undefined) return '';
  if (typeof value === 'object' && value && 'result' in value) return asText((value as any).result);
  if (typeof value === 'object' && value && 'text' in value) return String((value as any).text).trim();
  return String(value).replace(/\s+/g, ' ').trim();
};

const hasFormula = (value: unknown) => Boolean(
  value && typeof value === 'object' && 'formula' in value,
);

const isUnsafeSpreadsheetText = (value: string) => /^[=+\-@]/u.test(value.trim());

const normalized = (value: unknown) => asText(value)
  .normalize('NFD')
  .replace(/\p{Diacritic}/gu, '')
  .replace(/\s+/g, ' ')
  .trim()
  .toLowerCase();

const dateKey = (value: Date) => {
  const year = value.getUTCFullYear();
  const month = String(value.getUTCMonth() + 1).padStart(2, '0');
  const day = String(value.getUTCDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
};

const dateAt = (key: string, time: string) => new Date(`${key}T${time}+07:00`);

const asDate = (value: unknown): Date | null => {
  if (value instanceof Date && !Number.isNaN(value.getTime())) return value;
  const text = asText(value);
  const vietnam = text.match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
  if (vietnam) return new Date(Date.UTC(Number(vietnam[3]), Number(vietnam[2]) - 1, Number(vietnam[1])));
  const iso = text.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (iso) return new Date(Date.UTC(Number(iso[1]), Number(iso[2]) - 1, Number(iso[3])));
  return null;
};

const asNumber = (value: unknown, row: number, column: string, errors: string[]): number | null => {
  if (hasFormula(value)) {
    errors.push(`Dòng ${row}, cột ${column}: không được dùng công thức cho dữ liệu nhập.`);
    return null;
  }
  const raw = typeof value === 'object' && value && 'result' in value ? (value as any).result : value;
  const number = Number(raw);
  if (!Number.isFinite(number)) {
    errors.push(`Dòng ${row}, cột ${column}: phải là số hợp lệ.`);
    return null;
  }
  return number;
};

const parseWorkbook = async (buffer: Buffer) => {
  assertSafeKpiWorkbookBuffer(buffer);
  const workbook = new ExcelJS.Workbook();
  try {
    await workbook.xlsx.load(buffer as any);
  } catch {
    throw badRequest('Tệp không phải Excel .xlsx hợp lệ.');
  }
  if (workbook.worksheets.length !== 1) {
    throw badRequest('File phải có đúng một sheet dữ liệu.');
  }
  const sheet = workbook.worksheets[0];
  const errors: string[] = [];
  if (sheet.state !== 'visible' || ![14, 15].includes(sheet.columnCount)) {
    errors.push('Sheet PL4 phải hiển thị và có đúng 14 cột, hoặc 15 cột với ghi chú chuẩn.');
  }
  const merges = new Set(Array.from((sheet.model as any).merges ?? []));
  for (const merge of REQUIRED_HEADER_MERGES) {
    if (!merges.has(merge)) errors.push(`Sai cấu trúc gộp ô ${merge} của mẫu PL4.`);
  }
  if (sheet.columnCount === 15 && (!merges.has(LEGACY_NOTE_MERGE) || asText(sheet.getCell('O4').value) !== 'Ghi chú')) {
    errors.push('Cột O chỉ được phép là cột "Ghi chú" đúng cấu trúc của mẫu PL4 cũ.');
  }
  for (const [cell, expected] of REQUIRED_HEADERS) {
    if (hasFormula(sheet.getCell(cell).value)) errors.push(`Ô ${cell} không được chứa công thức.`);
    if (asText(sheet.getCell(cell).value) !== expected) errors.push(`Sai mẫu tại ô ${cell}; cần "${expected}".`);
  }
  if (hasFormula(sheet.getCell('B3').value)) errors.push('Ô B3 không được chứa công thức.');
  const fullName = asText(sheet.getCell('B3').value).replace(/^Họ và tên\s*:\s*/iu, '').trim();
  if (!fullName || isUnsafeSpreadsheetText(fullName) || asText(sheet.getCell('B3').value) !== `Họ và tên: ${fullName}`) {
    errors.push('Ô B3 phải có đúng dạng "Họ và tên: <tên nhân sự>".');
  }
  let totalRow = 0;
  for (let row = FIRST_DATA_ROW; row <= sheet.rowCount; row += 1) {
    if (asText(sheet.getCell(`A${row}`).value) === 'Tổng cộng') { totalRow = row; break; }
  }
  if (!totalRow) errors.push('Không tìm thấy dòng "Tổng cộng" của mẫu PL4.');
  const rows: ImportRow[] = [];
  if (totalRow) {
    if (totalRow - FIRST_DATA_ROW > MAX_IMPORT_ROWS) errors.push(`Mẫu PL4 chỉ nhận tối đa ${MAX_IMPORT_ROWS} dòng nhiệm vụ.`);
    for (let row = FIRST_DATA_ROW; row < totalRow; row += 1) {
      const cells = Object.fromEntries(
        ['A', 'B', 'C', 'D', 'E', 'F', 'H', 'J', 'M'].map((column) => [column, sheet.getCell(`${column}${row}`).value]),
      ) as Record<string, unknown>;
      for (const column of ['A', 'B', 'C', 'D', 'E', 'F', 'J', 'M']) {
        if (hasFormula(cells[column])) errors.push(`Dòng ${row}, cột ${column}: không được dùng công thức cho dữ liệu nhập.`);
      }
      const order = asNumber(cells.A, row, 'A', errors);
      const content = asText(cells.B);
      const deadlineCell = asDate(cells.C);
      const product = asText(cells.D);
      const point = asNumber(cells.E, row, 'E', errors);
      const assignedQuantity = asNumber(cells.F, row, 'F', errors);
      const completedRaw = cells.H;
      const completedFormula = hasFormula(completedRaw)
        ? String((completedRaw as any).formula).replace(/\s/g, '')
        : '';
      const completedQuantity = completedFormula === `F${row}`
        ? assignedQuantity
        : asNumber(completedRaw, row, 'H', errors);
      const completedAt = asDate(cells.J);
      const reworkCount = asNumber(cells.M, row, 'M', errors);

      if (!Number.isSafeInteger(order) || order !== row - FIRST_DATA_ROW + 1) errors.push(`Dòng ${row}, cột A: STT phải liên tục từ 1.`);
      if (!content) errors.push(`Dòng ${row}, cột B: nội dung nhiệm vụ là bắt buộc.`);
      if (isUnsafeSpreadsheetText(content) || isUnsafeSpreadsheetText(product)) errors.push(`Dòng ${row}: nội dung không được bắt đầu bằng ký tự công thức Excel.`);
      if (!deadlineCell) errors.push(`Dòng ${row}, cột C: ngày hết hạn không hợp lệ.`);
      if (!product) errors.push(`Dòng ${row}, cột D: sản phẩm công việc là bắt buộc.`);
      if (point !== null && point < 0) errors.push(`Dòng ${row}, cột E: điểm không được âm.`);
      if (assignedQuantity !== null && (!Number.isFinite(assignedQuantity) || assignedQuantity <= 0)) errors.push(`Dòng ${row}, cột F: số lượng giao phải lớn hơn 0.`);
      if (completedQuantity !== null && assignedQuantity !== null && completedQuantity !== 0 && completedQuantity !== assignedQuantity) errors.push(`Dòng ${row}, cột H: chỉ nhận 0 hoặc đúng bằng số lượng giao.`);
      if (completedQuantity && !completedAt) errors.push(`Dòng ${row}, cột J: phải có ngày hoàn thành khi đã hoàn thành.`);
      if (!completedQuantity && completedAt) errors.push(`Dòng ${row}, cột J: chỉ được có ngày hoàn thành khi số lượng hoàn thành lớn hơn 0.`);
      if (reworkCount !== null && (!Number.isSafeInteger(reworkCount) || reworkCount < 0)) errors.push(`Dòng ${row}, cột M: phải là số nguyên không âm.`);
      if (order === null || !deadlineCell || point === null || assignedQuantity === null || completedQuantity === null || reworkCount === null) continue;
      rows.push({ row, order, content, deadline: dateAt(dateKey(deadlineCell), '23:59:59.999'), deadlineKey: dateKey(deadlineCell), product, point, assignedQuantity, completedQuantity, completedAt: completedAt ? dateAt(dateKey(completedAt), '17:00:00.000') : null, reworkCount });
    }
  }
  if (!rows.length && !errors.length) errors.push('File không có dòng công việc để nhập.');
  if (errors.length) throw badRequest('File PL4 không đúng mẫu.', { errors: errors.slice(0, 100) });
  return { fullName, rows };
};

const requireImportPermission = (actor: AuthUser, target: any) => {
  if (!IMPORT_ROLES.has(actor.role.code)) throw forbidden('Vai trò hiện tại không được nhập bảng KPI.');
  if (actor.role.code !== 'ADMIN' && (!actor.organization || String(target.organization ?? '') !== actor.organization)) throw forbidden('Nhân sự không thuộc tổ chức của bạn.');
  if (importsAsSpecialist(actor, target)) {
    if (String(target._id) !== actor.id) throw forbidden('Chuyên viên chỉ được nhập bảng KPI của chính mình.');
    return;
  }
  if (actor.role.code === 'DEPARTMENT_LEADER' && objectId(target.department) !== String(actor.department ?? '')) throw forbidden('Trưởng phòng chỉ được nhập KPI cho nhân sự trong phòng ban.');
};

const importKeyFor = (userId: string, row: ImportRow) => createHash('sha256')
  .update(`${userId}|${normalized(row.content)}|${row.deadlineKey}|${normalized(row.product)}`)
  .digest('hex');

const importedDocumentFor = (importKey: string, contexts: any[]) =>
  contexts.find((context) => context.management?.kpiImport?.importKey === importKey) ?? null;

/**
 * A score set by hand stands over the sheet: anyone can import their own sheet,
 * and re-importing an old one must not undo what a leader decided. A leader who
 * wants another score changes it on the task.
 */
const importedScore = (row: ImportRow, existing: any | null) => {
  const handSet = existing ? handSetOfficeDocumentScore(existing) : null;
  return handSet === null
    ? { point: row.point * row.assignedQuantity, keepsHandSetScore: false }
    : { point: handSet, keepsHandSetScore: true };
};

/**
 * An import moves a matched task to the person on the sheet. A specialist importing
 * their own sheet must not be able to take a colleague's task that way; a leader
 * can, since that is the same reassignment they could make on the task itself.
 * Like any other bad row, this refuses the whole file.
 */
const refuseRowsOwnedByOtherSpecialist = async (
  actor: AuthUser,
  target: any,
  rows: ImportRow[],
  contexts: any[],
) => {
  if (!importsAsSpecialist(actor, target)) return;
  const claimed = rows
    .map((row) => ({ row, document: documentForRow(row, contexts) }))
    .map((entry) => ({ ...entry, ownerId: entry.document ? effectiveOfficeDocumentOwnerId(entry.document) : '' }))
    .filter((entry) => entry.ownerId && entry.ownerId !== String(target._id));
  if (!claimed.length) return;
  const owners = await UserModel.find({ _id: { $in: [...new Set(claimed.map((entry) => entry.ownerId))] } })
    .select('_id fullName role')
    .populate('role', 'code')
    .lean();
  const specialists = new Map(
    owners
      .filter((owner: any) => worksAsSpecialist(owner.role))
      .map((owner: any) => [String(owner._id), owner.fullName]),
  );
  const errors = claimed
    .filter((entry) => specialists.has(entry.ownerId))
    .map((entry) => `Dòng ${entry.row.row}: nhiệm vụ đang thuộc ${specialists.get(entry.ownerId)}. Hãy nhờ lãnh đạo nhập dòng này.`);
  if (errors.length) throw badRequest('File có nhiệm vụ đang thuộc chuyên viên khác.', { errors: errors.slice(0, 100) });
};

const documentForRow = (row: ImportRow, contexts: any[]) => {
  const content = normalized(row.content);
  return contexts
    .filter((context) => {
      const symbol = normalized(context.management?.overrides?.soKyHieu ?? context.observation?.soKyHieu);
      return symbol && content.startsWith(symbol);
    })
    .sort((left, right) => normalized(right.management?.overrides?.soKyHieu ?? right.observation?.soKyHieu).length - normalized(left.management?.overrides?.soKyHieu ?? left.observation?.soKyHieu).length)[0] ?? null;
};

const objectId = (value: unknown) => String((value as any)?._id ?? value ?? '');
const vietnamDate = (key: string) => {
  const [year, month, day] = key.split('-');
  return `${day}/${month}/${year}`;
};

const importedDocumentId = (importKey: string) => `kpi-import-${importKey}`;

const importedDocumentReference = (row: ImportRow) => {
  const candidate = row.content.match(/^\s*(\d{1,5}\/[A-Za-z0-9Đđ._-]{1,32})(?:\s|$)/u)?.[1];
  return candidate || `PL4-${row.order}/${row.deadlineKey.slice(0, 4)}`;
};

type ImportedIncomingDocument = {
  target: any;
  row: ImportRow;
  importKey: string;
  point: number;
  keepsHandSetScore: boolean;
  importedBy: unknown;
  now: Date;
};

const upsertImportedIncomingDocument = async ({
  target, row, importKey, point, keepsHandSetScore, importedBy, now,
}: ImportedIncomingDocument) => {
  const completed = row.completedQuantity >= row.assignedQuantity;
  const department = target.department ?? null;
  const departmentId = objectId(department) || null;
  const departmentName = typeof department === 'object' ? String(department?.name ?? '') : '';
  const dueDate = vietnamDate(row.deadlineKey);
  const documentId = importedDocumentId(importKey);
  // Writing `management` whole would otherwise reset this: re-importing a row
  // must not bring back a task a leader already excluded.
  const existing: any = await OfficeDocumentContextModel.findOne({
    sourceHost: 'manual.ework.local',
    pageType: 'incoming',
    externalDocumentId: documentId,
  })
    .select('management.notRequired management.scoreEditedBy management.scoreEditedAt')
    .lean();
  const update = await OfficeDocumentContextModel.updateOne(
    {
      sourceHost: 'manual.ework.local',
      pageType: 'incoming',
      externalDocumentId: documentId,
    },
    {
      $set: {
        organizationId: target.organization,
        tenantResolution: 'MANUAL',
        origin: 'MANUAL_INGEST',
        sourceHost: 'manual.ework.local',
        pageType: 'incoming',
        externalDocumentId: documentId,
        sourceUrl: `https://manual.ework.local/kpi-import/${importKey}`,
        observation: {
          available: true,
          modalOpen: true,
          title: 'Văn bản đến',
          subject: row.content,
          soKyHieu: importedDocumentReference(row),
          receivedDate: dueDate,
          dueDate,
          documentForm: row.product,
          priority: 'Thường',
          createdDate: '',
          draftingUnit: '',
          draftingUnitId: '',
          draftingUser: '',
          draftingUserId: '',
          senderUser: '',
          senderUserId: '',
          senderDepartment: '',
          sender: { userId: '', fullName: '', department: '' },
          relatedIncomingSoKyHieu: '',
          comment: `Nhập từ bảng KPI PL4. ${row.product}`,
          point,
          reworkCount: row.reworkCount,
          note: row.product,
          recipients: [{
            userId: String(target.username ?? ''),
            department: departmentName,
            fullName: target.fullName,
            role: 'main',
            entityType: 'person',
          }],
          timeline: [],
        },
        observedAt: now,
        statusSync: {
          status: completed ? 'COMPLETED' : 'PENDING_RESPONSE',
          completed,
          completedRule: completed ? 'KPI_IMPORT' : '',
          completedAt: completed ? row.completedAt ?? now : null,
          trackLogs: [],
          processing: null,
          lastSyncedAt: now,
          lastAttemptAt: now,
          nextRetryAt: null,
          attempts: 0,
          lastError: '',
        },
        management: {
          overrides: {},
          assignment: {
            departmentId,
            departmentName,
            userId: target._id,
            fullName: target.fullName,
          },
          assignmentMode: 'MANUAL',
          kpiImport: {
            importKey,
            point,
            product: row.product,
            assignedQuantity: row.assignedQuantity,
            completedQuantity: row.completedQuantity,
            completedAt: row.completedAt,
            reworkCount: row.reworkCount,
            importedBy,
            importedAt: now,
          },
          manualScore: point,
          note: `Nhập từ bảng KPI PL4. ${row.product}`,
          updatedBy: importedBy,
          updatedAt: now,
          ...(existing?.management?.notRequired ? { notRequired: existing.management.notRequired } : {}),
          ...(keepsHandSetScore
            ? {
                scoreEditedBy: existing?.management?.scoreEditedBy ?? null,
                scoreEditedAt: existing?.management?.scoreEditedAt ?? now,
              }
            : {}),
        },
      },
    },
    { upsert: true },
  );
  return update.upsertedCount > 0 ? 'created' : 'updated';
};

/**
 * Resolves the name in cell B3 to exactly one active account, and refuses in
 * every other case. An import that names the wrong person silently rewrites
 * someone's KPI, so a near miss is reported with the exact reason rather than
 * being guessed at.
 */
const resolveImportTarget = async (rawName: string) => {
  const fullName = rawName.trim().replace(/\s+/gu, ' ');
  if (/^<.*>$/u.test(fullName) || /nh[aâ]p h[oọ] t[eê]n/iu.test(fullName)) {
    throw badRequest('Ô B3 vẫn còn chữ mẫu. Hãy thay bằng đúng họ tên cán bộ, ví dụ "Họ và tên: Nguyễn Văn A".');
  }
  if (fullName.length < 3) throw badRequest(`Họ tên "${fullName}" quá ngắn, không hợp lệ.`);

  // Matching ignores capitalisation and repeated spaces — those are typing
  // noise, not a different person. Vietnamese diacritics are kept significant,
  // since dropping them can merge genuinely different names.
  const escaped = fullName.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
  const matches = await UserModel.find({
    fullName: { $regex: `^${escaped}$`, $options: 'i' },
    status: 'ACTIVE',
  })
    .select('_id username fullName organization department')
    .populate('department', '_id name')
    .limit(5)
    .lean();

  if (matches.length === 1 && isValidObjectId(matches[0]._id)) return matches[0];
  if (matches.length > 1) {
    const accounts = matches.map((user: any) => user.username).filter(Boolean).join(', ');
    throw badRequest(
      `Có ${matches.length} tài khoản đang hoạt động cùng tên "${fullName}" (${accounts}). `
      + 'Không xác định được người nhận KPI — hãy đổi tên hiển thị cho khác nhau rồi nhập lại.',
    );
  }
  throw badRequest(
    `Không tìm thấy nhân sự đang hoạt động tên "${fullName}". `
    + 'Kiểm tra lại chính tả và dấu tiếng Việt, hoặc tài khoản đã bị khóa.',
  );
};

export const importPerformanceWorkbook = async (
  actor: AuthUser,
  file: Express.Multer.File | undefined,
  options: { dryRun?: boolean } = {},
) => {
  if (!file?.buffer?.length) throw badRequest('Chọn một file PL4 .xlsx để nhập.');
  const parsed = await parseWorkbook(file.buffer);
  if (!parsed.rows.length) {
    throw badRequest('File không có dòng nhiệm vụ nào để nhập. Điền ít nhất một dòng phía trên dòng "Tổng cộng".');
  }
  const target = await resolveImportTarget(parsed.fullName);
  await requireImportPermission(actor, target);

  const organizationId = String(target.organization ?? '');
  if (!organizationId) throw badRequest('Nhân sự trong file chưa thuộc tổ chức.');
  const contexts = await OfficeDocumentContextModel.find({ organizationId, pageType: 'incoming' })
    .select('_id observation management')
    .limit(5_000)
    .lean();
  await refuseRowsOwnedByOtherSpecialist(actor, target, parsed.rows, contexts);
  const now = new Date();
  let updatedDocuments = 0;
  let createdDocuments = 0;
  let preservedScores = 0;

  if (options.dryRun) {
    // Everything above has already validated the file, the name and the
    // permission. Report what would happen so the user can confirm first.
    const preview = parsed.rows.map((row) => {
      const matched = documentForRow(row, contexts);
      const { point, keepsHandSetScore } = importedScore(
        row,
        matched ?? importedDocumentFor(importKeyFor(String(target._id), row), contexts),
      );
      return {
        order: row.order,
        content: row.content,
        deadline: row.deadline
          ? new Intl.DateTimeFormat('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh' }).format(new Date(row.deadline))
          : '',
        product: row.product,
        point,
        keepsHandSetScore,
        reworkCount: row.reworkCount,
        completed: row.completedQuantity >= row.assignedQuantity,
        action: matched ? ('update' as const) : ('create' as const),
        matchedSoKyHieu: matched
          ? String(matched.management?.overrides?.soKyHieu ?? matched.observation?.soKyHieu ?? '')
          : '',
      };
    });
    return {
      data: {
        dryRun: true,
        user: {
          id: String(target._id),
          fullName: target.fullName,
          username: target.username,
          departmentName: typeof target.department === 'object' ? String((target.department as any)?.name ?? '') : '',
        },
        importedRows: parsed.rows.length,
        createdDocuments: preview.filter((row) => row.action === 'create').length,
        updatedDocuments: preview.filter((row) => row.action === 'update').length,
        preservedScores: preview.filter((row) => row.keepsHandSetScore).length,
        rows: preview,
      },
    };
  }

  // Every row is written or none is. A half-applied import leaves some tasks
  // reassigned and others not, which is worse than a clean refusal — the user
  // cannot tell what actually landed.
  const written: Array<{ id: any; previous: any | null }> = [];
  const rollback = async () => {
    for (const entry of [...written].reverse()) {
      if (entry.previous) {
        await OfficeDocumentContextModel.replaceOne({ _id: entry.id }, entry.previous);
      } else {
        await OfficeDocumentContextModel.deleteOne({ _id: entry.id });
      }
    }
  };

  try {
  for (const row of parsed.rows) {
    const importKey = importKeyFor(String(target._id), row);
    const matchedDocument = documentForRow(row, contexts);
    const { point, keepsHandSetScore } = importedScore(
      row,
      matchedDocument ?? importedDocumentFor(importKey, contexts),
    );
    if (keepsHandSetScore) preservedScores += 1;
    if (matchedDocument) {
      const snapshot = await OfficeDocumentContextModel.findById(matchedDocument._id).lean();
      written.push({ id: matchedDocument._id, previous: snapshot });
      await OfficeDocumentContextModel.updateOne(
        { _id: matchedDocument._id },
        {
          $set: {
            'management.assignment.userId': target._id,
            'management.assignment.fullName': target.fullName,
            'management.assignment.departmentId': objectId(target.department) || null,
            'management.assignment.departmentName': typeof target.department === 'object' ? String((target.department as any)?.name ?? '') : '',
            // The sheet names who did the work, so it decides the owner over the
            // routing. Without this the task stays with the first specialist.
            'management.assignmentMode': 'MANUAL',
            'management.manualScore': point,
            // Once kept the value equals kpiImport.point, so an older row would no
            // longer read as hand-set on the next import unless it is stamped now.
            ...(keepsHandSetScore
              ? { 'management.scoreEditedAt': matchedDocument.management?.scoreEditedAt ?? now }
              : {}),
            'management.kpiImport': {
              importKey,
              point,
              product: row.product,
              assignedQuantity: row.assignedQuantity,
              completedQuantity: row.completedQuantity,
              completedAt: row.completedAt,
              reworkCount: row.reworkCount,
              importedBy: actor.id,
              importedAt: now,
            },
          },
        },
      );
      updatedDocuments += 1;
      continue;
    }

    const externalDocumentId = importedDocumentId(importKey);
    const before = await OfficeDocumentContextModel.findOne({ externalDocumentId }).lean();
    const result = await upsertImportedIncomingDocument({
      target,
      row,
      importKey,
      point,
      keepsHandSetScore,
      importedBy: actor.id,
      now,
    });
    const after = await OfficeDocumentContextModel.findOne({ externalDocumentId }).select('_id').lean();
    if (after?._id) written.push({ id: after._id, previous: before });
    if (result === 'created') createdDocuments += 1;
    else updatedDocuments += 1;
  }
  } catch (error) {
    await rollback();
    throw error;
  }

  return { data: { user: { id: String(target._id), fullName: target.fullName }, importedRows: parsed.rows.length, createdDocuments, updatedDocuments, preservedScores } };
};

/** Moves the early KPI-import fallback records into incoming office documents. */
export const migrateKpiImportWorksToIncomingDocuments = async () => {
  const works = await WorkDeclarationModel.find({ workSource: 'KPI_IMPORT' })
    .select('_id createdBy assignedBy title description workEndAt declaredPoint status completion kpiImport')
    .lean();
  if (!works.length) return { scanned: 0, createdDocuments: 0, updatedDocuments: 0, removedWorks: 0, skipped: 0 };

  const users = await UserModel.find({
    _id: { $in: works.map((work: any) => work.createdBy).filter(Boolean) },
    status: 'ACTIVE',
  })
    .select('_id username fullName organization department')
    .populate('department', '_id name')
    .lean();
  const usersById = new Map(users.map((user: any) => [objectId(user._id), user]));
  const now = new Date();
  const summary = { scanned: works.length, createdDocuments: 0, updatedDocuments: 0, removedWorks: 0, skipped: 0 };

  for (const work of works as any[]) {
    const target = usersById.get(objectId(work.createdBy));
    const importKey = String(work.kpiImport?.importKey ?? '');
    const deadline = work.workEndAt ? new Date(work.workEndAt) : null;
    if (!target?.organization || !importKey || !deadline || Number.isNaN(deadline.getTime())) {
      summary.skipped += 1;
      continue;
    }
    const assignedQuantity = Math.max(1, Number(work.kpiImport?.assignedQuantity ?? 1));
    const completed = work.status === 'COMPLETED';
    const completedQuantity = completed
      ? assignedQuantity
      : Math.max(0, Math.min(assignedQuantity, Number(work.kpiImport?.completedQuantity ?? 0)));
    const completedAtRaw = work.kpiImport?.completedAt ?? work.completion?.confirmedAt ?? null;
    const completedAt = completedAtRaw ? new Date(completedAtRaw) : null;
    const row: ImportRow = {
      row: 0,
      order: 1,
      content: String(work.title ?? '').trim() || 'Nhiệm vụ nhập KPI PL4',
      deadline,
      deadlineKey: dateKey(deadline),
      product: String(work.kpiImport?.product ?? work.description ?? '').trim() || 'Công việc',
      point: Number(work.declaredPoint ?? 0),
      assignedQuantity,
      completedQuantity,
      completedAt: completedAt && !Number.isNaN(completedAt.getTime()) ? completedAt : null,
      reworkCount: Math.max(0, Number(work.kpiImport?.reworkCount ?? 0)),
    };
    const result = await upsertImportedIncomingDocument({
      target,
      row,
      importKey,
      point: Math.max(0, Number(work.declaredPoint ?? 0)),
      keepsHandSetScore: false,
      importedBy: work.kpiImport?.importedBy ?? work.assignedBy ?? target._id,
      now,
    });
    if (result === 'created') summary.createdDocuments += 1;
    else summary.updatedDocuments += 1;
    const removed = await WorkDeclarationModel.deleteOne({ _id: work._id, workSource: 'KPI_IMPORT' });
    summary.removedWorks += removed.deletedCount;
  }
  return summary;
};

export const parsePerformanceWorkbook = parseWorkbook;

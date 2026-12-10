import { isValidObjectId } from "mongoose";
import ConfigModel from "../models/config.model";
import type { AuthUser } from "../types/auth";
import { badRequest, forbidden } from "../utils/http-error";

/**
 * Automatic score of an outgoing document by its "Hình thức" (documentForm),
 * per organization. Callers pass the documentForm of a publication only; drafts
 * are scored by their subject. Decisions in docs/migration_7-12/chot-diem-va-extension.md:
 * A1, A7, C1–C6, H1–H3.
 */

export type DocumentFormScore = { name: string; point: number };

/** apps/extension/docs/document-form.md (eOffice Lạng Sơn, 09/12/2026) plus "Quy chế" from table [1] (C4). */
export const DEFAULT_DOCUMENT_FORM_SCORES: readonly DocumentFormScore[] = [
  { name: "Giấy xác nhận", point: 0.5 },
  { name: "Công văn", point: 1 },
  { name: "Báo cáo", point: 3 },
  { name: "Biên bản", point: 4 },
  { name: "Hộ tịch", point: 0.5 },
  { name: "Công điện", point: 0.5 },
  { name: "GIẤY ỦY QUYỀN", point: 0.5 },
  { name: "Hướng dẫn", point: 2 },
  { name: "Giấy chứng nhận", point: 0.5 },
  { name: "Kế hoạch", point: 2 },
  { name: "Giấy giới thiệu", point: 0.5 },
  { name: "Nghị định", point: 0.5 },
  { name: "Kết luận", point: 0.5 },
  { name: "Nghị quyết", point: 0.5 },
  { name: "Kinh Doanh", point: 0.5 },
  { name: "Quy định", point: 6 },
  { name: "Chỉ thị", point: 2 },
  { name: "Lịch công tác", point: 0.5 },
  { name: "Đề án", point: 4 },
  { name: "Quyết định", point: 2 },
  { name: "Thông báo", point: 1 },
  { name: "Thông tư", point: 0.5 },
  { name: "Thông tư liên tịch", point: 0.5 },
  { name: "Tờ trình", point: 2 },
  { name: "Phát động", point: 0.5 },
  { name: "Chương trình", point: 4 },
  { name: "Hợp đồng", point: 0.5 },
  { name: "Hợp đồng lao động", point: 0.5 },
  { name: "Báo cáo tuần", point: 0.5 },
  { name: "Phiếu trình", point: 0.5 },
  { name: "Trích lục", point: 0.5 },
  { name: "Giấy mời", point: 1 },
  { name: "Khác", point: 0.5 },
  { name: "Nghị quyết QP", point: 0.5 },
  { name: "Nhận xét", point: 0.5 },
  { name: "Quyết định QP", point: 0.5 },
  { name: "Phương án", point: 4 },
  { name: "Đề nghị", point: 0.5 },
  { name: "Điều lệ", point: 0.5 },
  { name: "Quy chế", point: 6 },
];

/** C3: no diacritics (đ → d), no whitespace at all, lower case: "Báo cáo tuần" → "baocaotuan". */
export const documentFormKey = (value: unknown) =>
  String(value ?? "")
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .replace(/[đĐ]/g, "d")
    .replace(/\s+/gu, "")
    .toLowerCase();

const CONG_VAN = documentFormKey("Công văn");
const KHAC = documentFormKey("Khác");
/** H2: a subject opening with these is a công văn. */
const CONG_VAN_SUBJECT_PREFIXES = [documentFormKey("V/v"), documentFormKey("Về việc")];

export type DocumentFormScoreResult = {
  point: number;
  /** The table entry that gave the point; null when nothing matched (0 points). */
  matchedForm: string | null;
  basis: "DOCUMENT_FORM" | "SUBJECT" | "NONE";
};

/**
 * C1: a documentForm outside the table scores 0, without looking at the subject (H3).
 * C2: with no documentForm, the type is read from the START of the subject (H1),
 * the longest table name winning, "Khác" never matched; "V/v" is a công văn (H2).
 */
export const scoreByDocumentForm = (
  table: readonly DocumentFormScore[],
  documentForm: unknown,
  subject: unknown,
): DocumentFormScoreResult => {
  const entries = table.map((entry) => ({ ...entry, key: documentFormKey(entry.name) }));
  const formKey = documentFormKey(documentForm);
  if (formKey) {
    const match = entries.find((entry) => entry.key === formKey);
    return match
      ? { point: match.point, matchedForm: match.name, basis: "DOCUMENT_FORM" }
      : { point: 0, matchedForm: null, basis: "NONE" };
  }
  const subjectKey = documentFormKey(subject);
  if (!subjectKey) return { point: 0, matchedForm: null, basis: "NONE" };
  if (CONG_VAN_SUBJECT_PREFIXES.some((prefix) => subjectKey.startsWith(prefix))) {
    const congVan = entries.find((entry) => entry.key === CONG_VAN);
    return congVan
      ? { point: congVan.point, matchedForm: congVan.name, basis: "SUBJECT" }
      : { point: 0, matchedForm: null, basis: "NONE" };
  }
  const match = entries
    .filter((entry) => entry.key && entry.key !== KHAC && subjectKey.startsWith(entry.key))
    .sort((left, right) => right.key.length - left.key.length)[0];
  return match
    ? { point: match.point, matchedForm: match.name, basis: "SUBJECT" }
    : { point: 0, matchedForm: null, basis: "NONE" };
};

const configKey = (organizationId: string) => `documentFormScores.${organizationId}`;

/** The organization's table, or the default when it has none (or no organization is known). */
export const documentFormScoreTable = async (
  organizationId: unknown,
): Promise<DocumentFormScore[]> => {
  const id = String((organizationId as any)?._id ?? organizationId ?? "");
  if (!id || !isValidObjectId(id)) return [...DEFAULT_DOCUMENT_FORM_SCORES];
  const config: any = await ConfigModel.findOne({ key: configKey(id) }).lean();
  const entries = config?.value?.entries;
  if (!Array.isArray(entries)) return [...DEFAULT_DOCUMENT_FORM_SCORES];
  // The generic admin config endpoint can write anything here; score only by sound rows.
  return entries.filter((entry: any) =>
    typeof entry?.name === "string"
    && typeof entry?.point === "number"
    && Number.isFinite(entry.point)
    && entry.point >= 0);
};

/** C6: who may change an organization's table. SUPERVISOR joins in step 5. */
const EDITOR_ROLES = new Set(["ADMIN", "OFFICE_CHIEF", "SUPERVISOR"]);

const targetOrganization = (actor: AuthUser, requested: unknown) => {
  const own = String(actor.organization ?? "");
  const wanted = typeof requested === "string" && requested.trim() ? requested.trim() : own;
  if (!wanted || !isValidObjectId(wanted)) throw badRequest("organizationId is required.");
  if (wanted !== own && actor.role?.code !== "ADMIN")
    throw forbidden("Bảng điểm của tổ chức khác không xem hay sửa được.");
  return wanted;
};

const normalizeEntries = (value: unknown): DocumentFormScore[] => {
  if (!Array.isArray(value) || value.length > 200)
    throw badRequest("entries must be an array of at most 200 items.");
  const seen = new Set<string>();
  return value.map((item, index) => {
    if (!item || typeof item !== "object" || Array.isArray(item))
      throw badRequest(`entries[${index}] must be an object.`);
    const name = typeof (item as any).name === "string" ? (item as any).name.trim() : "";
    const point = Number((item as any).point);
    if (!name || name.length > 200) throw badRequest(`entries[${index}].name is required (at most 200 characters).`);
    if (typeof (item as any).point !== "number" || !Number.isFinite(point) || point < 0 || point > 1000)
      throw badRequest(`entries[${index}].point must be a number from 0 to 1000.`);
    const key = documentFormKey(name);
    if (!key) throw badRequest(`entries[${index}].name is required.`);
    if (seen.has(key)) throw badRequest(`entries[${index}].name "${name}" trùng với một hình thức khác.`);
    seen.add(key);
    return { name, point };
  });
};

export const getDocumentFormScores = async (actor: AuthUser, organizationId?: unknown) => {
  const id = targetOrganization(actor, organizationId);
  const config: any = await ConfigModel.findOne({ key: configKey(id) }).lean();
  const custom = Array.isArray(config?.value?.entries);
  return {
    data: {
      organizationId: id,
      isDefault: !custom,
      entries: custom ? config.value.entries : [...DEFAULT_DOCUMENT_FORM_SCORES],
      updatedAt: custom ? config.updatedAt ?? null : null,
      updatedBy: custom ? config.value.updatedBy ?? null : null,
      canEdit: EDITOR_ROLES.has(String(actor.role?.code ?? "")),
    },
  };
};

/**
 * C5: the point is stored on each document when it is scored, so a changed
 * table applies to documents received from then on, not to scored ones.
 */
export const setDocumentFormScores = async (actor: AuthUser, body: unknown) => {
  if (!EDITOR_ROLES.has(String(actor.role?.code ?? "")))
    throw forbidden("Chỉ quản trị và chánh văn phòng được sửa bảng điểm.");
  const input = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
  const id = targetOrganization(actor, input.organizationId);
  const entries = normalizeEntries(input.entries);
  await ConfigModel.findOneAndUpdate(
    { key: configKey(id) },
    { $set: { value: { entries, updatedBy: actor.id } } },
    { upsert: true, new: true, runValidators: true },
  );
  return getDocumentFormScores(actor, id);
};

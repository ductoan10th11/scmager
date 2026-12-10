import assert from "node:assert/strict";
import test from "node:test";
import OfficeDocumentContextModel from "../models/office-document-context.model";
import OrganizationModel from "../models/organization.model";
import RoleModel from "../models/role.model";
import UserModel from "../models/user.model";
import {
  DEFAULT_DOCUMENT_FORM_SCORES,
  documentFormKey,
  getDocumentFormScores,
  scoreByDocumentForm,
  setDocumentFormScores,
} from "../services/document-form-score.service";
import {
  updateManagedOfficeDocumentContext,
  upsertOfficeDocumentContext,
} from "../services/office-document-context.service";
import type { AuthUser } from "../types/auth";
import { useMongoReplSet } from "./helpers/mongo-rs";

const table = DEFAULT_DOCUMENT_FORM_SCORES;
const score = (documentForm: string, subject = "") => scoreByDocumentForm(table, documentForm, subject);

test("form names compare without diacritics, spaces or case (C3)", () => {
  assert.equal(documentFormKey("Báo cáo tuần"), "baocaotuan");
  assert.equal(documentFormKey("Đề án"), "dean");
  assert.equal(documentFormKey("GIẤY ỦY QUYỀN"), documentFormKey("Giấy uỷ  quyền"));
  // Composed and decomposed Unicode give the same key.
  assert.equal(documentFormKey("Quyết định".normalize("NFD")), documentFormKey("Quyết định".normalize("NFC")));
});

test("the default table is the 39 eOffice forms plus Quy chế, with unique keys", () => {
  assert.equal(table.length, 40);
  assert.equal(new Set(table.map((entry) => documentFormKey(entry.name))).size, 40);
  assert.equal(score("Quy chế").point, 6);
});

test("documentForm decides when present; outside the table it scores 0 (C1, H3)", () => {
  assert.deepEqual(score("Báo cáo"), { point: 3, matchedForm: "Báo cáo", basis: "DOCUMENT_FORM" });
  assert.equal(score("Báo cáo tuần").point, 0.5);
  assert.equal(score("Quyết định QP").point, 0.5);
  assert.equal(score("Quyết định").point, 2);
  assert.equal(score("giấy ủy quyền").point, 0.5);
  // Not in the table: 0, and the subject is not consulted.
  assert.deepEqual(score("Hình thức mới", "Báo cáo kết quả"), { point: 0, matchedForm: null, basis: "NONE" });
});

test("without documentForm the type is read from the start of the subject (C2, H1, H2)", () => {
  assert.deepEqual(score("", "Báo cáo kết quả thực hiện quý IV"), { point: 3, matchedForm: "Báo cáo", basis: "SUBJECT" });
  assert.equal(score("", "Báo cáo tuần 48").point, 0.5);
  assert.equal(score("", "Kế hoạch triển khai quy chế dân chủ").matchedForm, "Kế hoạch");
  assert.equal(score("", "Hợp đồng lao động với ông A").matchedForm, "Hợp đồng lao động");
  // V/v and Về việc are công văn, even when a type word follows later.
  assert.deepEqual(score("", "V/v thực hiện theo quy định về PCCC"), { point: 1, matchedForm: "Công văn", basis: "SUBJECT" });
  assert.equal(score("", "Về việc báo cáo số liệu").matchedForm, "Công văn");
  // Only the start counts, and "Khác" is never read from a subject.
  assert.equal(score("", "Khắc phục hậu quả mưa lũ").point, 0);
  assert.equal(score("", "Gia cố đê an toàn mùa lũ").point, 0);
  assert.equal(score("", "Triển khai quy định mới").point, 0);
  assert.deepEqual(score("", ""), { point: 0, matchedForm: null, basis: "NONE" });
});

const rs = useMongoReplSet();
let orgA = "";
let orgB = "";
const actorOf = (role: string, organization: string): AuthUser => ({
  id: "507f1f77bcf86cd799439011", email: "a@example.test", username: "a", fullName: "A",
  role: { id: "r", code: role, level: 1 }, organization, department: null, status: "ACTIVE",
});

const seed = async () => {
  await rs.reset();
  await OfficeDocumentContextModel.createCollection().catch(() => undefined);
  await OfficeDocumentContextModel.syncIndexes();
  const [a, b] = await OrganizationModel.create([
    { name: "UBND Xã A", code: "XA-A", type: "COMMUNE" },
    { name: "UBND Xã B", code: "XA-B", type: "COMMUNE" },
  ]);
  orgA = String(a._id);
  orgB = String(b._id);
  const role = await RoleModel.create({ code: "SPECIALIST", name: "Chuyên viên", level: 4 });
  await UserModel.create({
    username: "ttb", fullName: "Trần Thị B", email: "ttb@example.test",
    role: role._id, organization: a._id, status: "ACTIVE",
  });
};

test("an organization reads the default table until it saves its own; only ADMIN and OFFICE_CHIEF edit (C6)", async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  await seed();
  const chief = actorOf("OFFICE_CHIEF", orgA);
  const initial = await getDocumentFormScores(actorOf("SPECIALIST", orgA));
  assert.equal(initial.data.isDefault, true);
  assert.equal(initial.data.entries.length, 40);
  assert.equal(initial.data.canEdit, false);

  await assert.rejects(
    setDocumentFormScores(actorOf("SPECIALIST", orgA), { entries: [{ name: "Báo cáo", point: 9 }] }),
    (error: any) => error.statusCode === 403,
  );
  await assert.rejects(
    setDocumentFormScores(chief, { organizationId: orgB, entries: [{ name: "Báo cáo", point: 9 }] }),
    (error: any) => error.statusCode === 403,
  );
  for (const entries of [
    [{ name: "Báo cáo", point: 1 }, { name: "BÁO  CÁO", point: 2 }],
    [{ name: "", point: 1 }],
    [{ name: "Báo cáo", point: -1 }],
    [{ name: "Báo cáo", point: "3" }],
  ]) {
    await assert.rejects(setDocumentFormScores(chief, { entries }), (error: any) => error.statusCode === 400);
  }

  const saved = await setDocumentFormScores(chief, { entries: [{ name: "Báo cáo", point: 9 }, { name: "Tờ trình", point: 2.5 }] });
  assert.equal(saved.data.isDefault, false);
  assert.deepEqual(saved.data.entries, [{ name: "Báo cáo", point: 9 }, { name: "Tờ trình", point: 2.5 }]);
  // The other organization keeps the default.
  const other = await getDocumentFormScores(actorOf("ADMIN", orgA), orgB);
  assert.equal(other.data.isDefault, true);
});

test("a product sent without a point is scored by its organization's table and the score is kept (C5)", async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  await seed();
  await setDocumentFormScores(actorOf("OFFICE_CHIEF", orgA), { entries: [{ name: "Báo cáo", point: 9 }] });
  const product = (documentId: string, extra: Record<string, unknown> = {}) => ({
    available: true, modalOpen: true, pageType: "outgoing", title: "Văn bản đi",
    documentId, subject: "Báo cáo kết quả", soKyHieu: "", documentForm: "Báo cáo",
    draftingUser: "Trần Thị B", draftingUserId: "ttb.lsn", point: null, reworkCount: 0,
    recipients: [], timeline: [], url: "https://vanphongdientu.langson.gov.vn/x", ...extra,
  });
  await upsertOfficeDocumentContext(product("1"));
  const first: any = await OfficeDocumentContextModel.findOne({ externalDocumentId: "1" }).lean();
  assert.equal(String(first.organizationId), orgA);
  assert.equal(first.management.manualScore, 9);
  assert.equal(first.management.product.scoreSource, "AUTO_TYPE");
  assert.equal(first.management.product.scoreStatus, "APPROVED");

  // The table changes: the stored score stays until the document is sent again.
  await setDocumentFormScores(actorOf("OFFICE_CHIEF", orgA), { entries: [{ name: "Báo cáo", point: 4 }] });
  const unchanged: any = await OfficeDocumentContextModel.findOne({ externalDocumentId: "1" }).lean();
  assert.equal(unchanged.management.manualScore, 9);
  await upsertOfficeDocumentContext(product("2"));
  const second: any = await OfficeDocumentContextModel.findOne({ externalDocumentId: "2" }).lean();
  assert.equal(second.management.manualScore, 4);

  // A draft's documentForm may be a wrong default: only its subject counts.
  await upsertOfficeDocumentContext(product("4", { documentForm: "Công văn" }));
  const fourth: any = await OfficeDocumentContextModel.findOne({ externalDocumentId: "4" }).lean();
  assert.equal(fourth.management.manualScore, 4);
  assert.equal(fourth.management.product.scoreBasis, "SUBJECT");

  // A subject the table does not list scores 0, whatever form the draft claims.
  await upsertOfficeDocumentContext(product("3", { subject: "Tờ trình xin kinh phí" }));
  const third: any = await OfficeDocumentContextModel.findOne({ externalDocumentId: "3" }).lean();
  assert.equal(third.management.manualScore, 0);
  assert.equal(third.management.product.scoreBasis, "NONE");
});

test("a hand-set product score beats later sends; clearing it hands the score back to eOffice or the table (A5)", async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  await seed();
  const chief = actorOf("OFFICE_CHIEF", orgA);
  await setDocumentFormScores(chief, { entries: [{ name: "Báo cáo", point: 9 }] });
  const product = (point: number | null) => ({
    available: true, modalOpen: true, pageType: "outgoing", title: "Văn bản đi",
    documentId: "7", subject: "Báo cáo kết quả", soKyHieu: "", documentForm: "Báo cáo",
    draftingUser: "Trần Thị B", draftingUserId: "ttb.lsn", point, reworkCount: 0,
    recipients: [], timeline: [], url: "https://vanphongdientu.langson.gov.vn/x",
  });
  const stored = async (): Promise<any> => OfficeDocumentContextModel.findOne({ externalDocumentId: "7" }).lean();
  await upsertOfficeDocumentContext(product(null));
  const id = String((await stored())._id);
  assert.equal((await stored()).management.manualScore, 9);

  await updateManagedOfficeDocumentContext(chief, id, { management: { manualScore: 5 } });
  assert.equal((await stored()).management.product.scoreSource, "MANUAL");
  await upsertOfficeDocumentContext(product(2));
  assert.equal((await stored()).management.manualScore, 5, "a send does not replace a hand-set score");

  // Cleared: the latest eOffice point (2) is in force again, at once.
  await updateManagedOfficeDocumentContext(chief, id, { management: { manualScore: null } });
  let current = await stored();
  assert.equal(current.management.manualScore, 2);
  assert.equal(current.management.product.scoreSource, "EOFFICE");
  assert.equal(current.management.product.scoreStatus, "APPROVED");

  // eOffice drops its point: the table scores it again.
  await upsertOfficeDocumentContext(product(null));
  current = await stored();
  assert.equal(current.management.manualScore, 9);
  assert.equal(current.management.product.scoreSource, "AUTO_TYPE");
});

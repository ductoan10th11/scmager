import assert from "node:assert/strict";
import crypto from "node:crypto";
import { createServer } from "node:http";
import test from "node:test";
import app from "../app";
import DepartmentModel from "../models/department.model";
import OfficeDocumentContextModel from "../models/office-document-context.model";
import OrganizationModel from "../models/organization.model";
import RoleModel from "../models/role.model";
import UserModel from "../models/user.model";
import {
  applyOfficeDocumentBusinessCompletion,
  effectiveOfficeDocumentCompletion,
} from "../services/office-document-completion.service";
import { upsertOfficeDocumentContext } from "../services/office-document-context.service";
import { receiveOutgoingPublication } from "../services/office-document-publication.service";
import { useMongoReplSet } from "./helpers/mongo-rs";

const rs = useMongoReplSet();
const URL = "https://vanphongdientu.langson.gov.vn/main?vb";
let orgId = "";
let drafterId = "";

const seed = async () => {
  await rs.reset();
  await OfficeDocumentContextModel.createCollection().catch(() => undefined);
  await OfficeDocumentContextModel.syncIndexes();
  const role = await RoleModel.create({ code: "SPECIALIST", name: "Chuyên viên", level: 4 });
  const org = await OrganizationModel.create({ name: "UBND Xã A", code: "XA-A", type: "COMMUNE" });
  const dept = await DepartmentModel.create({ organization: org._id, name: "Trung tâm Dịch vụ công ích xã", code: "DVCI" });
  const drafter = await UserModel.create({
    username: "ttb", fullName: "Trần Thị B", email: "ttb@example.test",
    role: role._id, organization: org._id, department: dept._id, status: "ACTIVE",
  });
  orgId = String(org._id);
  drafterId = String(drafter._id);
};

const incoming = (documentId = "2580048") => ({
  available: true, modalOpen: true, pageType: "incoming", title: "Văn bản đến",
  documentId, subject: "V/v góp ý dự thảo", soKyHieu: "4715/SYT-NVYD",
  receivedDate: "01/12/2026", dueDate: "15/12/2026", priority: "Thường",
  sender: { userId: "ldx.lsn", fullName: "Lãnh đạo", department: "UBND xã" },
  comment: "Đề nghị xử lý\n[GV]", note: "Đề nghị xử lý",
  recipients: [{ userId: "ttb.lsn", department: "Trần Thị B", fullName: "Trần Thị B", role: "main", entityType: "person" }],
  timeline: [], url: URL,
});

const draft = (documentId = "2585446", extra: Record<string, unknown> = {}) => ({
  available: true, modalOpen: true, pageType: "outgoing_c2", title: "Dự thảo Văn bản đi C2",
  documentId, subject: "Báo cáo kết quả thực hiện", soKyHieu: "", dueDate: "",
  documentForm: "Báo cáo", priority: "Thường", createdDate: "07/12/2026",
  draftingUnit: "Trung tâm Dịch vụ công ích xã", draftingUnitId: "240",
  draftingUser: "Trần Thị B", draftingUserId: "ttb.lsn",
  sender: { userId: "ttb.lsn", fullName: "Trần Thị B", department: "Trung tâm Dịch vụ công ích xã" },
  relatedIncomingSoKyHieu: "4715/SYT-NVYD", relatedIncomingDocumentId: "2580048",
  comment: "Kính trình\n[P=5,R=1,GV]", point: 5, reworkCount: 1, note: "Kính trình",
  recipients: [], timeline: [], url: URL, ...extra,
});

const publication = (documentId = "2585446", extra: Record<string, unknown> = {}) => ({
  available: true, modalOpen: true, pageType: "outgoing_management", title: "Quản lý văn bản đi - Chờ xử lý",
  documentId, subject: "Báo cáo kết quả thực hiện", soKyHieu: "65/BC-DVCI",
  publishedDate: "08/12/2026", dueDate: "", documentForm: "Báo cáo", documentCategory: "Văn bản mới",
  priority: "Thường", createdDate: "07/12/2026",
  draftingUnit: "Trung tâm Dịch vụ công ích xã", draftingUnitId: "240",
  draftingUser: "Trần Thị B", draftingUserId: "ttb.lsn", signer: "",
  sender: { userId: "vanthu.lsn", fullName: "Văn thư", department: "Trung tâm Dịch vụ công ích xã" },
  relatedIncomingSoKyHieu: "4715/SYT-NVYD", relatedIncomingDocumentId: "2580048",
  timeline: [{ TT: "1", "Nội dung": "Ban hành" }], url: URL, ...extra,
});

const PUBLISHED_AT = new Date("2026-12-08T23:59:59+07:00");
const stored = (pageType: string, documentId: string) =>
  OfficeDocumentContextModel.findOne({ pageType, externalDocumentId: documentId }).lean() as Promise<any>;

test("publication updates the draft it publishes and completes the task it answers", async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  await seed();
  await upsertOfficeDocumentContext(incoming());
  await upsertOfficeDocumentContext(draft());

  const result = await receiveOutgoingPublication(publication());
  assert.equal(result.data.created, false);
  assert.equal(await OfficeDocumentContextModel.countDocuments({ pageType: { $ne: "incoming" } }), 1);

  const product = await stored("outgoing_c2", "2585446");
  assert.equal(product.observation.soKyHieu, "65/BC-DVCI");
  assert.equal(product.observation.publishedDate, "08/12/2026");
  assert.equal(product.observation.documentCategory, "Văn bản mới");
  // The clerk sent it: the drafter's sender, score, rework and note stay.
  assert.equal(product.observation.sender.userId, "ttb.lsn");
  assert.equal(product.observation.point, 5);
  assert.equal(product.observation.reworkCount, 1);
  assert.equal(product.observation.note, "Kính trình");
  assert.equal(product.management.publication.published, true);
  assert.equal(product.management.publication.clerk.userId, "vanthu.lsn");
  assert.deepEqual(product.management.product.relatedIncomingExternalIds, ["2580048"]);

  const task = await stored("incoming", "2580048");
  assert.equal(result.data.completedIncomingId, String(task._id));
  assert.equal(task.management.businessCompletion.evidenceType, "PUBLICATION");
  assert.equal(String(task.management.businessCompletion.evidenceId), String(product._id));
  assert.equal(String(task.management.businessCompletion.submittedBy), drafterId);
  assert.equal(task.management.businessCompletion.point, null);
  const completion = effectiveOfficeDocumentCompletion(task);
  assert.equal(completion.completed, true);
  assert.equal(completion.source, "PUBLICATION");
  assert.equal(completion.completedAt?.getTime(), PUBLISHED_AT.getTime());
});

test("a publication that arrives first creates the product, which later drafts update", async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  await seed();
  const result = await receiveOutgoingPublication(publication());
  assert.equal(result.data.created, true);
  assert.equal(result.data.completedIncomingId, null);
  const product = await stored("outgoing", "2585446");
  assert.equal(String(product.organizationId), orgId);
  assert.equal(String(product.management.assignment.userId), drafterId);
  assert.equal(product.observation.point, null);
  assert.equal(product.observation.documentForm, "Báo cáo");
  assert.equal(product.management.publication.published, true);

  // The same eOffice document seen later on the C2 screen is the same product.
  await upsertOfficeDocumentContext(draft());
  assert.equal(await OfficeDocumentContextModel.countDocuments({ pageType: { $ne: "incoming" } }), 1);
  const updated = await stored("outgoing", "2585446");
  assert.equal(updated.observation.point, 5);
  assert.equal(updated.management.publication.published, true);

  // The task reaching the server afterwards is complete on arrival.
  await upsertOfficeDocumentContext(incoming());
  const task = await stored("incoming", "2580048");
  assert.equal(task.management.businessCompletion.evidenceType, "PUBLICATION");
  assert.equal(effectiveOfficeDocumentCompletion(task).completedAt?.getTime(), PUBLISHED_AT.getTime());
});

test("a publication without a related incoming ID completes nothing", async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  await seed();
  await upsertOfficeDocumentContext(incoming());
  const result = await receiveOutgoingPublication(publication("2585446", {
    relatedIncomingDocumentId: "", relatedIncomingSoKyHieu: "",
  }));
  assert.equal(result.data.completedIncomingId, null);
  const task = await stored("incoming", "2580048");
  assert.notEqual(task.management.businessCompletion.completed, true);
});

test("the first publication completes the task; later ones and the track log do not move it", async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  await seed();
  await upsertOfficeDocumentContext(incoming());
  // The track log already says completed, on an earlier day.
  await OfficeDocumentContextModel.updateOne(
    { pageType: "incoming", externalDocumentId: "2580048" },
    { $set: { "statusSync.completed": true, "statusSync.completedAt": new Date("2026-12-05T10:00:00+07:00") } },
  );
  await receiveOutgoingPublication(publication("2585446"));
  const second = await receiveOutgoingPublication(publication("2585447", {
    soKyHieu: "66/BC-DVCI", publishedDate: "10/12/2026",
  }));
  assert.equal(second.data.completedIncomingId, null);

  const first = await stored("outgoing", "2585446");
  const task = await stored("incoming", "2580048");
  assert.equal(String(task.management.businessCompletion.evidenceId), String(first._id));
  const completion = effectiveOfficeDocumentCompletion(task);
  assert.equal(completion.source, "PUBLICATION");
  assert.equal(completion.completedAt?.getTime(), PUBLISHED_AT.getTime());
});

test("a publication without a date completes the task on receipt", async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  await seed();
  await upsertOfficeDocumentContext(incoming());
  const before = Date.now();
  await receiveOutgoingPublication(publication("2585446", { publishedDate: "" }));
  const task = await stored("incoming", "2580048");
  const at = effectiveOfficeDocumentCompletion(task).completedAt!.getTime();
  assert.ok(at >= before && at <= Date.now());
});

test("linking the very product the clerk published counts as satisfied, not completed elsewhere", async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  await seed();
  await upsertOfficeDocumentContext(incoming());
  await receiveOutgoingPublication(publication());
  const product = await stored("outgoing", "2585446");
  const task = await stored("incoming", "2580048");
  const input = {
    incomingDocumentId: String(task._id), organizationId: orgId, evidenceType: "DOCUMENT_RESULT" as const,
    evidenceId: "507f1f77bcf86cd799439011", submittedBy: drafterId, submittedAt: new Date(),
    approvedBy: drafterId, approvedAt: new Date(), point: null, reworkCount: 0,
  };
  assert.equal(await applyOfficeDocumentBusinessCompletion(input), null);
  const same = await applyOfficeDocumentBusinessCompletion({ ...input, answeringProductId: String(product._id) });
  assert.equal(String((same as any)?._id), String(task._id));
  const after = await stored("incoming", "2580048");
  assert.equal(after.management.businessCompletion.evidenceType, "PUBLICATION");
});

test("the extension endpoint accepts outgoing_management", async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  await seed();
  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as { port: number };
  try {
    const body = JSON.stringify(publication());
    const timestamp = String(Date.now());
    const nonce = `pub-${timestamp}`;
    const response = await fetch(`http://127.0.0.1:${address.port}/api/extension/office-contexts`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-EWork-Timestamp": timestamp,
        "X-EWork-Nonce": nonce,
        "X-EWork-Extension-Id": "abcdefghijklmnopabcdefghijklmnop",
        "X-EWork-Signature": crypto.createHmac("sha256", "ework-ext-secret-2026-v1")
          .update(`${timestamp}.${nonce}.${body}`).digest("hex"),
      },
      body,
    });
    assert.equal(response.status, 201);
    const json = await response.json();
    assert.equal(json.data.pageType, "outgoing_management");
    assert.equal(await OfficeDocumentContextModel.countDocuments({ pageType: "outgoing" }), 1);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("an automatic score follows the documentForm the publication brings", async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  await seed();
  await upsertOfficeDocumentContext(draft("2585446", {
    documentForm: "", subject: "V/v góp ý dự thảo", point: null, comment: "", note: "",
  }));
  const before = await stored("outgoing_c2", "2585446");
  assert.equal(before.management.manualScore, 1);
  assert.equal(before.management.product.scoreBasis, "SUBJECT");

  await receiveOutgoingPublication(publication("2585446", { documentForm: "Báo cáo" }));
  const after = await stored("outgoing_c2", "2585446");
  assert.equal(after.management.manualScore, 3);
  assert.equal(after.management.product.scoreForm, "Báo cáo");
  assert.equal(after.management.product.scoreSource, "AUTO_TYPE");
});

test("publication settles the score by its documentForm; a draft sent later changes nothing", async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  await seed();
  // The draft claims "Báo cáo" (3) but its subject says công văn (1).
  const wrongForm = { documentForm: "Báo cáo", subject: "V/v góp ý dự thảo", point: null, comment: "", note: "" };
  await upsertOfficeDocumentContext(draft("2585446", wrongForm));
  assert.equal((await stored("outgoing_c2", "2585446")).management.manualScore, 1);

  await receiveOutgoingPublication(publication("2585446", { documentForm: "Giấy mời", subject: "V/v góp ý dự thảo" }));
  const settled = await stored("outgoing_c2", "2585446");
  assert.equal(settled.management.product.scoreForm, "Giấy mời");
  assert.equal(settled.management.product.scoreBasis, "DOCUMENT_FORM");
  assert.equal(settled.management.publication.documentForm, "Giấy mời");

  // A repeat with another type settles on that type.
  await receiveOutgoingPublication(publication("2585446", { documentForm: "Kế hoạch", subject: "V/v góp ý dự thảo" }));
  assert.equal((await stored("outgoing_c2", "2585446")).management.manualScore, 2);

  await upsertOfficeDocumentContext(draft("2585446", { ...wrongForm, point: 9 }));
  const after = await stored("outgoing_c2", "2585446");
  assert.equal(after.management.manualScore, 2);
  assert.equal(after.management.product.scoreForm, "Kế hoạch");
  assert.equal(after.management.product.scoreSource, "AUTO_TYPE");
  assert.equal(after.observation.documentForm, "Kế hoạch");

  // A repeated publication that could not read the type keeps the settled one.
  await receiveOutgoingPublication(publication("2585446", { documentForm: "", subject: "V/v góp ý dự thảo" }));
  assert.equal((await stored("outgoing_c2", "2585446")).management.product.scoreForm, "Kế hoạch");
});

test("a publication without a documentForm is scored by the subject, not by the draft's form", async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  await seed();
  await upsertOfficeDocumentContext(draft("2585446", { documentForm: "Báo cáo", subject: "V/v góp ý dự thảo", point: null }));
  await receiveOutgoingPublication(publication("2585446", { documentForm: "", subject: "V/v góp ý dự thảo" }));
  const product = await stored("outgoing_c2", "2585446");
  assert.equal(product.management.product.scoreBasis, "SUBJECT");
  assert.equal(product.management.product.scoreForm, "Công văn");
});

test("a score typed in eOffice is kept at publication (A5)", async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  await seed();
  await upsertOfficeDocumentContext(draft());
  await receiveOutgoingPublication(publication());
  const product = await stored("outgoing_c2", "2585446");
  assert.equal(product.management.manualScore, 5);
  assert.equal(product.management.product.scoreSource, "EOFFICE");
});

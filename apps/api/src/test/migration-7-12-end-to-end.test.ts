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
import { effectiveOfficeDocumentCompletion } from "../services/office-document-completion.service";
import { performanceOverviewService } from "../services/performance.service";
import { useMongoReplSet } from "./helpers/mongo-rs";

/**
 * Step 7 of docs/migration_7-12/chot-diem-va-extension.md: the whole new flow,
 * from signed extension sends to the KPI table, on an empty database.
 */
const rs = useMongoReplSet();
const URL = "https://vanphongdientu.langson.gov.vn/main?vb";

const send = async (port: number, payload: Record<string, unknown>) => {
  const body = JSON.stringify(payload);
  const timestamp = String(Date.now());
  const nonce = crypto.randomUUID();
  const response = await fetch(`http://127.0.0.1:${port}/api/extension/office-contexts`, {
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
  return { status: response.status, json: await response.json() as any };
};

const drafter = { userId: "ttb.lsn", fullName: "Trần Thị B", department: "Trung tâm Dịch vụ công ích xã" };
const common = { available: true, modalOpen: true, priority: "Thường", timeline: [], url: URL };

test("incoming task, draft, publication and KPI work together on a clean database", async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  await rs.reset();
  await OfficeDocumentContextModel.createCollection().catch(() => undefined);
  await OfficeDocumentContextModel.syncIndexes();
  const specialistRole = await RoleModel.create({ code: "SPECIALIST", name: "Chuyên viên", level: 4 });
  const chiefRole = await RoleModel.create({ code: "OFFICE_CHIEF", name: "Chánh văn phòng", level: 1 });
  const org = await OrganizationModel.create({ name: "UBND Xã A", code: "XA-A", type: "COMMUNE" });
  const dept = await DepartmentModel.create({ organization: org._id, name: "Trung tâm Dịch vụ công ích xã", code: "DVCI" });
  const specialist = await UserModel.create({
    username: "ttb", fullName: "Trần Thị B", email: "ttb@example.test",
    role: specialistRole._id, organization: org._id, department: dept._id, status: "ACTIVE",
  });
  const chief = await UserModel.create({
    username: "cvp", fullName: "Chánh văn phòng", email: "cvp@example.test",
    role: chiefRole._id, organization: org._id, department: null, status: "ACTIVE",
  });

  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  try {
    // B5: no documentId, answered 2xx and dropped.
    const noId = await send(port, { ...common, pageType: "outgoing_c2", documentId: "", subject: "Báo cáo" });
    assert.equal(noId.status, 200);
    assert.equal(noId.json.skipped, true);

    // The chief assigns an incoming document due Thursday 10/12/2026.
    const incoming = await send(port, {
      ...common, pageType: "incoming", title: "Văn bản đến",
      documentId: "3000001", subject: "V/v báo cáo kết quả", soKyHieu: "100/UBND",
      receivedDate: "09/12/2026", dueDate: "10/12/2026",
      sender: { userId: "cvp.lsn", fullName: "Chánh văn phòng", department: "UBND xã" },
      comment: "Đề nghị xử lý\n[GV]", note: "Đề nghị xử lý",
      recipients: [{ userId: "ttb.lsn", fullName: "Trần Thị B", department: "Trần Thị B", role: "main", entityType: "person" }],
      // An incoming payload never carries a point (A6); one sent anyway is ignored.
      point: 7,
    });
    assert.equal(incoming.status, 201);

    // The specialist drafts the answer: no point given, so the table scores it (A1, A5).
    const draft = await send(port, {
      ...common, pageType: "outgoing_c2", title: "Dự thảo Văn bản đi C2",
      documentId: "3000002", subject: "Báo cáo kết quả thực hiện", soKyHieu: "", dueDate: "",
      documentForm: "Báo cáo", createdDate: "10/12/2026",
      draftingUnit: drafter.department, draftingUnitId: "240",
      draftingUser: drafter.fullName, draftingUserId: drafter.userId, sender: drafter,
      relatedIncomingDocumentId: "3000001", relatedIncomingSoKyHieu: "100/UBND",
      comment: "Kính trình\n[R=0,GV]", point: null, reworkCount: 0, note: "Kính trình", recipients: [],
    });
    assert.equal(draft.status, 201);

    // The clerk publishes it on Monday 14/12/2026: Friday and Monday late (J1).
    const published = await send(port, {
      ...common, pageType: "outgoing_management", title: "Quản lý văn bản đi - Chờ xử lý",
      documentId: "3000002", subject: "Báo cáo kết quả thực hiện", soKyHieu: "65/BC-DVCI",
      publishedDate: "14/12/2026", dueDate: "", documentForm: "Báo cáo", documentCategory: "Văn bản mới",
      createdDate: "10/12/2026", draftingUnit: drafter.department, draftingUnitId: "240",
      draftingUser: drafter.fullName, draftingUserId: drafter.userId, signer: "",
      sender: { userId: "vanthu.lsn", fullName: "Văn thư", department: drafter.department },
      relatedIncomingDocumentId: "3000001", relatedIncomingSoKyHieu: "100/UBND",
    });
    assert.equal(published.status, 200);

    const task: any = await OfficeDocumentContextModel.findOne({ pageType: "incoming", externalDocumentId: "3000001" }).lean();
    const product: any = await OfficeDocumentContextModel.findOne({ pageType: "outgoing_c2", externalDocumentId: "3000002" }).lean();
    assert.equal(await OfficeDocumentContextModel.countDocuments(), 2, "the publication made no record of its own (B4)");

    assert.equal(String(task.organizationId), String(org._id));
    assert.equal(String(task.management.assignment.userId), String(specialist._id));
    assert.equal(task.management.manualScore ?? null, null, "an incoming document has no score (A6)");
    const completion = effectiveOfficeDocumentCompletion(task);
    assert.equal(completion.completed, true, "the publication completes the task (D5)");
    assert.equal(completion.source, "PUBLICATION");

    assert.equal(String(product.management.assignment.userId), String(specialist._id));
    assert.equal(product.management.manualScore, 3, "Báo cáo scores 3 in the default table");
    assert.equal(product.management.product.scoreSource, "AUTO_TYPE");
    assert.equal(product.management.product.scoreStatus, "APPROVED", "no approval step (A4)");
    assert.equal(product.management.publication.published, true);
    assert.equal(product.observation.soKyHieu, "65/BC-DVCI");

    const actor: any = {
      id: String(chief._id), username: "cvp", fullName: "Chánh văn phòng",
      organization: String(org._id), department: null, role: { code: "OFFICE_CHIEF", level: 1 },
    };
    const data: any = (await performanceOverviewService(actor, { period: "2026-12" })).data;
    const taskRow = data.documents.find((row: any) => row.id === String(task._id));
    const productRow = data.documents.find((row: any) => row.id === String(product._id));
    assert.equal(taskRow?.point ?? 0, 0);
    assert.ok(productRow, "the product is in the KPI table");
    assert.equal(productRow.point, 3);
    assert.equal(productRow.lateWorkingDays, 2);
    assert.equal(productRow.creditedPoint, 1.5, "two late working days take 50% (J1)");
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

import assert from "node:assert/strict";
import test from "node:test";
import { Types } from "mongoose";
import DocumentResultLinkModel from "../models/document-result-link.model";
import LeadershipAssessmentModel from "../models/leadership-assessment.model";
import OfficeDocumentContextModel from "../models/office-document-context.model";
import UserModel from "../models/user.model";
import WorkDeclarationModel from "../models/work-declaration.model";
import { performanceOverviewService } from "../services/performance.service";

/**
 * Step 4 of docs/migration_7-12/chot-diem-va-extension.md: a task (văn bản đến)
 * carries no point (A6); every product carries its own (D1), late against the
 * task it answers once published (J1), whatever links it to that task.
 */

const organization = "64b000000000000000000001";
const departmentA = "64b0000000000000000000a1";
const specialist = "64b000000000000000000011";
const manager = "64b000000000000000000015";
const taskId = "64b000000000000000000020";

const chief: any = {
  id: manager,
  username: "cvp",
  fullName: "Chánh văn phòng",
  organization,
  department: null,
  role: { code: "OFFICE_CHIEF", level: 3 },
};

const users = [{
  _id: specialist,
  username: "cv1",
  fullName: "Chuyên viên Một",
  email: "cv1@x.vn",
  status: "ACTIVE",
  department: { _id: departmentA, name: "Phòng A", code: "A" },
  role: { code: "SPECIALIST", name: "Chuyên viên", level: 4 },
}];

/** Due Friday 10/07/2026, done (by a publication) with a point eOffice still shows. */
const task = () => ({
  _id: taskId,
  organizationId: organization,
  origin: "EXTENSION",
  pageType: "incoming",
  externalDocumentId: "6954",
  observedAt: new Date("2026-07-01T00:00:00Z"),
  observation: { soKyHieu: "6954/UBND", subject: "Báo cáo tuần", dueDate: "10/07/2026", point: 4, recipients: [] },
  statusSync: {
    completed: false,
    processing: {
      primaryAssignee: { userId: new Types.ObjectId(specialist), fullName: "Chuyên viên Một", departmentId: departmentA },
      assignees: [],
    },
  },
  management: {
    assignment: { userId: specialist, fullName: "Chuyên viên Một", departmentId: departmentA, departmentName: "Phòng A" },
    assignmentMode: "AUTO",
    manualScore: 7,
    businessCompletion: {
      completed: true,
      evidenceType: "PUBLICATION",
      submittedAt: new Date("2026-07-14T03:00:00Z"),
      approvedAt: new Date("2026-07-14T03:00:00Z"),
      point: null,
      reworkCount: 0,
    },
  },
});

const product = (
  id: string,
  { publishedAt = null as string | null, related = "", createdDate = "06/07/2026", reworkCount = 0 } = {},
) => ({
  _id: id,
  organizationId: organization,
  pageType: "outgoing",
  externalDocumentId: `p-${id}`,
  observedAt: new Date("2026-07-06T00:00:00Z"),
  observation: {
    soKyHieu: `${id.slice(-2)}/BC-UBND`,
    subject: "Báo cáo kết quả",
    createdDate,
    point: null,
    reworkCount,
    relatedIncomingDocumentId: related,
  },
  management: {
    assignment: { userId: specialist, fullName: "Chuyên viên Một", departmentId: departmentA },
    manualScore: 4,
    product: { performerStatus: "RESOLVED", scoreStatus: "APPROVED", scoreSource: "AUTO_TYPE", relatedIncomingExternalIds: [] },
    publication: publishedAt
      ? { published: true, publishedAt: new Date(publishedAt), publishedDate: "" }
      : { published: false, publishedAt: null },
  },
});

const stub = (target: any, overrides: Record<string, unknown>) => {
  const originals = Object.fromEntries(Object.keys(overrides).map((key) => [key, target[key]]));
  Object.assign(target, overrides);
  return () => Object.assign(target, originals);
};

const query = (rows: unknown) => {
  const chain: any = {
    then: (resolve: (value: unknown) => unknown) => resolve(rows),
    lean: async () => rows,
  };
  for (const method of ["select", "sort", "limit", "populate", "session"]) chain[method] = () => chain;
  return chain;
};

const kpiFor = async (products: any[], links: any[] = []) => {
  const workFilters: any[] = [];
  const restores = [
    stub(UserModel, { find: () => query(users) }),
    stub(OfficeDocumentContextModel, {
      find: (filter: any) => query(filter.pageType === "incoming" ? [task()] : products),
    }),
    stub(WorkDeclarationModel, { find: (filter: any) => { workFilters.push(filter); return query([]); } }),
    stub(DocumentResultLinkModel, { find: () => query(links) }),
    stub(LeadershipAssessmentModel, { find: () => query([]), findOne: () => query(null) }),
  ];
  try {
    const data: any = (await performanceOverviewService(chief, { period: "2026-07" })).data;
    return { data, workFilters };
  } finally {
    for (const restore of restores) restore();
  }
};

const rowOf = (data: any, id: string) => data.documents.find((row: any) => row.id === id);

test("a task row carries no point, whatever eOffice or a leader once set on it (A6)", async () => {
  const { data } = await kpiFor([]);
  const row = rowOf(data, taskId);
  assert.ok(row, "the task is listed");
  assert.equal(row.point, 0);
  assert.equal(row.creditedPoint, 0);
});

test("a product linked by the related incoming id keeps its own point, late from its publication (D1, J1)", async () => {
  const productId = "64b000000000000000000031";
  // Published Tuesday 14/07: Monday and Tuesday past the Friday deadline.
  const { data } = await kpiFor([product(productId, { publishedAt: "2026-07-14T03:00:00Z", related: "6954" })]);
  const row = rowOf(data, productId);
  assert.equal(row.point, 4);
  assert.equal(row.published, true);
  assert.equal(row.lateWorkingDays, 2);
  assert.equal(row.creditedPoint, 2);
  assert.deepEqual(row.relatedIncoming, { id: taskId, soKyHieu: "6954/UBND" });
  assert.equal(new Date(row.deadline).toISOString(), "2026-07-10T16:59:59.000Z");
  assert.equal(row.kpiEligible, true);
});

test("rework and lateness each take 25% of the point, never below zero (D2)", async () => {
  const late = "64b000000000000000000032";
  const veryLate = "64b000000000000000000033";
  const { data } = await kpiFor([
    product(late, { publishedAt: "2026-07-13T03:00:00Z", related: "6954", reworkCount: 1 }),
    product(veryLate, { publishedAt: "2026-07-24T03:00:00Z", related: "6954", reworkCount: 1 }),
  ]);
  assert.equal(rowOf(data, late).lateWorkingDays, 1);
  assert.equal(rowOf(data, late).creditedPoint, 2);
  assert.equal(rowOf(data, veryLate).creditedPoint, 0);
});

test("a product not yet published is never late, even past its task's deadline (J1)", async () => {
  const productId = "64b000000000000000000034";
  const { data } = await kpiFor([product(productId, { related: "6954", createdDate: "20/07/2026" })]);
  const row = rowOf(data, productId);
  assert.equal(row.published, false);
  assert.equal(row.lateWorkingDays, 0);
  assert.equal(row.creditedPoint, 4);
});

test("a product linked to its task by an approved result link is late against that task too", async () => {
  const productId = "64b000000000000000000035";
  const { data } = await kpiFor(
    [product(productId, { publishedAt: "2026-07-13T03:00:00Z" })],
    [{ outgoingDocument: productId, incomingDocument: taskId }],
  );
  const row = rowOf(data, productId);
  assert.equal(row.relatedIncoming?.id, taskId);
  assert.equal(row.lateWorkingDays, 1);
  assert.equal(row.creditedPoint, 3);
});

test("a product answering no task is on time and counts in full", async () => {
  const productId = "64b000000000000000000036";
  const { data } = await kpiFor([product(productId, { publishedAt: "2026-07-24T03:00:00Z" })]);
  const row = rowOf(data, productId);
  assert.equal(row.relatedIncoming, null);
  assert.equal(row.lateWorkingDays, 0);
  assert.equal(row.creditedPoint, 4);
});

test("work declared against a task is scored on its own: the KPI query no longer leaves it out (A6)", async () => {
  const { workFilters } = await kpiFor([]);
  assert.ok(workFilters.length > 0);
  for (const filter of workFilters) assert.equal("sourceDocument" in filter, false);
});

import assert from "node:assert/strict";
import test from "node:test";
import OfficeDocumentContextModel from "../models/office-document-context.model";
import OrganizationModel from "../models/organization.model";
import RoleModel from "../models/role.model";
import UserModel from "../models/user.model";
import { setDocumentFormScores } from "../services/document-form-score.service";
import {
  decideOfficeDocumentComplaintService,
  requestOfficeDocumentComplaintService,
} from "../services/office-document-complaint.service";
import { updateManagedOfficeDocumentContext } from "../services/office-document-context.service";
import { userService } from "../services/user.service";
import type { AuthUser } from "../types/auth";
import {
  authorityLevel,
  hasOfficeChiefPowers,
  isSupervisor,
  worksAsSpecialist,
} from "../utils/roles";
import { useMongoReplSet } from "./helpers/mongo-rs";

/**
 * Step 5 of docs/migration_7-12/chot-diem-va-extension.md: the role
 * "Chuyên viên giám sát" (SUPERVISOR), decisions C6 and I1–I4.
 */

test("a supervisor holds the office chief's powers, works as a specialist, and acts with the chief's level", () => {
  assert.equal(hasOfficeChiefPowers("SUPERVISOR"), true);
  assert.equal(hasOfficeChiefPowers({ code: "OFFICE_CHIEF" }), true);
  assert.equal(hasOfficeChiefPowers("SPECIALIST"), false);
  assert.equal(worksAsSpecialist("SUPERVISOR"), true);
  assert.equal(worksAsSpecialist("SPECIALIST"), true);
  assert.equal(worksAsSpecialist("OFFICE_CHIEF"), false);
  assert.equal(isSupervisor({ code: "SUPERVISOR", level: 4 }), true);
  // Its own level is a specialist's; it acts on others as an office chief.
  assert.equal(authorityLevel({ code: "SUPERVISOR", level: 4 }), 1);
  assert.equal(authorityLevel({ code: "DEPARTMENT_LEADER", level: 3 }), 3);
});

const rs = useMongoReplSet();
let orgId = "";
const ids: Record<string, string> = {};
const roleIds: Record<string, string> = {};

const actorOf = (key: string, code: string, level: number, organization: string | null = orgId): AuthUser => ({
  id: ids[key],
  email: `${key}@example.test`,
  username: key,
  fullName: key,
  role: { id: roleIds[code] ?? "r", code, level },
  organization,
  department: null,
  status: "ACTIVE",
} as AuthUser);

const seed = async () => {
  await rs.reset();
  await OfficeDocumentContextModel.createCollection().catch(() => undefined);
  await OfficeDocumentContextModel.syncIndexes();
  const organization = await OrganizationModel.create({ name: "UBND Xã A", code: "XA-A", type: "COMMUNE" });
  orgId = String(organization._id);
  for (const [code, name, level] of [
    ["ADMIN", "Quản trị hệ thống", 0],
    ["OFFICE_CHIEF", "Chánh văn phòng", 1],
    ["SPECIALIST", "Chuyên viên", 4],
    ["SUPERVISOR", "Chuyên viên giám sát", 4],
  ] as const) {
    roleIds[code] = String((await RoleModel.create({ code, name, level }))._id);
  }
  for (const [key, code] of [
    ["admin", "ADMIN"],
    ["chief", "OFFICE_CHIEF"],
    ["supervisor", "SUPERVISOR"],
    ["specialist", "SPECIALIST"],
  ] as const) {
    const user = await UserModel.create({
      username: key, fullName: `Người ${key}`, email: `${key}@example.test`, passwordHash: "x",
      role: roleIds[code], organization: code === "ADMIN" ? null : organization._id, status: "ACTIVE",
    });
    ids[key] = String(user._id);
  }
};

const admin = () => actorOf("admin", "ADMIN", 0, null);
const chief = () => actorOf("chief", "OFFICE_CHIEF", 1);
const supervisor = () => actorOf("supervisor", "SUPERVISOR", 4);

const product = async (ownerKey: string, management: Record<string, unknown> = {}) => String((await OfficeDocumentContextModel.create({
  organizationId: orgId,
  origin: "EXTENSION",
  sourceHost: "vanphongdientu.example.vn",
  pageType: "outgoing",
  externalDocumentId: `p-${ownerKey}-${Math.random().toString(36).slice(2)}`,
  sourceUrl: "https://vanphongdientu.example.vn/main",
  observedAt: new Date("2026-12-09T00:00:00Z"),
  observation: { available: true, modalOpen: true, subject: "Báo cáo kết quả", soKyHieu: "1/BC", createdDate: "09/12/2026", point: 3 },
  management: {
    assignment: { userId: ids[ownerKey], fullName: `Người ${ownerKey}`, departmentId: null, departmentName: "" },
    assignmentMode: "MANUAL",
    manualScore: 3,
    product: { performerStatus: "RESOLVED", scoreStatus: "APPROVED", scoreSource: "EOFFICE", classification: "STANDALONE_PRODUCT" },
    ...management,
  },
}))._id);

const stored = async (id: string): Promise<any> => OfficeDocumentContextModel.findById(id).lean();
const refused = (status: number) => (error: any) => error?.statusCode === status;

test("only ADMIN gives or takes the supervisor role (I4); a supervisor manages no user but reads them (I2)", async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  await seed();
  const newUser = (username: string, roleCode: string) => ({
    username, fullName: `Người ${username}`, email: `${username}@example.test`, password: "Matkhau@123",
    roleCode, organization: orgId,
  });

  await assert.rejects(userService.createUser(chief(), newUser("gs2", "SUPERVISOR")), refused(403));
  const created: any = await userService.createUser(admin(), newUser("gs2", "SUPERVISOR"));
  const createdId = String(created.data?._id ?? created.data?.id);

  // The office chief may still edit the person, but not take the role away.
  await assert.rejects(userService.updateUser(chief(), createdId, { roleCode: "SPECIALIST" }), refused(403));
  await assert.doesNotReject(userService.updateUser(chief(), createdId, { fullName: "Giám sát Hai", roleCode: "SUPERVISOR" }));
  await assert.rejects(userService.updateUser(chief(), ids.specialist, { roleCode: "SUPERVISOR" }), refused(403));
  await assert.doesNotReject(userService.updateUser(admin(), createdId, { roleCode: "SPECIALIST" }));

  // A supervisor creates and edits no one…
  await assert.rejects(userService.createUser(supervisor(), newUser("cv9", "SPECIALIST")), refused(403));
  await assert.rejects(userService.updateUser(supervisor(), ids.specialist, { fullName: "Đổi tên" }), refused(403));
  // …but sees the organization's people, to assign work.
  const listed: any = await userService.listUsers(supervisor(), { limit: 100 } as any);
  const names = listed.data.map((user: any) => user.username).sort();
  assert.ok(names.includes("chief") && names.includes("specialist") && names.includes("supervisor"), names.join(","));
});

test("a supervisor's score on its own product is only a proposal; on another's it counts at once (I3, A5)", async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  await seed();
  const own = await product("supervisor");
  await updateManagedOfficeDocumentContext(supervisor(), own, { management: { manualScore: 9 } });
  const ownAfter = await stored(own);
  assert.equal(ownAfter.management.product.scoreStatus, "PENDING");
  assert.equal(ownAfter.management.product.proposedPoint, 9);
  assert.equal(ownAfter.management.manualScore, null);

  const others = await product("specialist");
  await updateManagedOfficeDocumentContext(supervisor(), others, { management: { manualScore: 5 } });
  const othersAfter = await stored(others);
  assert.equal(othersAfter.management.product.scoreStatus, "APPROVED");
  assert.equal(othersAfter.management.manualScore, 5);
  assert.equal(othersAfter.management.product.scoreSource, "MANUAL");
});

test("a supervisor decides complaints, but never one on its own product (I3)", async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  await seed();
  const decision = { accept: true, note: "Đồng ý" };

  const own = await product("supervisor");
  await requestOfficeDocumentComplaintService(supervisor(), own, { requestedPoint: 6, reason: "Điểm thấp" });
  await assert.rejects(decideOfficeDocumentComplaintService(supervisor(), own, decision), refused(403));
  await decideOfficeDocumentComplaintService(chief(), own, decision);
  assert.equal((await stored(own)).management.scoreComplaint.status, "APPROVED");

  const others = await product("specialist");
  await requestOfficeDocumentComplaintService(actorOf("specialist", "SPECIALIST", 4), others, { requestedPoint: 6, reason: "Điểm thấp" });
  await decideOfficeDocumentComplaintService(supervisor(), others, decision);
  const decided = await stored(others);
  assert.equal(decided.management.scoreComplaint.status, "APPROVED");
  assert.equal(decided.management.manualScore, 6);
});

test("a supervisor edits the organization's score table like an office chief (C6)", async (t) => {
  if (rs.skipIfUnavailable(t)) return;
  await seed();
  const saved = await setDocumentFormScores(supervisor(), { entries: [{ name: "Báo cáo", point: 4 }] });
  assert.equal(saved.data.canEdit, true);
  assert.deepEqual(saved.data.entries, [{ name: "Báo cáo", point: 4 }]);
});

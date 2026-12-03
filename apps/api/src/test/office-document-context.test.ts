import assert from "node:assert/strict";
import { createServer } from "node:http";
import test from "node:test";
import app from "../app";
import DepartmentModel from "../models/department.model";
import ConfigModel from "../models/config.model";
import OfficeDocumentContextModel from "../models/office-document-context.model";
import UserModel from "../models/user.model";
import {
  createManagedOfficeDocumentContext,
  normalizeOfficeDocumentContext,
  resolveContextManagementAssignment,
  upsertOfficeDocumentContext,
} from "../services/office-document-context.service";
import {
  extensionOfficeDocumentContextRoutes,
  officeDocumentContextRoutes,
} from "../routes/office-document-context.route";

const payload = {
  available: true,
  modalOpen: true,
  pageType: "incoming",
  title: "Văn bản đến",
  documentId: "123",
  subject: "Nội dung quan sát",
  soKyHieu: "01/TEST",
  dueDate: "25/07/2026",
  priority: "Khẩn",
  draftingUnit: "",
  draftingUnitId: "",
  draftingUser: "",
  draftingUserId: "",
  relatedIncomingSoKyHieu: "",
  senderUser: "Nguyễn Văn A",
  senderUserId: "nvana.lsn",
  senderDepartment: "Phòng Tổng hợp",
  sender: {
    userId: "nvana.lsn",
    fullName: "Nguyễn Văn A",
    department: "Phòng Tổng hợp",
  },
  comment: "",
  point: null,
  reworkCount: 0,
  note: "",
  recipients: [],
  timeline: [],
  url: "https://vanphongdientu.example.vn/main?6yXl=VAN_BAN_DEN_CA_NHAN",
};

test("Office context identity uses source host, page type and external document id", () => {
  const normalized = normalizeOfficeDocumentContext(payload);
  assert.deepEqual(
    [normalized.sourceHost, normalized.pageType, normalized.externalDocumentId],
    ["vanphongdientu.example.vn", "incoming", "123"],
  );
  assert.notEqual(
    normalized.externalDocumentId,
    normalized.observation.soKyHieu,
  );
  assert.deepEqual(normalized.observation.sender, payload.sender);
  const indexes = OfficeDocumentContextModel.schema.indexes() as Array<
    [Record<string, number>, { unique?: boolean }]
  >;
  assert.ok(
    indexes.some(
      ([keys, options]) =>
        keys.sourceHost === 1 &&
        keys.pageType === 1 &&
        keys.externalDocumentId === 1 &&
        options.unique,
    ),
  );
});

test("Office context rejects malformed or oversized observations before persistence", () => {
  assert.throws(() =>
    normalizeOfficeDocumentContext({ ...payload, documentId: "" }),
  );
  assert.throws(() =>
    normalizeOfficeDocumentContext({ ...payload, url: "javascript:alert(1)" }),
  );
  assert.throws(() =>
    normalizeOfficeDocumentContext({
      ...payload,
      recipients: new Array(201).fill({}),
    }),
  );
  assert.throws(() =>
    normalizeOfficeDocumentContext({
      ...payload,
      timeline: [{}],
      pageType: "unknown",
    }),
  );
  assert.throws(() =>
    normalizeOfficeDocumentContext({
      ...payload,
      sender: { ...payload.sender, unexpected: true },
    }),
  );
  assert.throws(() =>
    normalizeOfficeDocumentContext({
      ...payload,
      sender: { ...payload.sender, fullName: 123 },
    }),
  );
  assert.deepEqual(
    normalizeOfficeDocumentContext({
      ...payload,
      sender: { userId: "", fullName: "", department: "" },
    }).observation.sender,
    { userId: "", fullName: "", department: "" },
  );
  assert.deepEqual(
    normalizeOfficeDocumentContext({
      ...payload,
      senderUser: undefined,
      senderUserId: undefined,
      senderDepartment: undefined,
      sender: undefined,
    }).observation.sender,
    { userId: "", fullName: "", department: "" },
  );
  assert.throws(() =>
    normalizeOfficeDocumentContext({ ...payload, extra: true }),
  );
});

test("update-only context sync skips missing records without creating them", async () => {
  const originalFindOne = OfficeDocumentContextModel.findOne;
  const originalCreate = OfficeDocumentContextModel.create;
  let createCalled = false;
  OfficeDocumentContextModel.findOne = (() => ({
    select: () => ({ lean: async () => null }),
  })) as unknown as typeof OfficeDocumentContextModel.findOne;
  OfficeDocumentContextModel.create = (async () => {
    createCalled = true;
    throw new Error("create must not be called in update-only mode");
  }) as unknown as typeof OfficeDocumentContextModel.create;
  try {
    const result = await upsertOfficeDocumentContext(payload, { createIfMissing: false });
    assert.equal(result.data, null);
    assert.equal(result.skipped, true);
    assert.equal(createCalled, false);
  } finally {
    OfficeDocumentContextModel.findOne = originalFindOne;
    OfficeDocumentContextModel.create = originalCreate;
  }
});

test("incoming ingest refuses a task that has no processing deadline", async () => {
  const originalFindOne = OfficeDocumentContextModel.findOne;
  const originalCreate = OfficeDocumentContextModel.create;
  let touched = false;
  OfficeDocumentContextModel.findOne = (() => {
    touched = true;
    return { select: () => ({ lean: async () => null }) };
  }) as unknown as typeof OfficeDocumentContextModel.findOne;
  OfficeDocumentContextModel.create = (async () => {
    touched = true;
    throw new Error("create must not be called without a due date");
  }) as unknown as typeof OfficeDocumentContextModel.create;
  try {
    const result = await upsertOfficeDocumentContext({ ...payload, dueDate: "" });
    assert.equal(result.data, null);
    assert.equal(result.skipped, true);
    assert.equal(result.reason, "NO_DEADLINE");
    assert.equal(touched, false);
  } finally {
    OfficeDocumentContextModel.findOne = originalFindOne;
    OfficeDocumentContextModel.create = originalCreate;
  }
});

test("outgoing ingest records a standalone product even without score or rework count", async () => {
  const originalFindOne = OfficeDocumentContextModel.findOne;
  const originalCreate = OfficeDocumentContextModel.create;
  const originalFindOneAndUpdate = OfficeDocumentContextModel.findOneAndUpdate;
  const originalUserFind = UserModel.find;
  const originalDepartmentFind = DepartmentModel.find;
  const originalDepartmentFindOne = DepartmentModel.findOne;
  let created = false;
  OfficeDocumentContextModel.findOne = (() => ({
    select: () => ({ lean: async () => null }),
  })) as unknown as typeof OfficeDocumentContextModel.findOne;
  OfficeDocumentContextModel.findOneAndUpdate = (async () => null) as unknown as typeof OfficeDocumentContextModel.findOneAndUpdate;
  OfficeDocumentContextModel.create = (async (doc: any) => {
    created = true;
    return { ...doc, _id: "new-prod-id" };
  }) as unknown as typeof OfficeDocumentContextModel.create;
  UserModel.find = (() => ({
    select: () => ({
      limit: () => ({ lean: async () => [] }),
      lean: async () => [],
    }),
    lean: async () => [],
  })) as unknown as typeof UserModel.find;
  DepartmentModel.find = (() => ({
    select: () => ({ lean: async () => [] }),
    lean: async () => [],
  })) as unknown as typeof DepartmentModel.find;
  DepartmentModel.findOne = (() => ({
    select: () => ({ lean: async () => null }),
    lean: async () => null,
  })) as unknown as typeof DepartmentModel.findOne;
  try {
    const result = await upsertOfficeDocumentContext({
      ...payload,
      pageType: "outgoing",
      dueDate: "",
      relatedIncomingSoKyHieu: "",
      point: null,
      reworkCount: 0,
    });
    assert.equal(created, true);
    assert.equal(result.data?.id, "new-prod-id");
  } finally {
    OfficeDocumentContextModel.findOne = originalFindOne;
    OfficeDocumentContextModel.create = originalCreate;
    OfficeDocumentContextModel.findOneAndUpdate = originalFindOneAndUpdate;
    UserModel.find = originalUserFind;
    DepartmentModel.find = originalDepartmentFind;
    DepartmentModel.findOne = originalDepartmentFindOne;
  }
});

test("outgoing ingest accepts standalone product with score", async () => {
  const originalFindOne = OfficeDocumentContextModel.findOne;
  const originalCreate = OfficeDocumentContextModel.create;
  const originalFindOneAndUpdate = OfficeDocumentContextModel.findOneAndUpdate;
  const originalUserFind = UserModel.find;
  const originalDepartmentFind = DepartmentModel.find;
  const originalDepartmentFindOne = DepartmentModel.findOne;
  let created = false;
  OfficeDocumentContextModel.findOne = (() => ({
    select: () => ({ lean: async () => null }),
  })) as unknown as typeof OfficeDocumentContextModel.findOne;
  OfficeDocumentContextModel.findOneAndUpdate = (async () => null) as unknown as typeof OfficeDocumentContextModel.findOneAndUpdate;
  OfficeDocumentContextModel.create = (async (doc: any) => {
    created = true;
    return { ...doc, _id: "new-prod-id" };
  }) as unknown as typeof OfficeDocumentContextModel.create;
  UserModel.find = (() => ({
    select: () => ({
      limit: () => ({ lean: async () => [] }),
      lean: async () => [],
    }),
    lean: async () => [],
  })) as unknown as typeof UserModel.find;
  DepartmentModel.find = (() => ({
    select: () => ({ lean: async () => [] }),
    lean: async () => [],
  })) as unknown as typeof DepartmentModel.find;
  DepartmentModel.findOne = (() => ({
    select: () => ({ lean: async () => null }),
    lean: async () => null,
  })) as unknown as typeof DepartmentModel.findOne;
  try {
    const result = await upsertOfficeDocumentContext({
      ...payload,
      pageType: "outgoing",
      dueDate: "",
      relatedIncomingSoKyHieu: "",
      point: 0.9,
      reworkCount: 0,
    });
    assert.equal(created, true);
    assert.equal(result.data?.id, "new-prod-id");
  } finally {
    OfficeDocumentContextModel.findOne = originalFindOne;
    OfficeDocumentContextModel.create = originalCreate;
    OfficeDocumentContextModel.findOneAndUpdate = originalFindOneAndUpdate;
    UserModel.find = originalUserFind;
    DepartmentModel.find = originalDepartmentFind;
    DepartmentModel.findOne = originalDepartmentFindOne;
  }
});

test("outgoing ingest accepts standalone product with rework count", async () => {
  const originalFindOne = OfficeDocumentContextModel.findOne;
  const originalCreate = OfficeDocumentContextModel.create;
  const originalFindOneAndUpdate = OfficeDocumentContextModel.findOneAndUpdate;
  const originalUserFind = UserModel.find;
  const originalDepartmentFind = DepartmentModel.find;
  const originalDepartmentFindOne = DepartmentModel.findOne;
  let created = false;
  OfficeDocumentContextModel.findOne = (() => ({
    select: () => ({ lean: async () => null }),
  })) as unknown as typeof OfficeDocumentContextModel.findOne;
  OfficeDocumentContextModel.findOneAndUpdate = (async () => null) as unknown as typeof OfficeDocumentContextModel.findOneAndUpdate;
  OfficeDocumentContextModel.create = (async (doc: any) => {
    created = true;
    return { ...doc, _id: "new-prod-id" };
  }) as unknown as typeof OfficeDocumentContextModel.create;
  UserModel.find = (() => ({
    select: () => ({
      limit: () => ({ lean: async () => [] }),
      lean: async () => [],
    }),
    lean: async () => [],
  })) as unknown as typeof UserModel.find;
  DepartmentModel.find = (() => ({
    select: () => ({ lean: async () => [] }),
    lean: async () => [],
  })) as unknown as typeof DepartmentModel.find;
  DepartmentModel.findOne = (() => ({
    select: () => ({ lean: async () => null }),
    lean: async () => null,
  })) as unknown as typeof DepartmentModel.findOne;
  try {
    const result = await upsertOfficeDocumentContext({
      ...payload,
      pageType: "outgoing",
      dueDate: "",
      relatedIncomingSoKyHieu: "",
      point: null,
      reworkCount: 1,
    });
    assert.equal(created, true);
    assert.equal(result.data?.id, "new-prod-id");
  } finally {
    OfficeDocumentContextModel.findOne = originalFindOne;
    OfficeDocumentContextModel.create = originalCreate;
    OfficeDocumentContextModel.findOneAndUpdate = originalFindOneAndUpdate;
    UserModel.find = originalUserFind;
    DepartmentModel.find = originalDepartmentFind;
    DepartmentModel.findOne = originalDepartmentFindOne;
  }
});

test("outgoing ingest accepts product linked to an incoming document even without score", async () => {
  const originalFindOne = OfficeDocumentContextModel.findOne;
  const originalCreate = OfficeDocumentContextModel.create;
  const originalFindOneAndUpdate = OfficeDocumentContextModel.findOneAndUpdate;
  const originalUserFind = UserModel.find;
  const originalDepartmentFind = DepartmentModel.find;
  const originalDepartmentFindOne = DepartmentModel.findOne;
  let created = false;
  OfficeDocumentContextModel.findOne = (() => ({
    select: () => ({ lean: async () => null }),
  })) as unknown as typeof OfficeDocumentContextModel.findOne;
  OfficeDocumentContextModel.findOneAndUpdate = (async () => null) as unknown as typeof OfficeDocumentContextModel.findOneAndUpdate;
  OfficeDocumentContextModel.create = (async (doc: any) => {
    created = true;
    return { ...doc, _id: "new-linked-prod-id" };
  }) as unknown as typeof OfficeDocumentContextModel.create;
  UserModel.find = (() => ({
    select: () => ({
      limit: () => ({ lean: async () => [] }),
      lean: async () => [],
    }),
    lean: async () => [],
  })) as unknown as typeof UserModel.find;
  DepartmentModel.find = (() => ({
    select: () => ({ lean: async () => [] }),
    lean: async () => [],
  })) as unknown as typeof DepartmentModel.find;
  DepartmentModel.findOne = (() => ({
    select: () => ({ lean: async () => null }),
    lean: async () => null,
  })) as unknown as typeof DepartmentModel.findOne;
  try {
    const result = await upsertOfficeDocumentContext({
      ...payload,
      pageType: "outgoing",
      dueDate: "",
      relatedIncomingSoKyHieu: "01/TEST",
      point: null,
      reworkCount: 0,
    });
    assert.equal(created, true);
    assert.equal(result.data?.id, "new-linked-prod-id");
  } finally {
    OfficeDocumentContextModel.findOne = originalFindOne;
    OfficeDocumentContextModel.create = originalCreate;
    OfficeDocumentContextModel.findOneAndUpdate = originalFindOneAndUpdate;
    UserModel.find = originalUserFind;
    DepartmentModel.find = originalDepartmentFind;
    DepartmentModel.findOne = originalDepartmentFindOne;
  }
});

test("management creates tasks while specialists may only create self-owned products", async () => {
  const originalCreate = OfficeDocumentContextModel.create;
  const originalFind = OfficeDocumentContextModel.find;
  const originalDepartmentFindOne = DepartmentModel.findOne;
  const originalUserFindOne = UserModel.findOne;
  const originalConfigUpdateOne = ConfigModel.updateOne;
  const originalConfigFindOneAndUpdate = ConfigModel.findOneAndUpdate;
  let created: any = null;
  const organization = "64b000000000000000000001";
  const department = "64b000000000000000000002";
  const specialistId = "64b000000000000000000003";
  OfficeDocumentContextModel.find = (() => ({
    select: () => ({ lean: async () => [] }),
  })) as unknown as typeof OfficeDocumentContextModel.find;
  OfficeDocumentContextModel.create = (async (value: any) => {
    created = value;
    return { _id: "64b000000000000000000004", toObject: () => value };
  }) as unknown as typeof OfficeDocumentContextModel.create;
  DepartmentModel.findOne = (() => ({
    lean: async () => ({ _id: department, name: "Phòng Kinh tế" }),
  })) as unknown as typeof DepartmentModel.findOne;
  UserModel.findOne = (() => ({
    select: () => ({
      lean: async () => ({
        _id: specialistId,
        fullName: "Chuyên viên A",
        department,
      }),
    }),
  })) as unknown as typeof UserModel.findOne;
  let reference = 0;
  ConfigModel.updateOne = (async () => ({ acknowledged: true })) as any;
  ConfigModel.findOneAndUpdate = (() => ({
    lean: async () => ({ value: ++reference }),
  })) as unknown as typeof ConfigModel.findOneAndUpdate;
  const manager = {
    id: "64b000000000000000000005",
    organization,
    department,
    role: { code: "OFFICE_CHIEF" },
  } as any;
  const specialist = {
    id: specialistId,
    organization,
    department,
    role: { code: "SPECIALIST" },
  } as any;
  try {
    const result = await createManagedOfficeDocumentContext(manager, {
      pageType: "incoming",
      subject: "Văn bản tạo thủ công",
      dueDate: "25/07/2026",
      management: {
        assignment: {
          departmentId: department,
          userId: specialistId,
        },
        manualScore: 2,
      },
    });
    assert.equal(created.origin, "MANUAL");
    assert.equal(created.pageType, "incoming");
    assert.match(created.externalDocumentId, /^m-\d{13}-\d{6}$/);
    assert.equal(created.observation.soKyHieu, "1/VBN");
    assert.equal(result.data.observation.subject, "Văn bản tạo thủ công");
    const customReference = await createManagedOfficeDocumentContext(manager, {
      pageType: "incoming",
      subject: "Văn bản có số ký hiệu nhập tay",
      soKyHieu: "1281/UBND-KT",
      dueDate: "25/07/2026",
      management: {
        assignment: {
          departmentId: department,
          userId: specialistId,
        },
        manualScore: 2,
      },
    });
    assert.equal(customReference.data.observation.soKyHieu, "1281/UBND-KT");
    await assert.rejects(
      () =>
        createManagedOfficeDocumentContext(specialist, {
          pageType: "incoming",
          subject: "Không được phép",
        }),
      { statusCode: 403 },
    );
    const product = await createManagedOfficeDocumentContext(specialist, {
      pageType: "outgoing",
      subject: "Sản phẩm độc lập",
      createdDate: "31/07/2026",
      management: { manualScore: 2 },
    });
    assert.equal(product.data.pageType, "outgoing");
    assert.equal(product.data.observation.soKyHieu, "2/VBN");
    assert.equal(created.observation.draftingUser, "Chuyên viên A");
    assert.equal(created.observation.draftingUserId, specialistId);
    assert.equal(created["management.manualScore"], null);
    assert.equal(created["management.product.proposedPoint"], 2);
    assert.equal(created["management.product.scoreStatus"], "PENDING");
    assert.equal(created.statusSync.completed, true);
    assert.equal(product.data.resultLink, undefined);
  } finally {
    OfficeDocumentContextModel.create = originalCreate;
    OfficeDocumentContextModel.find = originalFind;
    DepartmentModel.findOne = originalDepartmentFindOne;
    UserModel.findOne = originalUserFindOne;
    ConfigModel.updateOne = originalConfigUpdateOne;
    ConfigModel.findOneAndUpdate = originalConfigFindOneAndUpdate;
  }
});

test("outgoing owner resolution only accepts the drafter and rejects ambiguous names", async () => {
  const originalUserFind = UserModel.find;
  const originalDepartmentFindOne = DepartmentModel.findOne;
  const organization = "64b000000000000000000011";
  const department = "64b000000000000000000012";
  const drafter = "64b000000000000000000013";
  let users: any[] = [];
  UserModel.find = (() => ({
    select: () => ({
      limit: () => ({ lean: async () => users }),
      lean: async () => users,
    }),
  })) as unknown as typeof UserModel.find;
  DepartmentModel.findOne = (() => ({
    select: () => ({ lean: async () => ({ _id: department, name: "Phòng Kinh tế" }) }),
  })) as unknown as typeof DepartmentModel.findOne;
  try {
    users = [{ _id: drafter, fullName: "Người Soạn", department }];
    const resolved = await resolveContextManagementAssignment({
      pageType: "outgoing",
      observation: {
        draftingUser: "Người Soạn",
        senderUserId: "nguoi-gui.lsn",
        recipients: [{ userId: "nguoi-nhan.lsn", role: "main", entityType: "person" }],
      },
    }, organization);
    assert.equal(String(resolved?.userId), drafter);

    users = [
      { _id: drafter, fullName: "Người Soạn", department },
      { _id: "64b000000000000000000014", fullName: "Người Soạn", department },
    ];
    const ambiguous = await resolveContextManagementAssignment({
      pageType: "outgoing",
      observation: {
        draftingUser: "Người Soạn",
        senderUserId: "nguoi-gui.lsn",
        recipients: [{ userId: "nguoi-nhan.lsn", role: "main", entityType: "person" }],
      },
    }, organization);
    assert.equal(ambiguous, null);

    users = [{ _id: drafter, fullName: "Người Gửi", department }];
    const senderOnly = await resolveContextManagementAssignment({
      pageType: "outgoing",
      observation: { senderUserId: "nguoi-gui.lsn" },
    }, organization);
    assert.equal(senderOnly, null);
  } finally {
    UserModel.find = originalUserFind;
    DepartmentModel.findOne = originalDepartmentFindOne;
  }
});

test("Office context routes expose the endpoint without an environment gate", () => {
  assert.equal(extensionOfficeDocumentContextRoutes.stack.length, 2);
  assert.equal(officeDocumentContextRoutes.stack.length, 17);
  assert.equal(
    extensionOfficeDocumentContextRoutes.stack[0].route?.path,
    "/version",
  );
  assert.equal(
    extensionOfficeDocumentContextRoutes.stack[1].route?.path,
    "/office-contexts",
  );
  assert.equal(officeDocumentContextRoutes.stack[0].route?.path, "/");
  assert.equal(
    officeDocumentContextRoutes.stack[1].route?.path,
    "/manual-reference",
  );
  assert.equal(officeDocumentContextRoutes.stack[2].route?.path, "/");
  assert.equal(
    officeDocumentContextRoutes.stack[3].route?.path,
    "/ingest-incoming",
  );
  assert.equal(
    officeDocumentContextRoutes.stack[4].route?.path,
    "/:id/complaint/request",
  );
  assert.equal(
    officeDocumentContextRoutes.stack[5].route?.path,
    "/:id/complaint/decide",
  );
  assert.equal(
    officeDocumentContextRoutes.stack[6].route?.path,
    "/:id/complaint/cancel",
  );
  assert.equal(
    officeDocumentContextRoutes.stack[7].route?.path,
    "/:id/not-required/request",
  );
  assert.equal(
    officeDocumentContextRoutes.stack[8].route?.path,
    "/:id/not-required/decide",
  );
  assert.equal(
    officeDocumentContextRoutes.stack[9].route?.path,
    "/:id/not-required/cancel",
  );
  assert.equal(
    officeDocumentContextRoutes.stack[10].route?.path,
    "/:id/not-required/discard",
  );
  assert.equal(
    officeDocumentContextRoutes.stack[11].route?.path,
    "/:id/not-required/restore",
  );
  assert.equal(
    officeDocumentContextRoutes.stack[12].route?.path,
    "/:id/manual-completion",
  );
  assert.equal(
    officeDocumentContextRoutes.stack[13].route?.path,
    "/:id/manual-completion/undo",
  );
  assert.equal(officeDocumentContextRoutes.stack[14].route?.path, "/:id");
  assert.equal(officeDocumentContextRoutes.stack[15].route?.path, "/:id");
  assert.equal(officeDocumentContextRoutes.stack[16].route?.path, "/:id");
});

test("Office context HMAC rejects unsigned, invalid, and replayed requests", () => {
  const {
    verifyExtensionSignature,
  } = require("../middlewares/extension-auth.middleware");
  const crypto = require("crypto");
  const timestamp = String(Date.now());
  const nonce = `test-${timestamp}`;
  const extensionId = "abcdefghijklmnopabcdefghijklmnop";
  const body = { documentId: "123" };
  const signature = crypto
    .createHmac("sha256", "ework-ext-secret-2026-v1")
    .update(`${timestamp}.${nonce}.${JSON.stringify(body)}`)
    .digest("hex");
  let error: any = null;
  let accepted = false;
  const next = (result?: any) => {
    if (result) error = result;
    else accepted = true;
  };

  verifyExtensionSignature({ headers: {}, body } as any, {} as any, next);
  assert.equal(error?.statusCode, 401);

  error = null;
  accepted = false;
  verifyExtensionSignature(
    {
      headers: {
        "x-ework-timestamp": timestamp,
        "x-ework-nonce": nonce,
        "x-ework-extension-id": extensionId,
        "x-ework-signature": "bad",
      },
      body,
    } as any,
    {} as any,
    next,
  );
  assert.equal(error?.statusCode, 401);

  error = null;
  accepted = false;
  verifyExtensionSignature(
    {
      headers: {
        "x-ework-timestamp": timestamp,
        "x-ework-nonce": nonce,
        "x-ework-extension-id": extensionId,
        "x-ework-signature": signature,
      },
      body,
    } as any,
    {} as any,
    next,
  );
  assert.equal(error, null);
  assert.equal(accepted, true);

  error = null;
  accepted = false;
  verifyExtensionSignature(
    {
      headers: {
        "x-ework-timestamp": timestamp,
        "x-ework-nonce": nonce,
        "x-ework-extension-id": extensionId,
        "x-ework-signature": signature,
      },
      body,
    } as any,
    {} as any,
    next,
  );
  assert.equal(error?.statusCode, 401);
  assert.equal(accepted, false);
});

test("Office context list requires an authenticated session on both API mounts", async () => {
  const originalFind = OfficeDocumentContextModel.find;
  const originalCountDocuments = OfficeDocumentContextModel.countDocuments;
  const filters: Array<Record<string, unknown>> = [];
  const chain = {
    sort: () => chain,
    skip: () => chain,
    limit: () => chain,
    lean: async () => [],
  };

  OfficeDocumentContextModel.find = ((filter: Record<string, unknown>) => {
    filters.push(filter);
    return chain;
  }) as unknown as typeof OfficeDocumentContextModel.find;
  OfficeDocumentContextModel.countDocuments = (async () =>
    0) as unknown as typeof OfficeDocumentContextModel.countDocuments;

  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const baseUrl = `http://127.0.0.1:${address.port}`;

  try {
    const apiResponse = await fetch(
      `${baseUrl}/api/office-document-contexts?pageType=incoming`,
    );
    const rootResponse = await fetch(
      `${baseUrl}/office-document-contexts?pageType=outgoing,outgoing_c2`,
    );

    assert.equal(apiResponse.status, 401);
    assert.equal(rootResponse.status, 401);
    assert.deepEqual(filters, []);
  } finally {
    OfficeDocumentContextModel.find = originalFind;
    OfficeDocumentContextModel.countDocuments = originalCountDocuments;
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
});

test("the extension's point, rework count and note are taken from the body as sent", () => {
  const { observation } = normalizeOfficeDocumentContext({
    ...payload,
    pageType: "outgoing",
    comment: "Đã hoàn thành dự thảo.\n[P=0.8,R=1,GV]",
    point: 0.8,
    reworkCount: 1,
    note: "Đã hoàn thành dự thảo.\n[P=0.8,R=1,GV]",
  });
  assert.equal(observation.point, 0.8);
  assert.equal(observation.reworkCount, 1);
  assert.equal(observation.note, "Đã hoàn thành dự thảo.");
  assert.equal(observation.comment, "Đã hoàn thành dự thảo.\n[P=0.8,R=1,GV]");
});

test("a comment that omits the score or rework count keeps the stored value", async () => {
  const originalFindOne = OfficeDocumentContextModel.findOne;
  const originalFindOneAndUpdate = OfficeDocumentContextModel.findOneAndUpdate;
  const originalUserFind = UserModel.find;
  const originalDepartmentFind = DepartmentModel.find;
  const originalDepartmentFindOne = DepartmentModel.findOne;
  let written: any = null;
  OfficeDocumentContextModel.findOne = (() => ({
    select: () => ({
      lean: async () => ({
        observation: { point: 0.8, reworkCount: 1, relatedIncomingSoKyHieu: "105/UBND-VP" },
        management: { product: { scoreStatus: "APPROVED", proposedPoint: 0.8 } },
      }),
    }),
  })) as unknown as typeof OfficeDocumentContextModel.findOne;
  OfficeDocumentContextModel.findOneAndUpdate = (async (_filter: unknown, update: any) => {
    written = update.$set;
    return { _id: "existing-id" };
  }) as unknown as typeof OfficeDocumentContextModel.findOneAndUpdate;
  UserModel.find = (() => ({
    select: () => ({
      limit: () => ({ lean: async () => [] }),
      lean: async () => [],
    }),
    lean: async () => [],
  })) as unknown as typeof UserModel.find;
  DepartmentModel.find = (() => ({
    select: () => ({ lean: async () => [] }),
    lean: async () => [],
  })) as unknown as typeof DepartmentModel.find;
  DepartmentModel.findOne = (() => ({
    select: () => ({ lean: async () => null }),
    lean: async () => null,
  })) as unknown as typeof DepartmentModel.findOne;
  try {
    await upsertOfficeDocumentContext({
      ...payload,
      pageType: "outgoing",
      relatedIncomingSoKyHieu: "105/UBND-VP",
      comment: "Sửa lại theo góp ý.\n[GV]",
      point: null,
      reworkCount: 2,
      note: "Sửa lại theo góp ý.",
    });
    assert.equal(written.observation.point, 0.8);
    assert.equal(written.observation.reworkCount, 2);
    assert.equal(written["management.product.proposedPoint"], 0.8);
    assert.equal(written["management.product.scoreStatus"], "APPROVED");
    assert.equal(written["management.product.scoreSource"], "EOFFICE");

    await upsertOfficeDocumentContext({
      ...payload,
      pageType: "outgoing",
      relatedIncomingSoKyHieu: "105/UBND-VP",
      point: 0.9,
      reworkCount: 0,
    });
    assert.equal(written.observation.point, 0.9);
    assert.equal(written.observation.reworkCount, 1);
  } finally {
    OfficeDocumentContextModel.findOne = originalFindOne;
    OfficeDocumentContextModel.findOneAndUpdate = originalFindOneAndUpdate;
    UserModel.find = originalUserFind;
    DepartmentModel.find = originalDepartmentFind;
    DepartmentModel.findOne = originalDepartmentFindOne;
  }
});

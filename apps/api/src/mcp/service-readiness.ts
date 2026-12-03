import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import type { McpWave } from '../configs/mcp';
import { isConfirmAction, isWriteMode, type ToolDefinition } from './registry';

/**
 * Wave gate for write tools (AD-57). For each service function used by a
 * `direct` or `confirm` tool, declares whether it is ready on four points and
 * which test proves each point. A write tool with `wave <= MCP_WAVE` may only
 * reference fully ready functions whose proving tests exist. The registry
 * test and API startup (`createMcpRouter`) both run `assertWaveGate`.
 */
export const READINESS_ITEMS = ['auditInRunMutation', 'previewRead', 'fingerprint', 'orgCheck'] as const;
export type ReadinessItemName = (typeof READINESS_ITEMS)[number];

/** `test`: file under `src/test/` and the exact test title that proves the point. */
export type ReadinessItem = { ready: boolean; test: { file: string; name: string } };

/**
 * The one deliberate exemption (AD-45): `mark_*_read` is not a business write
 * and writes no AuditLog. Allowed only on `auditInRunMutation`, only for the
 * services in `AUDIT_EXEMPT_SERVICES` with that exact reason, and its test
 * must prove that no AuditLog is written.
 */
export type ReadinessExemption = { exempt: string; test: { file: string; name: string } };

export type ServiceReadiness = Omit<Record<ReadinessItemName, ReadinessItem>, 'auditInRunMutation'> & {
  auditInRunMutation: ReadinessItem | ReadinessExemption;
};

export const AD45_MARK_READ_EXEMPTION = 'AD-45 mark read: not a business write; McpCallLog is the trace';

/** Services allowed to skip `auditInRunMutation`, with the reason they must state. */
export const AUDIT_EXEMPT_SERVICES: Readonly<Record<string, string>> = {
  'notificationService.markRead': AD45_MARK_READ_EXEMPTION,
  'notificationService.markAllRead': AD45_MARK_READ_EXEMPTION,
};

const isExemption = (point: unknown): point is ReadinessExemption =>
  Boolean(point && typeof point === 'object' && 'exempt' in point);

/** Test file and exact titles proving the Story 8.14 entries below. */
export const WRITE_TOOLS_TEST_FILE = 'mcp-write-tools.test.ts';
export const WRITE_TOOL_PROOFS = {
  audit: '8.WR-INT-003: every wave-1 work-declaration direct tool audits inside runMutation with via mcp, grantId and tool; a failing audit rolls the write back',
  ownerRead: '8.WR-INT-001: the ownership guard reads through getWorkDeclarationService; a declaration the caller does not own is CONFIRM_REQUIRED and nothing is written',
  createOwner: '8.WR-UNIT-002: create_my_work_declaration creates only for the caller; the schema refuses another recipient, unknown keys, null and empty strings',
  revision: '8.WR revision: the revision the caller read reaches the service; a stale one is the same 409 CONFLICT as on the web and writes nothing',
  replay: '8.WR idempotency: a replayed key returns the stored result and nothing is created or changed twice',
  orgCheck: '8.WR org check: a declaration or notification of another organization is refused exactly like on the web',
  markRead: '8.WR-INT-006: mark_notification_read and mark_all_notifications_read touch only notifications of the caller and write no AuditLog; McpCallLog is the trace',
} as const;

const proof = (name: string): ReadinessItem => ({ ready: true, test: { file: WRITE_TOOLS_TEST_FILE, name } });

/** WorkDeclaration services behind a direct tool acting on an existing declaration (`ownerOf` → `getWorkDeclarationService`, CAS by `revision`). */
const declarationService = (): ServiceReadiness => ({
  auditInRunMutation: proof(WRITE_TOOL_PROOFS.audit),
  previewRead: proof(WRITE_TOOL_PROOFS.ownerRead),
  fingerprint: proof(WRITE_TOOL_PROOFS.revision),
  orgCheck: proof(WRITE_TOOL_PROOFS.orgCheck),
});

const markReadService = (): ServiceReadiness => ({
  auditInRunMutation: { exempt: AD45_MARK_READ_EXEMPTION, test: { file: WRITE_TOOLS_TEST_FILE, name: WRITE_TOOL_PROOFS.markRead } },
  previewRead: proof(WRITE_TOOL_PROOFS.markRead),
  fingerprint: proof(WRITE_TOOL_PROOFS.replay),
  orgCheck: proof(WRITE_TOOL_PROOFS.orgCheck),
});

/** Test file and exact titles proving the Story 8.15 (confirm-mode) entries below. */
export const CONFIRM_TOOLS_TEST_FILE = 'mcp-confirm-tools.test.ts';
export const CONFIRM_TOOL_PROOFS = {
  audit: '8.15 audit: every wave-1 confirm tool runs through confirm_action inside runMutation, audited with via mcp, grantId and the confirmed tool; a failing audit rolls the write back',
  preview: '8.CF-INT-001 (8.15): every wave-1 confirm tool previews through the service checks, writes nothing but the pending action, and shows the state, the change and the people affected',
  revision: '8.CF-INT-002 (8.15): a declaration changed after the preview is STALE_PREVIEW; the stored revision reaches the service',
  recipients: '8.WR-INT-005: assign_work_declaration lists recipients as PersonRef, refuses more than 10, and a recipient locked or moved after the preview is STALE_PREVIEW',
  orgCheck: '8.15 org check: a declaration or recipient of another organization is refused at preview exactly like on the web, and no pending action is created',
} as const;

const confirmProof = (name: string): ReadinessItem => ({ ready: true, test: { file: CONFIRM_TOOLS_TEST_FILE, name } });

/** WorkDeclaration services behind a confirm tool on an existing declaration (preview → `previewWorkDeclarationActionService`, CAS by `revision`). */
const confirmDeclarationService = (): ServiceReadiness => ({
  auditInRunMutation: confirmProof(CONFIRM_TOOL_PROOFS.audit),
  previewRead: confirmProof(CONFIRM_TOOL_PROOFS.preview),
  fingerprint: confirmProof(CONFIRM_TOOL_PROOFS.revision),
  orgCheck: confirmProof(CONFIRM_TOOL_PROOFS.orgCheck),
});

/** Test file and exact titles proving the Story 9.1 entries below (office-document task services, wave 2). */
export const OFFICE_DOCUMENT_TEST_FILE = 'mcp-office-document-foundation.test.ts';
export const OFFICE_DOCUMENT_PROOFS = {
  audit: '9.1 audit: every office-document task write commits with its AuditLog in one runMutation; a failing audit rolls back the write, its note and its notifications',
  preview: '9.1 preview: every office-document task preview returns the current state and the change, writes nothing, and refuses exactly what the write refuses',
  fingerprint: '9.1 fingerprint: a change to a field the action reads or writes is 409 STALE_FINGERPRINT with nothing written; ingest touching only updatedAt or unrelated fields does not conflict',
  orgCheck: '9.1 org check: another organization or none is refused like an unknown id at preview and write; ADMIN keeps its cross-organization access',
} as const;

const officeDocumentProof = (name: string): ReadinessItem => ({ ready: true, test: { file: OFFICE_DOCUMENT_TEST_FILE, name } });

/**
 * Office-document task services (Story 9.1): mutation + AuditLog in `runMutation`, a
 * `preview…` read sharing the write's checks, `expectedFingerprint` compared on the
 * in-transaction read (CAS, no `revision` on OfficeDocumentContext), org check.
 */
const officeDocumentService = (): ServiceReadiness => ({
  auditInRunMutation: officeDocumentProof(OFFICE_DOCUMENT_PROOFS.audit),
  previewRead: officeDocumentProof(OFFICE_DOCUMENT_PROOFS.preview),
  fingerprint: officeDocumentProof(OFFICE_DOCUMENT_PROOFS.fingerprint),
  orgCheck: officeDocumentProof(OFFICE_DOCUMENT_PROOFS.orgCheck),
});

/** Test file and exact titles proving the Story 9.6 entry below (leadership assessment, wave 2). */
export const LEADERSHIP_ASSESSMENT_TEST_FILE = 'mcp-leadership-assessment.test.ts';
export const LEADERSHIP_ASSESSMENT_PROOFS = {
  audit: '9.6 audit: upsertLeadershipAssessmentService commits the assessment with its AuditLog in one runMutation; a failing audit rolls the write back',
  preview: '9.6 preview: the preview returns the stored record, its rater and the merged change, writes nothing, and refuses exactly what the write refuses',
  fingerprint: '9.6 fingerprint: a change to the stored criteria, note, rater or target after the preview is 409 STALE_FINGERPRINT with nothing written; updatedAt alone does not conflict',
  orgCheck: '9.6 org check: a department leader of another organization, or a rater without one, is refused at preview and write; ADMIN keeps its cross-organization access',
} as const;

const leadershipAssessmentProof = (name: string): ReadinessItem => ({ ready: true, test: { file: LEADERSHIP_ASSESSMENT_TEST_FILE, name } });

/** Test file and exact titles proving the Story 9.4 entries below (document result links, wave 2). */
export const RESULT_LINK_TEST_FILE = 'mcp-result-link-tools.test.ts';
export const RESULT_LINK_PROOFS = {
  audit: '9.4 audit: create, approve, return and forward of a result link commit with their AuditLog in one runMutation (via mcp, grantId, tool); a failing audit rolls back the link, the task completion and the notifications',
  preview: '9.4 preview: every result-link preview returns the current state and the change, writes nothing, and refuses exactly what the write refuses',
  fingerprint: '9.4 fingerprint: the link revision is the fingerprint; a link changed after the preview is STALE_PREVIEW, the stored revision reaches the service and a stale one is 409 with nothing written',
  orgCheck: '9.4 org check: a link, product or task of another organization is refused like an unknown id at preview and write, and no pending action is created',
  ownership: '9.4 ownership: create_result_link writes only the caller\'s own product; another person\'s product is CONFIRM_REQUIRED (read through the service preview) and nothing is written',
  idempotency: '9.4 idempotency: create_result_link replayed with the same key returns the stored result and creates one link; a returned link is resubmitted under its revision',
} as const;

const resultLinkProof = (name: string): ReadinessItem => ({ ready: true, test: { file: RESULT_LINK_TEST_FILE, name } });

/** DocumentResultLink decisions (Story 9.4): `runMutation` + audit, `previewDocumentResultLinkDecisionService`, CAS by `revision`, org check. */
const resultLinkDecisionService = (): ServiceReadiness => ({
  auditInRunMutation: resultLinkProof(RESULT_LINK_PROOFS.audit),
  previewRead: resultLinkProof(RESULT_LINK_PROOFS.preview),
  fingerprint: resultLinkProof(RESULT_LINK_PROOFS.fingerprint),
  orgCheck: resultLinkProof(RESULT_LINK_PROOFS.orgCheck),
});

/** Test file and exact titles proving the Story 9.5 entries below (timesheets, wave 2). */
export const TIMESHEET_TEST_FILE = 'mcp-timesheet-tools.test.ts';
export const TIMESHEET_PROOFS = {
  audit: '9.5 audit: upsert, add entry, submit and review commit with their AuditLog in one runMutation (via mcp, grantId, tool); a failing audit rolls the write back',
  preview: '9.5 preview: every timesheet preview returns the current state and the change, writes nothing, and refuses exactly what the write refuses',
  fingerprint: '9.5 fingerprint: a change to a field the action reads or writes after the preview is STALE_PREVIEW for review_timesheet; the service CAS refuses a stale expectedFingerprint with 409 STALE_FINGERPRINT and writes nothing',
  orgCheck: '9.5 org check: reviewTimesheetService refuses a reviewer of another organization (or none) with 403 on the web and over MCP; the same-organization review succeeds',
  ownership: '9.5 ownership: the direct timesheet tools write only the caller\'s own sheet; another person\'s sheet is refused through the service preview and nothing is written',
  idempotency: '9.5 idempotency: a replayed key returns the stored result and the sheet or entry is written once',
} as const;

const timesheetProof = (name: string): ReadinessItem => ({ ready: true, test: { file: TIMESHEET_TEST_FILE, name } });

/** Timesheet writes on the caller's own draft (Story 9.5): guard through the action's preview, CAS by `canonicalHash`. */
const ownTimesheetService = (): ServiceReadiness => ({
  auditInRunMutation: timesheetProof(TIMESHEET_PROOFS.audit),
  previewRead: timesheetProof(TIMESHEET_PROOFS.ownership),
  fingerprint: timesheetProof(TIMESHEET_PROOFS.fingerprint),
  orgCheck: timesheetProof(TIMESHEET_PROOFS.orgCheck),
});

/**
 * Keyed by `service.function`, e.g. `workDeclarationService.approve`. Each
 * write tool lists its keys in `services`; every item must be `ready` and
 * name a test (file under `src/test/` + exact title) that exists. Story 8.13
 * proves the gate with test-only tools and a test-only map
 * (`mcp-write-infra.test.ts`); Story 8.14 adds the wave-1 direct tools, Story 8.15
 * the wave-1 confirm tools.
 */
export const SERVICE_READINESS: Readonly<Record<string, ServiceReadiness>> = {
  // create: no existing entity; the guard reads nothing (recipient = caller by schema), a new declaration starts at revision 1.
  'workDeclarationService.create': {
    auditInRunMutation: proof(WRITE_TOOL_PROOFS.audit),
    previewRead: proof(WRITE_TOOL_PROOFS.createOwner),
    fingerprint: proof(WRITE_TOOL_PROOFS.replay),
    orgCheck: proof(WRITE_TOOL_PROOFS.orgCheck),
  },
  'workDeclarationService.update': declarationService(),
  // Used by the direct tool (own declaration) and the Story 8.15 confirm tool; the preview read is `previewWorkDeclarationActionService`.
  'workDeclarationService.reschedule': { ...declarationService(), previewRead: confirmProof(CONFIRM_TOOL_PROOFS.preview) },
  'workDeclarationService.submit': declarationService(),
  'workDeclarationService.cancel': { ...declarationService(), previewRead: confirmProof(CONFIRM_TOOL_PROOFS.preview) },
  'workDeclarationService.submitCompletion': declarationService(),
  'workDeclarationService.requestPointAdjustment': declarationService(),
  'workDeclarationService.cancelPointAdjustment': declarationService(),
  // Story 8.15: `createWorkDeclarationService` with recipients other than the caller (assign_work_declaration);
  // preview `previewWorkDeclarationAssignmentService`, fingerprint over the recipients' status/organization/department.
  'workDeclarationService.assign': {
    auditInRunMutation: confirmProof(CONFIRM_TOOL_PROOFS.audit),
    previewRead: confirmProof(CONFIRM_TOOL_PROOFS.recipients),
    fingerprint: confirmProof(CONFIRM_TOOL_PROOFS.recipients),
    orgCheck: confirmProof(CONFIRM_TOOL_PROOFS.orgCheck),
  },
  'workDeclarationService.approve': confirmDeclarationService(),
  'workDeclarationService.return': confirmDeclarationService(),
  'workDeclarationService.forward': confirmDeclarationService(),
  'workDeclarationService.confirmCompletion': confirmDeclarationService(),
  'workDeclarationService.returnCompletion': confirmDeclarationService(),
  'workDeclarationService.approvePointAdjustment': confirmDeclarationService(),
  'workDeclarationService.rejectPointAdjustment': confirmDeclarationService(),
  'workDeclarationService.forwardPointAdjustment': confirmDeclarationService(),
  // AD-45 exemption: marking read writes no AuditLog.
  'notificationService.markRead': markReadService(),
  'notificationService.markAllRead': markReadService(),
  // Story 9.1 (wave 2, no tool yet): `updateManagedOfficeDocumentContext` / `previewManagedOfficeDocumentUpdate`.
  'officeDocumentService.updateManaged': officeDocumentService(),
  // complete/undo…ManualCompletion…Service with previewOfficeDocumentManualCompletion(Undo)Service.
  'officeDocumentManualCompletionService.complete': officeDocumentService(),
  'officeDocumentManualCompletionService.undo': officeDocumentService(),
  // request/cancel/decideOfficeDocumentComplaintService with previewOfficeDocumentComplaint{Request,Cancel,Decision}Service.
  'officeDocumentComplaintService.request': officeDocumentService(),
  'officeDocumentComplaintService.cancel': officeDocumentService(),
  'officeDocumentComplaintService.decide': officeDocumentService(),
  // office-document-not-required.service: request/cancel/decide/restore…NotRequiredService, discardOfficeDocumentService, each with its preview.
  'officeDocumentNotRequiredService.request': officeDocumentService(),
  'officeDocumentNotRequiredService.cancel': officeDocumentService(),
  'officeDocumentNotRequiredService.decide': officeDocumentService(),
  'officeDocumentNotRequiredService.discard': officeDocumentService(),
  'officeDocumentNotRequiredService.restore': officeDocumentService(),
  // Story 9.6: upsertLeadershipAssessmentService / previewLeadershipAssessmentUpsertService (CAS by canonicalHash, no revision).
  'leadershipAssessmentService.upsert': {
    auditInRunMutation: leadershipAssessmentProof(LEADERSHIP_ASSESSMENT_PROOFS.audit),
    previewRead: leadershipAssessmentProof(LEADERSHIP_ASSESSMENT_PROOFS.preview),
    fingerprint: leadershipAssessmentProof(LEADERSHIP_ASSESSMENT_PROOFS.fingerprint),
    orgCheck: leadershipAssessmentProof(LEADERSHIP_ASSESSMENT_PROOFS.orgCheck),
  },
  // Story 9.4: createDocumentResultLinkService (guard: previewDocumentResultLinkCreateService; a resubmission is CAS
  // by revision, a first link by the unique index), then approve/return/forward with previewDocumentResultLinkDecisionService.
  'documentResultLinkService.create': {
    auditInRunMutation: resultLinkProof(RESULT_LINK_PROOFS.audit),
    previewRead: resultLinkProof(RESULT_LINK_PROOFS.ownership),
    fingerprint: resultLinkProof(RESULT_LINK_PROOFS.idempotency),
    orgCheck: resultLinkProof(RESULT_LINK_PROOFS.orgCheck),
  },
  'documentResultLinkService.approve': resultLinkDecisionService(),
  'documentResultLinkService.return': resultLinkDecisionService(),
  'documentResultLinkService.forward': resultLinkDecisionService(),
  // Story 9.5: upsert/addEntry/submit/reviewTimesheetService with previewTimesheet{Upsert,Entry,Submit,Review}Service.
  'timesheetService.upsert': {
    auditInRunMutation: timesheetProof(TIMESHEET_PROOFS.audit),
    previewRead: timesheetProof(TIMESHEET_PROOFS.preview),
    fingerprint: timesheetProof(TIMESHEET_PROOFS.idempotency),
    orgCheck: timesheetProof(TIMESHEET_PROOFS.orgCheck),
  },
  'timesheetService.addEntry': ownTimesheetService(),
  'timesheetService.submit': ownTimesheetService(),
  'timesheetService.review': {
    auditInRunMutation: timesheetProof(TIMESHEET_PROOFS.audit),
    previewRead: timesheetProof(TIMESHEET_PROOFS.preview),
    fingerprint: timesheetProof(TIMESHEET_PROOFS.fingerprint),
    orgCheck: timesheetProof(TIMESHEET_PROOFS.orgCheck),
  },
};

export type TestRef = { file: string; name: string };
export type TestExists = (ref: TestRef) => boolean;

const TEST_DIR = path.resolve(__dirname, '..', 'test');
const testFileCache = new Map<string, string | null>();

const readTestFile = (file: string): string | null => {
  if (testFileCache.has(file)) return testFileCache.get(file)!;
  // Source tree (`.ts`) or compiled output (`dist/src/test/*.js`).
  const base = file.replace(/\.(ts|js)$/, '');
  const candidates = [path.join(TEST_DIR, `${base}.ts`), path.join(TEST_DIR, `${base}.js`)];
  let content: string | null = null;
  for (const candidate of candidates) {
    if (!candidate.startsWith(TEST_DIR + path.sep) || !existsSync(candidate)) continue;
    content = readFileSync(candidate, 'utf8');
    break;
  }
  testFileCache.set(file, content);
  return content;
};

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * A test call: `test(` / `it(` / `t.test(` in source, or the compiled
 * `(0, node_test_1.default)(` / `(0, node_test_1.test)(` of `dist/src/test`.
 * `test.skip(`, `test.todo(`, `describe(` and other callees never match.
 */
const TEST_CALLEE = String.raw`(?:(?<![\w$.])(?:test|it)|(?<![\w$.])t\.test|\(0,\s*[\w$]+\.(?:default|test|it)\))`;

/** `{ skip … }` / `{ todo … }` options right after the title. */
const SKIPPED_OPTIONS = /^\s*,\s*\{[^}]*\b(?:skip|todo)\b/;

/** Whether `index` sits in a `//` line comment or a `/* … *\/` block comment. */
const inComment = (content: string, index: number) => {
  const lineStart = content.lastIndexOf('\n', index - 1) + 1;
  if (content.slice(lineStart, index).includes('//')) return true;
  return content.lastIndexOf('/*', index) > content.lastIndexOf('*/', index);
};

/**
 * Review M3 (8.13–8.16): true only when `name` is the literal first argument
 * of a test call that runs — not skipped or todo, not in a comment, not a
 * string elsewhere (e.g. `assert.equal(PROOFS.x, '…')`).
 */
export const declaresTest = (content: string, name: string): boolean => {
  if (!name) return false;
  const pattern = new RegExp(`${TEST_CALLEE}\\s*\\(\\s*(['"\`])${escapeRegExp(name)}\\1`, 'g');
  for (const match of content.matchAll(pattern)) {
    const end = match.index! + match[0].length;
    if (inComment(content, match.index!)) continue;
    if (SKIPPED_OPTIONS.test(content.slice(end, end + 200))) continue;
    return true;
  }
  return false;
};

/** True when the test file exists and declares a running test with exactly this title (`declaresTest`). */
export const defaultTestExists: TestExists = ({ file, name }) => {
  if (!file || !name) return false;
  const content = readTestFile(file);
  if (!content) return false;
  return declaresTest(content, name);
};

/** Every reason the gate refuses the registry for `wave` (empty = open). */
export const checkWaveGate = (
  tools: readonly ToolDefinition[],
  readiness: Readonly<Record<string, ServiceReadiness>>,
  wave: McpWave,
  testExists: TestExists = defaultTestExists,
): string[] => {
  const problems: string[] = [];
  for (const tool of tools) {
    // confirm_action calls no service itself; every tool it executes is gated here.
    if (!isWriteMode(tool.mode) || isConfirmAction(tool) || tool.wave > wave) continue;
    if (!tool.services?.length) {
      problems.push(`${tool.name}: write tool without service functions.`);
      continue;
    }
    for (const service of tool.services) {
      const entry = readiness[service];
      if (!entry) {
        problems.push(`${tool.name}: ${service} has no readiness entry.`);
        continue;
      }
      for (const item of READINESS_ITEMS) {
        const point = entry[item];
        if (isExemption(point)) {
          if (item !== 'auditInRunMutation' || !point.exempt || AUDIT_EXEMPT_SERVICES[service] !== point.exempt) {
            problems.push(`${tool.name}: ${service}.${item} cannot be exempt (only AD-45 mark read may skip the audit).`);
          } else if (!testExists(point.test)) {
            problems.push(`${tool.name}: ${service}.${item} names a missing test (${point.test?.file} › ${point.test?.name}).`);
          }
          continue;
        }
        if (!point?.ready) problems.push(`${tool.name}: ${service}.${item} is not ready.`);
        else if (!testExists(point.test)) problems.push(`${tool.name}: ${service}.${item} names a missing test (${point.test?.file} › ${point.test?.name}).`);
      }
    }
  }
  return problems;
};

/** Throws (startup failure) when the gate refuses the registry. */
export const assertWaveGate = (
  tools: readonly ToolDefinition[],
  readiness: Readonly<Record<string, ServiceReadiness>>,
  wave: McpWave,
  testExists: TestExists = defaultTestExists,
) => {
  const problems = checkWaveGate(tools, readiness, wave, testExists);
  if (problems.length) throw new Error(`MCP wave gate refused MCP_WAVE=${wave}:\n- ${problems.join('\n- ')}`);
};

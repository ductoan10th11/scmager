import type { McpWave } from '../configs/mcp';
import type { AuthUser } from '../types/auth';
import type { RateScope } from '../utils/rate-limit';
import { IDEMPOTENCY_KEY_SCHEMA, isConfirmAction, isConfirmTool, type ToolDefinition, type ToolMode } from './tool-types';
import { listAssignmentParticipantsTool } from './tools/assignment-participants';
import { getAuditTrailTool } from './tools/audit-trail';
import { confirmActionTool } from './tools/confirm-action';
import { LEADERSHIP_ASSESSMENT_CONFIRM_TOOLS } from './tools/confirm-leadership-assessment';
import { WORK_DECLARATION_CONFIRM_TOOLS } from './tools/confirm-work-declarations';
import { getDashboardSummaryTool, getDeadlinesTool, getWorkloadTool } from './tools/dashboard';
import { getDocumentTool, searchDocumentsTool } from './tools/documents';
import { getKpiOverviewTool, listLeadershipAssessmentsTool } from './tools/kpi';
import { getUnreadCountTool, listNotificationsTool } from './tools/notifications';
import { OFFICE_TASK_REQUEST_TOOLS } from './tools/office-task-requests';
import { OFFICE_TASK_UPDATE_TOOLS } from './tools/office-task-updates';
import { getLateAssignmentsTool, getOverdueReportTool } from './tools/reports';
import { listResultLinksTool, resolveResultLinkTool } from './tools/result-links';
import { getDepartmentTimesheetsTool, getMyTimesheetTool } from './tools/timesheets';
import { RESULT_LINK_CONFIRM_TOOLS, RESULT_LINK_WRITE_TOOLS } from './tools/write-result-links';
import { TIMESHEET_CONFIRM_TOOLS, TIMESHEET_WRITE_TOOLS } from './tools/write-timesheets';
import { whoamiTool } from './tools/whoami';
import { getWorkDeclarationTool, listWorkDeclarationsTool } from './tools/work-declarations';
import { NOTIFICATION_WRITE_TOOLS } from './tools/write-notifications';
import { WORK_DECLARATION_WRITE_TOOLS } from './tools/write-work-declarations';

export type {
  ConfirmActionDefinition,
  ConfirmToolDefinition,
  DirectToolDefinition,
  ReadToolDefinition,
  ToolAnnotations,
  ToolContext,
  ToolDefinition,
  ToolMode,
  ToolPrincipal,
} from './tool-types';
export { isConfirmAction, isConfirmTool } from './tool-types';

/** Every MCP tool, declared once (AD-40). Order is the `tools/list` order. */
export const TOOL_REGISTRY: readonly ToolDefinition[] = [
  whoamiTool,
  searchDocumentsTool,
  getDocumentTool,
  listWorkDeclarationsTool,
  getWorkDeclarationTool,
  listAssignmentParticipantsTool,
  // Story 8.10
  getDashboardSummaryTool,
  getWorkloadTool,
  getDeadlinesTool,
  getOverdueReportTool,
  getLateAssignmentsTool,
  getMyTimesheetTool,
  getDepartmentTimesheetsTool,
  listNotificationsTool,
  getUnreadCountTool,
  listResultLinksTool,
  resolveResultLinkTool,
  getKpiOverviewTool,
  listLeadershipAssessmentsTool,
  getAuditTrailTool,
  // Story 8.14: wave-1 direct writes on the caller's own records.
  ...WORK_DECLARATION_WRITE_TOOLS,
  ...NOTIFICATION_WRITE_TOOLS,
  // Story 8.15: wave-1 confirm-mode tools for leaders (preview → confirm_action).
  ...WORK_DECLARATION_CONFIRM_TOOLS,
  // Story 9.2: wave-2 confirm tools updating and completing office-document tasks.
  ...OFFICE_TASK_UPDATE_TOOLS,
  // Story 9.3: wave-2 complaint / not-required tools (direct on the caller's task, confirm for leaders).
  ...OFFICE_TASK_REQUEST_TOOLS,
  // Story 9.6: wave-2 confirm tool for raters (OFFICE_CHIEF, COMMUNE_LEADER).
  ...LEADERSHIP_ASSESSMENT_CONFIRM_TOOLS,
  // Story 9.4: wave-2 result links (direct create of the caller's own, confirm decisions for leaders).
  ...RESULT_LINK_WRITE_TOOLS,
  ...RESULT_LINK_CONFIRM_TOOLS,
  // Story 9.5: wave-2 timesheets (direct on the caller's own sheet, confirm review for department leaders).
  ...TIMESHEET_WRITE_TOOLS,
  ...TIMESHEET_CONFIRM_TOOLS,
  // Story 8.13: executor of every confirm-mode tool (listed only when one is visible).
  confirmActionTool,
];

export const TOOL_NAME_PATTERN = /^[a-z][a-z0-9_]{0,63}$/;

export const isWriteMode = (mode: ToolMode) => mode !== 'read';

/** Structural rules of AD-40/AD-41; returns the list of problems (empty = valid). */
export const validateRegistry = (tools: readonly ToolDefinition[]): string[] => {
  const problems: string[] = [];
  const seen = new Set<string>();
  for (const tool of tools) {
    const label = tool.name || '(no name)';
    if (!TOOL_NAME_PATTERN.test(tool.name)) problems.push(`${label}: name must be snake_case (≤ 64 chars).`);
    if (seen.has(tool.name)) problems.push(`${label}: declared twice.`);
    seen.add(tool.name);
    if (!tool.title?.trim()) problems.push(`${label}: missing title.`);
    if (!tool.description?.trim()) problems.push(`${label}: missing description.`);
    if (!['read', 'direct', 'confirm'].includes(tool.mode)) problems.push(`${label}: invalid mode.`);
    if (tool.wave !== 1 && tool.wave !== 2) problems.push(`${label}: wave must be 1 or 2.`);
    if (tool.mode === 'read' && (tool.annotations.readOnlyHint !== true || tool.annotations.destructiveHint !== false)) {
      problems.push(`${label}: read tools need readOnlyHint true and destructiveHint false.`);
    }
    if (tool.mode !== 'read' && tool.annotations.readOnlyHint !== false) problems.push(`${label}: write tools need readOnlyHint false.`);
    if (tool.mode === 'confirm' && tool.annotations.destructiveHint !== true) problems.push(`${label}: confirm tools need destructiveHint true.`);
    const inputDef = (tool.inputSchema as any)?._zod?.def;
    if (inputDef?.type !== 'object' || inputDef?.catchall?._zod?.def?.type !== 'never') {
      problems.push(`${label}: inputSchema must be z.strictObject.`);
    }
    if ((tool.outputSchema as any)?._zod?.def?.type !== 'object') problems.push(`${label}: outputSchema root must be an object.`);
    problems.push(...validateWriteContract(tool, label));
  }
  if (tools.filter((tool) => isConfirmTool(tool)).length && !tools.some((tool) => isConfirmAction(tool))) {
    problems.push('confirm-mode tools are registered without confirm_action.');
  }
  return problems;
};

const isFunction = (value: unknown) => typeof value === 'function';
const shapeOf = (schema: unknown) => ((schema as any)?._zod?.def?.shape ?? {}) as Record<string, unknown>;

/** Story 8.13 contract of write modes (AD-42, AD-43, AD-55, AD-57). */
const validateWriteContract = (tool: ToolDefinition, label: string): string[] => {
  const problems: string[] = [];
  if (tool.mode === 'read') return problems;
  if (isConfirmAction(tool)) {
    if (tool.name !== 'confirm_action') problems.push(`${label}: only confirm_action may be the confirm executor.`);
    if (shapeOf(tool.inputSchema).idempotencyKey !== IDEMPOTENCY_KEY_SCHEMA) problems.push(`${label}: input needs the shared idempotencyKey schema.`);
    return problems;
  }
  if (!tool.services?.length) problems.push(`${label}: write tools must name their service functions.`);
  if (!isFunction((tool as any).execute)) problems.push(`${label}: missing execute.`);
  if (tool.mode === 'direct') {
    if (shapeOf(tool.inputSchema).idempotencyKey !== IDEMPOTENCY_KEY_SCHEMA) problems.push(`${label}: direct tools need the shared idempotencyKey schema.`);
    if (!isFunction((tool as any).ownerOf)) problems.push(`${label}: direct tools must declare ownerOf (AD-55).`);
  }
  if (isConfirmTool(tool)) {
    if (!isFunction(tool.preview)) problems.push(`${label}: confirm tools must declare preview.`);
    if (!isFunction(tool.fingerprint)) problems.push(`${label}: confirm tools must declare fingerprint (AD-53).`);
    if ((tool.resultSchema as any)?._zod?.def?.type !== 'object') problems.push(`${label}: resultSchema root must be an object.`);
    const output = shapeOf(tool.outputSchema);
    if (!output.confirmToken || !output.expiresAt) problems.push(`${label}: confirm output needs confirmToken and expiresAt (CONFIRM_PREVIEW_SHAPE).`);
    if ('idempotencyKey' in shapeOf(tool.inputSchema)) problems.push(`${label}: previews take no idempotencyKey (confirm_action does).`);
  }
  return problems;
};

/** AD-44: each `tools/call` counts once by its mode; `confirm_action` has its own quota. */
export const rateScopeOfTool = (tool: ToolDefinition | undefined): RateScope => {
  if (!tool || tool.mode === 'read') return 'grant-read';
  return isConfirmAction(tool) ? 'grant-confirm' : 'grant-write';
};

export const findTool = (name: unknown, tools: readonly ToolDefinition[] = TOOL_REGISTRY): ToolDefinition | undefined =>
  typeof name === 'string' ? tools.find((tool) => tool.name === name) : undefined;

/** Tools of the current wave that this role can use (AD-40, AD-57). */
export const visibleTools = (
  authUser: Pick<AuthUser, 'role'> | null | undefined,
  wave: McpWave,
  tools: readonly ToolDefinition[] = TOOL_REGISTRY,
): ToolDefinition[] => {
  if (!authUser) return [];
  const visible = tools.filter((tool) => tool.wave <= wave && (!tool.roles || tool.roles.includes(authUser.role.code)));
  // `confirm_action` is useless (and hidden) for a caller who sees no confirm-mode tool.
  return visible.some((tool) => isConfirmTool(tool)) ? visible : visible.filter((tool) => !isConfirmAction(tool));
};

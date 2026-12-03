import { z } from 'zod';
import { departmentService } from '../../services/department.service';
import { organizationService } from '../../services/organization.service';
import { HttpError } from '../../utils/http-error';
import { toVietnamIso } from '../dates';
import { defineTool, type ToolPrincipal } from '../tool-types';
import { UNTRUSTED_NOTE, clientDisplayName, untrusted, untrustedSchema } from '../untrusted';

const inputSchema = z.strictObject({});

const outputSchema = z.object({
  fullName: z.string(),
  position: z.string().nullable(),
  role: z.object({ code: z.string(), name: z.string().nullable() }),
  departmentName: z.string().nullable(),
  organizationName: z.string().nullable(),
  connection: z.object({
    expiresAt: z.string().nullable(),
    // Review M4: the client name is chosen at dynamic registration, so it is data.
    untrusted: untrustedSchema(['clientName'] as const),
  }),
});

/** Name through the same service the web uses; a missing or hidden record reads as null. */
const nameOrNull = async (load: () => Promise<{ data: any }>): Promise<string | null> => {
  try {
    const { data } = await load();
    return typeof data?.name === 'string' ? data.name : null;
  } catch (error) {
    if (error instanceof HttpError && error.statusCode < 500) return null;
    throw error;
  }
};

/** `whoami` (tool-catalog "Đọc"): the caller's identity, never email or username. */
export const whoamiTool = defineTool({
  name: 'whoami',
  title: 'Tôi là ai',
  description:
    'Cho biết người dùng eWork đang kết nối: họ tên, chức vụ, vai trò, phòng ban, tổ chức, ứng dụng đã kết nối và hạn kết nối. '
    + 'Mọi câu trả lời khác phải dựa trên đúng danh tính và quyền này. '
    + UNTRUSTED_NOTE,
  mode: 'read',
  wave: 1,
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  inputSchema,
  outputSchema,
  ownRolePaths: ['role'],
  async execute(_args, principal: ToolPrincipal) {
    const { authUser } = principal;
    const [organizationName, departmentName] = await Promise.all([
      authUser.organization
        ? nameOrNull(() => organizationService.getOrganizationById(authUser, authUser.organization))
        : Promise.resolve(null),
      authUser.department
        ? nameOrNull(() => departmentService.getDepartmentById(authUser, authUser.department))
        : Promise.resolve(null),
    ]);
    return {
      fullName: authUser.fullName,
      position: authUser.position ?? null,
      role: { code: authUser.role.code, name: authUser.role.name ?? null },
      departmentName,
      organizationName,
      connection: {
        expiresAt: toVietnamIso(principal.grantExpiresAt),
        untrusted: untrusted({ clientName: clientDisplayName(principal.clientName) ?? '' }),
      },
    };
  },
});

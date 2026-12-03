import { z } from 'zod';
import { listAssignmentParticipantsService } from '../../services/work-declaration.service';
import { cursorSchema, limitSchema } from '../cursor';
import { DEFAULT_LIST_LIMIT, keysetList, listMetaShape } from '../list';
import { PersonRefSchema, listItemsSchema, personRef } from '../projection';
import { defineTool } from '../tool-types';
import { sourceLimitShape } from './common';

/**
 * `list_assignment_participants` (tool-catalog "Đọc"): the people the caller
 * may assign work to, from `listAssignmentParticipantsService` (a specialist
 * gets only themself, a department leader their department). The service has
 * no search or paging, so both happen here, narrowing only; each person is a
 * `PersonRef` (no role, no avatar).
 */

const fold = (value: unknown) =>
  String(value ?? '')
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .toLowerCase()
    .trim();

const inputSchema = z.strictObject({
  search: z.string().trim().min(1).max(100).optional().describe('Tìm theo họ tên, chức vụ hoặc phòng (không phân biệt dấu).'),
  departmentId: z.string().trim().min(1).max(64).optional().describe('Chỉ người trong phòng này (id phòng).'),
  limit: limitSchema.optional().describe(`Số người mỗi trang, tối đa 50 (mặc định ${DEFAULT_LIST_LIMIT}).`),
  cursor: cursorSchema.optional().describe('nextCursor của trang trước; giữ nguyên các bộ lọc khác.'),
});

/** `userRepository.findAssignmentParticipants` reads at most 500 users (sorted by name). */
export const PARTICIPANTS_SOURCE_LIMIT = 500;

const outputSchema = z.object({ items: listItemsSchema(PersonRefSchema), ...listMetaShape, ...sourceLimitShape });

export const listAssignmentParticipantsTool = defineTool({
  name: 'list_assignment_participants',
  title: 'Người có thể giao việc',
  description:
    'Danh sách người dùng mà người gọi có thể chọn khi giao/khai báo công việc, như trên web: chuyên viên chỉ thấy chính mình, '
    + 'trưởng phòng thấy phòng mình, lãnh đạo thấy cả tổ chức. Mỗi người gồm id, họ tên, chức vụ, phòng. '
    + 'Sắp theo họ tên; có tìm kiếm và phân trang bằng nextCursor. eWork chỉ đọc tối đa 500 người: khi "sourceLimitReached" = true '
    + 'có thể còn người không có trong danh sách (kể cả khi tìm kiếm); hãy lọc theo departmentId.',
  mode: 'read',
  wave: 1,
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  inputSchema,
  outputSchema,
  async execute(args, principal) {
    const query: Record<string, unknown> = {};
    if (args.departmentId) query.departmentId = args.departmentId;
    const result: any = await listAssignmentParticipantsService(principal.authUser, query);
    const people = (result.data as any[])
      .map((user) => personRef({
        _id: user._id,
        fullName: user.fullName,
        position: user.position,
        departmentName: user.department?.name ?? null,
      }))
      .filter((person): person is NonNullable<typeof person> => Boolean(person?.id));
    const needle = args.search ? fold(args.search) : '';
    const rows = needle
      ? people.filter((person) => [person.fullName, person.position, person.departmentName].some((value) => fold(value).includes(needle)))
      : people;
    const page = keysetList({
      principal,
      tool: 'list_assignment_participants',
      args,
      rows,
      key: (person) => [person.fullName, person.id!],
      project: (person) => person,
    });
    // Review L5: the repository cap is reported, never hidden.
    return { ...page, sourceLimit: PARTICIPANTS_SOURCE_LIMIT, sourceLimitReached: result.data.length >= PARTICIPANTS_SOURCE_LIMIT };
  },
});

import { z } from 'zod';
import { getUnreadCountService, listNotificationsService } from '../../services/notification.service';
import { cursorSchema, limitSchema } from '../cursor';
import { DEFAULT_LIST_LIMIT, listMetaShape, offsetList } from '../list';
import { PersonRefSchema, listItemsSchema, personRef } from '../projection';
import { defineTool } from '../tool-types';
import { UNTRUSTED_NOTE, untrusted, untrustedSchema } from '../untrusted';
import { READ_ANNOTATIONS, iso, objectIdOrNull, plain } from './common';

/**
 * `list_notifications` and `get_unread_count` (tool-catalog "Đọc"): the
 * caller's own notifications through `listNotificationsService` /
 * `getUnreadCountService`, as the web bell calls them. Like the web, both
 * first mark as read the work-declaration reminders that no longer need the
 * caller (service behaviour, unchanged). `metadata` is never returned.
 */

const NotificationSchema = z.object({
  id: z.string(),
  type: z.string(),
  read: z.boolean(),
  readAt: z.string().nullable(),
  createdAt: z.string().nullable(),
  actor: PersonRefSchema.nullable(),
  related: z.object({ model: z.string(), id: z.string().nullable() }),
  untrusted: untrustedSchema(['title', 'body'] as const),
  truncated: z.boolean().optional(),
});

export const projectNotification = (value: any): z.infer<typeof NotificationSchema> => {
  const notification = plain(value);
  return {
    id: String(notification._id),
    type: String(notification.type ?? ''),
    read: Boolean(notification.readAt),
    readAt: iso(notification.readAt),
    createdAt: iso(notification.createdAt),
    actor: personRef(notification.actor),
    related: { model: String(notification.relatedModel ?? ''), id: objectIdOrNull(notification.relatedId) },
    untrusted: untrusted({ title: notification.title, body: notification.body }),
  };
};

export const listNotificationsTool = defineTool({
  name: 'list_notifications',
  title: 'Thông báo của tôi',
  description:
    'Thông báo trong eWork của chính người dùng, mới nhất trước (như chuông thông báo trên web): loại, đã đọc chưa, '
    + 'người gây ra, bản ghi liên quan (model + id). unreadOnly = true để chỉ lấy thông báo chưa đọc. '
    + 'Phân trang bằng nextCursor. Tool không đánh dấu thông báo đã đọc (eWork chỉ tự đóng các nhắc duyệt không còn cần, như trên web). '
    + UNTRUSTED_NOTE,
  mode: 'read',
  wave: 1,
  annotations: READ_ANNOTATIONS,
  inputSchema: z.strictObject({
    unreadOnly: z.boolean().optional().describe('true = chỉ thông báo chưa đọc.'),
    limit: limitSchema.optional().describe(`Số thông báo mỗi trang, tối đa 50 (mặc định ${DEFAULT_LIST_LIMIT}).`),
    cursor: cursorSchema.optional().describe('nextCursor của trang trước; giữ nguyên các bộ lọc khác.'),
  }),
  outputSchema: z.object({ items: listItemsSchema(NotificationSchema), ...listMetaShape }),
  async execute(args, principal) {
    return offsetList({
      principal,
      tool: 'list_notifications',
      args,
      project: projectNotification,
      async fetch(page, limit) {
        const query: Record<string, unknown> = { page: String(page), limit: String(limit) };
        if (args.unreadOnly) query.unread = 'true';
        const result: any = await listNotificationsService(principal.authUser, query);
        return { rows: result.data, total: result.pagination.total };
      },
    });
  },
});

export const getUnreadCountTool = defineTool({
  name: 'get_unread_count',
  title: 'Số thông báo chưa đọc',
  description: 'Số thông báo chưa đọc của chính người dùng, như con số trên chuông thông báo của eWork.',
  mode: 'read',
  wave: 1,
  annotations: READ_ANNOTATIONS,
  inputSchema: z.strictObject({}),
  outputSchema: z.object({ count: z.number().int().nonnegative() }),
  async execute(_args, principal) {
    const result: any = await getUnreadCountService(principal.authUser);
    return { count: Number(result.data?.count ?? 0) };
  },
});

import { z } from 'zod';
import {
  getOwnNotificationService,
  markAllNotificationsReadService,
  markNotificationReadService,
} from '../../services/notification.service';
import { IDEMPOTENCY_KEY_SCHEMA, defineDirectTool } from '../tool-types';
import { iso } from './common';

/**
 * Story 8.14: `mark_notification_read` and `mark_all_notifications_read`
 * (tool-catalog "Ghi", wave 1, direct) over `markNotificationReadService` /
 * `markAllNotificationsReadService`, exactly as the web bell calls them. Only
 * the caller's own notifications are touched (the service filters by
 * recipient). Deliberate AD-45 exemption: marking read is not a business
 * write and writes no AuditLog; `McpCallLog` is its trace.
 */

/** Not a business write: not destructive, and repeating it changes nothing more. */
const MARK_READ_ANNOTATIONS = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;

export const markNotificationReadTool = defineDirectTool({
  name: 'mark_notification_read',
  title: 'Đánh dấu thông báo đã đọc',
  description:
    'Đánh dấu một thông báo của chính người dùng là đã đọc (id lấy từ list_notifications), như bấm vào thông báo trên eWork. '
    + 'Thông báo không thuộc người dùng trả lỗi không tìm thấy.',
  mode: 'direct',
  wave: 1,
  annotations: MARK_READ_ANNOTATIONS,
  inputSchema: z.strictObject({
    id: z.string().regex(/^[a-f0-9]{24}$/i, 'Id không hợp lệ (24 ký tự hex).').describe('Id thông báo.'),
    idempotencyKey: IDEMPOTENCY_KEY_SCHEMA,
  }),
  outputSchema: z.object({ id: z.string(), read: z.literal(true), readAt: z.string().nullable() }),
  services: ['notificationService.markRead'],
  // A notification of someone else is 404 here, as on the web; never a confirm path.
  async ownerOf(ctx, args) {
    const result: any = await getOwnNotificationService(ctx.authUser, args.id);
    return String(result.data?.recipient?._id ?? result.data?.recipient ?? '') === ctx.authUser.id;
  },
  async execute(ctx, args) {
    const result: any = await markNotificationReadService(ctx.authUser, args.id);
    return { id: String(result.data._id), read: true as const, readAt: iso(result.data.readAt) };
  },
});

export const markAllNotificationsReadTool = defineDirectTool({
  name: 'mark_all_notifications_read',
  title: 'Đánh dấu tất cả thông báo đã đọc',
  description: 'Đánh dấu mọi thông báo chưa đọc của chính người dùng là đã đọc, như nút "Đánh dấu tất cả đã đọc" trên eWork.',
  mode: 'direct',
  wave: 1,
  annotations: MARK_READ_ANNOTATIONS,
  inputSchema: z.strictObject({ idempotencyKey: IDEMPOTENCY_KEY_SCHEMA }),
  outputSchema: z.object({ success: z.literal(true) }),
  services: ['notificationService.markAllRead'],
  // Scoped to the caller by construction: the service only updates `recipient = caller`.
  async ownerOf() {
    return true;
  },
  async execute(ctx) {
    await markAllNotificationsReadService(ctx.authUser);
    return { success: true as const };
  },
});

export const NOTIFICATION_WRITE_TOOLS = [markNotificationReadTool, markAllNotificationsReadTool] as const;

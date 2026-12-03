import type { McpGrantRevokeReason } from '../models/mcp-grant.model';
import { createNotification } from './notification.service';

/**
 * In-app notices about a user's Claude connection (AD-19, security-rules:
 * revoked by someone else or automatically, 7 days before expiry, expired).
 */

const formatDate = (value: Date | string) =>
  new Date(value).toLocaleDateString('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh' });

const clientLabel = (grant: { clientName?: string | null }) => (grant.clientName ? ` (${grant.clientName})` : '');

const REVOKE_REASON_TEXT: Partial<Record<McpGrantRevokeReason, string>> = {
  USER_DEACTIVATED: 'tài khoản của bạn bị khóa hoặc ngừng hoạt động',
  ORG_CHANGED: 'tài khoản của bạn được chuyển sang tổ chức khác',
  PASSWORD_CHANGED: 'mật khẩu tài khoản vừa được thay đổi',
  ROLE_NOT_ALLOWED: 'vai trò mới của tài khoản không được phép kết nối Claude',
  ADMIN_REVOKED: 'quản trị viên tổ chức đã thu hồi kết nối',
};

type GrantRef = { _id: unknown; user?: unknown; clientName?: string | null; expiresAt?: Date | string };

export const mcpGrantNoticeService = {
  /** Lifecycle revocation (AD-39). Best-effort, after commit. */
  async notifyRevoked(recipient: string, grant: GrantRef, reason: McpGrantRevokeReason, actor: string | null = null) {
    // Review I1: the owner changing their own password still gets the notice, worded as their own action.
    const bySelf = reason === 'PASSWORD_CHANGED' && actor !== null && String(actor) === String(recipient);
    const why = bySelf ? 'do bạn đổi mật khẩu' : `vì ${REVOKE_REASON_TEXT[reason] ?? 'kết nối không còn hợp lệ'}`;
    return createNotification({
      recipient,
      actor,
      type: 'MCP_GRANT_REVOKED',
      title: 'Kết nối Claude đã bị thu hồi',
      message: `Kết nối Claude${clientLabel(grant)} đã bị thu hồi ${why}. Kết nối lại trong Cài đặt > MCP nếu bạn vẫn cần dùng.`,
      relatedModel: 'McpGrant',
      relatedId: String(grant._id),
      metadata: { reason, ...(bySelf ? { bySelf: true } : {}) },
    });
  },

  /**
   * The organization turned MCP off (AD-48): one notice per ACTIVE grant
   * owner per switch-off. The grant is kept, so the message says it resumes
   * when MCP is turned back on.
   */
  async notifyOrgDisabled(grant: GrantRef, actor: string | null, switchedOffAt: Date) {
    return createNotification({
      recipient: String(grant.user),
      actor,
      type: 'MCP_ORG_DISABLED',
      title: 'Tổ chức đã tắt kết nối Claude',
      message: `Quản trị viên đã tắt MCP cho tổ chức của bạn nên Claude${clientLabel(grant)} tạm thời không truy cập được eWork. Kết nối vẫn được giữ và dùng lại được khi MCP được bật lại.`,
      relatedModel: 'McpGrant',
      relatedId: String(grant._id),
      metadata: { dedupeKey: `mcp-org-disabled:${String(grant._id)}:${switchedOffAt.getTime()}` },
    });
  },

  /** T-7 notice (AD-49). */
  async notifyExpiring(grant: GrantRef) {
    return createNotification({
      recipient: String(grant.user),
      type: 'MCP_GRANT_EXPIRING',
      title: 'Kết nối Claude sắp hết hạn',
      message: `Kết nối Claude${clientLabel(grant)} sẽ hết hạn vào ${formatDate(grant.expiresAt as Date)}. Kết nối lại trong Cài đặt > MCP nếu bạn vẫn cần dùng.`,
      relatedModel: 'McpGrant',
      relatedId: String(grant._id),
      metadata: { dedupeKey: `mcp-grant:${String(grant._id)}:expiring` },
    });
  },

  /** Expired notice (AD-49). */
  async notifyExpired(grant: GrantRef) {
    return createNotification({
      recipient: String(grant.user),
      type: 'MCP_GRANT_EXPIRED',
      title: 'Kết nối Claude đã hết hạn',
      message: `Kết nối Claude${clientLabel(grant)} đã hết hạn vào ${formatDate(grant.expiresAt as Date)}. Kết nối lại trong Cài đặt > MCP nếu bạn vẫn cần dùng.`,
      relatedModel: 'McpGrant',
      relatedId: String(grant._id),
      metadata: { dedupeKey: `mcp-grant:${String(grant._id)}:expired` },
    });
  },
};

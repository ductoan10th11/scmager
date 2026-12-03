// Display helpers for the MCP tab and admin section (Vietnam time).

const TIME_ZONE = 'Asia/Ho_Chi_Minh'

export const formatDate = (value) =>
  value ? new Date(value).toLocaleDateString('vi-VN', { timeZone: TIME_ZONE }) : '—'

export const formatDateTime = (value) =>
  value
    ? new Date(value).toLocaleString('vi-VN', { timeZone: TIME_ZONE, hour: '2-digit', minute: '2-digit', day: '2-digit', month: '2-digit', year: 'numeric' })
    : '—'

/** "5 phút trước" style; falls back to the date after 30 days. */
export const formatRelative = (value, now = Date.now()) => {
  if (!value) return 'chưa dùng'
  const diff = Math.max(0, now - new Date(value).getTime())
  const minutes = Math.floor(diff / 60_000)
  if (minutes < 1) return 'vừa xong'
  if (minutes < 60) return `${minutes} phút trước`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours} giờ trước`
  const days = Math.floor(hours / 24)
  if (days <= 30) return `${days} ngày trước`
  return formatDate(value)
}

export const STATUS_LABELS = {
  ACTIVE: 'Đang hoạt động',
  REVOKED: 'Đã thu hồi',
  EXPIRED: 'Hết hạn',
}

export const REVOKE_REASON_LABELS = {
  USER_REVOKED: 'Người dùng tự thu hồi',
  ADMIN_REVOKED: 'Quản trị viên thu hồi',
  REPLACED: 'Thay bằng kết nối mới',
  REFRESH_REUSE: 'Phát hiện dùng lại token',
  CODE_REUSE: 'Phát hiện dùng lại mã cấp quyền',
  CLIENT_REVOKED: 'Ứng dụng thu hồi token',
  USER_DEACTIVATED: 'Tài khoản bị khóa',
  ORG_CHANGED: 'Đổi tổ chức',
  USER_DELETED: 'Tài khoản bị xóa',
  PASSWORD_CHANGED: 'Đổi mật khẩu',
  ROLE_NOT_ALLOWED: 'Vai trò không được phép',
}

export const OUTCOME_LABELS = {
  ok: 'Thành công',
  denied: 'Bị từ chối',
  error: 'Lỗi',
}

const METHOD_LABELS = {
  initialize: 'Khởi tạo kết nối',
  'tools/list': 'Liệt kê công cụ',
  ping: 'Kiểm tra kết nối',
}

/** What was called: the tool name, else a label for the JSON-RPC method. */
export const callLabel = (row) => row?.tool || METHOD_LABELS[row?.method] || row?.method || 'Yêu cầu MCP'

/** Short one-line summary of the (already redacted) arguments. */
export const argsSummary = (args) => {
  if (!args || typeof args !== 'object') return ''
  if (args.truncated) return 'Tham số quá dài (đã lược)'
  const entries = Object.entries(args)
  if (!entries.length) return ''
  return entries
    .map(([key, value]) => `${key}: ${typeof value === 'object' && value !== null ? JSON.stringify(value) : String(value)}`)
    .join(', ')
    .slice(0, 160)
}

// Vietnamese copy for the consent page: actionable error messages by API code
// and the role-based capability summary (no business is added here).

const RECONNECT = 'Hãy quay lại Claude và bấm Connect lần nữa.'

const minutesFrom = (seconds) => Math.max(1, Math.ceil(Number(seconds) / 60))

/**
 * Maps a consent API error to `{message, terminal, action}`.
 * `terminal` hides the form (the request cannot be decided any more);
 * `action` is an extra button: `switch-account`.
 */
export const describeConsentError = (error) => {
  const code = error?.code
  switch (code) {
    case 'INVALID_PASSWORD': {
      const remaining = Number(error?.details?.remainingAttempts)
      return {
        message: Number.isFinite(remaining)
          ? `Mật khẩu không đúng. Bạn còn ${remaining} lần thử, sau đó yêu cầu kết nối sẽ bị hủy. Hãy nhập đúng mật khẩu đăng nhập eWork của bạn.`
          : 'Mật khẩu không đúng. Hãy nhập đúng mật khẩu đăng nhập eWork của bạn.',
        terminal: false,
      }
    }
    case 'CONSENT_LOCKED': {
      const wait = error?.retryAfterSeconds ?? error?.details?.retryAfterSeconds
      const minutes = wait ? minutesFrom(wait) : 15
      return {
        message: `Bạn đã nhập sai mật khẩu quá nhiều lần nên yêu cầu kết nối đã bị hủy. Hãy chờ khoảng ${minutes} phút rồi bấm Connect lại trong Claude. Nếu không phải bạn thao tác, hãy đổi mật khẩu ngay.`,
        terminal: true,
      }
    }
    case 'OAUTH_REQUEST_EXPIRED':
      return { message: `Yêu cầu kết nối đã hết hạn (chỉ có hiệu lực 10 phút). ${RECONNECT}`, terminal: true }
    case 'OAUTH_REQUEST_USED':
      return { message: 'Yêu cầu kết nối này đã được xử lý. Nếu cần kết nối lại, hãy quay lại Claude và bấm Connect lần nữa.', terminal: true }
    case 'OAUTH_BROWSER_MISMATCH':
      return {
        message: 'Yêu cầu kết nối không được mở từ trình duyệt này. Hãy mở Claude trên chính trình duyệt này rồi bấm Connect lại.',
        terminal: true,
      }
    case 'OAUTH_REQUEST_LOCKED':
      return {
        message: 'Yêu cầu kết nối này đã gắn với một tài khoản eWork khác. Hãy đăng nhập lại bằng đúng tài khoản đã mở yêu cầu, hoặc bấm Connect lại trong Claude.',
        terminal: true,
        action: 'switch-account',
      }
    case 'OAUTH_CLIENT_GONE':
      return { message: 'Ứng dụng yêu cầu kết nối không còn tồn tại. Hãy thêm lại connector eWork trong Claude.', terminal: true }
    case 'NOT_FOUND':
      return { message: `Không tìm thấy yêu cầu kết nối. ${RECONNECT}`, terminal: true }
    case 'CSRF_REJECTED':
    case 'UNSUPPORTED_MEDIA_TYPE':
      return { message: 'Trình duyệt gửi yêu cầu không hợp lệ. Hãy tải lại trang rồi thử lại.', terminal: false }
    case 'NETWORK_ERROR':
      return { message: 'Không thể kết nối đến máy chủ. Hãy kiểm tra mạng rồi thử lại.', terminal: false }
    case 'VALIDATION_ERROR':
      return { message: error?.message || 'Dữ liệu chưa hợp lệ. Hãy kiểm tra lại rồi thử lại.', terminal: false }
    default:
      if (error?.status === 404) return { message: `Không tìm thấy yêu cầu kết nối. ${RECONNECT}`, terminal: true }
      if (error?.status === 410) return { message: `Yêu cầu kết nối không còn hiệu lực. ${RECONNECT}`, terminal: true }
      if (!error?.status || error.status >= 500 || error.status === 429) {
        return { message: 'Máy chủ tạm thời không xử lý được yêu cầu. Hãy thử lại sau ít phút.', terminal: false }
      }
      return { message: error?.message || 'Không thể xử lý yêu cầu. Hãy thử lại.', terminal: false }
  }
}

const ROLE_LABELS = {
  OFFICE_CHIEF: 'Chánh văn phòng',
  SUPERVISOR: 'Chuyên viên giám sát',
  COMMUNE_LEADER: 'Lãnh đạo xã',
  DEPARTMENT_LEADER: 'Trưởng phòng',
  SPECIALIST: 'Chuyên viên',
}

const LEADER_ROLES = new Set(['OFFICE_CHIEF', 'SUPERVISOR', 'COMMUNE_LEADER', 'DEPARTMENT_LEADER'])

/** What Claude may do for this user: always bounded by the current role. */
export const capabilitySummary = (role) => {
  const code = role?.code
  const label = role?.name || ROLE_LABELS[code] || 'vai trò hiện tại'
  const can = [
    'Đọc văn bản, nhiệm vụ, khai báo công việc, chấm công, thông báo và báo cáo mà bạn đang xem được trên eWork.',
    'Tạo và cập nhật dữ liệu của chính bạn: khai báo công việc, chấm công, đề nghị điều chỉnh.',
  ]
  if (LEADER_ROLES.has(code)) {
    can.push('Giao việc, duyệt, trả lại hoặc chuyển tiếp trong phạm vi bạn quản lý; mỗi thao tác này đều có bản xem trước để bạn xác nhận trong Claude.')
  }
  return {
    roleLabel: label,
    can,
    cannot: [
      'Xóa dữ liệu.',
      'Quản lý người dùng, tổ chức, phòng ban, vai trò hay mật khẩu.',
    ],
    dataNotice: 'Thông tin văn bản (số, trích yếu, hạn xử lý, người xử lý) sẽ được gửi tới Claude khi bạn hỏi.',
  }
}

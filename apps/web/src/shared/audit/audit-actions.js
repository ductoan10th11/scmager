const ACTION_LABELS = {
  DOCUMENT_CREATED: 'Tạo văn bản',
  DOCUMENT_UPDATED: 'Cập nhật văn bản',
  DOCUMENT_ASSIGNED_TO_DEPARTMENT: 'Giao văn bản cho phòng ban',
  DOCUMENT_ASSIGNED_TO_USER: 'Giao văn bản cho chuyên viên',
  DOCUMENT_ATTACHMENT_ADDED: 'Thêm file đính kèm',
  DOCUMENT_ATTACHMENT_REMOVED: 'Xóa file đính kèm',
  DOCUMENT_COMPLETED: 'Hoàn thành văn bản',
  TASK_CREATED: 'Tạo nhiệm vụ',
  TASK_ASSIGNED: 'Giao nhiệm vụ',
  TASK_REASSIGNED: 'Phân công lại nhiệm vụ',
  TASK_STARTED: 'Bắt đầu xử lý',
  TASK_UPDATED: 'Cập nhật nhiệm vụ',
  TASK_SCHEDULE_UPDATED: 'Cập nhật lịch và thời hạn',
  TASK_REVIEW_SUBMITTED: 'Nộp kết quả để duyệt',
  TASK_REVIEWED: 'Duyệt kết quả nhiệm vụ',
  TASK_CANCELLED: 'Hủy nhiệm vụ',
  TASK_CANCELLED_BY_REASSIGNMENT: 'Đóng nhiệm vụ do phân công lại',
  DEPARTMENT_MEETING_CREATED: 'Tạo lịch họp phòng ban',
  MCP_GRANT_CREATED: 'Kết nối Claude (MCP)',
  MCP_GRANT_REPLACED: 'Thay kết nối Claude cũ',
  MCP_GRANT_REVOKED: 'Thu hồi kết nối Claude',
  MCP_ORG_TOGGLED: 'Bật/tắt MCP cho tổ chức',
  MCP_CONSENT_PASSWORD_LOCKED: 'Khóa yêu cầu kết nối Claude do sai mật khẩu',
  OFFICE_DOCUMENT_UPDATED: 'Cập nhật nhiệm vụ văn bản',
  OFFICE_DOCUMENT_UPDATE_REVERTED: 'Hoàn tác cập nhật nhiệm vụ văn bản',
  OFFICE_DOCUMENT_MANUALLY_COMPLETED: 'Xác nhận hoàn thành nhiệm vụ',
  OFFICE_DOCUMENT_MANUAL_COMPLETION_UNDONE: 'Bỏ xác nhận hoàn thành nhiệm vụ',
  OFFICE_DOCUMENT_COMPLAINT_REQUESTED: 'Khiếu nại điểm / số lần làm lại',
  OFFICE_DOCUMENT_COMPLAINT_CANCELLED: 'Hủy khiếu nại điểm',
  OFFICE_DOCUMENT_COMPLAINT_APPROVED: 'Chấp nhận khiếu nại điểm',
  OFFICE_DOCUMENT_COMPLAINT_REJECTED: 'Không chấp nhận khiếu nại điểm',
  OFFICE_DOCUMENT_NOT_REQUIRED_REQUESTED: 'Đề nghị việc không cần làm',
  OFFICE_DOCUMENT_NOT_REQUIRED_CANCELLED: 'Hủy đề nghị việc không cần làm',
  OFFICE_DOCUMENT_NOT_REQUIRED_CONFIRMED: 'Xác nhận việc không cần làm',
  OFFICE_DOCUMENT_NOT_REQUIRED_REJECTED: 'Từ chối đề nghị việc không cần làm',
  OFFICE_DOCUMENT_DISCARDED: 'Loại bỏ nhiệm vụ khỏi KPI',
  OFFICE_DOCUMENT_NOT_REQUIRED_RESTORED: 'Khôi phục nhiệm vụ vào KPI',
  LEADERSHIP_ASSESSMENT_CREATED: 'Chấm tiêu chí lãnh đạo',
  LEADERSHIP_ASSESSMENT_UPDATED: 'Cập nhật đánh giá tiêu chí lãnh đạo',
  DOCUMENT_RESULT_LINK_SUBMITTED: 'Gửi duyệt liên kết kết quả',
  DOCUMENT_RESULT_LINK_APPROVED: 'Duyệt liên kết kết quả',
  DOCUMENT_RESULT_LINK_RETURNED: 'Trả lại liên kết kết quả',
  DOCUMENT_RESULT_LINK_FORWARDED: 'Chuyển duyệt liên kết kết quả',
  TIMESHEET_CREATED: 'Tạo bảng chấm công',
  TIMESHEET_ENTRY_ADDED: 'Thêm dòng chấm công',
  TIMESHEET_ENTRY_DELETED: 'Xóa dòng chấm công',
  TIMESHEET_SUBMITTED: 'Gửi duyệt bảng chấm công',
  TIMESHEET_REVIEWED: 'Duyệt bảng chấm công',
}

const LEADERSHIP_CRITERIA_LABELS = {
  fieldResultScore: 'kết quả lĩnh vực',
  executionScore: 'tổ chức thực hiện',
  cohesionScore: 'đoàn kết',
  note: 'nhận xét',
}

const MCP_REVOKE_REASONS = {
  USER_REVOKED: 'người dùng tự thu hồi',
  ADMIN_REVOKED: 'quản trị viên thu hồi',
  REPLACED: 'thay bằng kết nối mới',
  REFRESH_REUSE: 'phát hiện dùng lại token',
  CODE_REUSE: 'phát hiện dùng lại mã cấp quyền',
  CLIENT_REVOKED: 'ứng dụng thu hồi token',
  USER_DEACTIVATED: 'tài khoản bị khóa',
  ORG_CHANGED: 'đổi tổ chức',
  USER_DELETED: 'tài khoản bị xóa',
  PASSWORD_CHANGED: 'đổi mật khẩu',
  ROLE_NOT_ALLOWED: 'vai trò không được phép',
}

const FIELD_LABELS = {
  title: 'tiêu đề',
  description: 'mô tả',
  priority: 'độ ưu tiên',
  dueAt: 'hạn hoàn thành',
  estimatedMinutes: 'thời lượng',
  scheduleSegments: 'khung lịch',
  scheduledStartAt: 'giờ bắt đầu',
  scheduledEndAt: 'giờ kết thúc',
  summary: 'tóm tắt',
  sender: 'nơi gửi',
  category: 'loại văn bản',
  issuedAt: 'ngày ban hành',
  subject: 'trích yếu',
  soKyHieu: 'số ký hiệu',
  dueDate: 'hạn xử lý',
  completed: 'trạng thái hoàn thành',
  'management.manualScore': 'điểm',
  'management.assignment': 'người thực hiện',
  'management.note': 'ghi chú quản lý',
}

export const auditActionLabel = (action) => ACTION_LABELS[action] ?? action

export const auditActionDetail = (log) => {
  const metadata = log?.metadata ?? {}
  const changedFields = Array.isArray(metadata.changedFields)
    ? metadata.changedFields.map((field) => FIELD_LABELS[field] ?? field)
    : []

  if (changedFields.length) return `Thay đổi ${changedFields.join(', ')}`
  if (log?.action === 'DOCUMENT_ATTACHMENT_ADDED') {
    const category = metadata.category === 'WORK' ? 'công việc' : 'quyết định'
    return `${metadata.count ?? 0} file ${category}`
  }
  if (log?.action === 'DOCUMENT_ATTACHMENT_REMOVED') {
    return metadata.fileName ? `File: ${metadata.fileName}` : ''
  }
  if (log?.action === 'DOCUMENT_ASSIGNED_TO_USER') {
    const count = metadata.targetUserIds?.length ?? 0
    return `${count} chuyên viên, ${metadata.taskIds?.length ?? count} nhiệm vụ`
  }
  if (['TASK_ASSIGNED', 'TASK_REASSIGNED'].includes(log?.action) && metadata.estimatedMinutes) {
    return `Thời lượng dự kiến ${metadata.estimatedMinutes} phút`
  }
  if (log?.action === 'TASK_REVIEWED') {
    return metadata.result === 'APPROVED' ? 'Kết quả: Đã duyệt' : 'Kết quả: Yêu cầu chỉnh sửa'
  }
  if (log?.action === 'TASK_REVIEW_SUBMITTED' && metadata.note) return metadata.note
  if (log?.action === 'OFFICE_DOCUMENT_UPDATE_REVERTED') return 'Không tạo được liên kết kết quả'
  if (/^OFFICE_DOCUMENT_(NOT_REQUIRED_|DISCARDED)/.test(log?.action ?? '') && metadata.note) {
    return `Lý do: ${metadata.note}`
  }
  if (/^LEADERSHIP_ASSESSMENT_/.test(log?.action ?? '')) {
    const changed = Array.isArray(metadata.changedCriteria)
      ? metadata.changedCriteria.map((field) => LEADERSHIP_CRITERIA_LABELS[field] ?? field)
      : []
    return [metadata.period ? `Kỳ ${metadata.period}` : null, changed.length ? `Thay đổi ${changed.join(', ')}` : null]
      .filter(Boolean).join(' · ')
  }
  if (['DOCUMENT_RESULT_LINK_RETURNED', 'DOCUMENT_RESULT_LINK_FORWARDED'].includes(log?.action) && metadata.note) {
    return `Ý kiến: ${metadata.note}`
  }
  if (log?.action === 'TIMESHEET_REVIEWED') {
    return metadata.result === 'APPROVED' ? 'Kết quả: Đã duyệt' : 'Kết quả: Trả lại'
  }
  if (['TIMESHEET_ENTRY_ADDED', 'TIMESHEET_ENTRY_DELETED'].includes(log?.action) && metadata.estimatedMinutes) {
    return `${metadata.title ?? 'Công việc'} · ${metadata.estimatedMinutes} phút`
  }
  if (log?.action === 'MCP_ORG_TOGGLED') return metadata.enabled ? 'Đã bật MCP' : 'Đã tắt MCP'
  if (['MCP_GRANT_REVOKED', 'MCP_GRANT_REPLACED'].includes(log?.action) && metadata.reason) {
    return `Lý do: ${MCP_REVOKE_REASONS[metadata.reason] ?? metadata.reason}`
  }
  if (log?.action === 'MCP_GRANT_CREATED') {
    return [metadata.clientName, metadata.durationDays ? `${metadata.durationDays} ngày` : null].filter(Boolean).join(' · ')
  }
  if (log?.action === 'DEPARTMENT_MEETING_CREATED' && metadata.startAt) {
    return `Bắt đầu ${new Date(metadata.startAt).toLocaleString('vi-VN')}`
  }
  return ''
}

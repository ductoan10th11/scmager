import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { ref } from 'vue'
import { allByTestId, bodyText, byTestId, callsTo, errorResponse, installFetch, jsonResponse } from './mcp-test-utils'

const authUser = ref(null)
vi.mock('@/features/auth/composables/useAuth', () => ({ useAuth: () => ({ user: authUser }) }))

import McpTab from './McpTab.vue'
import { MCP_REMOTE_VERSION, claudeCodeCommand, claudeDesktopConfig, isSafeKeyPayload } from './personal-key-commands'

const MCP_URL = 'https://ework.example.vn/api/mcp'
const CONNECTION = {
  id: 'g1',
  clientName: 'Claude',
  durationDays: 90,
  createdAt: '2026-12-03T02:00:00.000Z',
  expiresAt: '2027-03-03T02:00:00.000Z',
  lastUsedAt: new Date(Date.now() - 5 * 60_000).toISOString(),
  status: 'ACTIVE',
}

const mineView = (overrides = {}) => ({
  eligible: true,
  canUse: true,
  reason: null,
  reasonMessage: null,
  mcpUrl: MCP_URL,
  serverEnabled: true,
  organization: { id: 'o1', name: 'UBND Xã A', mcpEnabled: true },
  connection: null,
  personalKey: null,
  ...overrides,
})

const callsPage = (rows, pagination = {}) => ({
  data: rows,
  pagination: { page: 1, limit: 10, total: rows.length, totalPages: rows.length ? 1 : 0, hasMore: false, ...pagination },
})

const callRow = (id, overrides = {}) => ({
  id, createdAt: '2026-12-03T03:00:00.000Z', method: 'tools/call', tool: 'whoami', outcome: 'ok', code: null, httpStatus: 200, durationMs: 12, args: null, ...overrides,
})

let fetchMock
let wrapper

const mountTab = async () => {
  wrapper = mount(McpTab, { attachTo: document.body })
  await flushPromises()
  return wrapper
}

beforeEach(() => {
  authUser.value = { fullName: 'Nguyễn Văn A', role: { code: 'SPECIALIST' } }
})

afterEach(() => {
  wrapper?.unmount()
  wrapper = null
  vi.unstubAllGlobals()
  document.body.innerHTML = ''
})

describe('McpTab: trạng thái tải', () => {
  it('hiện trạng thái đang tải rồi lỗi có nút Thử lại; thử lại thành công thì hiện nội dung', async () => {
    let fail = true
    let release
    fetchMock = installFetch({
      'GET /api/mcp-connections/mine': () => (fail
        ? new Promise((resolve) => { release = () => resolve(errorResponse(500, 'INTERNAL_ERROR', 'Máy chủ lỗi.')) })
        : jsonResponse(200, { data: mineView() })),
      'GET /api/mcp-connections/mine/calls': () => jsonResponse(200, callsPage([])),
    })
    wrapper = mount(McpTab, { attachTo: document.body })
    await flushPromises()
    expect(byTestId('mcp-loading')).not.toBeNull()

    release()
    await flushPromises()
    expect(byTestId('mcp-error').textContent).toContain('Máy chủ lỗi.')

    fail = false
    await wrapper.find('[data-testid="mcp-error"] button').trigger('click')
    await flushPromises()
    expect(byTestId('mcp-error')).toBeNull()
    expect(byTestId('mcp-url').value).toBe(MCP_URL)
  })
})

describe('McpTab: cán bộ có tổ chức', () => {
  it('hiện URL MCP để sao chép, hướng dẫn (kể cả Owner Team/Enterprise), trạng thái tổ chức, chưa có kết nối, lịch sử trống', async () => {
    fetchMock = installFetch({
      'GET /api/mcp-connections/mine': () => jsonResponse(200, { data: mineView() }),
      'GET /api/mcp-connections/mine/calls': () => jsonResponse(200, callsPage([])),
    })
    const writeText = vi.fn(async () => {})
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } })
    await mountTab()

    expect(byTestId('mcp-url').value).toBe(MCP_URL)
    await wrapper.find('[data-testid="mcp-copy"]').trigger('click')
    await flushPromises()
    expect(writeText).toHaveBeenCalledWith(MCP_URL)
    expect(byTestId('mcp-copy').textContent).toContain('Đã sao chép')

    const guide = byTestId('mcp-guide').textContent
    expect(guide).toContain('Settings › Connectors')
    expect(guide).toContain('Add custom connector')
    expect(guide).toContain('Owner')
    expect(guide).toContain('Team hoặc Enterprise')
    expect(byTestId('mcp-org-status').textContent).toContain('đã bật MCP')
    expect(byTestId('mcp-no-connection')).not.toBeNull()
    expect(byTestId('mcp-history-empty')).not.toBeNull()
    expect(byTestId('mcp-admin')).toBeNull()
  })

  it('sao chép bị chặn thì báo chép thủ công', async () => {
    installFetch({
      'GET /api/mcp-connections/mine': () => jsonResponse(200, { data: mineView() }),
      'GET /api/mcp-connections/mine/calls': () => jsonResponse(200, callsPage([])),
    })
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText: vi.fn(async () => { throw new Error('denied') }) } })
    await mountTab()
    await wrapper.find('[data-testid="mcp-copy"]').trigger('click')
    await flushPromises()
    expect(bodyText()).toContain('sao chép URL thủ công')
  })

  it('tổ chức chưa bật MCP: hiện trạng thái và lý do, vẫn có URL và hướng dẫn', async () => {
    installFetch({
      'GET /api/mcp-connections/mine': () => jsonResponse(200, {
        data: mineView({
          canUse: false,
          reason: 'ORG_MCP_DISABLED',
          reasonMessage: 'Tổ chức của bạn chưa bật kết nối Claude (MCP).',
          organization: { id: 'o1', name: 'UBND Xã A', mcpEnabled: false },
        }),
      }),
      'GET /api/mcp-connections/mine/calls': () => jsonResponse(200, callsPage([])),
    })
    await mountTab()
    expect(byTestId('mcp-org-status').textContent).toContain('chưa bật MCP')
    expect(byTestId('mcp-unavailable').textContent).toContain('chưa bật kết nối Claude')
    expect(byTestId('mcp-url').value).toBe(MCP_URL)
  })

  it('hiện kết nối hiện tại: ứng dụng, ngày cấp, hạn, lần dùng cuối', async () => {
    installFetch({
      'GET /api/mcp-connections/mine': () => jsonResponse(200, { data: mineView({ connection: CONNECTION }) }),
      'GET /api/mcp-connections/mine/calls': () => jsonResponse(200, callsPage([])),
    })
    await mountTab()
    const card = byTestId('mcp-connection').textContent
    expect(card).toContain('Claude')
    expect(card).toContain('3/12/2026')
    expect(card).toContain('3/3/2027')
    expect(card).toContain('5 phút trước')
  })
})

describe('McpTab: thu hồi', () => {
  it('bấm Thu hồi mở hộp xác nhận; Hủy không gọi API; xác nhận gửi POST JSON + X-Requested-With rồi tải lại', async () => {
    let connection = CONNECTION
    fetchMock = installFetch({
      'GET /api/mcp-connections/mine': () => jsonResponse(200, { data: mineView({ connection }) }),
      'GET /api/mcp-connections/mine/calls': () => jsonResponse(200, callsPage([callRow('c1')])),
      'POST /api/mcp-connections/mine/revoke': () => {
        connection = null
        return jsonResponse(200, { data: { id: 'g1', status: 'REVOKED', revokeReason: 'USER_REVOKED' } })
      },
    })
    await mountTab()

    await wrapper.find('[data-testid="mcp-revoke"]').trigger('click')
    await flushPromises()
    expect(byTestId('mcp-revoke-dialog')).not.toBeNull()
    const cancel = [...document.body.querySelectorAll('[role="dialog"] button')].find((button) => button.textContent.trim() === 'Hủy')
    cancel.click()
    await flushPromises()
    expect(callsTo(fetchMock, 'POST', '/api/mcp-connections/mine/revoke')).toHaveLength(0)

    await wrapper.find('[data-testid="mcp-revoke"]').trigger('click')
    await flushPromises()
    byTestId('mcp-revoke-confirm').click()
    await flushPromises()

    const [[, init]] = callsTo(fetchMock, 'POST', '/api/mcp-connections/mine/revoke')
    expect(JSON.parse(init.body)).toEqual({ kind: 'OAUTH' })
    expect(init.headers['Content-Type']).toBe('application/json')
    expect(init.headers['X-Requested-With']).toBe('ework')
    expect(init.credentials).toBe('include')
    expect(byTestId('mcp-revoke-dialog')).toBeNull()
    expect(byTestId('mcp-notice').textContent).toContain('Reconnect')
    expect(byTestId('mcp-no-connection')).not.toBeNull()
    expect(callsTo(fetchMock, 'GET', '/api/mcp-connections/mine')).toHaveLength(2)
  })

  it('lỗi khi thu hồi hiện trong hộp thoại và giữ kết nối', async () => {
    installFetch({
      'GET /api/mcp-connections/mine': () => jsonResponse(200, { data: mineView({ connection: CONNECTION }) }),
      'GET /api/mcp-connections/mine/calls': () => jsonResponse(200, callsPage([])),
      'POST /api/mcp-connections/mine/revoke': () => errorResponse(503, 'TRANSACTION_REQUIRED', 'Cơ sở dữ liệu chưa hỗ trợ transaction.'),
    })
    await mountTab()
    await wrapper.find('[data-testid="mcp-revoke"]').trigger('click')
    await flushPromises()
    byTestId('mcp-revoke-confirm').click()
    await flushPromises()
    expect(byTestId('mcp-revoke-error').textContent).toContain('transaction')
    expect(byTestId('mcp-connection')).not.toBeNull()
  })

  it('kết nối đã mất (404) thì đóng hộp thoại và tải lại', async () => {
    let first = true
    installFetch({
      'GET /api/mcp-connections/mine': () => {
        const data = mineView({ connection: first ? CONNECTION : null })
        first = false
        return jsonResponse(200, { data })
      },
      'GET /api/mcp-connections/mine/calls': () => jsonResponse(200, callsPage([])),
      'POST /api/mcp-connections/mine/revoke': () => errorResponse(404, 'MCP_CONNECTION_NOT_FOUND', 'Không có kết nối.'),
    })
    await mountTab()
    await wrapper.find('[data-testid="mcp-revoke"]').trigger('click')
    await flushPromises()
    byTestId('mcp-revoke-confirm').click()
    await flushPromises()
    expect(byTestId('mcp-revoke-dialog')).toBeNull()
    expect(byTestId('mcp-notice').textContent).toContain('không còn hoạt động')
    expect(byTestId('mcp-no-connection')).not.toBeNull()
  })
})

describe('McpTab: ADMIN và người không có tổ chức', () => {
  it('ADMIN: thấy giải thích, không có URL, và phần quản trị', async () => {
    authUser.value = { fullName: 'Quản trị', role: { code: 'ADMIN' } }
    installFetch({
      'GET /api/mcp-connections/mine': () => jsonResponse(200, {
        data: mineView({ eligible: false, canUse: false, reason: 'ROLE_NOT_ALLOWED', reasonMessage: 'Tài khoản quản trị không được kết nối Claude.', mcpUrl: null }),
      }),
      'GET /api/mcp-connections/': () => jsonResponse(200, { data: [], pagination: { page: 1, limit: 20, total: 0, totalPages: 0, hasMore: false }, organizations: [{ id: 'o1', name: 'UBND Xã A', mcpEnabled: false }], serverEnabled: true }),
      'GET /api/mcp-connections/settings/o1': () => jsonResponse(200, { data: { organizationId: 'o1', organizationName: 'UBND Xã A', enabled: false, configured: false, activeConnections: 0, serverEnabled: true } }),
    })
    await mountTab()
    expect(byTestId('mcp-reason').textContent).toContain('quản trị')
    expect(byTestId('mcp-url')).toBeNull()
    expect(byTestId('mcp-guide')).toBeNull()
    expect(byTestId('mcp-history')).toBeNull()
    expect(byTestId('mcp-admin')).not.toBeNull()
    expect(byTestId('mcp-admin-toggle').getAttribute('aria-checked')).toBe('false')
  })

  it('không có tổ chức: thấy giải thích, không có URL, không có phần quản trị', async () => {
    installFetch({
      'GET /api/mcp-connections/mine': () => jsonResponse(200, {
        data: mineView({ eligible: false, canUse: false, reason: 'NO_ORGANIZATION', reasonMessage: 'Tài khoản chưa thuộc tổ chức nào nên không thể kết nối Claude.', mcpUrl: null, organization: null }),
      }),
    })
    await mountTab()
    expect(byTestId('mcp-ineligible').textContent).toContain('chưa thuộc tổ chức')
    expect(byTestId('mcp-url')).toBeNull()
    expect(byTestId('mcp-admin')).toBeNull()
  })
})

describe('McpTab: lịch sử sử dụng', () => {
  it('phân trang lịch sử gọi của chính mình', async () => {
    fetchMock = installFetch({
      'GET /api/mcp-connections/mine': () => jsonResponse(200, { data: mineView({ connection: CONNECTION }) }),
      'GET /api/mcp-connections/mine/calls': (url) => {
        const page = Number(url.searchParams.get('page'))
        return page === 1
          ? jsonResponse(200, callsPage([callRow('c1'), callRow('c2', { tool: null, method: 'tools/list' })], { page: 1, total: 3, totalPages: 2, hasMore: true }))
          : jsonResponse(200, callsPage([callRow('c3', { outcome: 'denied', code: 'MCP_ORG_DISABLED', args: { query: 'văn bản' } })], { page: 2, total: 3, totalPages: 2, hasMore: false }))
      },
    })
    await mountTab()
    expect(allByTestId('mcp-history-row')).toHaveLength(2)
    expect(byTestId('mcp-history-list').textContent).toContain('Liệt kê công cụ')
    expect(byTestId('mcp-history-pager').textContent).toContain('Trang 1/2')
    expect(byTestId('mcp-history-prev').disabled).toBe(true)

    byTestId('mcp-history-next').click()
    await flushPromises()
    const rows = allByTestId('mcp-history-row')
    expect(rows).toHaveLength(1)
    expect(rows[0].textContent).toContain('Bị từ chối')
    expect(rows[0].textContent).toContain('MCP_ORG_DISABLED')
    expect(rows[0].textContent).toContain('query: văn bản')
    const pages = callsTo(fetchMock, 'GET', '/api/mcp-connections/mine/calls').map(([input]) => new URL(input, 'http://localhost').searchParams.get('page'))
    expect(pages).toEqual(['1', '2'])
  })

  it('lỗi tải lịch sử có nút Thử lại', async () => {
    let fail = true
    installFetch({
      'GET /api/mcp-connections/mine': () => jsonResponse(200, { data: mineView() }),
      'GET /api/mcp-connections/mine/calls': () => (fail ? errorResponse(500, 'INTERNAL_ERROR', 'Lỗi lịch sử.') : jsonResponse(200, callsPage([callRow('c1')]))),
    })
    await mountTab()
    expect(byTestId('mcp-history-error').textContent).toContain('Lỗi lịch sử.')
    fail = false
    byTestId('mcp-history-error').querySelector('button').click()
    await flushPromises()
    expect(allByTestId('mcp-history-row')).toHaveLength(1)
  })
})

describe('McpTab: key cá nhân cho Claude Code / Claude Desktop (8.17)', () => {
  const KEY = `ewk_at_${'A'.repeat(43)}b-c_d1`
  const KEY_RESULT = { key: KEY, expiresAt: '2027-03-03T02:00:00.000Z', mcpUrl: MCP_URL }
  const KEY_CONNECTION = { ...CONNECTION, id: 'g2', kind: 'PERSONAL_KEY', clientName: 'Khóa cá nhân (Claude Code / Claude Desktop)' }

  const openDialog = async () => {
    await wrapper.find('[data-testid="mcp-key-open"]').trigger('click')
    await flushPromises()
    expect(byTestId('mcp-key-dialog')).not.toBeNull()
  }

  const typePassword = async (value) => {
    const input = byTestId('mcp-key-password')
    input.value = value
    input.dispatchEvent(new Event('input'))
    await flushPromises()
  }

  const submit = async () => {
    byTestId('mcp-key-submit').click()
    await flushPromises()
  }

  it('dựng đúng lệnh Claude Code và cấu hình Claude Desktop (mcp-remote ghim phiên bản, header qua env)', () => {
    expect(isSafeKeyPayload(MCP_URL, KEY)).toBe(true)
    expect(claudeCodeCommand(MCP_URL, KEY)).toBe(
      `claude mcp add --transport http --scope user ework ${MCP_URL} --header "Authorization: Bearer ${KEY}"`,
    )
    expect(MCP_REMOTE_VERSION).toMatch(/^\d+\.\d+\.\d+$/)
    expect(JSON.parse(claudeDesktopConfig(MCP_URL, KEY))).toEqual({
      mcpServers: {
        ework: {
          command: 'npx',
          args: ['-y', `mcp-remote@${MCP_REMOTE_VERSION}`, MCP_URL, '--header', 'Authorization:${EWORK_AUTH}'],
          env: { EWORK_AUTH: `Bearer ${KEY}` },
        },
      },
    })
    // Values that could break shell quoting are never embedded.
    expect(isSafeKeyPayload(`${MCP_URL}?a=1&b=2`, KEY)).toBe(false)
    expect(isSafeKeyPayload('http://ework.example.vn/api/mcp', KEY)).toBe(false)
    expect(isSafeKeyPayload(MCP_URL, `${KEY}"`)).toBe(false)
    expect(isSafeKeyPayload(MCP_URL, 'ewk_rt_x')).toBe(false)
  })

  it('không đủ điều kiện dùng MCP thì không có nút tạo key', async () => {
    installFetch({
      'GET /api/mcp-connections/mine': () => jsonResponse(200, {
        data: mineView({ canUse: false, reason: 'ORG_MCP_DISABLED', reasonMessage: 'Tổ chức chưa bật.', organization: { id: 'o1', name: 'UBND Xã A', mcpEnabled: false } }),
      }),
      'GET /api/mcp-connections/mine/calls': () => jsonResponse(200, callsPage([])),
    })
    await mountTab()
    expect(byTestId('mcp-key-open')).toBeNull()
  })

  it('tạo key: giữ kết nối connector, gửi mật khẩu (JSON + X-Requested-With), hiện một lần lệnh và cấu hình có đúng URL và key, nút sao chép; đóng thì key biến mất', async () => {
    let personalKey = null
    fetchMock = installFetch({
      'GET /api/mcp-connections/mine': () => jsonResponse(200, { data: mineView({ connection: CONNECTION, personalKey }) }),
      'GET /api/mcp-connections/mine/calls': () => jsonResponse(200, callsPage([])),
      'POST /api/mcp-connections/mine/key': () => {
        personalKey = KEY_CONNECTION
        return jsonResponse(200, { data: KEY_RESULT })
      },
    })
    const writeText = vi.fn(async () => {})
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } })
    await mountTab()
    await openDialog()

    expect(byTestId('mcp-key-explain').textContent).toContain('thay thế khóa cũ')
    expect(byTestId('mcp-key-explain').textContent).toContain('vẫn giữ nguyên')
    expect(byTestId('mcp-key-replace-warning')).toBeNull()
    expect(byTestId('mcp-key-no-connection')).not.toBeNull()

    // Empty password: no request.
    await submit()
    expect(byTestId('mcp-key-error').textContent).toContain('nhập mật khẩu')
    expect(callsTo(fetchMock, 'POST', '/api/mcp-connections/mine/key')).toHaveLength(0)

    await typePassword('Mat-khau-dung-123')
    await submit()
    const [[, init]] = callsTo(fetchMock, 'POST', '/api/mcp-connections/mine/key')
    expect(init.headers['Content-Type']).toBe('application/json')
    expect(init.headers['X-Requested-With']).toBe('ework')
    expect(init.credentials).toBe('include')
    expect(JSON.parse(init.body)).toEqual({ password: 'Mat-khau-dung-123' })

    expect(byTestId('mcp-key-result')).not.toBeNull()
    expect(byTestId('mcp-key-once-warning').textContent).toContain('chỉ hiện một lần')
    expect(byTestId('mcp-key-once-warning').textContent).toContain('Thu hồi kết nối')
    const command = byTestId('mcp-key-code-command').textContent
    expect(command).toBe(`claude mcp add --transport http --scope user ework ${MCP_URL} --header "Authorization: Bearer ${KEY}"`)
    expect(byTestId('mcp-key-code-replace').textContent).toContain('claude mcp remove ework --scope user')
    const config = JSON.parse(byTestId('mcp-key-desktop-config').textContent)
    expect(config.mcpServers.ework.args).toContain(MCP_URL)
    expect(config.mcpServers.ework.env.EWORK_AUTH).toBe(`Bearer ${KEY}`)
    expect(byTestId('mcp-key-path-macos').textContent).toBe('~/Library/Application Support/Claude/claude_desktop_config.json')
    expect(byTestId('mcp-key-path-windows').textContent).toBe('%APPDATA%\\Claude\\claude_desktop_config.json')
    expect(byTestId('mcp-key-claude-desktop').textContent).toContain('Node.js 18')
    expect(byTestId('mcp-key-claude-desktop').textContent).toContain('mở lại')
    expect(byTestId('mcp-key-password')).toBeNull()

    byTestId('mcp-key-copy-code').click()
    await flushPromises()
    expect(writeText).toHaveBeenLastCalledWith(command)
    expect(byTestId('mcp-key-copy-code').textContent).toContain('Đã sao chép')
    byTestId('mcp-key-copy-desktop').click()
    await flushPromises()
    expect(writeText).toHaveBeenLastCalledWith(claudeDesktopConfig(MCP_URL, KEY))

    // The tab reloaded behind the dialog: both connections are shown, each with its own revoke.
    expect(byTestId('mcp-key-connection').textContent).toContain('Khóa cá nhân (Claude Code / Claude Desktop)')
    expect(byTestId('mcp-connection-key-note')).not.toBeNull()
    expect(byTestId('mcp-key-revoke')).not.toBeNull()
    expect(byTestId('mcp-connection').textContent).toContain('Claude')
    expect(byTestId('mcp-revoke')).not.toBeNull()

    byTestId('mcp-key-close').click()
    await flushPromises()
    expect(byTestId('mcp-key-result')).toBeNull()
    expect(document.body.innerHTML).not.toContain(KEY)

    // Reopening starts from the password form: the key is not shown again.
    await openDialog()
    expect(byTestId('mcp-key-result')).toBeNull()
    expect(document.body.innerHTML).not.toContain(KEY)
    expect(byTestId('mcp-key-password').value).toBe('')
  })

  it('sai mật khẩu: báo số lần còn lại, xóa ô mật khẩu; bị khóa thì báo chờ', async () => {
    let attempt = 0
    installFetch({
      'GET /api/mcp-connections/mine': () => jsonResponse(200, { data: mineView() }),
      'GET /api/mcp-connections/mine/calls': () => jsonResponse(200, callsPage([])),
      'POST /api/mcp-connections/mine/key': () => {
        attempt += 1
        return attempt === 1
          ? jsonResponse(400, { error: { code: 'INVALID_PASSWORD', message: 'Mật khẩu không đúng.', details: { remainingAttempts: 4 } } })
          : jsonResponse(429, { error: { code: 'CONSENT_LOCKED', message: 'Khóa.', details: { retryAfterSeconds: 600 } } })
      },
    })
    await mountTab()
    await openDialog()

    await typePassword('sai')
    await submit()
    expect(byTestId('mcp-key-error').textContent).toContain('còn 4 lần thử')
    expect(byTestId('mcp-key-password').value).toBe('')
    expect(byTestId('mcp-key-result')).toBeNull()

    await typePassword('sai-nua')
    await submit()
    expect(byTestId('mcp-key-error').textContent).toContain('khoảng 10 phút')
    expect(byTestId('mcp-key-result')).toBeNull()
  })

  it('đã có khóa: hộp thoại cảnh báo khóa cũ bị thay', async () => {
    installFetch({
      'GET /api/mcp-connections/mine': () => jsonResponse(200, { data: mineView({ personalKey: KEY_CONNECTION }) }),
      'GET /api/mcp-connections/mine/calls': () => jsonResponse(200, callsPage([])),
    })
    await mountTab()
    expect(byTestId('mcp-no-connection')).not.toBeNull()
    await openDialog()
    expect(byTestId('mcp-key-replace-warning').textContent).toContain('khóa mới')
  })

  it('thu hồi riêng khóa cá nhân: gửi kind PERSONAL_KEY, kết nối connector vẫn còn', async () => {
    let personalKey = KEY_CONNECTION
    fetchMock = installFetch({
      'GET /api/mcp-connections/mine': () => jsonResponse(200, { data: mineView({ connection: CONNECTION, personalKey }) }),
      'GET /api/mcp-connections/mine/calls': () => jsonResponse(200, callsPage([])),
      'POST /api/mcp-connections/mine/revoke': () => {
        personalKey = null
        return jsonResponse(200, { data: { id: 'g2', kind: 'PERSONAL_KEY', status: 'REVOKED', revokeReason: 'USER_REVOKED' } })
      },
    })
    await mountTab()
    await wrapper.find('[data-testid="mcp-key-revoke"]').trigger('click')
    await flushPromises()
    expect(bodyText()).toContain('Thu hồi khóa cá nhân?')
    expect(bodyText()).toContain('Khóa cá nhân sẽ ngừng hoạt động ngay')
    byTestId('mcp-revoke-confirm').click()
    await flushPromises()
    const [[, init]] = callsTo(fetchMock, 'POST', '/api/mcp-connections/mine/revoke')
    expect(JSON.parse(init.body)).toEqual({ kind: 'PERSONAL_KEY' })
    expect(byTestId('mcp-notice').textContent).toContain('khóa cá nhân')
    expect(byTestId('mcp-key-no-connection')).not.toBeNull()
    expect(byTestId('mcp-connection')).not.toBeNull()
  })
})

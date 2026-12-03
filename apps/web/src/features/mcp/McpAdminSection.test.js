import { afterEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { allByTestId, byTestId, callsTo, errorResponse, installFetch, jsonResponse } from './mcp-test-utils'
import McpAdminSection from './McpAdminSection.vue'

const ORG_A = { id: 'a'.repeat(24), name: 'UBND Xã A', mcpEnabled: true }
const ORG_B = { id: 'b'.repeat(24), name: 'UBND Xã B', mcpEnabled: false }

const grantRow = (id, overrides = {}) => ({
  id,
  clientName: 'Claude',
  createdAt: '2026-12-01T02:00:00.000Z',
  expiresAt: '2027-03-01T02:00:00.000Z',
  lastUsedAt: null,
  status: 'ACTIVE',
  revokeReason: null,
  user: { id: `u-${id}`, fullName: `Cán bộ ${id}`, position: 'Chuyên viên', departmentName: 'Phòng Tư pháp' },
  organization: { id: ORG_A.id, name: ORG_A.name },
  ...overrides,
})

const listBody = (rows, organizations = [ORG_A]) => ({
  data: rows,
  pagination: { page: 1, limit: 20, total: rows.length, totalPages: rows.length ? 1 : 0, hasMore: false },
  organizations,
  serverEnabled: true,
})

const settingBody = (org, overrides = {}) => ({
  data: { organizationId: org.id, organizationName: org.name, enabled: org.mcpEnabled, configured: true, activeConnections: 2, serverEnabled: true, ...overrides },
})

let wrapper

const mountSection = async () => {
  wrapper = mount(McpAdminSection, { attachTo: document.body })
  await flushPromises()
  return wrapper
}

afterEach(() => {
  wrapper?.unmount()
  wrapper = null
  vi.unstubAllGlobals()
  document.body.innerHTML = ''
})

describe('McpAdminSection: công tắc MCP của tổ chức', () => {
  it('tắt MCP cần xác nhận, gửi PUT {enabled:false} kèm X-Requested-With và báo số người được thông báo', async () => {
    let enabled = true
    const fetchMock = installFetch({
      'GET /api/mcp-connections/': () => jsonResponse(200, listBody([grantRow('g1'), grantRow('g2')])),
      [`GET /api/mcp-connections/settings/${ORG_A.id}`]: () => jsonResponse(200, settingBody({ ...ORG_A, mcpEnabled: enabled })),
      [`PUT /api/mcp-connections/settings/${ORG_A.id}`]: (url, init) => {
        enabled = JSON.parse(init.body).enabled
        return jsonResponse(200, { data: { ...settingBody({ ...ORG_A, mcpEnabled: enabled }).data, changed: true, notified: enabled ? 0 : 2 } })
      },
    })
    await mountSection()
    const toggle = byTestId('mcp-admin-toggle')
    expect(toggle.getAttribute('role')).toBe('switch')
    expect(toggle.getAttribute('aria-checked')).toBe('true')
    expect(byTestId('mcp-admin-setting').textContent).toContain('2 kết nối đang hoạt động')

    toggle.click()
    await flushPromises()
    expect(byTestId('mcp-admin-toggle-dialog').textContent).toContain('Tắt MCP')
    expect(callsTo(fetchMock, 'PUT', `/api/mcp-connections/settings/${ORG_A.id}`)).toHaveLength(0)

    document.body.querySelector('[data-testid="mcp-admin-toggle-confirm"]').click()
    await flushPromises()
    const [[, init]] = callsTo(fetchMock, 'PUT', `/api/mcp-connections/settings/${ORG_A.id}`)
    expect(JSON.parse(init.body)).toEqual({ enabled: false })
    expect(init.headers['X-Requested-With']).toBe('ework')
    expect(init.headers['Content-Type']).toBe('application/json')
    expect(byTestId('mcp-admin-toggle').getAttribute('aria-checked')).toBe('false')
    expect(byTestId('mcp-admin-toggle-message').textContent).toContain('2 người dùng')
    expect(byTestId('mcp-admin-toggle-message').textContent).toContain('không bị thu hồi')

    // Turning on needs no confirmation.
    byTestId('mcp-admin-toggle').click()
    await flushPromises()
    expect(callsTo(fetchMock, 'PUT', `/api/mcp-connections/settings/${ORG_A.id}`)).toHaveLength(2)
    expect(JSON.parse(callsTo(fetchMock, 'PUT', `/api/mcp-connections/settings/${ORG_A.id}`)[1][1].body)).toEqual({ enabled: true })
    expect(byTestId('mcp-admin-toggle').getAttribute('aria-checked')).toBe('true')
  })

  it('403 khi đổi cấu hình hiện lỗi và giữ trạng thái', async () => {
    installFetch({
      'GET /api/mcp-connections/': () => jsonResponse(200, listBody([])),
      [`GET /api/mcp-connections/settings/${ORG_A.id}`]: () => jsonResponse(200, settingBody({ ...ORG_A, mcpEnabled: false })),
      [`PUT /api/mcp-connections/settings/${ORG_A.id}`]: () => errorResponse(403, 'FORBIDDEN', 'Bạn không quản lý tổ chức này.'),
    })
    await mountSection()
    byTestId('mcp-admin-toggle').click()
    await flushPromises()
    expect(byTestId('mcp-admin-setting-error').textContent).toContain('không quản lý')
    expect(byTestId('mcp-admin-toggle').getAttribute('aria-checked')).toBe('false')
    expect(byTestId('mcp-admin-empty')).not.toBeNull()
  })
})

describe('McpAdminSection: danh sách và thu hồi kết nối', () => {
  it('thu hồi một kết nối sau khi xác nhận rồi tải lại danh sách', async () => {
    let rows = [grantRow('g1'), grantRow('g2')]
    const fetchMock = installFetch({
      'GET /api/mcp-connections/': () => jsonResponse(200, listBody(rows)),
      [`GET /api/mcp-connections/settings/${ORG_A.id}`]: () => jsonResponse(200, settingBody(ORG_A)),
      'POST /api/mcp-connections/g1/revoke': () => {
        rows = rows.filter((row) => row.id !== 'g1')
        return jsonResponse(200, { data: { ...grantRow('g1'), status: 'REVOKED', revokeReason: 'ADMIN_REVOKED' } })
      },
    })
    await mountSection()
    expect(allByTestId('mcp-admin-row')).toHaveLength(2)
    expect(allByTestId('mcp-admin-row')[0].textContent).toContain('Cán bộ g1')
    expect(allByTestId('mcp-admin-row')[0].textContent).toContain('Phòng Tư pháp')

    allByTestId('mcp-admin-revoke')[0].click()
    await flushPromises()
    expect(byTestId('mcp-admin-revoke-dialog').textContent).toContain('Cán bộ g1')
    document.body.querySelector('[data-testid="mcp-admin-revoke-confirm"]').click()
    await flushPromises()

    const [[, init]] = callsTo(fetchMock, 'POST', '/api/mcp-connections/g1/revoke')
    expect(init.headers['X-Requested-With']).toBe('ework')
    expect(byTestId('mcp-admin-revoke-dialog')).toBeNull()
    expect(byTestId('mcp-admin-revoke-message').textContent).toContain('Cán bộ g1')
    expect(allByTestId('mcp-admin-row')).toHaveLength(1)
  })

  it('kết nối không còn hoạt động (409) thì đóng hộp thoại và báo', async () => {
    installFetch({
      'GET /api/mcp-connections/': () => jsonResponse(200, listBody([grantRow('g1')])),
      [`GET /api/mcp-connections/settings/${ORG_A.id}`]: () => jsonResponse(200, settingBody(ORG_A)),
      'POST /api/mcp-connections/g1/revoke': () => errorResponse(409, 'MCP_CONNECTION_NOT_ACTIVE', 'Kết nối này không còn hoạt động.'),
    })
    await mountSection()
    allByTestId('mcp-admin-revoke')[0].click()
    await flushPromises()
    document.body.querySelector('[data-testid="mcp-admin-revoke-confirm"]').click()
    await flushPromises()
    expect(byTestId('mcp-admin-revoke-dialog')).toBeNull()
    expect(byTestId('mcp-admin-revoke-message').textContent).toContain('không còn hoạt động')
  })

  it('lọc theo trạng thái; kết nối đã thu hồi không có nút Thu hồi', async () => {
    const fetchMock = installFetch({
      'GET /api/mcp-connections/': (url) => jsonResponse(200, listBody(url.searchParams.get('status') === 'REVOKED'
        ? [grantRow('g9', { status: 'REVOKED', revokeReason: 'USER_REVOKED' })]
        : [grantRow('g1')])),
      [`GET /api/mcp-connections/settings/${ORG_A.id}`]: () => jsonResponse(200, settingBody(ORG_A)),
    })
    await mountSection()
    const select = wrapper.find('[data-testid="mcp-admin-status"]')
    await select.setValue('REVOKED')
    await flushPromises()
    const last = callsTo(fetchMock, 'GET', '/api/mcp-connections/').at(-1)
    expect(new URL(last[0], 'http://localhost').searchParams.get('status')).toBe('REVOKED')
    expect(allByTestId('mcp-admin-row')[0].textContent).toContain('Người dùng tự thu hồi')
    expect(allByTestId('mcp-admin-revoke')).toHaveLength(0)
  })

  it('platform admin chọn tổ chức: danh sách và công tắc theo tổ chức đã chọn', async () => {
    const fetchMock = installFetch({
      'GET /api/mcp-connections/': (url) => {
        const org = url.searchParams.get('organizationId')
        return jsonResponse(200, listBody(org === ORG_B.id ? [] : [grantRow('g1')], [ORG_A, ORG_B]))
      },
      [`GET /api/mcp-connections/settings/${ORG_A.id}`]: () => jsonResponse(200, settingBody(ORG_A)),
      [`GET /api/mcp-connections/settings/${ORG_B.id}`]: () => jsonResponse(200, settingBody(ORG_B, { activeConnections: 0 })),
    })
    await mountSection()
    const listCalls = callsTo(fetchMock, 'GET', '/api/mcp-connections/')
    expect(new URL(listCalls.at(-1)[0], 'http://localhost').searchParams.get('organizationId')).toBe(ORG_A.id)
    expect(allByTestId('mcp-admin-row')).toHaveLength(1)

    await wrapper.find('[data-testid="mcp-admin-org"]').setValue(ORG_B.id)
    await flushPromises()
    expect(byTestId('mcp-admin-empty')).not.toBeNull()
    expect(byTestId('mcp-admin-setting').textContent).toContain('UBND Xã B')
    expect(byTestId('mcp-admin-toggle').getAttribute('aria-checked')).toBe('false')
  })

  it('mỗi dòng ghi loại kết nối: connector (OAuth) hay khóa cá nhân (8.17)', async () => {
    installFetch({
      'GET /api/mcp-connections/': () => jsonResponse(200, listBody([
        grantRow('g1', { kind: 'OAUTH' }),
        grantRow('g2', { kind: 'PERSONAL_KEY', clientName: 'Khóa cá nhân (Claude Code / Claude Desktop)' }),
      ])),
      [`GET /api/mcp-connections/settings/${ORG_A.id}`]: () => jsonResponse(200, settingBody(ORG_A)),
    })
    await mountSection()
    expect(allByTestId('mcp-admin-row-kind').map((node) => node.textContent)).toEqual(['Connector (OAuth)', 'Khóa cá nhân'])
  })

  it('lỗi tải danh sách có nút Thử lại', async () => {
    let fail = true
    installFetch({
      'GET /api/mcp-connections/': () => (fail ? errorResponse(403, 'FORBIDDEN', 'Chỉ quản trị viên.') : jsonResponse(200, listBody([grantRow('g1')]))),
      [`GET /api/mcp-connections/settings/${ORG_A.id}`]: () => jsonResponse(200, settingBody(ORG_A)),
    })
    await mountSection()
    expect(byTestId('mcp-admin-error').textContent).toContain('Chỉ quản trị viên.')
    fail = false
    byTestId('mcp-admin-error').querySelector('button').click()
    await flushPromises()
    expect(allByTestId('mcp-admin-row')).toHaveLength(1)
  })
})

import { afterEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { allByTestId, bodyText, byTestId, callsTo, errorResponse, installFetch, jsonResponse } from '@/features/mcp/mcp-test-utils'

vi.mock('vue-router', () => ({ useRouter: () => ({ push: vi.fn() }) }))

const { default: OrganizationsFeature } = await import('./OrganizationsFeature.vue')

const ORG_A = { _id: 'a'.repeat(24), name: 'UBND Xã A', code: 'XA_A', type: 'COMMUNE', isActive: true }
const ORG_B = { _id: 'b'.repeat(24), name: 'UBND Xã B', code: 'XA_B', type: 'COMMUNE', isActive: true }

const mcpList = (enabledIds, serverEnabled = true) => ({
  data: [],
  pagination: { page: 1, limit: 1, total: 0, totalPages: 0, hasMore: false },
  organizations: [ORG_A, ORG_B].map((org) => ({ id: org._id, name: org.name, mcpEnabled: enabledIds.includes(org._id) })),
  serverEnabled,
})

let wrapper

const mountPage = async (routes) => {
  const fetchMock = installFetch({
    'GET /api/organizations': () => jsonResponse(200, { data: [ORG_A, ORG_B] }),
    ...routes,
  })
  wrapper = mount(OrganizationsFeature, { attachTo: document.body })
  await flushPromises()
  return fetchMock
}

const putHandler = (state) => (url, init) => {
  const id = url.pathname.split('/').pop()
  const enabled = JSON.parse(init.body).enabled
  state[id] = enabled
  return jsonResponse(200, { data: { organizationId: id, enabled, changed: true, notified: enabled ? 0 : 3, activeConnections: 3, serverEnabled: true } })
}

afterEach(() => {
  wrapper?.unmount()
  wrapper = null
  vi.unstubAllGlobals()
  document.body.innerHTML = ''
})

describe('Quản lý tổ chức: công tắc MCP từng tổ chức (ADMIN)', () => {
  it('hiện trạng thái MCP của từng tổ chức từ một lần gọi API', async () => {
    const fetchMock = await mountPage({ 'GET /api/mcp-connections/': () => jsonResponse(200, mcpList([ORG_A._id])) })
    const toggles = allByTestId('org-mcp-toggle')
    expect(toggles).toHaveLength(2)
    expect(toggles.map((t) => t.getAttribute('aria-checked'))).toEqual(['true', 'false'])
    expect(callsTo(fetchMock, 'GET', '/api/mcp-connections/')).toHaveLength(1)
    expect(bodyText()).toContain('MCP bật')
    expect(bodyText()).toContain('MCP tắt')
  })

  it('bật: gửi PUT {enabled:true} ngay, không hỏi xác nhận, không mở trang phòng ban', async () => {
    const state = {}
    const fetchMock = await mountPage({
      'GET /api/mcp-connections/': () => jsonResponse(200, mcpList([])),
      [`PUT /api/mcp-connections/settings/${ORG_B._id}`]: putHandler(state),
    })
    allByTestId('org-mcp-toggle')[1].click()
    await flushPromises()
    const puts = callsTo(fetchMock, 'PUT', `/api/mcp-connections/settings/${ORG_B._id}`)
    expect(puts).toHaveLength(1)
    expect(JSON.parse(puts[0][1].body)).toEqual({ enabled: true })
    expect(byTestId('org-mcp-confirm')).toBeNull()
    expect(allByTestId('org-mcp-toggle')[1].getAttribute('aria-checked')).toBe('true')
    expect(byTestId('org-mcp-message').textContent).toContain('Đã bật MCP cho UBND Xã B')
  })

  it('tắt: cần xác nhận; Hủy thì không gửi gì, xác nhận thì PUT {enabled:false}', async () => {
    const state = {}
    const fetchMock = await mountPage({
      'GET /api/mcp-connections/': () => jsonResponse(200, mcpList([ORG_A._id])),
      [`PUT /api/mcp-connections/settings/${ORG_A._id}`]: putHandler(state),
    })
    allByTestId('org-mcp-toggle')[0].click()
    await flushPromises()
    expect(byTestId('org-mcp-confirm')).not.toBeNull()
    expect(callsTo(fetchMock, 'PUT', `/api/mcp-connections/settings/${ORG_A._id}`)).toHaveLength(0)

    byTestId('org-mcp-confirm-disable').click()
    await flushPromises()
    const puts = callsTo(fetchMock, 'PUT', `/api/mcp-connections/settings/${ORG_A._id}`)
    expect(puts).toHaveLength(1)
    expect(JSON.parse(puts[0][1].body)).toEqual({ enabled: false })
    expect(allByTestId('org-mcp-toggle')[0].getAttribute('aria-checked')).toBe('false')
    expect(byTestId('org-mcp-message').textContent).toContain('3 người dùng đang kết nối đã được thông báo')
  })

  it('MCP tắt toàn hệ thống: công tắc bị khóa và có giải thích', async () => {
    await mountPage({ 'GET /api/mcp-connections/': () => jsonResponse(200, mcpList([], false)) })
    expect(byTestId('org-mcp-server-off')).not.toBeNull()
    expect(allByTestId('org-mcp-toggle').every((t) => t.disabled)).toBe(true)
  })

  it('lỗi khi bật thì báo lỗi và giữ nguyên trạng thái', async () => {
    await mountPage({
      'GET /api/mcp-connections/': () => jsonResponse(200, mcpList([])),
      [`PUT /api/mcp-connections/settings/${ORG_A._id}`]: () => errorResponse(403, 'FORBIDDEN', 'Bạn không quản lý tổ chức này.'),
    })
    allByTestId('org-mcp-toggle')[0].click()
    await flushPromises()
    expect(byTestId('org-mcp-error').textContent).toContain('Bạn không quản lý tổ chức này.')
    expect(allByTestId('org-mcp-toggle')[0].getAttribute('aria-checked')).toBe('false')
  })

  it('không tải được trạng thái MCP thì ẩn công tắc, trang tổ chức vẫn dùng được', async () => {
    await mountPage({ 'GET /api/mcp-connections/': () => errorResponse(500, 'INTERNAL', 'lỗi') })
    expect(allByTestId('org-mcp-toggle')).toHaveLength(0)
    expect(bodyText()).toContain('UBND Xã A')
  })
})

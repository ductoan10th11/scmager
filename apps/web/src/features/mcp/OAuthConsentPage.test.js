import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { createMemoryHistory, createRouter } from 'vue-router'
import { defineComponent, ref } from 'vue'

const authUser = ref(null)
const logout = vi.fn(async () => { authUser.value = null })
vi.mock('@/features/auth/composables/useAuth', () => ({
  useAuth: () => ({ user: authUser, logout }),
}))

const framed = { value: false }
vi.mock('./frame-guard', async (importOriginal) => ({
  ...(await importOriginal()),
  isFramed: () => framed.value,
}))

const navigateTo = vi.fn()
vi.mock('./navigation', () => ({ navigateTo: (url) => navigateTo(url) }))

import OAuthConsentPage from './OAuthConsentPage.vue'

const REQUEST_ID = 'A'.repeat(43)
const CONSENT_PATH = `/connect/consent/${REQUEST_ID}`
const CLIENT_REDIRECT = 'https://claude.ai/api/mcp/auth_callback?code=c0de&state=s&iss=https%3A%2F%2Fework.example'

const consentData = (overrides = {}) => ({
  allowed: true,
  client: { name: 'Claude', redirectHost: 'claude.ai' },
  user: { fullName: 'Nguyễn Văn A', position: 'Chuyên viên', organizationName: 'UBND xã X' },
  scopes: ['mcp'],
  durations: [30, 60, 90],
  existingConnection: null,
  expiresAt: new Date(Date.now() + 10 * 60 * 1000).toISOString(),
  ...overrides,
})

const jsonResponse = (status, body, headers = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } })

const errorResponse = (status, code, message, details, headers) =>
  jsonResponse(status, { error: { code, message, ...(details ? { details } : {}) } }, headers)

let fetchMock

const mountPage = async () => {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/connect/consent/:requestId', component: OAuthConsentPage },
      { path: '/login', component: defineComponent({ template: '<div>login</div>' }) },
    ],
  })
  await router.push(CONSENT_PATH)
  await router.isReady()
  const Host = defineComponent({ template: '<router-view />' })
  const wrapper = mount(Host, { global: { plugins: [router] }, attachTo: document.body })
  await flushPromises()
  return { wrapper, router }
}

const postCalls = () => fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST')

beforeEach(() => {
  framed.value = false
  authUser.value = { fullName: 'Nguyễn Văn A', role: { code: 'SPECIALIST', name: 'Chuyên viên' } }
  navigateTo.mockReset()
  logout.mockClear()
  fetchMock = vi.fn()
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  document.body.innerHTML = ''
})

describe('OAuthConsentPage: hiển thị', () => {
  it('tải yêu cầu bằng cookie phiên và hiển thị host nổi bật, client_name phụ, người dùng, quyền, hạn mặc định 90', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { data: consentData() }))
    const { wrapper } = await mountPage()

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe(`/api/oauth/consent/${REQUEST_ID}`)
    expect(init.method).toBe('GET')
    expect(init.credentials).toBe('include')

    expect(wrapper.get('[data-testid="redirect-host"]').text()).toBe('claude.ai')
    expect(wrapper.get('[data-testid="client-name"]').text()).toContain('Claude')
    expect(wrapper.get('[data-testid="user-line"]').text()).toBe('Nguyễn Văn A · Chuyên viên · UBND xã X')
    const capabilities = wrapper.get('[data-testid="capabilities"]').text()
    expect(capabilities).toContain('Chuyên viên')
    expect(capabilities).toContain('Xóa dữ liệu')
    expect(capabilities).not.toContain('Giao việc')

    for (const days of [30, 60, 90]) expect(wrapper.find(`[data-testid="duration-${days}"]`).exists()).toBe(true)
    expect(wrapper.get('[data-testid="duration-90"]').element.checked).toBe(true)
    expect(wrapper.get('[data-testid="duration-30"]').element.checked).toBe(false)
    expect(wrapper.find('[data-testid="replace-warning"]').exists()).toBe(false)
  })

  it('host redirect đứng trước client_name trong trang', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { data: consentData() }))
    const { wrapper } = await mountPage()
    const html = wrapper.html()
    expect(html.indexOf('data-testid="redirect-host"')).toBeLessThan(html.indexOf('data-testid="client-name"'))
  })

  it('chỉ có ô mật khẩu, không có ô tên đăng nhập, autocomplete="current-password"', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { data: consentData() }))
    const { wrapper } = await mountPage()

    const password = wrapper.get('input#consent-password')
    expect(password.attributes('type')).toBe('password')
    expect(password.attributes('autocomplete')).toBe('current-password')
    const inputs = wrapper.findAll('input')
    const nonRadio = inputs.filter((input) => input.attributes('type') !== 'radio')
    expect(nonRadio).toHaveLength(1)
    expect(wrapper.find('input[autocomplete="username"]').exists()).toBe(false)
    expect(wrapper.find('input[type="email"]').exists()).toBe(false)
    expect(wrapper.find('input[name="login"], input[name="username"]').exists()).toBe(false)
  })

  it('không hiển thị hay làm link URL do client tự khai', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(200, {
      data: consentData({ client: { name: 'Evil https://evil.example/login', redirectHost: 'claude.ai' } }),
    }))
    const { wrapper } = await mountPage()
    expect(wrapper.findAll('a')).toHaveLength(0)
    expect(wrapper.find('[href]').exists()).toBe(false)
    // client_name chỉ là văn bản, không bao giờ thành link
    expect(wrapper.get('[data-testid="client-name"]').find('a').exists()).toBe(false)
  })

  it('cảnh báo kết nối cũ sẽ bị thay thế khi có kết nối ACTIVE', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(200, {
      data: consentData({ existingConnection: { clientName: 'Claude', createdAt: '2026-11-01T00:00:00.000Z', expiresAt: '2027-01-30T00:00:00.000Z' } }),
    }))
    const { wrapper } = await mountPage()
    const warning = wrapper.get('[data-testid="replace-warning"]').text()
    expect(warning).toContain('Claude')
    expect(warning).toContain('30/01/2027')
    expect(warning).toContain('thu hồi kết nối đó')
  })

  it('lãnh đạo thấy thêm quyền giao việc/duyệt có xác nhận', async () => {
    authUser.value = { fullName: 'B', role: { code: 'DEPARTMENT_LEADER', name: 'Trưởng phòng' } }
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { data: consentData() }))
    const { wrapper } = await mountPage()
    const capabilities = wrapper.get('[data-testid="capabilities"]').text()
    expect(capabilities).toContain('Trưởng phòng')
    expect(capabilities).toContain('Giao việc, duyệt')
  })
})

describe('OAuthConsentPage: chống nhúng iframe', () => {
  it('trong iframe chỉ hiển thị lời từ chối, không gọi API, không có form', async () => {
    framed.value = true
    const { wrapper } = await mountPage()
    expect(wrapper.find('[data-testid="frame-refusal"]').exists()).toBe(true)
    expect(wrapper.find('form').exists()).toBe(false)
    expect(wrapper.find('input').exists()).toBe(false)
    expect(wrapper.find('[data-testid="approve"]').exists()).toBe(false)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('isFramed: top khác self, hoặc truy cập top bị chặn (cross-origin) là bị nhúng', async () => {
    const { isFramed: realIsFramed } = await vi.importActual('./frame-guard')
    const self = {}
    expect(realIsFramed({ self, top: self })).toBe(false)
    expect(realIsFramed({ self, top: {} })).toBe(true)
    const crossOrigin = { self, get top() { throw new Error('SecurityError') } }
    expect(realIsFramed(crossOrigin)).toBe(true)
    expect(realIsFramed(window)).toBe(false)
  })
})

describe('OAuthConsentPage: quyết định', () => {
  it('Cho phép gửi JSON + X-Requested-With: ework, mật khẩu và hạn đã chọn, rồi chuyển tới redirectTo', async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse(200, { data: consentData() }))
      .mockResolvedValueOnce(jsonResponse(200, { redirectTo: CLIENT_REDIRECT }))
    const { wrapper } = await mountPage()

    await wrapper.get('[data-testid="duration-30"]').setValue(true)
    await wrapper.get('input#consent-password').setValue('Secret#123')
    await wrapper.get('form').trigger('submit')
    await flushPromises()

    const [[url, init]] = postCalls()
    expect(url).toBe(`/api/oauth/consent/${REQUEST_ID}`)
    expect(init.method).toBe('POST')
    expect(init.credentials).toBe('include')
    expect(init.headers['Content-Type']).toBe('application/json')
    expect(init.headers['X-Requested-With']).toBe('ework')
    expect(JSON.parse(init.body)).toEqual({ decision: 'approve', password: 'Secret#123', durationDays: 30 })

    expect(navigateTo).toHaveBeenCalledTimes(1)
    expect(navigateTo).toHaveBeenCalledWith(CLIENT_REDIRECT)
    expect(wrapper.find('[data-testid="redirecting"]').exists()).toBe(true)
    expect(wrapper.find('input#consent-password').exists()).toBe(false)
  })

  it('mặc định gửi 90 ngày khi không đổi hạn', async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse(200, { data: consentData() }))
      .mockResolvedValueOnce(jsonResponse(200, { redirectTo: CLIENT_REDIRECT }))
    const { wrapper } = await mountPage()
    await wrapper.get('input#consent-password').setValue('pw')
    await wrapper.get('[data-testid="approve"]').trigger('click')
    await flushPromises()
    expect(postCalls()).toHaveLength(1)
    expect(JSON.parse(postCalls()[0][1].body).durationDays).toBe(90)
  })

  it('Cho phép khi chưa nhập mật khẩu: không gửi, báo lỗi tiếng Việt', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { data: consentData() }))
    const { wrapper } = await mountPage()
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(postCalls()).toHaveLength(0)
    expect(wrapper.get('[data-testid="form-error"]').text()).toContain('Vui lòng nhập mật khẩu')
    expect(navigateTo).not.toHaveBeenCalled()
  })

  it('Từ chối gửi decision deny (không mật khẩu) và chuyển tới redirectTo access_denied', async () => {
    const denyRedirect = 'https://claude.ai/api/mcp/auth_callback?error=access_denied&state=s&iss=x'
    fetchMock
      .mockResolvedValueOnce(jsonResponse(200, { data: consentData() }))
      .mockResolvedValueOnce(jsonResponse(200, { redirectTo: denyRedirect }))
    const { wrapper } = await mountPage()
    await wrapper.get('input#consent-password').setValue('typed-but-not-sent')
    await wrapper.get('[data-testid="deny"]').trigger('click')
    await flushPromises()

    const [[, init]] = postCalls()
    expect(init.headers['X-Requested-With']).toBe('ework')
    expect(JSON.parse(init.body)).toEqual({ decision: 'deny' })
    expect(navigateTo).toHaveBeenCalledWith(denyRedirect)
  })
})

describe('OAuthConsentPage: lỗi', () => {
  it('INVALID_PASSWORD: báo số lần thử còn lại, giữ form, xóa mật khẩu', async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse(200, { data: consentData() }))
      .mockResolvedValueOnce(errorResponse(400, 'INVALID_PASSWORD', 'Mật khẩu không đúng.', { remainingAttempts: 3 }))
    const { wrapper } = await mountPage()
    await wrapper.get('input#consent-password').setValue('wrong')
    await wrapper.get('form').trigger('submit')
    await flushPromises()

    expect(wrapper.get('[data-testid="form-error"]').text()).toContain('Bạn còn 3 lần thử')
    expect(wrapper.find('form').exists()).toBe(true)
    expect(wrapper.get('input#consent-password').element.value).toBe('')
    expect(wrapper.get('input#consent-password').attributes('aria-invalid')).toBe('true')
    expect(navigateTo).not.toHaveBeenCalled()
  })

  it('CONSENT_LOCKED: yêu cầu bị hủy, báo thời gian chờ theo Retry-After, ẩn form', async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse(200, { data: consentData() }))
      .mockResolvedValueOnce(errorResponse(429, 'CONSENT_LOCKED', 'locked', { retryAfterSeconds: 840 }, { 'retry-after': '840' }))
    const { wrapper } = await mountPage()
    await wrapper.get('input#consent-password').setValue('wrong')
    await wrapper.get('form').trigger('submit')
    await flushPromises()

    const message = wrapper.get('[data-testid="error-message"]').text()
    expect(message).toContain('nhập sai mật khẩu quá nhiều lần')
    expect(message).toContain('14 phút')
    expect(message).toContain('Connect lại trong Claude')
    expect(wrapper.find('form').exists()).toBe(false)
    expect(navigateTo).not.toHaveBeenCalled()
  })

  it.each([
    ['OAUTH_REQUEST_EXPIRED', 410, 'đã hết hạn'],
    ['OAUTH_REQUEST_USED', 410, 'đã được xử lý'],
    ['OAUTH_BROWSER_MISMATCH', 403, 'không được mở từ trình duyệt này'],
    ['OAUTH_REQUEST_LOCKED', 403, 'tài khoản eWork khác'],
    ['NOT_FOUND', 404, 'Không tìm thấy yêu cầu kết nối'],
  ])('%s khi tải trang: thông báo tiếng Việt có hướng xử lý, không có form', async (code, status, text) => {
    fetchMock.mockResolvedValueOnce(errorResponse(status, code, 'server message'))
    const { wrapper } = await mountPage()
    const message = wrapper.get('[data-testid="error-message"]').text()
    expect(message).toContain(text)
    expect(message).not.toBe('server message')
    expect(wrapper.find('form').exists()).toBe(false)
    expect(wrapper.find('[data-testid="switch-account"]').exists()).toBe(code === 'OAUTH_REQUEST_LOCKED')
  })

  it.each([
    ['OAUTH_REQUEST_EXPIRED', 410, 'đã hết hạn'],
    ['OAUTH_REQUEST_USED', 410, 'đã được xử lý'],
  ])('%s khi gửi quyết định: chuyển sang màn lỗi', async (code, status, text) => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse(200, { data: consentData() }))
      .mockResolvedValueOnce(errorResponse(status, code, 'x'))
    const { wrapper } = await mountPage()
    await wrapper.get('input#consent-password').setValue('pw')
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(wrapper.get('[data-testid="error-message"]').text()).toContain(text)
    expect(wrapper.find('form').exists()).toBe(false)
  })

  it('OAUTH_REQUEST_LOCKED: nút đăng xuất đưa về trang đăng nhập rồi quay lại đúng màn đồng ý', async () => {
    fetchMock.mockResolvedValueOnce(errorResponse(403, 'OAUTH_REQUEST_LOCKED', 'x'))
    const { wrapper, router } = await mountPage()
    await wrapper.get('[data-testid="switch-account"]').trigger('click')
    await flushPromises()
    expect(logout).toHaveBeenCalledTimes(1)
    expect(router.currentRoute.value.path).toBe('/login')
    expect(router.currentRoute.value.query.redirect).toBe(CONSENT_PATH)
  })

  it('401 (hết phiên) khi tải: về trang đăng nhập với redirect là màn đồng ý', async () => {
    fetchMock.mockResolvedValueOnce(errorResponse(401, 'UNAUTHORIZED', 'x'))
    const { router } = await mountPage()
    expect(router.currentRoute.value.path).toBe('/login')
    expect(router.currentRoute.value.query.redirect).toBe(CONSENT_PATH)
  })

  it('lỗi máy chủ khi tải: thông báo thử lại, bấm Thử lại thì tải lại', async () => {
    fetchMock
      .mockResolvedValueOnce(errorResponse(503, 'RATE_LIMIT_UNAVAILABLE', 'x'))
      .mockResolvedValueOnce(jsonResponse(200, { data: consentData() }))
    const { wrapper } = await mountPage()
    expect(wrapper.get('[data-testid="error-message"]').text()).toContain('thử lại sau ít phút')
    await wrapper.get('button').trigger('click')
    await flushPromises()
    expect(wrapper.find('form').exists()).toBe(true)
  })

  it('access_denied (tổ chức chưa bật MCP): hiện lý do và tự chuyển về redirectTo', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const denyRedirect = 'https://claude.ai/api/mcp/auth_callback?error=access_denied&state=s&iss=x'
    fetchMock.mockResolvedValueOnce(jsonResponse(200, {
      data: { allowed: false, reason: 'ORG_MCP_DISABLED', message: 'Tổ chức của bạn chưa bật kết nối Claude (MCP).', redirectTo: denyRedirect },
    }))
    const { wrapper } = await mountPage()
    expect(wrapper.get('[data-testid="consent-denied"]').text()).toContain('chưa bật kết nối Claude')
    expect(wrapper.find('form').exists()).toBe(false)
    expect(navigateTo).not.toHaveBeenCalled()
    vi.advanceTimersByTime(5000)
    expect(navigateTo).toHaveBeenCalledWith(denyRedirect)
  })

  it('access_denied: nút quay lại ngay chuyển hướng ngay và hủy hẹn giờ', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const denyRedirect = 'https://claude.ai/cb?error=access_denied&state=s&iss=x'
    fetchMock.mockResolvedValueOnce(jsonResponse(200, {
      data: { allowed: false, reason: 'ROLE_NOT_ALLOWED', message: 'Tài khoản quản trị hệ thống không được kết nối Claude.', redirectTo: denyRedirect },
    }))
    const { wrapper } = await mountPage()
    await wrapper.get('[data-testid="consent-denied"] button').trigger('click')
    expect(navigateTo).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(10000)
    expect(navigateTo).toHaveBeenCalledTimes(1)
  })
})

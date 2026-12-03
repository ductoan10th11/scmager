import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { ref } from 'vue'
import { callsTo, installFetch, jsonResponse } from '@/features/mcp/mcp-test-utils'

const authUser = ref(null)
vi.mock('@/features/auth/composables/useAuth', () => ({ useAuth: () => ({ user: authUser }) }))

import AssistantNavButton from './AssistantNavButton.vue'
import { resetAssistantState, useAssistant } from './useAssistant'

const STATUS_ON = { enabled: true, eligible: true, available: true, voice: true, reason: null }

let wrapper
const mountButton = async () => {
  wrapper = mount(AssistantNavButton, { props: { collapsed: false }, attachTo: document.body })
  await flushPromises()
  return wrapper
}

beforeEach(() => {
  resetAssistantState()
})

afterEach(() => {
  wrapper?.unmount()
  wrapper = null
  vi.unstubAllGlobals()
})

describe('AssistantNavButton (Story 10.3)', () => {
  it('shows "Trợ lý" for a non-ADMIN user when the assistant is available, and opens the panel', async () => {
    authUser.value = { id: 'u1', fullName: 'Chuyên Viên', role: { code: 'SPECIALIST' } }
    installFetch({
      'GET /api/assistant/status': () => jsonResponse(200, { data: STATUS_ON }),
      'GET /api/assistant/history': () => jsonResponse(200, { data: { sessionId: 's', messages: [] } }),
    })
    await mountButton()
    const button = wrapper.find('[data-testid="assistant-nav-button"]')
    expect(button.exists()).toBe(true)
    expect(button.text()).toContain('Trợ lý')
    await button.trigger('click')
    expect(useAssistant().state.open).toBe(true)
    await button.trigger('click')
    expect(useAssistant().state.open).toBe(false)
  })

  it('hides the label but keeps the button in the collapsed nav', async () => {
    authUser.value = { id: 'u1', role: { code: 'DEPARTMENT_LEADER' } }
    installFetch({ 'GET /api/assistant/status': () => jsonResponse(200, { data: STATUS_ON }) })
    wrapper = mount(AssistantNavButton, { props: { collapsed: true } })
    await flushPromises()
    expect(wrapper.find('[data-testid="assistant-nav-button"]').exists()).toBe(true)
    expect(wrapper.find('span.md\\:hidden').exists()).toBe(true)
  })

  it('is hidden for ADMIN without asking the server', async () => {
    authUser.value = { id: 'a1', role: { code: 'ADMIN' } }
    const fetchMock = installFetch({ 'GET /api/assistant/status': () => jsonResponse(200, { data: STATUS_ON }) })
    await mountButton()
    expect(wrapper.find('[data-testid="assistant-nav-button"]').exists()).toBe(false)
    expect(callsTo(fetchMock, 'GET', '/api/assistant/status')).toHaveLength(0)
  })

  it('is hidden when the assistant is turned off (AI_ENABLED=false) or the status call fails', async () => {
    authUser.value = { id: 'u1', role: { code: 'SPECIALIST' } }
    installFetch({ 'GET /api/assistant/status': () => jsonResponse(200, { data: { ...STATUS_ON, enabled: false, available: false, reason: 'AI_DISABLED' } }) })
    await mountButton()
    expect(wrapper.find('[data-testid="assistant-nav-button"]').exists()).toBe(false)
    wrapper.unmount()

    resetAssistantState()
    installFetch({ 'GET /api/assistant/status': () => jsonResponse(500, { error: { code: 'X', message: 'lỗi' } }) })
    await mountButton()
    expect(wrapper.find('[data-testid="assistant-nav-button"]').exists()).toBe(false)
  })
})

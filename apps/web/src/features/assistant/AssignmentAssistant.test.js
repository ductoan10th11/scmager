import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { reactive, ref } from 'vue'
import { installFetch, jsonResponse } from '@/features/mcp/mcp-test-utils'

const authUser = ref({ id: 'u1', fullName: 'Trần Trưởng Phòng', role: { code: 'DEPARTMENT_LEADER', level: 3 } })
vi.mock('@/features/auth/composables/useAuth', () => ({ useAuth: () => ({ user: authUser }) }))
const route = reactive({ name: 'Assignments', params: {}, query: {}, fullPath: '/assignments' })
vi.mock('vue-router', () => ({ useRoute: () => route, useRouter: () => ({ push: vi.fn(), replace: vi.fn() }) }))
vi.mock('@/features/assignments/services/assignment.service', () => ({
  AssignmentService: new Proxy({}, {
    get: (_target, name) => (name === 'listAssignees' ? async () => [] : async () => ({ data: [] })),
  }),
}))

import AssignmentFeature from '@/features/assignments/AssignmentFeature.vue'
import { resetAssistantState, useAssistant } from './useAssistant'

let wrapper

beforeEach(() => {
  resetAssistantState()
  vi.stubGlobal('matchMedia', (query) => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }))
})

afterEach(() => {
  wrapper?.unmount()
  wrapper = null
  vi.unstubAllGlobals()
})

describe('Assignment page "Giao việc bằng AI" (Story 10.3)', () => {
  it('opens the global assistant with the assignment page context', async () => {
    installFetch({
      'GET /api/assistant/status': () => jsonResponse(200, { data: { enabled: true, eligible: true, available: true, voice: false, reason: null } }),
      'GET /api/assistant/history': () => jsonResponse(200, { data: { messages: [] } }),
    })
    const assistant = useAssistant()
    await assistant.loadStatus()
    wrapper = mount(AssignmentFeature, { attachTo: document.body })
    await flushPromises()
    const button = wrapper.find('[data-testid="assignment-assistant-button"]')
    expect(button.exists()).toBe(true)
    expect(button.text()).toContain('Giao việc bằng AI')
    await button.trigger('click')
    expect(assistant.state.open).toBe(true)
    expect(assistant.state.pageOverride.route).toBe('Assignments')
    expect(assistant.state.pageOverride.params.date).toMatch(/^\d{4}-\d{2}-\d{2}$/)
  })

  it('has no assistant button when the assistant is not available', async () => {
    installFetch({ 'GET /api/assistant/status': () => jsonResponse(200, { data: { enabled: false, eligible: true, available: false, voice: false, reason: 'AI_DISABLED' } }) })
    await useAssistant().loadStatus()
    wrapper = mount(AssignmentFeature, { attachTo: document.body })
    await flushPromises()
    expect(wrapper.find('[data-testid="assignment-assistant-button"]').exists()).toBe(false)
  })
})

import { describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { computed, ref } from 'vue'

// AC 1: unauthenticated → login → back to the same consent page.
const state = ref(null)
const login = vi.fn(async () => {
  state.value = { fullName: 'Nguyễn Văn A', role: { code: 'SPECIALIST' } }
  return state.value
})
vi.mock('@/features/auth/composables/useAuth', () => ({
  useAuth: () => ({
    user: computed(() => state.value),
    loadMe: async () => state.value,
    login,
    logout: async () => { state.value = null },
    isAuthenticated: computed(() => Boolean(state.value)),
    isLoading: computed(() => false),
  }),
}))

import { router } from '@/router'
import LoginView from '@/features/auth/components/LoginView.vue'

const CONSENT_PATH = `/connect/consent/${'B'.repeat(43)}`

describe('route /connect/consent/:requestId', () => {
  it('chưa đăng nhập: qua trang đăng nhập rồi quay lại đúng màn đồng ý', async () => {
    const resolved = router.resolve(CONSENT_PATH)
    expect(resolved.name).toBe('OAuthConsent')
    expect(resolved.meta.requiresAuth).toBe(true)
    // Lazy loader, not bundled into the entry chunk.
    expect(typeof resolved.matched[0].components.default).toBe('function')

    await router.push(CONSENT_PATH)
    expect(router.currentRoute.value.path).toBe('/login')
    expect(router.currentRoute.value.query.redirect).toBe(CONSENT_PATH)

    const wrapper = mount(LoginView, { global: { plugins: [router] } })
    const inputs = wrapper.findAll('input')
    await inputs[0].setValue('nguyenvana')
    await inputs[1].setValue('Secret#123')
    await wrapper.get('form').trigger('submit')
    await flushPromises()

    expect(login).toHaveBeenCalledTimes(1)
    await vi.waitFor(() => expect(router.currentRoute.value.fullPath).toBe(CONSENT_PATH), { timeout: 5000 })
  })
})

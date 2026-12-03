import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { createMemoryHistory, createRouter } from 'vue-router'
import { defineComponent, ref } from 'vue'

const authUser = ref(null)
vi.mock('@/features/auth/composables/useAuth', () => ({ useAuth: () => ({ user: authUser, logout: vi.fn() }) }))

import AccountFeature from '@/features/account/AccountFeature.vue'

let wrapper

const mountAt = async (path) => {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: '/settings', component: AccountFeature }],
  })
  await router.push(path)
  await router.isReady()
  const Host = defineComponent({ template: '<router-view />' })
  wrapper = mount(Host, { global: { plugins: [router] }, attachTo: document.body })
  await flushPromises()
  return router
}

const trigger = (label) => [...document.body.querySelectorAll('[role="tab"]')].find((tab) => tab.textContent.trim() === label)
const activeLabel = () => document.body.querySelector('[role="tab"][data-state="active"]')?.textContent.trim()

const selectTab = async (label) => {
  const tab = trigger(label)
  // reka-ui activates tabs on mousedown (primary button) and on focus/keyboard.
  tab.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }))
  await flushPromises()
}

beforeEach(() => {
  authUser.value = { fullName: 'Nguyễn Văn A', username: 'a', role: { code: 'SPECIALIST' }, status: 'ACTIVE' }
  vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })))
})

afterEach(() => {
  wrapper?.unmount()
  wrapper = null
  vi.unstubAllGlobals()
  document.body.innerHTML = ''
})

describe('AccountFeature ?tab= (profile, settings, mcp)', () => {
  it('có ba tab Profile, Setting, MCP; mặc định Profile', async () => {
    const router = await mountAt('/settings')
    expect([...document.body.querySelectorAll('[role="tab"]')].map((tab) => tab.textContent.trim())).toEqual(['Profile', 'Setting', 'MCP'])
    expect(activeLabel()).toBe('Profile')
    expect(router.currentRoute.value.query).toEqual({})
    expect(document.body.querySelector('[data-testid="mcp-tab"]')).toBeNull()
  })

  it('deep-link ?tab=mcp mở tab MCP', async () => {
    await mountAt('/settings?tab=mcp')
    expect(activeLabel()).toBe('MCP')
    // The MCP tab is lazy-loaded (defineAsyncComponent).
    await vi.waitFor(() => expect(document.body.querySelector('[data-testid="mcp-tab"]')).not.toBeNull())
  })

  it('deep-link ?tab=settings mở tab Setting', async () => {
    await mountAt('/settings?tab=settings')
    expect(activeLabel()).toBe('Setting')
  })

  it('chuyển tab cập nhật URL: MCP → ?tab=mcp, Setting → ?tab=settings, Profile → không có query', async () => {
    const router = await mountAt('/settings')
    await selectTab('MCP')
    expect(router.currentRoute.value.query).toEqual({ tab: 'mcp' })
    expect(activeLabel()).toBe('MCP')
    // The MCP tab is lazy-loaded (defineAsyncComponent).
    await vi.waitFor(() => expect(document.body.querySelector('[data-testid="mcp-tab"]')).not.toBeNull())

    await selectTab('Setting')
    expect(router.currentRoute.value.query).toEqual({ tab: 'settings' })
    expect(activeLabel()).toBe('Setting')

    await selectTab('Profile')
    expect(router.currentRoute.value.query).toEqual({})
    expect(activeLabel()).toBe('Profile')
  })

  it('URL đổi (back/forward, link thông báo) thì tab đổi theo', async () => {
    const router = await mountAt('/settings?tab=settings')
    await router.replace({ path: '/settings', query: { tab: 'mcp' } })
    await flushPromises()
    expect(activeLabel()).toBe('MCP')
  })

  it('tab không hợp lệ mở Profile và bỏ query cũ', async () => {
    const router = await mountAt('/settings?tab=khong-co')
    expect(activeLabel()).toBe('Profile')
    expect(router.currentRoute.value.query).toEqual({})
  })
})

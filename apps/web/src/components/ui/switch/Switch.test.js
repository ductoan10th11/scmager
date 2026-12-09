import { mount } from '@vue/test-utils'
import { describe, expect, it } from 'vitest'
import Switch from './Switch.vue'

describe('Switch', () => {
  it('shows the checked prop and reports a click through update:checked', async () => {
    const on = mount(Switch, { props: { checked: true } })
    expect(on.find('button').attributes('data-state')).toBe('checked')
    await on.find('button').trigger('click')
    expect(on.emitted('update:checked')).toEqual([[false]])

    const off = mount(Switch, { props: { checked: false } })
    expect(off.find('button').attributes('data-state')).toBe('unchecked')
    await off.find('button').trigger('click')
    expect(off.emitted('update:checked')).toEqual([[true]])
  })

  it('follows the parent when it changes checked', async () => {
    const wrapper = mount(Switch, { props: { checked: false } })
    await wrapper.setProps({ checked: true })
    expect(wrapper.find('button').attributes('data-state')).toBe('checked')
  })

  it('does not change while disabled', async () => {
    const wrapper = mount(Switch, { props: { checked: true, disabled: true } })
    await wrapper.find('button').trigger('click')
    expect(wrapper.emitted('update:checked')).toBeUndefined()
  })
})

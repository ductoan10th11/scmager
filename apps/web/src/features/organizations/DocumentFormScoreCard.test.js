import { flushPromises, mount } from '@vue/test-utils'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const http = vi.fn()
vi.mock('@/shared/api/http', () => ({ http: (...args) => http(...args) }))

const { default: DocumentFormScoreCard } = await import('./DocumentFormScoreCard.vue')

const table = (organizationId, canEdit = true) => ({
  data: {
    organizationId, isDefault: false, canEdit,
    entries: [{ name: 'Báo cáo', point: 3 }, { name: 'Công văn', point: 1 }],
  },
})
const orgOf = (url) => new URL(url, 'http://x').searchParams.get('organizationId') ?? 'org-a'
const button = (wrapper, text) => wrapper.findAll('button').find((item) => item.text().includes(text))

describe('DocumentFormScoreCard on the organization page', () => {
  beforeEach(() => http.mockReset())
  // jsdom has no layout, so it lacks the scroll that follows adding a row.
  beforeEach(() => { Element.prototype.scrollIntoView = vi.fn() })

  it('shows the table read-only until "Sửa bảng điểm", then saves the organization it is shown for', async () => {
    http.mockImplementation(async (url) => table(orgOf(url)))
    const wrapper = mount(DocumentFormScoreCard, { props: { organizationId: 'org-a' } })
    await flushPromises()
    expect(http).toHaveBeenCalledWith('/api/configs/document-form-scores?organizationId=org-a')
    expect(wrapper.text()).toContain('Báo cáo')
    expect(wrapper.find('input[aria-label="Điểm"]').exists()).toBe(false)

    await button(wrapper, 'Sửa bảng điểm').trigger('click')
    expect(button(wrapper, 'Lưu bảng điểm').attributes('disabled')).toBeDefined()
    await wrapper.findAll('input[aria-label="Điểm"]')[0].setValue('4')
    expect(wrapper.text()).toContain('1 thay đổi chưa lưu')
    await button(wrapper, 'Lưu bảng điểm').trigger('click')
    await flushPromises()
    const [url, options] = http.mock.calls.at(-1)
    expect(url).toBe('/api/configs/document-form-scores')
    expect(options.method).toBe('PUT')
    expect(options.body).toEqual({
      organizationId: 'org-a',
      entries: [{ name: 'Báo cáo', point: 4 }, { name: 'Công văn', point: 1 }],
    })
    expect(wrapper.find('input[aria-label="Điểm"]').exists()).toBe(false)
  })

  it('blocks saving a duplicate or empty row, and cancel restores the saved table', async () => {
    http.mockImplementation(async (url) => table(orgOf(url)))
    const wrapper = mount(DocumentFormScoreCard, { props: { organizationId: 'org-a' } })
    await flushPromises()
    await button(wrapper, 'Sửa bảng điểm').trigger('click')
    await button(wrapper, 'Thêm hình thức').trigger('click')
    expect(wrapper.text()).toContain('Nhập tên hình thức')
    const names = wrapper.findAll('input[aria-label="Hình thức"]')
    await names[2].setValue('bao cao')
    expect(wrapper.text()).toContain('Trùng với hình thức khác')
    expect(button(wrapper, 'Lưu bảng điểm').attributes('disabled')).toBeDefined()

    await button(wrapper, 'Hủy').trigger('click')
    expect(wrapper.findAll('li')).toHaveLength(2)
    expect(http).toHaveBeenCalledTimes(1)
  })

  it('offers no editing to a reader', async () => {
    http.mockImplementation(async (url) => table(orgOf(url), false))
    const wrapper = mount(DocumentFormScoreCard, { props: { organizationId: 'org-a' } })
    await flushPromises()
    expect(button(wrapper, 'Sửa bảng điểm')).toBeUndefined()
    expect(wrapper.text()).toContain('Bạn chỉ có quyền xem')
  })

  it('filters by name without diacritics', async () => {
    http.mockImplementation(async (url) => table(orgOf(url)))
    const wrapper = mount(DocumentFormScoreCard, { props: { organizationId: 'org-a' } })
    await flushPromises()
    await wrapper.find('input[aria-label="Tìm hình thức"]').setValue('cong van')
    expect(wrapper.findAll('li')).toHaveLength(1)
    expect(wrapper.text()).toContain('Công văn')
  })

  it('loads the other table when the organization changes', async () => {
    http.mockImplementation(async (url) => table(orgOf(url)))
    const wrapper = mount(DocumentFormScoreCard, { props: { organizationId: 'org-a' } })
    await flushPromises()
    await wrapper.setProps({ organizationId: 'org-b' })
    await flushPromises()
    expect(http).toHaveBeenLastCalledWith('/api/configs/document-form-scores?organizationId=org-b')
  })
})

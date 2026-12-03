import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { reactive } from 'vue'
import { byTestId, allByTestId, callsTo, errorResponse, installFetch, jsonResponse } from '@/features/mcp/mcp-test-utils'
import { controlledSse, installFakeRecorder, sseResponse } from './assistant-test-utils'

const route = reactive({ name: 'OfficeDocuments', params: { documentId: 'abc123' }, fullPath: '/office-documents/abc123' })
vi.mock('vue-router', () => ({ useRoute: () => route }))

import AssistantPanel from './AssistantPanel.vue'
import { resetAssistantState, useAssistant } from './useAssistant'

const STATUS = { enabled: true, eligible: true, available: true, voice: true, reason: null }
const CARD = {
  actionId: 'a'.repeat(24),
  tool: 'cancel_my_work_declaration',
  title: 'Hủy khai báo của tôi',
  summary: 'Bạn sắp thực hiện thao tác "Hủy khai báo của tôi" với nội dung bên dưới.',
  changes: [{ label: 'Trạng thái', before: 'Nháp', after: 'Đã hủy' }],
  details: [{ label: 'Tiêu đề', value: 'Soạn báo cáo tháng' }],
  people: [],
  expiresAt: null,
  status: 'pending',
}

let wrapper
let fetchMock

const mountPanel = async () => {
  const assistant = useAssistant()
  await assistant.loadStatus()
  wrapper = mount(AssistantPanel, { attachTo: document.body })
  assistant.openAssistant()
  await flushPromises()
  return assistant
}

const baseRoutes = (extra = {}) => ({
  'GET /api/assistant/status': () => jsonResponse(200, { data: STATUS }),
  'GET /api/assistant/history': () => jsonResponse(200, { data: { sessionId: 's1', messages: [] } }),
  ...extra,
})

const typeAndSend = async (text) => {
  const input = byTestId('assistant-input')
  input.value = text
  input.dispatchEvent(new Event('input'))
  await flushPromises()
  byTestId('assistant-send').click()
  await flushPromises()
}

const lastBody = (method, pathname) => JSON.parse(callsTo(fetchMock, method, pathname).at(-1)[1].body)

beforeEach(() => {
  resetAssistantState()
  route.name = 'OfficeDocuments'
  route.params = { documentId: 'abc123' }
})

afterEach(() => {
  wrapper?.unmount()
  wrapper = null
  vi.unstubAllGlobals()
})

describe('AssistantPanel (Stories 10.2, 10.3, 10.5)', () => {
  it('streams the answer, shows tool activity, and renders model text safely (no HTML)', async () => {
    const stream = controlledSse()
    fetchMock = installFetch(baseRoutes({ 'POST /api/assistant/chat': () => stream.response }))
    await mountPanel()
    await typeAndSend('Văn bản này hạn khi nào?')

    const chatInit = callsTo(fetchMock, 'POST', '/api/assistant/chat')[0][1]
    expect(chatInit.headers['X-Requested-With']).toBe('ework')
    expect(JSON.parse(chatInit.body)).toEqual({
      message: 'Văn bản này hạn khi nào?',
      page: { route: 'OfficeDocuments', params: { documentId: 'abc123' } },
    })
    expect(byTestId('assistant-stop')).not.toBeNull()

    stream.push('tool', { name: 'get_document', title: 'Xem văn bản', status: 'running' })
    await flushPromises()
    expect(byTestId('assistant-activity').textContent).toBe('Đang suy nghĩ...')

    stream.push('tool', { name: 'get_document', title: 'Xem văn bản', status: 'done' })
    stream.push('delta', { text: 'Hạn xử lý: **20/12/2026**.\n- Việc 1 <img src=x onerror="window.__xss=1">' })
    await flushPromises()
    const assistantMessage = allByTestId('assistant-message').find((node) => node.dataset.role === 'assistant')
    expect(assistantMessage.textContent).toContain('Hạn xử lý:')
    expect(assistantMessage.querySelector('strong').textContent).toBe('20/12/2026')
    expect(assistantMessage.querySelector('li').textContent).toContain('<img src=x')
    expect(assistantMessage.querySelector('img')).toBeNull()
    expect(window.__xss).toBeUndefined()

    stream.push('delta', { text: ' Xong.' })
    stream.push('done', { messageId: 'm1' })
    stream.end()
    await flushPromises()
    expect(assistantMessage.textContent).toContain('Xong.')
    expect(byTestId('assistant-stop')).toBeNull()
    expect(byTestId('assistant-activity')).toBeNull()
  })

  it('stop generating aborts the stream and marks the answer as stopped', async () => {
    let signal
    fetchMock = installFetch(baseRoutes({
      'POST /api/assistant/chat': (_url, init) => {
        signal = init.signal
        return new Promise((_resolve, reject) => {
          init.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')))
        })
      },
    }))
    await mountPanel()
    await typeAndSend('Câu dài')
    byTestId('assistant-stop').click()
    await flushPromises()
    expect(signal.aborted).toBe(true)
    expect(document.body.textContent).toContain('Đã dừng.')
    expect(byTestId('assistant-send')).not.toBeNull()
  })

  it('an SSE error is shown on the answer', async () => {
    fetchMock = installFetch(baseRoutes({
      'POST /api/assistant/chat': () => sseResponse([['error', { code: 'AI_TIMEOUT', message: 'Máy chủ AI phản hồi quá lâu.' }]]),
    }))
    await mountPanel()
    await typeAndSend('A')
    expect(byTestId('assistant-message-error').textContent).toContain('Máy chủ AI phản hồi quá lâu.')
  })

  it('action card: Xác nhận calls the confirm endpoint once and shows "Đã thực hiện"', async () => {
    fetchMock = installFetch(baseRoutes({
      'POST /api/assistant/chat': () => sseResponse([['action', CARD], ['delta', { text: 'Bấm Xác nhận nhé.' }], ['done', {}]]),
      [`POST /api/assistant/actions/${CARD.actionId}/confirm`]: () => jsonResponse(200, { data: { actionId: CARD.actionId, status: 'done' } }),
    }))
    await mountPanel()
    await typeAndSend('Hủy khai báo')
    const card = byTestId('assistant-action-card')
    expect(card.textContent).toContain('Hủy khai báo của tôi')
    expect(card.textContent).toContain('Nháp')
    expect(card.textContent).toContain('Đã hủy')
    expect(card.textContent).toContain('Soạn báo cáo tháng')
    expect(byTestId('assistant-card-status').textContent).toContain('Chờ xác nhận')

    byTestId('assistant-card-confirm').click()
    await flushPromises()
    const calls = callsTo(fetchMock, 'POST', `/api/assistant/actions/${CARD.actionId}/confirm`)
    expect(calls).toHaveLength(1)
    expect(calls[0][1].headers['X-Requested-With']).toBe('ework')
    expect(byTestId('assistant-card-status').textContent).toContain('Đã thực hiện')
    expect(byTestId('assistant-card-confirm')).toBeNull()
  })

  it('action card: Hủy calls the cancel endpoint and shows "Đã hủy"', async () => {
    fetchMock = installFetch(baseRoutes({
      'POST /api/assistant/chat': () => sseResponse([['action', CARD], ['done', {}]]),
      [`POST /api/assistant/actions/${CARD.actionId}/cancel`]: () => jsonResponse(200, { data: { status: 'cancelled' } }),
    }))
    await mountPanel()
    await typeAndSend('Hủy khai báo')
    byTestId('assistant-card-cancel').click()
    await flushPromises()
    expect(callsTo(fetchMock, 'POST', `/api/assistant/actions/${CARD.actionId}/cancel`)).toHaveLength(1)
    expect(callsTo(fetchMock, 'POST', `/api/assistant/actions/${CARD.actionId}/confirm`)).toHaveLength(0)
    expect(byTestId('assistant-card-status').textContent).toContain('Đã hủy')
  })

  it('action card: a stale preview says "Dữ liệu đã thay đổi, hãy hỏi lại"', async () => {
    fetchMock = installFetch(baseRoutes({
      'POST /api/assistant/chat': () => sseResponse([['action', CARD], ['done', {}]]),
      [`POST /api/assistant/actions/${CARD.actionId}/confirm`]: () => jsonResponse(409, {
        error: { code: 'STALE_PREVIEW', message: 'Dữ liệu đã thay đổi, hãy hỏi lại.', details: { actionId: CARD.actionId, status: 'stale' } },
      }),
    }))
    await mountPanel()
    await typeAndSend('Hủy khai báo')
    byTestId('assistant-card-confirm').click()
    await flushPromises()
    expect(byTestId('assistant-action-card').dataset.status).toBe('stale')
    expect(byTestId('assistant-card-status').textContent).toContain('Dữ liệu đã thay đổi, hãy hỏi lại')
    expect(byTestId('assistant-card-confirm')).toBeNull()
  })

  it('action card: a failed confirm shows the server message', async () => {
    fetchMock = installFetch(baseRoutes({
      'GET /api/assistant/history': () => jsonResponse(200, { data: { messages: [{ id: 'm1', role: 'assistant', content: 'Thẻ cũ', actions: [CARD] }] } }),
      [`POST /api/assistant/actions/${CARD.actionId}/confirm`]: () => errorResponse(409, 'CONFLICT', 'Khoảng thời gian bị trùng.'),
    }))
    await mountPanel()
    byTestId('assistant-card-confirm').click()
    await flushPromises()
    expect(byTestId('assistant-card-status').textContent).toContain('Không thực hiện được')
    expect(byTestId('assistant-card-message').textContent).toContain('Khoảng thời gian bị trùng.')
  })

  it('header: no logo, friendly subtitle; input placeholder is "Hỏi trợ lý"; answers have no background', async () => {
    fetchMock = installFetch(baseRoutes({
      'GET /api/assistant/history': () => jsonResponse(200, { data: { messages: [
        { id: 'm1', role: 'user', content: 'Câu cũ', actions: [] },
        { id: 'm2', role: 'assistant', content: 'Trả lời cũ', actions: [] },
      ] } }),
    }))
    await mountPanel()
    const header = byTestId('assistant-panel').querySelector('header')
    expect(header.querySelectorAll('button')).toHaveLength(3)
    expect(byTestId('assistant-subtitle').textContent).toContain('Giúp bạn')
    expect(byTestId('assistant-input').getAttribute('placeholder')).toBe('Hỏi trợ lý')
    expect(byTestId('assistant-answer').className).not.toMatch(/\bbg-/)
  })

  it('history loads on open; "Cuộc trò chuyện mới" empties the panel', async () => {
    fetchMock = installFetch(baseRoutes({
      'GET /api/assistant/history': () => jsonResponse(200, { data: { messages: [
        { id: 'm1', role: 'user', content: 'Câu cũ', actions: [] },
        { id: 'm2', role: 'assistant', content: 'Trả lời cũ', actions: [] },
      ] } }),
      'POST /api/assistant/conversations': () => jsonResponse(200, { data: { messages: [] } }),
    }))
    await mountPanel()
    expect(allByTestId('assistant-message')).toHaveLength(2)
    byTestId('assistant-new').click()
    await flushPromises()
    expect(callsTo(fetchMock, 'POST', '/api/assistant/conversations')).toHaveLength(1)
    expect(allByTestId('assistant-message')).toHaveLength(0)
  })

  it('history view: lists conversations, opens one, deletes one after asking, clears all after asking', async () => {
    const conversations = [
      { id: 'c1', title: 'Việc sắp đến hạn tuần này', current: true, messageCount: 4, lastMessageAt: new Date().toISOString() },
      { id: 'c2', title: 'Văn bản về đất đai', current: false, messageCount: 2, lastMessageAt: '2026-11-20T03:00:00Z' },
    ]
    fetchMock = installFetch(baseRoutes({
      'GET /api/assistant/conversations': () => jsonResponse(200, { data: { conversations } }),
      'POST /api/assistant/conversations/c2/open': () => jsonResponse(200, { data: { messages: [
        { id: 'm9', role: 'user', content: 'Văn bản về đất đai', actions: [] },
        { id: 'm10', role: 'assistant', content: 'Có 2 văn bản.', actions: [] },
      ] } }),
      'POST /api/assistant/conversations/c1/delete': () => jsonResponse(200, { data: { deleted: 'c1', current: true } }),
      'POST /api/assistant/history/clear': () => jsonResponse(200, { data: { messages: [] } }),
    }))
    await mountPanel()
    byTestId('assistant-history').click()
    await flushPromises()
    expect(byTestId('assistant-input')).toBeNull()
    expect(allByTestId('assistant-conversation')).toHaveLength(2)
    expect(byTestId('assistant-conversations').textContent).toContain('Hôm nay')

    allByTestId('assistant-conversation-open')[1].click()
    await flushPromises()
    expect(callsTo(fetchMock, 'POST', '/api/assistant/conversations/c2/open')).toHaveLength(1)
    expect(byTestId('assistant-conversations')).toBeNull()
    expect(allByTestId('assistant-message')).toHaveLength(2)

    byTestId('assistant-history').click()
    await flushPromises()
    allByTestId('assistant-conversation-delete')[0].click()
    await flushPromises()
    expect(callsTo(fetchMock, 'POST', '/api/assistant/conversations/c1/delete')).toHaveLength(0)
    byTestId('assistant-conversation-delete-confirm').click()
    await flushPromises()
    expect(callsTo(fetchMock, 'POST', '/api/assistant/conversations/c1/delete')).toHaveLength(1)
    expect(allByTestId('assistant-conversation')).toHaveLength(1)

    byTestId('assistant-clear').click()
    await flushPromises()
    expect(callsTo(fetchMock, 'POST', '/api/assistant/history/clear')).toHaveLength(0)
    byTestId('assistant-clear-confirm').click()
    await flushPromises()
    expect(callsTo(fetchMock, 'POST', '/api/assistant/history/clear')).toHaveLength(1)
    expect(byTestId('assistant-conversations')).toBeNull()
    expect(allByTestId('assistant-message')).toHaveLength(0)
  })

  it('mic: press to record, press to stop, the transcript fills the input for review and nothing is sent', async () => {
    const recorder = installFakeRecorder()
    fetchMock = installFetch(baseRoutes({
      'POST /api/assistant/transcribe': () => jsonResponse(200, { data: { text: 'Văn bản số 12 hạn khi nào' } }),
    }))
    await mountPanel()
    byTestId('assistant-mic').click()
    await flushPromises()
    expect(recorder.getUserMedia).toHaveBeenCalledWith({ audio: true })
    expect(byTestId('assistant-recording').textContent).toContain('Đang ghi âm')
    expect(byTestId('assistant-mic').getAttribute('aria-label')).toBe('Dừng ghi âm')

    byTestId('assistant-mic').click()
    await flushPromises()
    expect(recorder.track.stop).toHaveBeenCalled()
    const calls = callsTo(fetchMock, 'POST', '/api/assistant/transcribe')
    expect(calls).toHaveLength(1)
    const form = calls[0][1].body
    expect(form).toBeInstanceOf(FormData)
    expect(form.get('audio')).toBeInstanceOf(Blob)
    expect(calls[0][1].headers['X-Requested-With']).toBe('ework')
    expect(byTestId('assistant-input').value).toBe('Văn bản số 12 hạn khi nào')
    expect(byTestId('assistant-recording')).toBeNull()
    expect(callsTo(fetchMock, 'POST', '/api/assistant/chat')).toHaveLength(0)
  })

  it('mic: a refused microphone shows a clear message; no mic button when voice is off', async () => {
    installFakeRecorder()
    navigator.mediaDevices.getUserMedia = vi.fn(async () => { throw new Error('denied') })
    fetchMock = installFetch(baseRoutes())
    await mountPanel()
    byTestId('assistant-mic').click()
    await flushPromises()
    expect(byTestId('assistant-voice-error').textContent).toContain('micro')
    wrapper.unmount()

    resetAssistantState()
    fetchMock = installFetch(baseRoutes({ 'GET /api/assistant/status': () => jsonResponse(200, { data: { ...STATUS, voice: false } }) }))
    await mountPanel()
    expect(byTestId('assistant-mic')).toBeNull()
  })
})

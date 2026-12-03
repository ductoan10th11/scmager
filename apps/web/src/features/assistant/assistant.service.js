// `/api/assistant` (Epic 10). Mutations send `X-Requested-With: ework`
// (JSON, or multipart for audio). Errors keep the server `code` and `details`.

export class AssistantApiError extends Error {
  constructor(message, { status, code, details } = {}) {
    super(message)
    this.name = 'AssistantApiError'
    this.status = status
    this.code = code
    this.details = details
  }
}

const BASE = '/api/assistant'
const NETWORK_MESSAGE = 'Không thể kết nối đến máy chủ.'

const toError = async (response) => {
  const isJson = response.headers.get('content-type')?.includes('application/json')
  const payload = isJson ? await response.json().catch(() => null) : null
  const error = payload?.error ?? {}
  return new AssistantApiError(error.message || response.statusText || 'Yêu cầu thất bại.', {
    status: response.status,
    code: error.code,
    details: error.details,
  })
}

const request = async (path, { method = 'GET', body, signal } = {}) => {
  const headers = { Accept: 'application/json' }
  const init = { method, credentials: 'include', cache: 'no-store', headers, signal }
  if (method !== 'GET') {
    headers['Content-Type'] = 'application/json'
    headers['X-Requested-With'] = 'ework'
    init.body = JSON.stringify(body ?? {})
  }
  let response
  try {
    response = await fetch(`${BASE}${path}`, init)
  } catch (error) {
    if (error?.name === 'AbortError') throw error
    throw new AssistantApiError(NETWORK_MESSAGE, { status: 0, code: 'NETWORK_ERROR' })
  }
  if (!response.ok) throw await toError(response)
  const payload = await response.json().catch(() => null)
  return payload?.data ?? null
}

/** Reads an SSE body and calls `onEvent(name, data)` for each event. */
export const readEventStream = async (body, onEvent) => {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let finished = false
  const consume = (block) => {
    if (!block.trim()) return
    let event = 'message'
    const data = []
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith('event:')) event = line.slice(6).trim()
      else if (line.startsWith('data:')) data.push(line.slice(5).trim())
    }
    if (!data.length) return
    let parsed
    try {
      parsed = JSON.parse(data.join('\n'))
    } catch {
      return
    }
    onEvent(event, parsed)
    if (event === 'done' || event === 'error') finished = true
  }
  try {
    while (!finished) {
      const { done, value } = await reader.read()
      buffer += decoder.decode(value ?? new Uint8Array(), { stream: !done })
      const blocks = buffer.split(/\r?\n\r?\n/)
      buffer = done ? '' : blocks.pop() ?? ''
      for (const block of blocks) {
        consume(block)
        if (finished) break
      }
      if (done) {
        if (buffer) consume(buffer)
        break
      }
    }
  } finally {
    reader.cancel().catch(() => {})
  }
}

export const AssistantService = {
  getStatus: () => request('/status'),
  getHistory: () => request('/history'),
  newConversation: () => request('/conversations', { method: 'POST' }),
  listConversations: () => request('/conversations'),
  openConversation: (id) => request(`/conversations/${encodeURIComponent(id)}/open`, { method: 'POST' }),
  deleteConversation: (id) => request(`/conversations/${encodeURIComponent(id)}/delete`, { method: 'POST' }),
  clearHistory: () => request('/history/clear', { method: 'POST' }),
  confirmAction: (actionId) => request(`/actions/${encodeURIComponent(actionId)}/confirm`, { method: 'POST' }),
  cancelAction: (actionId) => request(`/actions/${encodeURIComponent(actionId)}/cancel`, { method: 'POST' }),

  async transcribe(blob, durationMs, signal) {
    const form = new FormData()
    form.append('durationMs', String(Math.round(durationMs || 0)))
    const type = blob.type || 'audio/webm'
    const extension = type.includes('ogg') ? 'ogg' : type.includes('mp4') ? 'm4a' : type.includes('wav') ? 'wav' : 'webm'
    form.append('audio', blob, `recording.${extension}`)
    let response
    try {
      response = await fetch(`${BASE}/transcribe`, {
        method: 'POST',
        credentials: 'include',
        cache: 'no-store',
        headers: { Accept: 'application/json', 'X-Requested-With': 'ework' },
        body: form,
        signal,
      })
    } catch (error) {
      if (error?.name === 'AbortError') throw error
      throw new AssistantApiError(NETWORK_MESSAGE, { status: 0, code: 'NETWORK_ERROR' })
    }
    if (!response.ok) throw await toError(response)
    const payload = await response.json().catch(() => null)
    return String(payload?.data?.text ?? '')
  },

  /** `POST /chat` (SSE): `onEvent('delta'|'tool'|'action'|'done'|'error', data)`. */
  async streamChat({ message, page }, onEvent, signal) {
    let response
    try {
      response = await fetch(`${BASE}/chat`, {
        method: 'POST',
        credentials: 'include',
        cache: 'no-store',
        headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream', 'X-Requested-With': 'ework' },
        body: JSON.stringify({ message, page }),
        signal,
      })
    } catch (error) {
      if (error?.name === 'AbortError') throw error
      throw new AssistantApiError(NETWORK_MESSAGE, { status: 0, code: 'NETWORK_ERROR' })
    }
    if (!response.ok || !response.body) throw await toError(response)
    await readEventStream(response.body, onEvent)
  },
}

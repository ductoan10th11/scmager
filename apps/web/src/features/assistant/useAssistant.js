import { computed, reactive } from 'vue'
import { AssistantService } from './assistant.service'

// Shared state of the eWork assistant (Epic 10): one panel for every page.

const WELCOME = 'Xin chào! Mình có thể giúp bạn tìm văn bản, xem việc được giao, nhắc hạn xử lý, khai báo công việc… '
  + 'Bạn cứ hỏi tự nhiên nhé. Việc gì cần thay đổi, mình sẽ hỏi lại để bạn đồng ý trước.'

export const CARD_STATUS_TEXT = {
  pending: 'Chờ xác nhận',
  done: 'Đã thực hiện',
  stale: 'Dữ liệu đã thay đổi, hãy hỏi lại',
  failed: 'Không thực hiện được',
  cancelled: 'Đã hủy',
  expired: 'Đã hết hạn, hãy hỏi lại',
}

const state = reactive({
  status: null,
  statusPromise: null,
  open: false,
  /** Page context set by a page button (e.g. the assignment page); null = the current route. */
  pageOverride: null,
  messages: [],
  historyLoaded: false,
  loadingHistory: false,
  streaming: false,
  activity: null,
  error: '',
  busy: false,
  /** 'chat' | 'history' */
  view: 'chat',
  conversations: [],
  loadingConversations: false,
})

let controller = null
let localId = 0
const nextId = () => `local-${++localId}`

const toMessage = (item) => ({
  id: item.id ?? nextId(),
  role: item.role,
  content: item.content ?? '',
  actions: (item.actions ?? []).map((card) => ({ ...card, busy: false })),
  stopped: Boolean(item.stopped),
  error: item.error ?? '',
})

const loadStatus = async ({ force = false } = {}) => {
  if (state.status && !force) return state.status
  if (state.statusPromise && !force) return state.statusPromise
  state.statusPromise = AssistantService.getStatus()
    .then((status) => {
      state.status = status
      return status
    })
    .catch(() => {
      state.status = { enabled: false, eligible: false, available: false, voice: false, reason: 'UNAVAILABLE' }
      return state.status
    })
    .finally(() => {
      state.statusPromise = null
    })
  return state.statusPromise
}

const loadHistory = async () => {
  if (state.loadingHistory || state.streaming) return
  state.loadingHistory = true
  state.error = ''
  try {
    const data = await AssistantService.getHistory()
    state.messages = (data?.messages ?? []).map(toMessage)
    state.historyLoaded = true
  } catch (error) {
    state.error = error.message || 'Không tải được lịch sử trò chuyện.'
  } finally {
    state.loadingHistory = false
  }
}

// The button that opened the window: the window grows out of it and shrinks back
// into it. Kept outside the reactive state (a DOM element).
let originElement = null
export const assistantOrigin = () => (originElement?.isConnected ? originElement : null)

/** `from` = the element clicked to open; default the nav button. */
const openAssistant = ({ page = null, from = null } = {}) => {
  state.pageOverride = page
  if (!state.open) originElement = from instanceof Element ? from : null
  state.open = true
  if (!state.historyLoaded) void loadHistory()
}

const closeAssistant = () => {
  state.open = false
}

const stop = () => {
  controller?.abort()
}

/** Sends one message and streams the answer; `page` = `{route, params}`. */
const sendMessage = async (text, page) => {
  const message = String(text ?? '').trim()
  if (!message || state.streaming) return false
  state.error = ''
  const user = toMessage({ role: 'user', content: message })
  const answer = toMessage({ role: 'assistant', content: '' })
  state.messages.push(user, answer)
  // The reactive copy, so updates below re-render.
  const live = state.messages[state.messages.length - 1]
  state.streaming = true
  state.activity = null
  controller = new AbortController()
  try {
    await AssistantService.streamChat({ message, page }, (event, data) => {
      if (event === 'delta') live.content += data.text ?? ''
      else if (event === 'tool') state.activity = data.status === 'running' ? data.title || data.name : null
      else if (event === 'action') live.actions.push({ ...data, busy: false })
      else if (event === 'done') {
        if (data?.messageId) live.id = data.messageId
        if (data?.stopped) live.stopped = true
      } else if (event === 'error') live.error = data.message || 'Trợ lý AI gặp lỗi.'
    }, controller.signal)
  } catch (error) {
    if (error?.name === 'AbortError') live.stopped = true
    else live.error = error.message || 'Không thể kết nối trợ lý AI.'
  } finally {
    state.streaming = false
    state.activity = null
    controller = null
  }
  return true
}

const findCard = (actionId) => {
  for (const message of state.messages) {
    const card = message.actions.find((item) => item.actionId === actionId)
    if (card) return card
  }
  return null
}

const settleCard = (card, status, message = null) => {
  card.status = status
  card.message = message
}

const confirmAction = async (actionId) => {
  const card = findCard(actionId)
  if (!card || card.busy || card.status !== 'pending') return
  card.busy = true
  try {
    const data = await AssistantService.confirmAction(actionId)
    settleCard(card, data?.status ?? 'done', null)
  } catch (error) {
    const status = error.details?.status
    if (status === 'pending') card.message = error.message
    else settleCard(card, status || 'failed', error.message || null)
  } finally {
    card.busy = false
  }
}

const cancelAction = async (actionId) => {
  const card = findCard(actionId)
  if (!card || card.busy || card.status !== 'pending') return
  card.busy = true
  try {
    await AssistantService.cancelAction(actionId)
    settleCard(card, 'cancelled')
  } catch (error) {
    settleCard(card, error.details?.status || 'failed', error.message || null)
  } finally {
    card.busy = false
  }
}

const newConversation = async () => {
  if (state.busy) return
  stop()
  state.busy = true
  try {
    await AssistantService.newConversation()
    state.messages = []
    state.error = ''
    state.view = 'chat'
    state.historyLoaded = true
  } catch (error) {
    state.error = error.message || 'Không tạo được cuộc trò chuyện mới.'
  } finally {
    state.busy = false
  }
}

const clearHistory = async () => {
  if (state.busy) return
  stop()
  state.busy = true
  try {
    await AssistantService.clearHistory()
    state.messages = []
    state.conversations = []
    state.error = ''
    state.historyLoaded = true
  } catch (error) {
    state.error = error.message || 'Không xóa được lịch sử.'
  } finally {
    state.busy = false
  }
}

const showChat = () => {
  state.view = 'chat'
}

const showHistory = async () => {
  if (state.streaming) return
  state.view = 'history'
  state.loadingConversations = true
  state.error = ''
  try {
    const data = await AssistantService.listConversations()
    state.conversations = data?.conversations ?? []
  } catch (error) {
    state.error = error.message || 'Không tải được lịch sử trò chuyện.'
  } finally {
    state.loadingConversations = false
  }
}

const openConversation = async (id) => {
  if (state.busy || state.streaming) return
  state.busy = true
  state.error = ''
  try {
    const data = await AssistantService.openConversation(id)
    state.messages = (data?.messages ?? []).map(toMessage)
    state.historyLoaded = true
    state.view = 'chat'
  } catch (error) {
    state.error = error.message || 'Không mở được cuộc trò chuyện.'
  } finally {
    state.busy = false
  }
}

const deleteConversation = async (id) => {
  if (state.busy) return
  state.busy = true
  state.error = ''
  try {
    const data = await AssistantService.deleteConversation(id)
    state.conversations = state.conversations.filter((item) => item.id !== id)
    if (data?.current) state.messages = []
  } catch (error) {
    state.error = error.message || 'Không xóa được cuộc trò chuyện.'
  } finally {
    state.busy = false
  }
}

/** Test hook. */
export const resetAssistantState = () => {
  controller?.abort()
  originElement = null
  Object.assign(state, {
    status: null, statusPromise: null, open: false, pageOverride: null, messages: [], historyLoaded: false,
    loadingHistory: false, streaming: false, activity: null, error: '', busy: false,
    view: 'chat', conversations: [], loadingConversations: false,
  })
}

export function useAssistant() {
  return {
    state,
    welcome: WELCOME,
    available: computed(() => Boolean(state.status?.available)),
    voiceEnabled: computed(() => Boolean(state.status?.voice)),
    loadStatus,
    loadHistory,
    openAssistant,
    closeAssistant,
    sendMessage,
    stop,
    confirmAction,
    cancelAction,
    newConversation,
    clearHistory,
    showChat,
    showHistory,
    openConversation,
    deleteConversation,
  }
}

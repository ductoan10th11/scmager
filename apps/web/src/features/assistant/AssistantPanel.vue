<script setup>
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useRoute } from 'vue-router'
import { ArrowUp, History, Loader2, Mic, SquarePen, Square, Trash2, X } from 'lucide-vue-next'
import { Button } from '@/components/ui/button'
import AssistantActionCard from './AssistantActionCard.vue'
import AssistantRichText from './AssistantRichText.vue'
import { AssistantService } from './assistant.service'
import { assistantOrigin, useAssistant } from './useAssistant'
import { useAssistantWindow } from './useAssistantWindow'
import { isVoiceSupported, useVoiceRecorder } from './useVoiceRecorder'

const route = useRoute()
const assistant = useAssistant()
const { state } = assistant

const input = ref('')
const inputRef = ref(null)
const scroller = ref(null)
const confirmClear = ref(false)
const confirmDeleteId = ref(null)
const transcribing = ref(false)
const voiceError = ref('')
let transcribeController = null

/** `{route, params}` of the page: the button that opened the panel, else the current route (ids only). */
const pageContext = computed(() => {
  if (state.pageOverride) return state.pageOverride
  if (!route?.name) return null
  const params = {}
  for (const [key, value] of Object.entries(route.params ?? {})) {
    if (typeof value === 'string' && value) params[key] = value
  }
  return { route: String(route.name), params }
})

watch(() => route?.fullPath, () => { state.pageOverride = null })

const canSend = computed(() => !state.streaming && !transcribing.value && Boolean(input.value.trim()))
const showVoice = computed(() => assistant.voiceEnabled.value && isVoiceSupported())
const lastMessage = computed(() => state.messages[state.messages.length - 1])
const thinking = computed(() => state.streaming && (Boolean(state.activity) || (lastMessage.value?.role === 'assistant' && !lastMessage.value.content)))

const scrollToBottom = () => nextTick(() => {
  const element = scroller.value
  if (element) element.scrollTop = element.scrollHeight
})

watch(() => [state.messages.length, lastMessage.value?.content, lastMessage.value?.actions?.length, state.open], scrollToBottom)

/** One line by default; grows with the text up to 160px. */
const autoGrow = () => {
  const element = inputRef.value
  if (!element) return
  element.style.height = 'auto'
  element.style.height = `${Math.min(element.scrollHeight, 160)}px`
}

watch(input, () => nextTick(autoGrow))

const send = async () => {
  if (!canSend.value) return
  const text = input.value
  input.value = ''
  await assistant.sendMessage(text, pageContext.value)
}

const toggleHistory = () => {
  confirmClear.value = false
  confirmDeleteId.value = null
  if (state.view === 'history') assistant.showChat()
  else void assistant.showHistory()
}

const startNew = () => {
  confirmClear.value = false
  confirmDeleteId.value = null
  void assistant.newConversation()
}

const doDelete = async (id) => {
  await assistant.deleteConversation(id)
  confirmDeleteId.value = null
}

const dayKey = (date) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Ho_Chi_Minh' }).format(date)
const whenLabel = (value) => {
  if (!value) return ''
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return ''
  const today = new Date()
  const yesterday = new Date(today.getTime() - 86400000)
  const time = new Intl.DateTimeFormat('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh', hour: '2-digit', minute: '2-digit' }).format(date)
  if (dayKey(date) === dayKey(today)) return `Hôm nay, ${time}`
  if (dayKey(date) === dayKey(yesterday)) return `Hôm qua, ${time}`
  const [year, month, day] = dayKey(date).split('-')
  const sameYear = year === dayKey(today).slice(0, 4)
  return `${day}/${month}${sameYear ? '' : `/${year}`}, ${time}`
}

const onKeydown = (event) => {
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
    event.preventDefault()
    void send()
  }
}

const transcribe = async (blob, durationMs) => {
  transcribing.value = true
  voiceError.value = ''
  transcribeController = new AbortController()
  try {
    const text = (await AssistantService.transcribe(blob, durationMs, transcribeController.signal)).trim()
    if (!text) {
      voiceError.value = 'Không nhận ra lời nói. Hãy thử lại.'
      return
    }
    // Filled in for review: the user still presses "Gửi".
    input.value = input.value.trim() ? `${input.value.trim()} ${text}` : text
    await nextTick()
    inputRef.value?.focus()
  } catch (error) {
    if (error?.name !== 'AbortError') voiceError.value = error.message || 'Không chuyển được giọng nói thành chữ.'
  } finally {
    transcribing.value = false
    transcribeController = null
  }
}

const recorder = useVoiceRecorder({
  onRecorded: (blob, durationMs) => { void transcribe(blob, durationMs) },
  onError: (message) => { voiceError.value = message },
})

const toggleRecording = () => {
  voiceError.value = ''
  if (transcribing.value || state.streaming) return
  void recorder.toggle()
}

const recordingLabel = computed(() => {
  const seconds = Math.floor(recorder.elapsedMs.value / 1000)
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
})

const askClear = () => { confirmClear.value = true }
const doClear = async () => {
  await assistant.clearHistory()
  confirmClear.value = false
  assistant.showChat()
}

const close = () => {
  if (recorder.recording.value) recorder.stop()
  assistant.closeAssistant()
}

const closeHistory = () => {
  confirmClear.value = false
  confirmDeleteId.value = null
  assistant.showChat()
}

const onEscape = (event) => {
  if (event.key !== 'Escape' || !state.open) return
  // The history dialog closes first, then the window.
  if (state.view === 'history') closeHistory()
  else close()
}

const win = useAssistantWindow({
  isOpen: () => state.open,
  onOutside: close,
  getOrigin: assistantOrigin,
})

// Placed before the window renders, so it grows out of the button at its final spot.
const mounted = ref(false)
watch(() => state.open, (open) => {
  if (!open) return
  win.place()
  mounted.value = true
}, { immediate: true, flush: 'sync' })

const windowStyle = computed(() => ({
  left: `${win.geometry.x}px`,
  top: `${win.geometry.y}px`,
  width: `${win.geometry.width}px`,
  height: `${win.geometry.height}px`,
}))

const setWindowRef = (element) => win.setElement(element)

const RESIZE_HANDLES = [
  { edge: 'left', class: 'inset-y-0 left-0 w-1.5 cursor-ew-resize' },
  { edge: 'right', class: 'inset-y-0 right-0 w-1.5 cursor-ew-resize' },
  { edge: 'bottom', class: 'inset-x-0 bottom-0 h-1.5 cursor-ns-resize' },
  { edge: 'bottom-left', class: 'bottom-0 left-0 h-4 w-4 cursor-nesw-resize' },
  { edge: 'bottom-right', class: 'bottom-0 right-0 h-4 w-4 cursor-nwse-resize' },
]

onMounted(() => window.addEventListener('keydown', onEscape))
onBeforeUnmount(() => {
  window.removeEventListener('keydown', onEscape)
  transcribeController?.abort()
})
</script>

<template>
  <Transition :css="false" @enter="win.onEnter" @leave="win.onLeave">
    <!-- Kept mounted after the first opening (v-show): reopening re-renders nothing, so the animation starts at once. -->
    <aside
      v-if="mounted"
      v-show="state.open"
      :ref="setWindowRef"
      class="fixed z-[80] flex flex-col overflow-hidden rounded-2xl border border-zinc-200 bg-white shadow-[0_24px_64px_-16px_rgba(0,0,0,0.35)]"
      :style="windowStyle"
      role="dialog"
      aria-label="Trợ lý eWork"
      data-testid="assistant-panel"
    >
      <!-- Resize: left, right and bottom edges, and both bottom corners. -->
      <div
        v-for="handle in RESIZE_HANDLES"
        :key="handle.edge"
        :class="['absolute z-20 touch-none', handle.class]"
        :data-testid="`assistant-resize-${handle.edge}`"
        aria-hidden="true"
        @pointerdown="win.onResizeStart(handle.edge, $event)"
        @pointermove="win.onResizeMove"
        @pointerup="win.onResizeEnd"
        @pointercancel="win.onResizeEnd"
      />
      <header
        class="flex h-14 shrink-0 cursor-move touch-none select-none items-center justify-between gap-2 border-b border-zinc-100 px-4"
        data-testid="assistant-drag-handle"
        @pointerdown="win.onDragStart"
        @pointermove="win.onDragMove"
        @pointerup="win.onDragEnd"
        @pointercancel="win.onDragEnd"
      >
        <div class="min-w-0">
          <h2 class="truncate text-sm font-bold text-zinc-900">Trợ lý eWork</h2>
          <p class="truncate text-[11px] font-medium text-zinc-500" data-testid="assistant-subtitle">Giúp bạn tìm văn bản, theo dõi công việc và hạn xử lý</p>
        </div>
        <div class="flex shrink-0 items-center gap-1">
          <button type="button" class="flex h-8 w-8 items-center justify-center rounded-full text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900 disabled:opacity-40" title="Cuộc trò chuyện mới" aria-label="Cuộc trò chuyện mới" :disabled="state.busy || state.streaming" data-testid="assistant-new" @click="startNew">
            <SquarePen class="h-4 w-4" />
          </button>
          <button
            type="button"
            class="flex h-8 w-8 items-center justify-center rounded-full hover:bg-zinc-100 hover:text-zinc-900 disabled:opacity-40"
            :class="state.view === 'history' ? 'bg-zinc-100 text-zinc-900' : 'text-zinc-500'"
            title="Lịch sử trò chuyện"
            aria-label="Lịch sử trò chuyện"
            :aria-pressed="state.view === 'history'"
            :disabled="state.streaming"
            data-testid="assistant-history"
            @click="toggleHistory"
          >
            <History class="h-4 w-4" />
          </button>
          <button type="button" class="flex h-8 w-8 items-center justify-center rounded-full text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900" aria-label="Đóng trợ lý" data-testid="assistant-close" @click="close">
            <X class="h-4 w-4" />
          </button>
        </div>
      </header>

      <div ref="scroller" class="min-h-0 flex-1 space-y-4 overflow-y-auto px-4 py-4" data-testid="assistant-messages">
        <div v-if="state.loadingHistory" class="space-y-3">
          <div v-for="index in 3" :key="index" class="h-12 animate-pulse rounded-xl bg-zinc-100" />
        </div>
        <template v-else>
          <div v-if="!state.messages.length" class="text-sm leading-6 text-zinc-700" data-testid="assistant-welcome">
            {{ assistant.welcome }}
          </div>
          <div v-for="message in state.messages" :key="message.id" :class="message.role === 'user' ? 'flex justify-end' : 'space-y-2'" data-testid="assistant-message" :data-role="message.role">
            <p v-if="message.role === 'user'" class="max-w-[85%] whitespace-pre-wrap break-words rounded-2xl rounded-br-md bg-indigo-600 px-3.5 py-2 text-sm leading-6 text-white">{{ message.content }}</p>
            <template v-else>
              <div v-if="message.content" class="text-zinc-900" data-testid="assistant-answer">
                <AssistantRichText :text="message.content" />
              </div>
              <AssistantActionCard
                v-for="card in message.actions"
                :key="card.actionId"
                :card="card"
                @confirm="assistant.confirmAction"
                @cancel="assistant.cancelAction"
              />
              <p v-if="message.stopped" class="text-[11px] font-medium text-zinc-400">Đã dừng.</p>
              <p v-if="message.error" class="rounded-lg bg-rose-50 px-3 py-2 text-xs font-medium text-rose-700" data-testid="assistant-message-error">{{ message.error }}</p>
            </template>
          </div>
          <p v-if="thinking" class="assistant-thinking text-sm font-medium" data-testid="assistant-activity">Đang suy nghĩ...</p>
        </template>
        <p v-if="state.error" class="rounded-lg bg-rose-50 px-3 py-2 text-xs font-medium text-rose-700">{{ state.error }}</p>
      </div>

      <footer class="shrink-0 px-3 pb-3 pt-2">
        <p v-if="recorder.recording.value" class="mb-1.5 flex items-center gap-2 text-xs font-semibold text-rose-600" data-testid="assistant-recording">
          <span class="h-2 w-2 animate-pulse rounded-full bg-rose-500" />
          Đang ghi âm {{ recordingLabel }} · bấm nút micro để dừng
        </p>
        <p v-else-if="transcribing" class="mb-1.5 flex items-center gap-2 text-xs font-medium text-zinc-500" data-testid="assistant-transcribing">
          <Loader2 class="h-3.5 w-3.5 animate-spin" /> Đang chuyển giọng nói thành chữ…
        </p>
        <p v-if="voiceError" class="mb-1.5 text-xs font-medium text-rose-600" data-testid="assistant-voice-error">{{ voiceError }}</p>
        <div class="flex items-end gap-1 rounded-3xl border border-zinc-200 bg-white p-1.5 shadow-sm focus-within:border-indigo-300">
          <textarea
            ref="inputRef"
            v-model="input"
            rows="1"
            maxlength="4000"
            class="block h-9 max-h-40 min-w-0 flex-1 resize-none bg-transparent px-3 py-2 text-sm leading-5 text-zinc-900 outline-none placeholder:text-zinc-400"
            placeholder="Hỏi trợ lý"
            data-testid="assistant-input"
            @keydown="onKeydown"
          />
          <button
            v-if="showVoice"
            type="button"
            class="flex h-9 w-9 shrink-0 items-center justify-center rounded-full transition-colors disabled:opacity-40"
            :class="recorder.recording.value ? 'bg-rose-600 text-white hover:bg-rose-700' : 'text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900'"
            :title="recorder.recording.value ? 'Dừng ghi âm' : 'Nói thay vì gõ'"
            :aria-label="recorder.recording.value ? 'Dừng ghi âm' : 'Ghi âm'"
            :disabled="transcribing || state.streaming"
            data-testid="assistant-mic"
            @click="toggleRecording"
          >
            <Square v-if="recorder.recording.value" class="h-3.5 w-3.5 fill-current" />
            <Mic v-else class="h-4 w-4" />
          </button>
          <button
            v-if="state.streaming"
            type="button"
            class="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-zinc-900 text-white hover:bg-zinc-800"
            title="Dừng"
            aria-label="Dừng"
            data-testid="assistant-stop"
            @click="assistant.stop()"
          >
            <Square class="h-3 w-3 fill-current" />
          </button>
          <button
            v-else
            type="button"
            class="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-indigo-600 text-white hover:bg-indigo-700 disabled:opacity-40"
            aria-label="Gửi"
            :disabled="!canSend"
            data-testid="assistant-send"
            @click="send"
          >
            <ArrowUp class="h-[18px] w-[18px]" stroke-width="2.25" />
          </button>
        </div>
      </footer>

      <!-- History: a dialog over the chat, inside the window. -->
      <Transition
        enter-active-class="transition duration-150 ease-out"
        enter-from-class="opacity-0"
        leave-active-class="transition duration-100 ease-in"
        leave-to-class="opacity-0"
      >
        <div
          v-if="state.view === 'history'"
          class="absolute inset-0 z-30 flex items-center justify-center bg-zinc-900/25 p-4"
          data-testid="assistant-history-backdrop"
          @click.self="closeHistory"
        >
          <section
            class="flex max-h-full w-full max-w-md flex-col overflow-hidden rounded-2xl border border-zinc-200 bg-white shadow-2xl"
            role="dialog"
            aria-label="Lịch sử trò chuyện"
            data-testid="assistant-history-dialog"
          >
            <div class="flex shrink-0 items-center justify-between gap-2 border-b border-zinc-100 px-4 py-3">
              <div class="min-w-0">
                <h3 class="truncate text-sm font-bold text-zinc-900">Lịch sử trò chuyện</h3>
                <p class="truncate text-[11px] font-medium text-zinc-500">Chọn một cuộc trò chuyện để xem lại</p>
              </div>
              <button type="button" class="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900" aria-label="Đóng lịch sử" data-testid="assistant-history-close" @click="closeHistory">
                <X class="h-4 w-4" />
              </button>
            </div>
            <div class="min-h-0 flex-1 overflow-y-auto px-2 py-2" data-testid="assistant-conversations">
              <div v-if="state.loadingConversations" class="space-y-2 px-2 py-2">
                <div v-for="index in 4" :key="index" class="h-12 animate-pulse rounded-xl bg-zinc-100" />
              </div>
              <template v-else>
                <p v-if="!state.conversations.length" class="px-3 py-10 text-center text-sm text-zinc-500" data-testid="assistant-conversations-empty">Chưa có cuộc trò chuyện nào.</p>
                <ul v-else class="space-y-0.5">
                  <li v-for="item in state.conversations" :key="item.id" class="group relative" data-testid="assistant-conversation">
                    <div v-if="confirmDeleteId === item.id" class="flex items-center justify-between gap-2 rounded-xl bg-rose-50 px-3 py-2.5 text-xs text-rose-800">
                      <span class="truncate">Xóa cuộc trò chuyện này?</span>
                      <span class="flex shrink-0 gap-1.5">
                        <Button variant="outline" size="sm" class="h-7 rounded-full px-3 text-xs" @click="confirmDeleteId = null">Thôi</Button>
                        <Button size="sm" class="h-7 rounded-full bg-rose-600 px-3 text-xs text-white hover:bg-rose-700" :disabled="state.busy" data-testid="assistant-conversation-delete-confirm" @click="doDelete(item.id)">Xóa</Button>
                      </span>
                    </div>
                    <template v-else>
                      <button
                        type="button"
                        class="flex w-full flex-col items-start gap-0.5 rounded-xl px-3 py-2.5 pr-11 text-left hover:bg-zinc-50 disabled:opacity-50"
                        :class="item.current ? 'bg-zinc-50' : ''"
                        :disabled="state.busy"
                        data-testid="assistant-conversation-open"
                        @click="assistant.openConversation(item.id)"
                      >
                        <span class="w-full truncate text-sm font-medium text-zinc-900">{{ item.title }}</span>
                        <span class="text-[11px] text-zinc-500">{{ whenLabel(item.lastMessageAt) }}<template v-if="item.current"> · Đang mở</template></span>
                      </button>
                      <button
                        type="button"
                        class="absolute right-2 top-1/2 flex h-7 w-7 -translate-y-1/2 items-center justify-center rounded-full text-zinc-400 opacity-100 hover:bg-white hover:text-rose-600 sm:opacity-0 sm:group-hover:opacity-100 sm:focus:opacity-100"
                        title="Xóa cuộc trò chuyện"
                        aria-label="Xóa cuộc trò chuyện"
                        data-testid="assistant-conversation-delete"
                        @click="confirmDeleteId = item.id"
                      >
                        <Trash2 class="h-3.5 w-3.5" />
                      </button>
                    </template>
                  </li>
                </ul>
                <div v-if="state.conversations.length" class="px-3 pb-2 pt-4">
                  <div v-if="confirmClear" class="flex items-center justify-between gap-2 rounded-xl bg-rose-50 px-3 py-2 text-xs text-rose-800">
                    <span>Xóa toàn bộ lịch sử trò chuyện?</span>
                    <span class="flex gap-1.5">
                      <Button variant="outline" size="sm" class="h-7 rounded-full px-3 text-xs" @click="confirmClear = false">Thôi</Button>
                      <Button size="sm" class="h-7 rounded-full bg-rose-600 px-3 text-xs text-white hover:bg-rose-700" :disabled="state.busy" data-testid="assistant-clear-confirm" @click="doClear">Xóa</Button>
                    </span>
                  </div>
                  <button v-else type="button" class="text-xs font-medium text-zinc-500 hover:text-rose-600" data-testid="assistant-clear" @click="askClear">Xóa toàn bộ lịch sử</button>
                </div>
              </template>
              <p v-if="state.error" class="mx-2 mt-2 rounded-lg bg-rose-50 px-3 py-2 text-xs font-medium text-rose-700">{{ state.error }}</p>
            </div>
          </section>
        </div>
      </Transition>
    </aside>
  </Transition>
</template>

<style scoped>
/* "Đang suy nghĩ...": a highlight that sweeps across the letters, left to right. */
.assistant-thinking {
  width: fit-content;
  background: linear-gradient(90deg, #a1a1aa 0%, #a1a1aa 35%, #27272a 50%, #a1a1aa 65%, #a1a1aa 100%);
  background-size: 200% 100%;
  -webkit-background-clip: text;
  background-clip: text;
  color: transparent;
  animation: assistant-thinking-sweep 1.6s linear infinite;
}

@keyframes assistant-thinking-sweep {
  from { background-position: 100% 0; }
  to { background-position: -100% 0; }
}

@media (prefers-reduced-motion: reduce) {
  .assistant-thinking { animation: none; color: #71717a; background: none; }
}
</style>

<style>
/* Set by useAssistantWindow only while the window grows or shrinks (see there). */
html.assistant-animating *:not([data-testid='assistant-panel'] *) {
  -webkit-backdrop-filter: none !important;
  backdrop-filter: none !important;
}
</style>

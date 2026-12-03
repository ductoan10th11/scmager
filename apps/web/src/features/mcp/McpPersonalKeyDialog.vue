<script setup>
// Story 8.17: create a personal MCP key and show the Claude Code command and
// the Claude Desktop config ONCE. The key lives only in `result` while the
// dialog is open; closing clears it (and the password) from memory and DOM.
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { AlertTriangle, CheckCircle2, Copy, Eye, EyeOff, KeyRound, Loader2 } from 'lucide-vue-next'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { McpConnectionService } from './services/mcp-connection.service'
import { formatDate } from './mcp-format'
import {
  CLAUDE_DESKTOP_CONFIG_PATHS,
  claudeCodeCommand,
  claudeDesktopConfig,
  isSafeKeyPayload,
} from './personal-key-commands'

const props = defineProps({
  open: { type: Boolean, default: false },
  /** Current personal key (`GET /mine` → `personalKey`), replaced by the new one. */
  connection: { type: Object, default: null },
})
const emit = defineEmits(['update:open', 'created'])

const password = ref('')
const showPassword = ref(false)
const submitting = ref(false)
const formError = ref('')
const result = ref(null)
const copied = ref('')
const copyError = ref('')
let copiedTimer = null

const commands = computed(() => {
  const value = result.value
  if (!value || !isSafeKeyPayload(value.mcpUrl, value.key)) return null
  return {
    code: claudeCodeCommand(value.mcpUrl, value.key),
    desktop: claudeDesktopConfig(value.mcpUrl, value.key),
  }
})

const reset = () => {
  password.value = ''
  showPassword.value = false
  submitting.value = false
  formError.value = ''
  result.value = null
  copied.value = ''
  copyError.value = ''
  clearTimeout(copiedTimer)
}

watch(() => props.open, (open) => {
  if (!open) reset()
})

const close = () => emit('update:open', false)

const minutesFrom = (seconds) => Math.max(1, Math.ceil(Number(seconds) / 60))

const describeError = (error) => {
  switch (error?.code) {
    case 'INVALID_PASSWORD': {
      const remaining = Number(error?.details?.remainingAttempts)
      return Number.isFinite(remaining)
        ? `Mật khẩu không đúng. Bạn còn ${remaining} lần thử trước khi bị tạm khóa.`
        : 'Mật khẩu không đúng.'
    }
    case 'CONSENT_LOCKED': {
      const wait = error?.details?.retryAfterSeconds
      return `Bạn đã nhập sai mật khẩu quá nhiều lần. Hãy chờ khoảng ${wait ? minutesFrom(wait) : 15} phút rồi thử lại. Nếu không phải bạn thao tác, hãy đổi mật khẩu ngay.`
    }
    default:
      return error?.message || 'Không thể tạo key.'
  }
}

const submit = async () => {
  if (submitting.value) return
  if (!password.value) {
    formError.value = 'Vui lòng nhập mật khẩu để xác nhận.'
    return
  }
  submitting.value = true
  formError.value = ''
  try {
    const data = await McpConnectionService.createPersonalKey(password.value)
    password.value = ''
    result.value = data
    emit('created')
  } catch (error) {
    password.value = ''
    formError.value = describeError(error)
  } finally {
    submitting.value = false
  }
}

const copy = async (which) => {
  const text = which === 'code' ? commands.value?.code : which === 'desktop' ? commands.value?.desktop : result.value?.key
  if (!text) return
  copyError.value = ''
  try {
    await navigator.clipboard.writeText(text)
    copied.value = which
    clearTimeout(copiedTimer)
    copiedTimer = setTimeout(() => { copied.value = '' }, 2000)
  } catch {
    copyError.value = 'Trình duyệt không cho sao chép tự động. Hãy bôi đen và sao chép thủ công.'
  }
}

// While the key is shown, a click outside or Escape must not lose it by accident.
const keepOpenWhileShown = (event) => {
  if (result.value) event.preventDefault()
}

onBeforeUnmount(reset)
</script>

<template>
  <Dialog :open="open" @update:open="(value) => emit('update:open', value)">
    <DialogContent
      class="sm:max-w-[720px] max-h-[92vh] overflow-y-auto rounded-[24px]"
      @interact-outside="keepOpenWhileShown"
      @escape-key-down="keepOpenWhileShown"
    >
      <template v-if="!result">
        <DialogHeader data-testid="mcp-key-dialog">
          <DialogTitle class="flex items-center gap-2 text-lg font-bold text-zinc-900">
            <KeyRound class="w-5 h-5 text-violet-600" /> Tạo key cho Claude Code / Claude Desktop
          </DialogTitle>
          <DialogDescription class="text-sm font-medium text-zinc-500">
            Key cá nhân cho Claude Code (dòng lệnh) và Claude Desktop truy cập eWork bằng đúng quyền của bạn, hiệu lực 90 ngày.
          </DialogDescription>
        </DialogHeader>

        <ul class="list-disc pl-5 space-y-1.5 text-sm text-zinc-700" data-testid="mcp-key-explain">
          <li>Mỗi tài khoản có tối đa <b>một</b> khóa cá nhân: khóa mới <b>thay thế khóa cũ</b> (khóa cũ ngừng hoạt động ngay). Kết nối connector trên claude.ai / Claude Desktop, nếu có, vẫn giữ nguyên.</li>
          <li>Key chỉ hiện <b>một lần</b> ngay sau khi tạo. Ai có key là dùng được eWork với quyền của bạn, hãy giữ như mật khẩu.</li>
        </ul>

        <p v-if="connection" class="rounded-xl bg-amber-50 border border-amber-100 px-4 py-3 text-sm font-medium text-amber-800 flex items-start gap-2" data-testid="mcp-key-replace-warning">
          <AlertTriangle class="w-4 h-4 shrink-0 mt-0.5" />
          <span>Khóa cá nhân đang có (cấp {{ formatDate(connection.createdAt) }}, hết hạn {{ formatDate(connection.expiresAt) }}) sẽ bị thu hồi ngay khi tạo khóa mới.</span>
        </p>

        <form class="space-y-2" @submit.prevent="submit">
          <label for="mcp-key-password" class="text-sm font-medium text-zinc-900">Nhập lại mật khẩu eWork để xác nhận</label>
          <div class="relative">
            <input
              id="mcp-key-password"
              v-model="password"
              :type="showPassword ? 'text' : 'password'"
              name="password"
              autocomplete="current-password"
              autocapitalize="off"
              spellcheck="false"
              :disabled="submitting"
              :aria-invalid="formError ? 'true' : 'false'"
              data-testid="mcp-key-password"
              class="h-11 w-full rounded-full border border-zinc-300 bg-white pl-4 pr-12 text-base outline-none focus-visible:border-zinc-500 disabled:opacity-60 sm:text-sm"
            >
            <button
              type="button"
              class="absolute right-1 top-1/2 flex h-9 w-9 -translate-y-1/2 items-center justify-center rounded-full text-zinc-500 outline-none focus-visible:ring-2 focus-visible:ring-blue-500"
              :aria-label="showPassword ? 'Ẩn mật khẩu' : 'Hiện mật khẩu'"
              @click="showPassword = !showPassword"
            >
              <EyeOff v-if="showPassword" class="h-4 w-4" aria-hidden="true" />
              <Eye v-else class="h-4 w-4" aria-hidden="true" />
            </button>
          </div>
          <p v-if="formError" class="p-3 rounded-xl bg-rose-50 border border-rose-100 text-sm font-medium text-rose-600" role="alert" data-testid="mcp-key-error">{{ formError }}</p>
          <DialogFooter class="flex flex-col-reverse sm:flex-row sm:justify-end gap-2 pt-2">
            <Button type="button" variant="ghost" class="rounded-full font-bold min-h-11" :disabled="submitting" @click="close">Hủy</Button>
            <Button type="submit" class="rounded-full bg-zinc-900 text-white hover:bg-zinc-700 font-bold min-h-11" :disabled="submitting" data-testid="mcp-key-submit">
              <Loader2 v-if="submitting" class="mr-2 h-4 w-4 animate-spin" /> Tạo key
            </Button>
          </DialogFooter>
        </form>
      </template>

      <template v-else>
        <DialogHeader data-testid="mcp-key-result">
          <DialogTitle class="flex items-center gap-2 text-lg font-bold text-zinc-900">
            <CheckCircle2 class="w-5 h-5 text-emerald-600" /> Đã tạo key cá nhân
          </DialogTitle>
          <DialogDescription class="text-sm font-medium text-zinc-500">
            Key có hiệu lực tới {{ formatDate(result.expiresAt) }}.
          </DialogDescription>
        </DialogHeader>

        <div class="rounded-xl bg-rose-50 border border-rose-200 px-4 py-3 text-sm text-rose-800 flex items-start gap-2" role="alert" data-testid="mcp-key-once-warning">
          <AlertTriangle class="w-4 h-4 shrink-0 mt-0.5" />
          <span>
            <b>Key chỉ hiện một lần</b>, đến khi bạn đóng hộp thoại này; eWork không lưu và không hiện lại được.
            Hãy sao chép ngay và giữ như mật khẩu: không gửi qua chat, email, không đưa vào mã nguồn.
            Nếu nghi bị lộ, bấm <b>Thu hồi kết nối</b> trong tab MCP này rồi tạo key mới.
          </span>
        </div>

        <template v-if="commands">
          <section class="space-y-2" data-testid="mcp-key-claude-code">
            <h3 class="text-sm font-bold text-zinc-900">1. Claude Code (dòng lệnh)</h3>
            <p class="text-sm text-zinc-700">Chạy lệnh sau một lần trong Terminal (macOS, Linux), Command Prompt hoặc PowerShell (Windows):</p>
            <pre class="whitespace-pre-wrap break-all rounded-xl bg-zinc-900 text-zinc-100 p-3 text-xs font-mono" data-testid="mcp-key-code-command">{{ commands.code }}</pre>
            <Button class="rounded-full bg-zinc-900 text-white hover:bg-zinc-700 font-bold gap-2 min-h-11" data-testid="mcp-key-copy-code" @click="copy('code')">
              <CheckCircle2 v-if="copied === 'code'" class="w-4 h-4" />
              <Copy v-else class="w-4 h-4" />
              {{ copied === 'code' ? 'Đã sao chép' : 'Sao chép lệnh' }}
            </Button>
            <p class="text-xs text-zinc-500" data-testid="mcp-key-code-replace">
              Đã thêm <code>ework</code> từ key cũ thì chạy <code>claude mcp remove ework --scope user</code> trước, rồi chạy lại lệnh trên.
            </p>
            <p class="text-xs text-zinc-500">
              <code>--scope user</code>: dùng được ở mọi thư mục dự án. Kiểm tra bằng <code>claude mcp list</code>, hoặc gõ <code>/mcp</code> trong Claude Code.
              Lệnh này nằm trong lịch sử shell và key được lưu trong <code>~/.claude.json</code> của máy bạn.
            </p>
          </section>

          <section class="space-y-2" data-testid="mcp-key-claude-desktop">
            <h3 class="text-sm font-bold text-zinc-900">2. Claude Desktop</h3>
            <ol class="list-decimal pl-5 space-y-1.5 text-sm text-zinc-700">
              <li>Cần <b>Node.js 18 trở lên</b> trên máy (kiểm tra bằng <code>node -v</code>).</li>
              <li>
                Mở tệp cấu hình: trong Claude Desktop vào <b>Settings › Developer › Edit Config</b>, hoặc mở trực tiếp
                <span class="block">macOS: <code data-testid="mcp-key-path-macos">{{ CLAUDE_DESKTOP_CONFIG_PATHS.macos }}</code></span>
                <span class="block">Windows: <code data-testid="mcp-key-path-windows">{{ CLAUDE_DESKTOP_CONFIG_PATHS.windows }}</code></span>
              </li>
              <li>Dán nội dung dưới đây. Nếu tệp đã có mục <code>mcpServers</code>, chỉ thêm khối <code>"ework"</code> vào trong mục đó.</li>
            </ol>
            <pre class="whitespace-pre-wrap break-all rounded-xl bg-zinc-900 text-zinc-100 p-3 text-xs font-mono" data-testid="mcp-key-desktop-config">{{ commands.desktop }}</pre>
            <Button class="rounded-full bg-zinc-900 text-white hover:bg-zinc-700 font-bold gap-2 min-h-11" data-testid="mcp-key-copy-desktop" @click="copy('desktop')">
              <CheckCircle2 v-if="copied === 'desktop'" class="w-4 h-4" />
              <Copy v-else class="w-4 h-4" />
              {{ copied === 'desktop' ? 'Đã sao chép' : 'Sao chép cấu hình' }}
            </Button>
            <p class="text-xs text-zinc-500">Lưu tệp, rồi <b>thoát hẳn</b> Claude Desktop (cả biểu tượng ở thanh menu hoặc khay hệ thống) và mở lại.</p>
          </section>
        </template>

        <section v-else class="space-y-2" data-testid="mcp-key-raw">
          <p class="text-sm text-zinc-700">Không dựng được lệnh mẫu. Đây là key và URL MCP, hãy sao chép và cấu hình thủ công:</p>
          <pre class="whitespace-pre-wrap break-all rounded-xl bg-zinc-900 text-zinc-100 p-3 text-xs font-mono">{{ result.mcpUrl }}
{{ result.key }}</pre>
          <Button class="rounded-full font-bold gap-2 min-h-11" @click="copy('key')"><Copy class="w-4 h-4" /> Sao chép key</Button>
        </section>

        <p v-if="copyError" class="text-sm font-medium text-rose-600" data-testid="mcp-key-copy-error">{{ copyError }}</p>

        <DialogFooter class="flex sm:justify-end">
          <Button class="rounded-full font-bold min-h-11" variant="outline" data-testid="mcp-key-close" @click="close">Đã lưu xong, đóng (key sẽ không hiện lại)</Button>
        </DialogFooter>
      </template>
    </DialogContent>
  </Dialog>
</template>

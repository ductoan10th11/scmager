<script setup>
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import {
  AlertCircle,
  AlertTriangle,
  Bot,
  CheckCircle2,
  Copy,
  Info,
  KeyRound,
  Link2,
  Loader2,
  RefreshCw,
  ShieldOff,
  Unplug,
} from 'lucide-vue-next'
import { useAuth } from '@/features/auth/composables/useAuth'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import McpCallHistory from './McpCallHistory.vue'
import McpAdminSection from './McpAdminSection.vue'
import McpPersonalKeyDialog from './McpPersonalKeyDialog.vue'
import { McpConnectionService } from './services/mcp-connection.service'
import { formatDate, formatRelative } from './mcp-format'

const { user } = useAuth()

const loading = ref(true)
const loadError = ref('')
const view = ref(null)

const copied = ref(false)
const copyError = ref('')
let copiedTimer = null

const revokeOpen = ref(false)
const revoking = ref(false)
const revokeError = ref('')
const notice = ref('')
const historyKey = ref(0)

const isAdmin = computed(() => user.value?.role?.code === 'ADMIN' || view.value?.reason === 'ROLE_NOT_ALLOWED')
const eligible = computed(() => view.value?.eligible === true)
const connection = computed(() => view.value?.connection ?? null)
const orgEnabled = computed(() => view.value?.organization?.mcpEnabled === true)
// Story 8.17: a user holds at most one OAuth connection AND one personal key;
// each is shown and revoked on its own.
const personalKey = computed(() => view.value?.personalKey ?? null)
const connectionEntries = computed(() => [
  {
    kind: 'OAUTH',
    title: 'Connector Claude (claude.ai, Claude Desktop)',
    grant: connection.value,
    empty: 'Chưa có kết nối connector nào đang hoạt động.',
    ids: { box: 'mcp-connection', empty: 'mcp-no-connection', revoke: 'mcp-revoke' },
  },
  {
    kind: 'PERSONAL_KEY',
    title: 'Khóa cá nhân (Claude Code, Claude Desktop)',
    grant: personalKey.value,
    empty: 'Chưa có khóa cá nhân nào đang hoạt động.',
    ids: { box: 'mcp-key-connection', empty: 'mcp-key-no-connection', revoke: 'mcp-key-revoke' },
  },
])
const revokeKind = ref('OAUTH')
const isPersonalKey = computed(() => revokeKind.value === 'PERSONAL_KEY')
const keyOpen = ref(false)
const canCreateKey = computed(() => view.value?.canUse === true && Boolean(view.value?.mcpUrl))

const onKeyCreated = async () => {
  notice.value = ''
  historyKey.value += 1
  await load()
}

const load = async () => {
  loading.value = true
  loadError.value = ''
  try {
    view.value = await McpConnectionService.getMine()
  } catch (error) {
    loadError.value = error.message || 'Không thể tải thông tin kết nối MCP.'
  } finally {
    loading.value = false
  }
}

const copyUrl = async () => {
  const url = view.value?.mcpUrl
  if (!url) return
  copyError.value = ''
  try {
    await navigator.clipboard.writeText(url)
    copied.value = true
    clearTimeout(copiedTimer)
    copiedTimer = setTimeout(() => { copied.value = false }, 2000)
  } catch {
    copyError.value = 'Trình duyệt không cho sao chép tự động. Hãy chọn và sao chép URL thủ công.'
  }
}

const openRevoke = (kind = 'OAUTH') => {
  revokeKind.value = kind
  revokeError.value = ''
  revokeOpen.value = true
}

const confirmRevoke = async () => {
  revoking.value = true
  revokeError.value = ''
  try {
    await McpConnectionService.revokeMine(revokeKind.value)
    revokeOpen.value = false
    notice.value = isPersonalKey.value
      ? 'Đã thu hồi khóa cá nhân. Claude Code / Claude Desktop dùng khóa này sẽ bị từ chối ngay.'
      : 'Đã thu hồi kết nối. Lần gọi tiếp theo của Claude sẽ bị từ chối và Claude sẽ hiện nút Reconnect.'
    historyKey.value += 1
    await load()
  } catch (error) {
    if (error.code === 'MCP_CONNECTION_NOT_FOUND') {
      revokeOpen.value = false
      notice.value = 'Kết nối đã không còn hoạt động.'
      await load()
    } else {
      revokeError.value = error.message || 'Không thể thu hồi kết nối.'
    }
  } finally {
    revoking.value = false
  }
}

onMounted(load)
onBeforeUnmount(() => clearTimeout(copiedTimer))
</script>

<template>
  <div class="flex flex-col gap-4" data-testid="mcp-tab">
    <div v-if="loading && !view" class="bg-white border border-zinc-200/70 rounded-[32px] p-6 shadow-sm flex items-center gap-3 text-sm font-medium text-zinc-500" data-testid="mcp-loading" role="status">
      <Loader2 class="w-5 h-5 animate-spin" /> Đang tải thông tin kết nối MCP…
    </div>

    <div v-else-if="loadError && !view" class="bg-white border border-rose-100 rounded-[32px] p-6 shadow-sm flex flex-col sm:flex-row sm:items-center gap-3" data-testid="mcp-error" role="alert">
      <div class="flex items-start gap-2 text-sm font-medium text-rose-600 flex-1">
        <AlertCircle class="w-5 h-5 shrink-0" />
        <span>{{ loadError }}</span>
      </div>
      <Button variant="outline" class="rounded-full font-bold gap-2 min-h-11" @click="load">
        <RefreshCw class="w-4 h-4" /> Thử lại
      </Button>
    </div>

    <template v-else-if="view">
      <!-- ADMIN / no organization: explanation only, no URL (8.11 AC4) -->
      <article v-if="!eligible" class="bg-white border border-zinc-200/70 rounded-[32px] p-6 shadow-sm" data-testid="mcp-ineligible">
        <div class="flex items-start gap-3">
          <div class="h-10 w-10 rounded-xl bg-zinc-100 text-zinc-600 flex items-center justify-center shrink-0">
            <ShieldOff class="w-5 h-5" />
          </div>
          <div class="min-w-0">
            <h2 class="font-bold text-zinc-900">Tài khoản này không kết nối được Claude</h2>
            <p class="text-sm text-zinc-600 font-medium mt-1" data-testid="mcp-reason">{{ view.reasonMessage }}</p>
            <p class="text-sm text-zinc-500 mt-2">
              Kết nối Claude (MCP) chỉ dành cho cán bộ thuộc một tổ chức, không dành cho tài khoản quản trị. Claude chỉ làm được những việc mà chính tài khoản đó được phép trên eWork.
            </p>
          </div>
        </div>
      </article>

      <template v-else>
        <article class="bg-white border border-zinc-200/70 rounded-[32px] p-5 sm:p-6 shadow-sm flex flex-col gap-5">
          <div class="flex flex-col sm:flex-row sm:items-start justify-between gap-3">
            <div class="flex items-start gap-3 min-w-0">
              <div class="h-10 w-10 rounded-xl bg-violet-50 text-violet-600 flex items-center justify-center shrink-0">
                <Bot class="w-5 h-5" />
              </div>
              <div class="min-w-0">
                <h2 class="font-bold text-zinc-900">Kết nối Claude</h2>
                <p class="text-sm text-zinc-500 font-medium mt-1">Cho Claude Desktop hoặc claude.ai đọc và thao tác dữ liệu eWork trong đúng quyền của bạn.</p>
              </div>
            </div>
            <span
              class="inline-flex w-fit items-center gap-1.5 rounded-full px-3 py-1 text-xs font-bold"
              :class="orgEnabled ? 'bg-emerald-50 text-emerald-700' : 'bg-amber-50 text-amber-700'"
              data-testid="mcp-org-status"
            >
              <CheckCircle2 v-if="orgEnabled" class="w-3.5 h-3.5" />
              <AlertTriangle v-else class="w-3.5 h-3.5" />
              {{ view.organization?.name || 'Tổ chức' }}: {{ orgEnabled ? 'đã bật MCP' : 'chưa bật MCP' }}
            </span>
          </div>

          <p v-if="!view.canUse" class="rounded-xl bg-amber-50 border border-amber-100 px-4 py-3 text-sm font-medium text-amber-800 flex items-start gap-2" data-testid="mcp-unavailable" role="status">
            <AlertTriangle class="w-4 h-4 shrink-0 mt-0.5" />
            <span>{{ view.reasonMessage }}</span>
          </p>

          <div class="space-y-2">
            <label for="mcp-url" class="text-xs font-bold text-zinc-500 uppercase tracking-wider">URL MCP</label>
            <div v-if="view.mcpUrl" class="flex flex-col sm:flex-row gap-2">
              <input
                id="mcp-url"
                :value="view.mcpUrl"
                readonly
                class="h-11 w-full min-w-0 rounded-full border border-zinc-200 bg-zinc-50 px-4 font-mono text-sm text-zinc-800 focus:outline-none focus:ring-2 focus:ring-indigo-200"
                data-testid="mcp-url"
                @focus="$event.target.select()"
              >
              <Button class="rounded-full bg-zinc-900 text-white hover:bg-zinc-700 font-bold gap-2 min-h-11 shrink-0" data-testid="mcp-copy" @click="copyUrl">
                <CheckCircle2 v-if="copied" class="w-4 h-4" />
                <Copy v-else class="w-4 h-4" />
                {{ copied ? 'Đã sao chép' : 'Sao chép' }}
              </Button>
            </div>
            <p v-else class="text-sm font-medium text-zinc-500" data-testid="mcp-url-missing">Máy chủ chưa cấu hình địa chỉ công khai nên chưa có URL MCP. Liên hệ quản trị viên.</p>
            <p v-if="copyError" class="text-sm font-medium text-rose-600">{{ copyError }}</p>
          </div>

          <div class="grid grid-cols-1 lg:grid-cols-2 gap-4" data-testid="mcp-guide">
            <section class="rounded-2xl border border-zinc-100 bg-zinc-50/60 p-4">
              <h3 class="text-sm font-bold text-zinc-900">Claude Desktop hoặc claude.ai (tài khoản cá nhân)</h3>
              <ol class="mt-3 list-decimal pl-5 space-y-2 text-sm text-zinc-700">
                <li>Bấm <b>Sao chép</b> để lấy URL MCP ở trên.</li>
                <li>Trong Claude, mở <b>Settings › Connectors</b> (Cài đặt › Trình kết nối).</li>
                <li>Bấm <b>Add custom connector</b>, đặt tên (ví dụ “eWork”), dán URL MCP rồi bấm <b>Add</b>.</li>
                <li>Bấm <b>Connect</b> ở connector eWork. Claude mở trang eWork: đăng nhập nếu cần, kiểm tra thông tin, chọn thời hạn, nhập lại mật khẩu và bấm <b>Cho phép</b>.</li>
                <li>Quay lại Claude và hỏi thử: “Tôi là ai trên eWork?”.</li>
              </ol>
            </section>
            <section class="rounded-2xl border border-zinc-100 bg-zinc-50/60 p-4">
              <h3 class="text-sm font-bold text-zinc-900">Claude Team hoặc Enterprise</h3>
              <ol class="mt-3 list-decimal pl-5 space-y-2 text-sm text-zinc-700">
                <li>Chỉ <b>Owner</b> của tổ chức trên Claude thêm được connector: Owner vào <b>Organization settings › Connectors</b>, bấm <b>Add custom connector</b> và dán URL MCP này.</li>
                <li>Sau khi Owner đã thêm, bạn mở <b>Settings › Connectors</b>, tìm eWork và bấm <b>Connect</b>.</li>
                <li>Đăng nhập và đồng ý bằng <b>tài khoản eWork của chính bạn</b>. Mỗi người có kết nối riêng, Claude chỉ làm được việc trong quyền của người đó.</li>
              </ol>
            </section>
          </div>

          <section v-if="canCreateKey" class="rounded-2xl border border-violet-100 bg-violet-50/40 p-4 flex flex-col sm:flex-row sm:items-center gap-3" data-testid="mcp-key-section">
            <div class="min-w-0 flex-1">
              <h3 class="text-sm font-bold text-zinc-900">Claude Code (dòng lệnh) hoặc Claude Desktop dùng key cá nhân</h3>
              <p class="text-sm text-zinc-600 mt-1">
                Không cần thêm connector: tạo key rồi dán một lệnh vào Claude Code hoặc một đoạn cấu hình vào Claude Desktop. Key hiệu lực 90 ngày, chỉ hiện một lần; key mới thay key cũ, không ảnh hưởng kết nối connector.
              </p>
            </div>
            <Button class="rounded-full bg-violet-600 text-white hover:bg-violet-700 font-bold gap-2 min-h-11 shrink-0" data-testid="mcp-key-open" @click="keyOpen = true">
              <KeyRound class="w-4 h-4" /> Tạo key cho Claude Code / Claude Desktop
            </Button>
          </section>

          <p class="rounded-xl bg-sky-50 border border-sky-100 px-4 py-3 text-sm text-sky-800 flex items-start gap-2">
            <Info class="w-4 h-4 shrink-0 mt-0.5" />
            <span>
              Để các công cụ ghi dữ liệu ở chế độ <b>“Needs approval”</b> trong Claude để luôn được hỏi trước khi ghi.
              Mỗi tài khoản có tối đa một kết nối connector và một khóa cá nhân: cái mới cùng loại sẽ thay cái cũ; kết nối hết hạn sau tối đa 90 ngày.
            </span>
          </p>
        </article>

        <article class="bg-white border border-zinc-200/70 rounded-[32px] p-5 sm:p-6 shadow-sm" data-testid="mcp-connection-card">
          <div class="flex items-center gap-3">
            <div class="h-10 w-10 rounded-xl bg-indigo-50 text-indigo-600 flex items-center justify-center shrink-0">
              <Link2 class="w-5 h-5" />
            </div>
            <h2 class="font-bold text-zinc-900">Kết nối hiện tại</h2>
          </div>

          <p v-if="notice" class="mt-4 rounded-xl bg-emerald-50 border border-emerald-100 px-4 py-3 text-sm font-medium text-emerald-700" data-testid="mcp-notice" role="status">{{ notice }}</p>

          <section
            v-for="entry in connectionEntries"
            :key="entry.kind"
            class="mt-4 flex flex-col gap-3"
            :data-testid="`${entry.ids.box}-section`"
          >
            <h3 class="flex items-center gap-2 text-sm font-bold text-zinc-900">
              <KeyRound v-if="entry.kind === 'PERSONAL_KEY'" class="w-4 h-4 text-violet-600" />
              <Bot v-else class="w-4 h-4 text-indigo-600" />
              {{ entry.title }}
            </h3>
            <div v-if="entry.grant" class="flex flex-col gap-3" :data-testid="entry.ids.box">
              <dl class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 text-sm">
                <div class="rounded-xl bg-zinc-50 px-4 py-3">
                  <dt class="text-xs font-bold text-zinc-500 uppercase tracking-wider">Ứng dụng</dt>
                  <dd class="mt-1 font-bold text-zinc-900 break-words">{{ entry.grant.clientName || 'Không rõ tên' }}</dd>
                </div>
                <div class="rounded-xl bg-zinc-50 px-4 py-3">
                  <dt class="text-xs font-bold text-zinc-500 uppercase tracking-wider">Cấp ngày</dt>
                  <dd class="mt-1 font-bold text-zinc-900">{{ formatDate(entry.grant.createdAt) }}</dd>
                </div>
                <div class="rounded-xl bg-zinc-50 px-4 py-3">
                  <dt class="text-xs font-bold text-zinc-500 uppercase tracking-wider">Hết hạn</dt>
                  <dd class="mt-1 font-bold text-zinc-900">{{ formatDate(entry.grant.expiresAt) }}</dd>
                </div>
                <div class="rounded-xl bg-zinc-50 px-4 py-3">
                  <dt class="text-xs font-bold text-zinc-500 uppercase tracking-wider">Dùng lần cuối</dt>
                  <dd class="mt-1 font-bold text-zinc-900">{{ formatRelative(entry.grant.lastUsedAt) }}</dd>
                </div>
              </dl>
              <p v-if="entry.kind === 'PERSONAL_KEY'" class="text-sm text-zinc-600" data-testid="mcp-connection-key-note">
                Nếu khóa bị lộ hoặc không dùng nữa, hãy thu hồi: khóa ngừng hoạt động ngay, kết nối connector (nếu có) vẫn giữ nguyên.
              </p>
              <div>
                <Button
                  variant="outline"
                  class="rounded-full border-red-100 bg-red-50 text-red-600 hover:bg-red-100 hover:text-red-700 font-bold gap-2 min-h-11"
                  :data-testid="entry.ids.revoke"
                  @click="openRevoke(entry.kind)"
                >
                  <Unplug class="w-4 h-4" /> {{ entry.kind === 'PERSONAL_KEY' ? 'Thu hồi khóa cá nhân' : 'Thu hồi kết nối' }}
                </Button>
              </div>
            </div>
            <p v-else class="rounded-xl bg-zinc-50 px-4 py-3 text-sm font-medium text-zinc-600" :data-testid="entry.ids.empty">
              {{ entry.empty }}
            </p>
          </section>
        </article>

        <McpCallHistory :key="historyKey" />
      </template>

      <McpAdminSection v-if="isAdmin" />
    </template>

    <McpPersonalKeyDialog v-model:open="keyOpen" :connection="personalKey" @created="onKeyCreated" />

    <Dialog v-model:open="revokeOpen">
      <DialogContent class="sm:max-w-[440px] rounded-[24px]">
        <DialogHeader data-testid="mcp-revoke-dialog">
          <DialogTitle class="flex items-center gap-2 text-lg font-bold text-zinc-900">
            <Unplug class="w-5 h-5 text-red-600" /> {{ isPersonalKey ? 'Thu hồi khóa cá nhân?' : 'Thu hồi kết nối Claude?' }}
          </DialogTitle>
          <DialogDescription class="text-sm font-medium text-zinc-500">
            <template v-if="isPersonalKey">Khóa cá nhân sẽ ngừng hoạt động ngay (kết nối connector, nếu có, vẫn giữ). Muốn dùng lại, bạn tạo khóa mới trong tab này.</template>
            <template v-else>Claude sẽ không truy cập được eWork bằng kết nối này nữa. Muốn dùng lại, bạn bấm Connect trong Claude và đồng ý lại.</template>
          </DialogDescription>
        </DialogHeader>
        <p v-if="revokeError" class="p-3 rounded-xl bg-rose-50 border border-rose-100 text-sm font-medium text-rose-600" role="alert" data-testid="mcp-revoke-error">{{ revokeError }}</p>
        <DialogFooter class="flex flex-col-reverse sm:flex-row sm:justify-end gap-2">
          <Button variant="ghost" class="rounded-full font-bold min-h-11" :disabled="revoking" @click="revokeOpen = false">Hủy</Button>
          <Button class="rounded-full bg-red-600 hover:bg-red-700 text-white font-bold min-h-11" :disabled="revoking" data-testid="mcp-revoke-confirm" @click="confirmRevoke">
            <Loader2 v-if="revoking" class="mr-2 h-4 w-4 animate-spin" /> Thu hồi
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  </div>
</template>

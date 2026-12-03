<script setup>
import { computed, onMounted, ref } from 'vue'
import { AlertCircle, ChevronLeft, ChevronRight, Loader2, Power, RefreshCw, Unplug, Users } from 'lucide-vue-next'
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
import { REVOKE_REASON_LABELS, STATUS_LABELS, formatDate, formatRelative } from './mcp-format'

const PAGE_SIZE = 20
const STATUS_OPTIONS = [
  { value: 'ACTIVE', label: 'Đang hoạt động' },
  { value: 'REVOKED', label: 'Đã thu hồi' },
  { value: 'EXPIRED', label: 'Hết hạn' },
  { value: 'ALL', label: 'Tất cả' },
]

const organizations = ref([])
const selectedOrg = ref('')
const status = ref('ACTIVE')
const rows = ref([])
const pagination = ref({ page: 1, totalPages: 0, total: 0, hasMore: false })
const serverEnabled = ref(true)
const loading = ref(true)
const error = ref('')

const setting = ref(null)
const settingLoading = ref(false)
const settingError = ref('')
const toggling = ref(false)
const toggleOpen = ref(false)
const toggleMessage = ref('')

const revokeTarget = ref(null)
const revoking = ref(false)
const revokeError = ref('')
const revokeMessage = ref('')

const revokeOpen = computed({
  get: () => Boolean(revokeTarget.value),
  set: (value) => { if (!value) revokeTarget.value = null },
})
const selectedOrgName = computed(() => organizations.value.find((org) => org.id === selectedOrg.value)?.name || 'tổ chức')

const loadList = async (page = 1) => {
  loading.value = true
  error.value = ''
  try {
    const result = await McpConnectionService.list({
      organizationId: selectedOrg.value || undefined,
      status: status.value,
      page,
      limit: PAGE_SIZE,
    })
    organizations.value = result?.organizations ?? []
    serverEnabled.value = result?.serverEnabled !== false
    if (!selectedOrg.value && organizations.value.length) {
      selectedOrg.value = organizations.value[0].id
      if (organizations.value.length > 1) {
        await loadList(1)
        return
      }
    }
    rows.value = result?.data ?? []
    pagination.value = result?.pagination ?? { page, totalPages: 0, total: 0, hasMore: false }
  } catch (err) {
    error.value = err.message || 'Không thể tải danh sách kết nối.'
  } finally {
    loading.value = false
  }
}

const loadSetting = async () => {
  if (!selectedOrg.value) return
  settingLoading.value = true
  settingError.value = ''
  try {
    setting.value = await McpConnectionService.getSetting(selectedOrg.value)
  } catch (err) {
    settingError.value = err.message || 'Không thể tải cấu hình MCP của tổ chức.'
  } finally {
    settingLoading.value = false
  }
}

const init = async () => {
  await loadList(1)
  await loadSetting()
}

const changeOrganization = async () => {
  toggleMessage.value = ''
  revokeMessage.value = ''
  setting.value = null
  await Promise.all([loadList(1), loadSetting()])
}

const applyToggle = async (enabled) => {
  toggling.value = true
  settingError.value = ''
  try {
    const result = await McpConnectionService.setEnabled(selectedOrg.value, enabled)
    setting.value = result
    toggleOpen.value = false
    const org = organizations.value.find((item) => item.id === selectedOrg.value)
    if (org) org.mcpEnabled = result.enabled
    toggleMessage.value = result.enabled
      ? 'Đã bật MCP cho tổ chức. Người dùng có thể kết nối Claude.'
      : `Đã tắt MCP cho tổ chức. ${result.notified || 0} người dùng đang kết nối đã được thông báo; kết nối không bị thu hồi.`
  } catch (err) {
    settingError.value = err.message || 'Không thể thay đổi cấu hình MCP.'
  } finally {
    toggling.value = false
  }
}

const onToggle = () => {
  if (!setting.value || toggling.value) return
  toggleMessage.value = ''
  if (setting.value.enabled) toggleOpen.value = true
  else applyToggle(true)
}

const askRevoke = (row) => {
  revokeError.value = ''
  revokeMessage.value = ''
  revokeTarget.value = row
}

const confirmRevoke = async () => {
  const target = revokeTarget.value
  if (!target) return
  revoking.value = true
  revokeError.value = ''
  try {
    await McpConnectionService.revoke(target.id)
    revokeTarget.value = null
    revokeMessage.value = `Đã thu hồi kết nối của ${target.user?.fullName || 'người dùng'}. Người dùng đã được thông báo.`
    await Promise.all([loadList(pagination.value.page || 1), loadSetting()])
  } catch (err) {
    if (err.code === 'MCP_CONNECTION_NOT_ACTIVE') {
      revokeTarget.value = null
      revokeMessage.value = 'Kết nối này đã không còn hoạt động.'
      await loadList(pagination.value.page || 1)
    } else {
      revokeError.value = err.message || 'Không thể thu hồi kết nối.'
    }
  } finally {
    revoking.value = false
  }
}

onMounted(init)
</script>

<template>
  <article class="bg-white border border-zinc-200/70 rounded-[32px] p-5 sm:p-6 shadow-sm flex flex-col gap-5" data-testid="mcp-admin">
    <div class="flex items-start gap-3">
      <div class="h-10 w-10 rounded-xl bg-blue-50 text-blue-600 flex items-center justify-center shrink-0">
        <Users class="w-5 h-5" />
      </div>
      <div class="min-w-0">
        <h2 class="font-bold text-zinc-900">Kết nối trong tổ chức</h2>
        <p class="text-sm text-zinc-500 font-medium mt-1">Bật/tắt MCP cho tổ chức bạn quản lý và thu hồi kết nối Claude của người dùng.</p>
      </div>
    </div>

    <p v-if="!serverEnabled" class="rounded-xl bg-amber-50 border border-amber-100 px-4 py-3 text-sm font-medium text-amber-800" data-testid="mcp-admin-server-off">
      Máy chủ eWork đang tắt MCP (MCP_ENABLED). Cấu hình vẫn được lưu nhưng chỉ có hiệu lực khi máy chủ bật MCP.
    </p>

    <div v-if="organizations.length > 1" class="space-y-2">
      <label for="mcp-admin-org" class="block text-xs font-bold text-zinc-500 uppercase tracking-wider">Tổ chức</label>
      <select
        id="mcp-admin-org"
        v-model="selectedOrg"
        class="h-11 w-full sm:max-w-md rounded-full border border-zinc-200 bg-white px-4 text-sm font-medium text-zinc-800"
        data-testid="mcp-admin-org"
        @change="changeOrganization"
      >
        <option v-for="org in organizations" :key="org.id" :value="org.id">{{ org.name }} {{ org.mcpEnabled ? '(đã bật)' : '(đang tắt)' }}</option>
      </select>
    </div>

    <!-- Org switch (AD-48: missing setting = off) -->
    <section class="rounded-2xl border border-zinc-100 bg-zinc-50/60 p-4 flex flex-col sm:flex-row sm:items-center gap-3" data-testid="mcp-admin-setting">
      <div class="min-w-0 flex-1">
        <p class="text-sm font-bold text-zinc-900">MCP cho {{ setting?.organizationName || selectedOrgName }}</p>
        <p class="text-sm text-zinc-500 mt-0.5">
          <template v-if="settingLoading && !setting">Đang tải…</template>
          <template v-else-if="setting">
            {{ setting.enabled ? 'Đang bật' : 'Đang tắt' }} · {{ setting.activeConnections }} kết nối đang hoạt động.
            Tắt MCP chặn mọi lệnh gọi của Claude trong tối đa 5 giây, không thu hồi kết nối.
          </template>
        </p>
        <p v-if="settingError" class="mt-1 text-sm font-medium text-rose-600" role="alert" data-testid="mcp-admin-setting-error">{{ settingError }}</p>
        <p v-if="toggleMessage" class="mt-1 text-sm font-medium text-emerald-700" role="status" data-testid="mcp-admin-toggle-message">{{ toggleMessage }}</p>
      </div>
      <button
        type="button"
        role="switch"
        :aria-checked="setting?.enabled ? 'true' : 'false'"
        :aria-label="setting?.enabled ? 'Tắt MCP cho tổ chức' : 'Bật MCP cho tổ chức'"
        :disabled="!setting || toggling"
        class="inline-flex min-h-11 items-center gap-3 self-start sm:self-auto rounded-full px-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-300 disabled:opacity-50"
        data-testid="mcp-admin-toggle"
        @click="onToggle"
      >
        <span class="inline-flex h-6 w-11 shrink-0 items-center rounded-full p-[2px] transition-colors" :class="setting?.enabled ? 'bg-blue-600' : 'bg-zinc-300'">
          <span class="block h-5 w-5 rounded-full bg-white shadow transition-transform" :class="setting?.enabled ? 'translate-x-5' : 'translate-x-0'" />
        </span>
        <span class="text-sm font-bold text-zinc-700 flex items-center gap-1">
          <Loader2 v-if="toggling" class="w-4 h-4 animate-spin" />
          <Power v-else class="w-4 h-4" />
          {{ setting?.enabled ? 'Đang bật' : 'Đang tắt' }}
        </span>
      </button>
    </section>

    <!-- Connections -->
    <section class="flex flex-col gap-3">
      <div class="flex flex-col sm:flex-row sm:items-end justify-between gap-2">
        <div class="space-y-2">
          <label for="mcp-admin-status" class="block text-xs font-bold text-zinc-500 uppercase tracking-wider">Trạng thái</label>
          <select
            id="mcp-admin-status"
            v-model="status"
            class="h-11 w-full sm:w-56 rounded-full border border-zinc-200 bg-white px-4 text-sm font-medium text-zinc-800"
            data-testid="mcp-admin-status"
            @change="loadList(1)"
          >
            <option v-for="option in STATUS_OPTIONS" :key="option.value" :value="option.value">{{ option.label }}</option>
          </select>
        </div>
        <Button variant="outline" class="rounded-full min-h-11 gap-2 font-bold w-fit" :disabled="loading" @click="loadList(pagination.page || 1)">
          <RefreshCw class="w-4 h-4" :class="loading ? 'animate-spin' : ''" /> Tải lại
        </Button>
      </div>

      <p v-if="revokeMessage" class="rounded-xl bg-emerald-50 border border-emerald-100 px-4 py-3 text-sm font-medium text-emerald-700" role="status" data-testid="mcp-admin-revoke-message">{{ revokeMessage }}</p>

      <div v-if="loading && !rows.length" class="flex items-center gap-2 text-sm text-zinc-500" role="status" data-testid="mcp-admin-loading">
        <Loader2 class="w-4 h-4 animate-spin" /> Đang tải danh sách kết nối…
      </div>
      <div v-else-if="error" class="flex flex-col sm:flex-row sm:items-center gap-2" role="alert" data-testid="mcp-admin-error">
        <p class="flex items-center gap-2 text-sm font-medium text-rose-600 flex-1"><AlertCircle class="w-4 h-4 shrink-0" />{{ error }}</p>
        <Button variant="outline" class="rounded-full font-bold min-h-11" @click="init">Thử lại</Button>
      </div>
      <p v-else-if="!rows.length" class="rounded-xl bg-zinc-50 px-4 py-3 text-sm font-medium text-zinc-600" data-testid="mcp-admin-empty">
        Không có kết nối nào.
      </p>
      <ul v-else class="flex flex-col gap-2" data-testid="mcp-admin-list">
        <li
          v-for="row in rows"
          :key="row.id"
          class="rounded-2xl border border-zinc-100 p-4 flex flex-col lg:flex-row lg:items-center gap-3"
          data-testid="mcp-admin-row"
        >
          <div class="min-w-0 flex-1 lg:min-w-[12rem]">
            <p class="font-bold text-zinc-900 break-words">{{ row.user?.fullName || 'Người dùng' }}</p>
            <p class="text-xs text-zinc-500 break-words">
              {{ [row.user?.position, row.user?.departmentName, organizations.length > 1 ? row.organization?.name : null].filter(Boolean).join(' · ') || '—' }}
            </p>
          </div>
          <dl class="grid grid-cols-2 sm:grid-cols-4 gap-x-4 gap-y-1 text-xs lg:w-[24rem] xl:w-[28rem] shrink-0">
            <div><dt class="text-zinc-400">Ứng dụng</dt><dd class="font-bold text-zinc-700 break-words">{{ row.clientName || '—' }}</dd><dd class="text-zinc-500" data-testid="mcp-admin-row-kind">{{ row.kind === 'PERSONAL_KEY' ? 'Khóa cá nhân' : 'Connector (OAuth)' }}</dd></div>
            <div><dt class="text-zinc-400">Cấp ngày</dt><dd class="font-bold text-zinc-700">{{ formatDate(row.createdAt) }}</dd></div>
            <div><dt class="text-zinc-400">Hết hạn</dt><dd class="font-bold text-zinc-700">{{ formatDate(row.expiresAt) }}</dd></div>
            <div><dt class="text-zinc-400">Dùng lần cuối</dt><dd class="font-bold text-zinc-700">{{ formatRelative(row.lastUsedAt) }}</dd></div>
          </dl>
          <div class="flex items-center gap-2 shrink-0">
            <span
              class="rounded-full px-2.5 py-0.5 text-xs font-bold whitespace-nowrap"
              :class="row.status === 'ACTIVE' ? 'bg-emerald-50 text-emerald-700' : 'bg-zinc-100 text-zinc-600'"
            >
              {{ STATUS_LABELS[row.status] || row.status }}<template v-if="row.revokeReason"> · {{ REVOKE_REASON_LABELS[row.revokeReason] || row.revokeReason }}</template>
            </span>
            <Button
              v-if="row.status === 'ACTIVE'"
              variant="outline"
              class="rounded-full border-red-100 bg-red-50 text-red-600 hover:bg-red-100 hover:text-red-700 font-bold gap-1 min-h-11"
              data-testid="mcp-admin-revoke"
              @click="askRevoke(row)"
            >
              <Unplug class="w-4 h-4" /> Thu hồi
            </Button>
          </div>
        </li>
      </ul>
      <div v-if="pagination.totalPages > 1" class="flex items-center justify-between gap-2" data-testid="mcp-admin-pager">
        <Button variant="outline" class="rounded-full min-h-11 gap-1" :disabled="loading || pagination.page <= 1" @click="loadList(pagination.page - 1)">
          <ChevronLeft class="w-4 h-4" /> Trước
        </Button>
        <span class="text-sm font-medium text-zinc-600">Trang {{ pagination.page }}/{{ pagination.totalPages }}</span>
        <Button variant="outline" class="rounded-full min-h-11 gap-1" :disabled="loading || !pagination.hasMore" @click="loadList(pagination.page + 1)">
          Sau <ChevronRight class="w-4 h-4" />
        </Button>
      </div>
    </section>

    <Dialog v-model:open="toggleOpen">
      <DialogContent class="sm:max-w-[460px] rounded-[24px]">
        <DialogHeader data-testid="mcp-admin-toggle-dialog">
          <DialogTitle class="text-lg font-bold text-zinc-900">Tắt MCP cho {{ setting?.organizationName || selectedOrgName }}?</DialogTitle>
          <DialogDescription class="text-sm font-medium text-zinc-500">
            Claude sẽ không gọi được eWork cho mọi người dùng trong tổ chức (có hiệu lực trong tối đa 5 giây).
            {{ setting?.activeConnections || 0 }} người dùng đang kết nối sẽ nhận thông báo. Kết nối không bị thu hồi và dùng lại được khi bật MCP.
          </DialogDescription>
        </DialogHeader>
        <p v-if="settingError" class="p-3 rounded-xl bg-rose-50 border border-rose-100 text-sm font-medium text-rose-600" role="alert">{{ settingError }}</p>
        <DialogFooter class="flex flex-col-reverse sm:flex-row sm:justify-end gap-2">
          <Button variant="ghost" class="rounded-full font-bold min-h-11" :disabled="toggling" @click="toggleOpen = false">Hủy</Button>
          <Button class="rounded-full bg-red-600 hover:bg-red-700 text-white font-bold min-h-11" :disabled="toggling" data-testid="mcp-admin-toggle-confirm" @click="applyToggle(false)">
            <Loader2 v-if="toggling" class="mr-2 h-4 w-4 animate-spin" /> Tắt MCP
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>

    <Dialog v-model:open="revokeOpen">
      <DialogContent class="sm:max-w-[440px] rounded-[24px]">
        <DialogHeader data-testid="mcp-admin-revoke-dialog">
          <DialogTitle class="text-lg font-bold text-zinc-900">Thu hồi kết nối của {{ revokeTarget?.user?.fullName || 'người dùng' }}?</DialogTitle>
          <DialogDescription class="text-sm font-medium text-zinc-500">
            Lần gọi tiếp theo của Claude bằng kết nối này sẽ bị từ chối. Người dùng nhận thông báo và phải kết nối lại nếu vẫn cần dùng.
          </DialogDescription>
        </DialogHeader>
        <p v-if="revokeError" class="p-3 rounded-xl bg-rose-50 border border-rose-100 text-sm font-medium text-rose-600" role="alert" data-testid="mcp-admin-revoke-error">{{ revokeError }}</p>
        <DialogFooter class="flex flex-col-reverse sm:flex-row sm:justify-end gap-2">
          <Button variant="ghost" class="rounded-full font-bold min-h-11" :disabled="revoking" @click="revokeTarget = null">Hủy</Button>
          <Button class="rounded-full bg-red-600 hover:bg-red-700 text-white font-bold min-h-11" :disabled="revoking" data-testid="mcp-admin-revoke-confirm" @click="confirmRevoke">
            <Loader2 v-if="revoking" class="mr-2 h-4 w-4 animate-spin" /> Thu hồi
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  </article>
</template>

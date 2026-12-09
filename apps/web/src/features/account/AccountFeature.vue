<script setup>
import { computed, defineAsyncComponent, onMounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import {
  AlertCircle,
  Bell,
  Bot,
  CheckCircle2,
  Eye,
  EyeOff,
  KeyRound,
  Loader2,
  LogOut,
  Save,
  Shield,
  SlidersHorizontal,
  UserRound,
} from 'lucide-vue-next'
import { useAuth } from '@/features/auth/composables/useAuth'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { http } from '@/shared/api/http'

const route = useRoute()
const router = useRouter()
const { user, logout } = useAuth()

// `?tab=` ↔ tab (Story 8.11): profile (default, no query), settings, mcp.
const ACCOUNT_TABS = ['profile', 'settings', 'mcp']
const McpTab = defineAsyncComponent(() => import('@/features/mcp/McpTab.vue'))
const DocumentFormScoreCard = defineAsyncComponent(() => import('./DocumentFormScoreCard.vue'))

const activeTab = computed({
  get() {
    return ACCOUNT_TABS.includes(route.query.tab) ? route.query.tab : 'profile'
  },
  set(value) {
    const tab = ACCOUNT_TABS.includes(value) ? value : 'profile'
    if (tab === activeTab.value) return
    router.replace({
      path: '/settings',
      query: tab === 'profile' ? {} : { tab },
    })
  },
})

// A deep-link with an unknown tab opens Profile and drops the stale query.
watch(() => route.query.tab, (tab) => {
  if (tab !== undefined && !ACCOUNT_TABS.includes(tab)) router.replace({ path: route.path, query: {} })
}, { immediate: true })

const initials = computed(() => {
  const name = user.value?.fullName || user.value?.email || 'U'
  return name.split(' ').map((part) => part[0]).join('').substring(0, 2).toUpperCase()
})

const roleBadge = computed(() => user.value?.role?.code || 'USER')
const isAdmin = computed(() => user.value?.role?.code === 'ADMIN')
const extensionVersion = ref('1.0.0')
const extensionVersionLoading = ref(false)
const extensionVersionSaving = ref(false)
const extensionVersionError = ref('')
const extensionVersionSuccess = ref('')

// Modal đổi mật khẩu state
const changePasswordOpen = ref(false)
const currentPassword = ref('')
const newPassword = ref('')
const confirmPassword = ref('')
const showCurrentPassword = ref(false)
const showNewPassword = ref(false)
const showConfirmPassword = ref(false)
const changePasswordLoading = ref(false)
const changePasswordError = ref('')
const changePasswordSuccess = ref('')

const openChangePasswordModal = () => {
  currentPassword.value = ''
  newPassword.value = ''
  confirmPassword.value = ''
  changePasswordError.value = ''
  changePasswordSuccess.value = ''
  showCurrentPassword.value = false
  showNewPassword.value = false
  showConfirmPassword.value = false
  changePasswordOpen.value = true
}

const handlePasswordChange = async () => {
  changePasswordError.value = ''
  changePasswordSuccess.value = ''

  if (!currentPassword.value) {
    changePasswordError.value = 'Vui lòng nhập mật khẩu hiện tại.'
    return
  }
  if (!newPassword.value || newPassword.value.length < 6) {
    changePasswordError.value = 'Mật khẩu mới phải có ít nhất 6 ký tự.'
    return
  }
  if (newPassword.value !== confirmPassword.value) {
    changePasswordError.value = 'Xác nhận mật khẩu mới không khớp.'
    return
  }

  const userId = user.value?.id || user.value?._id
  if (!userId) {
    changePasswordError.value = 'Không tìm thấy thông tin tài khoản.'
    return
  }

  changePasswordLoading.value = true
  try {
    const response = await http(`/api/users/${userId}/password`, {
      method: 'PUT',
      body: {
        currentPassword: currentPassword.value,
        newPassword: newPassword.value,
        confirmPassword: confirmPassword.value,
      },
    })
    changePasswordSuccess.value = response.data?.message || 'Đổi mật khẩu thành công!'
    setTimeout(() => {
      changePasswordOpen.value = false
    }, 1200)
  } catch (error) {
    changePasswordError.value = error.message || 'Không thể đổi mật khẩu. Vui lòng kiểm tra lại.'
  } finally {
    changePasswordLoading.value = false
  }
}

const handleLogout = async () => {
  await logout()
  router.push('/login')
}

const loadExtensionVersion = async () => {
  if (!isAdmin.value) return
  extensionVersionLoading.value = true
  extensionVersionError.value = ''
  try {
    const response = await http('/api/configs/extension-version')
    extensionVersion.value = response.data?.version || '1.0.0'
  } catch (error) {
    extensionVersionError.value = error.message || 'Không thể tải cấu hình phiên bản extension.'
  } finally {
    extensionVersionLoading.value = false
  }
}

const saveExtensionVersion = async () => {
  extensionVersionSaving.value = true
  extensionVersionError.value = ''
  extensionVersionSuccess.value = ''
  try {
    const response = await http('/api/configs/extension-version', { method: 'PUT', body: { version: extensionVersion.value.trim() } })
    extensionVersion.value = response.data?.value || extensionVersion.value.trim()
    extensionVersionSuccess.value = 'Đã lưu phiên bản extension được phép.'
  } catch (error) {
    extensionVersionError.value = error.message || 'Không thể lưu phiên bản extension.'
  } finally {
    extensionVersionSaving.value = false
  }
}

onMounted(loadExtensionVersion)

</script>

<template>
  <section class="h-full overflow-auto bg-zinc-50/40">
    <div class="max-w-5xl mx-auto p-6 md:p-8 flex flex-col gap-6">
      <header class="flex flex-col md:flex-row md:items-center justify-between gap-4">
        <div>
          <h1 class="text-2xl font-bold text-zinc-900 tracking-tight">Tài khoản</h1>
          <p class="mt-2 text-sm font-medium text-zinc-500">Thông tin cá nhân và tùy chọn hệ thống của bạn.</p>
        </div>
      </header>

      <Tabs v-model="activeTab" class="flex flex-col gap-6">
        <TabsList class="w-fit max-w-full h-10 rounded-full bg-zinc-100 p-1 flex-nowrap overflow-x-auto [scrollbar-width:none] [-ms-overflow-style:none] [&::-webkit-scrollbar]:hidden">
          <TabsTrigger value="profile" class="rounded-full px-5 gap-2 whitespace-nowrap shrink-0">
            <UserRound class="w-4 h-4" />
            Profile
          </TabsTrigger>
          <TabsTrigger value="settings" class="rounded-full px-5 gap-2 whitespace-nowrap shrink-0">
            <SlidersHorizontal class="w-4 h-4" />
            Setting
          </TabsTrigger>
          <TabsTrigger value="mcp" class="rounded-full px-5 gap-2 whitespace-nowrap shrink-0">
            <Bot class="w-4 h-4" />
            MCP
          </TabsTrigger>
        </TabsList>

        <TabsContent value="profile" class="mt-0">
          <div class="bg-white border border-zinc-200/70 !rounded-[32px] shadow-sm overflow-hidden">
            <div class="p-4 border-b border-zinc-100 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
              <div class="flex h-[60px] w-full max-w-[420px] items-center gap-3 rounded-full p-2 min-w-0">
                <div class="h-11 w-11 rounded-full bg-gradient-to-br from-indigo-500 to-purple-600 text-white flex items-center justify-center text-base font-bold shadow-sm shrink-0">
                  {{ initials }}
                </div>
                <div class="min-w-0 flex flex-col justify-center gap-1.5">
                  <h2 class="text-base font-bold text-zinc-900 truncate leading-none">{{ user?.fullName || user?.username || 'Người dùng' }}</h2>
                  <Badge class="w-fit max-w-full rounded-full bg-zinc-100 text-zinc-600 border-zinc-100 px-2 py-0.5 text-[10px] uppercase tracking-wider leading-none truncate">{{ roleBadge }}</Badge>
                </div>
              </div>
              <div class="flex items-center gap-2">
                <Button
                  variant="outline"
                  class="rounded-full border-indigo-200 bg-indigo-50 text-indigo-600 hover:bg-indigo-100 hover:text-indigo-700 font-bold gap-2 shrink-0"
                  @click="openChangePasswordModal"
                >
                  <KeyRound class="w-4 h-4" />
                  Đổi mật khẩu
                </Button>
                <Button
                  variant="outline"
                  class="rounded-full border-red-100 bg-red-50 text-red-600 hover:bg-red-100 hover:text-red-700 font-bold gap-2 shrink-0"
                  @click="handleLogout"
                >
                  <LogOut class="w-4 h-4" />
                  Đăng xuất
                </Button>
              </div>
            </div>

            <div class="p-6 grid grid-cols-1 md:grid-cols-2 gap-4">
              <div class="space-y-2">
                <label class="text-xs font-bold text-zinc-500 uppercase tracking-wider">Họ tên</label>
                <Input :model-value="user?.fullName" readonly class="h-11 rounded-full bg-zinc-50 px-4" />
              </div>
              <div class="space-y-2">
                <label class="text-xs font-bold text-zinc-500 uppercase tracking-wider">Tên đăng nhập</label>
                <Input :model-value="user?.username" readonly class="h-11 rounded-full bg-zinc-50 px-4" />
              </div>
              <div class="space-y-2">
                <label class="text-xs font-bold text-zinc-500 uppercase tracking-wider">Email</label>
                <Input :model-value="user?.email" readonly class="h-11 rounded-full bg-zinc-50 px-4" />
              </div>
              <div class="space-y-2">
                <label class="text-xs font-bold text-zinc-500 uppercase tracking-wider">Chức vụ</label>
                <Input :model-value="user?.position || 'Chưa có chức vụ'" readonly class="h-11 rounded-full bg-zinc-50 px-4" />
              </div>
              <div class="space-y-2">
                <label class="text-xs font-bold text-zinc-500 uppercase tracking-wider">Trạng thái</label>
                <div class="flex items-center gap-3 h-11">
                  <div 
                    class="inline-flex h-6 w-11 shrink-0 items-center rounded-full p-[2px] transition-colors pointer-events-none"
                    :class="user?.status === 'ACTIVE' ? 'bg-emerald-500' : 'bg-zinc-200'"
                  >
                    <span 
                      class="block h-5 w-5 rounded-full bg-white shadow-lg ring-0 transition-transform"
                      :class="user?.status === 'ACTIVE' ? 'translate-x-5' : 'translate-x-0'"
                    />
                  </div>
                  <span class="text-sm font-bold text-zinc-700">{{ user?.status === 'ACTIVE' ? 'Đang hoạt động' : user?.status }}</span>
                </div>
              </div>
            </div>
          </div>
        </TabsContent>

        <TabsContent value="settings" class="mt-0">
          <div class="grid grid-cols-1 lg:grid-cols-2 gap-4">
            <DocumentFormScoreCard />
            <article v-if="isAdmin" class="bg-white border border-zinc-200/70 !rounded-[32px] p-6 shadow-sm">
              <div class="flex items-center gap-3">
                <div class="h-10 w-10 rounded-xl bg-blue-50 text-blue-600 flex items-center justify-center">
                  <SlidersHorizontal class="w-5 h-5" />
                </div>
                <div>
                  <h2 class="font-bold text-zinc-900">Phiên bản extension</h2>
                  <p class="text-sm text-zinc-500 font-medium mt-1">Phiên bản extension được phép kết nối eWork.</p>
                </div>
              </div>
              <form class="mt-5 space-y-3" @submit.prevent="saveExtensionVersion">
                <label class="text-xs font-bold text-zinc-500 uppercase tracking-wider" for="extension-version">Phiên bản hiện tại</label>
                <Input id="extension-version" v-model="extensionVersion" :disabled="extensionVersionLoading || extensionVersionSaving" class="h-11 rounded-full px-4" placeholder="1.0.0" />
                <p v-if="extensionVersionError" class="text-sm font-medium text-rose-600">{{ extensionVersionError }}</p>
                <p v-else-if="extensionVersionSuccess" class="text-sm font-medium text-emerald-600">{{ extensionVersionSuccess }}</p>
                <Button type="submit" class="rounded-full bg-zinc-900 text-white hover:bg-zinc-700" :disabled="extensionVersionLoading || extensionVersionSaving">
                  <Loader2 v-if="extensionVersionLoading || extensionVersionSaving" class="mr-2 h-4 w-4 animate-spin" />
                  <Save v-else class="mr-2 h-4 w-4" /> Lưu phiên bản
                </Button>
              </form>
            </article>

            <article class="bg-white border border-zinc-200/70 !rounded-[32px] p-6 shadow-sm">
              <div class="flex items-center gap-3">
                <div class="h-10 w-10 rounded-xl bg-emerald-50 text-emerald-600 flex items-center justify-center">
                  <Bell class="w-5 h-5" />
                </div>
                <div>
                  <h2 class="font-bold text-zinc-900">Thông báo</h2>
                  <p class="text-sm text-zinc-500 font-medium mt-1">Tùy chọn nhận thông báo trong hệ thống.</p>
                </div>
              </div>
              <p class="mt-5 rounded-lg bg-zinc-50 px-4 py-3 text-sm font-medium text-zinc-600">
                Thông báo trong ứng dụng được bật theo chính sách hệ thống. Liên hệ quản trị viên để thay đổi.
              </p>
            </article>

            <article class="bg-white border border-zinc-200/70 !rounded-[32px] p-6 shadow-sm flex flex-col justify-between">
              <div>
                <div class="flex items-center gap-3">
                  <div class="h-10 w-10 rounded-xl bg-indigo-50 text-indigo-600 flex items-center justify-center shrink-0">
                    <Shield class="w-5 h-5" />
                  </div>
                  <div>
                    <h2 class="font-bold text-zinc-900">Bảo mật</h2>
                    <p class="text-sm text-zinc-500 font-medium mt-1">Đổi mật khẩu và quản lý bảo mật tài khoản.</p>
                  </div>
                </div>
                <p class="mt-5 rounded-lg bg-zinc-50 px-4 py-3 text-sm font-medium text-zinc-600">
                  Phiên đăng nhập dùng cookie HTTP-only. Bạn có thể tự đổi mật khẩu tài khoản bất cứ lúc nào.
                </p>
              </div>
              <div class="mt-5">
                <Button
                  class="rounded-full bg-indigo-600 hover:bg-indigo-700 text-white font-bold gap-2"
                  @click="openChangePasswordModal"
                >
                  <KeyRound class="w-4 h-4" />
                  Đổi mật khẩu
                </Button>
              </div>
            </article>
          </div>
        </TabsContent>

        <TabsContent value="mcp" class="mt-0">
          <McpTab />
        </TabsContent>
      </Tabs>
    </div>

    <!-- Dialog Đổi Mật Khẩu -->
    <Dialog v-model:open="changePasswordOpen">
      <DialogContent class="sm:max-w-[425px] rounded-[24px]">
        <DialogHeader>
          <DialogTitle class="flex items-center gap-2 text-xl font-bold text-zinc-900">
            <KeyRound class="w-5 h-5 text-indigo-600" />
            Đổi mật khẩu
          </DialogTitle>
          <DialogDescription class="text-sm font-medium text-zinc-500">
            Nhập mật khẩu hiện tại và mật khẩu mới của bạn bên dưới.
          </DialogDescription>
        </DialogHeader>

        <form class="space-y-4 py-2" @submit.prevent="handlePasswordChange">
          <div class="space-y-1.5">
            <label class="text-xs font-bold text-zinc-600 uppercase tracking-wider">Mật khẩu hiện tại</label>
            <div class="relative">
              <Input
                v-model="currentPassword"
                :type="showCurrentPassword ? 'text' : 'password'"
                placeholder="••••••••"
                class="h-11 rounded-full px-4 pr-10 bg-zinc-50 focus:bg-white"
                :disabled="changePasswordLoading"
              />
              <button
                type="button"
                class="absolute right-3 top-1/2 -translate-y-1/2 text-zinc-400 hover:text-zinc-600"
                @click="showCurrentPassword = !showCurrentPassword"
              >
                <EyeOff v-if="showCurrentPassword" class="w-4 h-4" />
                <Eye v-else class="w-4 h-4" />
              </button>
            </div>
          </div>

          <div class="space-y-1.5">
            <label class="text-xs font-bold text-zinc-600 uppercase tracking-wider">Mật khẩu mới</label>
            <div class="relative">
              <Input
                v-model="newPassword"
                :type="showNewPassword ? 'text' : 'password'"
                placeholder="Tối thiểu 6 ký tự"
                class="h-11 rounded-full px-4 pr-10 bg-zinc-50 focus:bg-white"
                :disabled="changePasswordLoading"
              />
              <button
                type="button"
                class="absolute right-3 top-1/2 -translate-y-1/2 text-zinc-400 hover:text-zinc-600"
                @click="showNewPassword = !showNewPassword"
              >
                <EyeOff v-if="showNewPassword" class="w-4 h-4" />
                <Eye v-else class="w-4 h-4" />
              </button>
            </div>
          </div>

          <div class="space-y-1.5">
            <label class="text-xs font-bold text-zinc-600 uppercase tracking-wider">Xác nhận mật khẩu mới</label>
            <div class="relative">
              <Input
                v-model="confirmPassword"
                :type="showConfirmPassword ? 'text' : 'password'"
                placeholder="Nhập lại mật khẩu mới"
                class="h-11 rounded-full px-4 pr-10 bg-zinc-50 focus:bg-white"
                :disabled="changePasswordLoading"
              />
              <button
                type="button"
                class="absolute right-3 top-1/2 -translate-y-1/2 text-zinc-400 hover:text-zinc-600"
                @click="showConfirmPassword = !showConfirmPassword"
              >
                <EyeOff v-if="showConfirmPassword" class="w-4 h-4" />
                <Eye v-else class="w-4 h-4" />
              </button>
            </div>
          </div>

          <div v-if="changePasswordError" class="p-3 rounded-xl bg-rose-50 border border-rose-100 flex items-center gap-2 text-xs font-medium text-rose-600">
            <AlertCircle class="w-4 h-4 shrink-0" />
            <span>{{ changePasswordError }}</span>
          </div>

          <div v-if="changePasswordSuccess" class="p-3 rounded-xl bg-emerald-50 border border-emerald-100 flex items-center gap-2 text-xs font-medium text-emerald-600">
            <CheckCircle2 class="w-4 h-4 shrink-0" />
            <span>{{ changePasswordSuccess }}</span>
          </div>

          <DialogFooter class="mt-4 pt-2 border-t border-zinc-100 flex sm:justify-end gap-2">
            <Button
              type="button"
              variant="ghost"
              class="rounded-full font-bold"
              :disabled="changePasswordLoading"
              @click="changePasswordOpen = false"
            >
              Hủy
            </Button>
            <Button
              type="submit"
              class="rounded-full bg-indigo-600 hover:bg-indigo-700 text-white font-bold"
              :disabled="changePasswordLoading"
            >
              <Loader2 v-if="changePasswordLoading" class="mr-2 h-4 w-4 animate-spin" />
              Lưu thay đổi
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  </section>
</template>

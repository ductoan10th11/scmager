<script setup>
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { AlertTriangle, Eye, EyeOff, Loader2, ShieldAlert, ShieldCheck } from 'lucide-vue-next'
import { Button } from '@/components/ui/button'
import { useAuth } from '@/features/auth/composables/useAuth'
import { ConsentService } from './services/consent.service'
import { capabilitySummary, describeConsentError } from './consent-messages'
import { isFramed } from './frame-guard'
import { navigateTo } from './navigation'

const DENIED_REDIRECT_DELAY_MS = 5000

const route = useRoute()
const router = useRouter()
const { user, logout } = useAuth()

const framed = isFramed()
const requestId = computed(() => String(route.params.requestId ?? ''))

// framed | loading | ready | denied | error | redirecting
const phase = ref(framed ? 'framed' : 'loading')
const consent = ref(null)
const denied = ref(null)
const fatal = ref(null)
const formError = ref('')
const durationDays = ref(90)
const password = ref('')
const showPassword = ref(false)
const submitting = ref(null)
const passwordInput = ref(null)
const errorBox = ref(null)
let deniedTimer = null

const summary = computed(() => capabilitySummary(user.value?.role))
const durations = computed(() => {
  const list = Array.isArray(consent.value?.durations) ? consent.value.durations : [30, 60, 90]
  return [...list].sort((a, b) => b - a)
})

const formatDate = (value) => {
  if (!value) return ''
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return ''
  return date.toLocaleDateString('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh', day: '2-digit', month: '2-digit', year: 'numeric' })
}
const formatTime = (value) => {
  if (!value) return ''
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return ''
  return date.toLocaleTimeString('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh', hour: '2-digit', minute: '2-digit' })
}

const userLine = computed(() => {
  const info = consent.value?.user
  return [info?.fullName, info?.position, info?.organizationName].filter(Boolean).join(' · ')
})

const goToLogin = () => router.replace({ path: '/login', query: { redirect: route.fullPath } })

const showError = async (error) => {
  if (error?.status === 401) {
    await goToLogin()
    return
  }
  const described = describeConsentError(error)
  if (described.terminal) {
    fatal.value = described
    phase.value = 'error'
    password.value = ''
    return
  }
  if (phase.value === 'ready') {
    formError.value = described.message
    await nextTick()
    if (error?.code === 'INVALID_PASSWORD') {
      password.value = ''
      passwordInput.value?.focus()
    } else {
      errorBox.value?.focus()
    }
    return
  }
  fatal.value = { ...described, retry: true }
  phase.value = 'error'
}

const load = async () => {
  phase.value = 'loading'
  fatal.value = null
  try {
    const data = await ConsentService.get(requestId.value)
    if (data?.allowed === false) {
      denied.value = data
      phase.value = 'denied'
      if (typeof data.redirectTo === 'string' && data.redirectTo) {
        deniedTimer = setTimeout(() => navigateTo(data.redirectTo), DENIED_REDIRECT_DELAY_MS)
      }
      return
    }
    consent.value = data
    const options = Array.isArray(data?.durations) && data.durations.length ? data.durations : [30, 60, 90]
    durationDays.value = options.includes(90) ? 90 : Math.max(...options)
    phase.value = 'ready'
  } catch (error) {
    await showError(error)
  }
}

const decide = async (decision) => {
  if (submitting.value) return
  formError.value = ''
  if (decision === 'approve' && !password.value) {
    formError.value = 'Vui lòng nhập mật khẩu eWork của bạn để xác nhận.'
    await nextTick()
    passwordInput.value?.focus()
    return
  }
  submitting.value = decision
  try {
    const redirectTo = await ConsentService.decide(requestId.value, {
      decision,
      password: password.value,
      durationDays: durationDays.value,
    })
    password.value = ''
    phase.value = 'redirecting'
    navigateTo(redirectTo)
  } catch (error) {
    await showError(error)
  } finally {
    submitting.value = null
  }
}

const returnNow = () => {
  if (deniedTimer) clearTimeout(deniedTimer)
  deniedTimer = null
  navigateTo(denied.value.redirectTo)
}

const switchAccount = async () => {
  try {
    await logout()
  } finally {
    await goToLogin()
  }
}

onMounted(() => {
  if (!framed) load()
})

onBeforeUnmount(() => {
  if (deniedTimer) clearTimeout(deniedTimer)
})
</script>

<template>
  <!-- Framed: refusal only, no consent content (AD-58). -->
  <main v-if="phase === 'framed'" data-testid="frame-refusal" class="min-h-dvh flex items-center justify-center bg-white p-6 text-center">
    <p class="max-w-sm text-sm text-zinc-700">
      Trang xác nhận kết nối không được phép hiển thị bên trong trang khác. Hãy mở eWork trực tiếp trên trình duyệt.
    </p>
  </main>

  <main v-else class="min-h-dvh w-full bg-zinc-50 text-zinc-900 flex justify-center px-4 py-6 sm:py-12">
    <div class="w-full max-w-lg">
      <div class="mb-4 flex items-center gap-2">
        <img src="/icon.png" alt="" class="h-8 w-8 object-contain" />
        <span class="text-lg font-bold tracking-tight">eWork</span>
      </div>

      <section class="rounded-2xl border border-zinc-200 bg-white p-5 shadow-sm sm:p-8">
        <!-- Loading -->
        <div v-if="phase === 'loading'" class="flex items-center gap-3 py-10 text-sm text-zinc-600" role="status">
          <Loader2 class="h-5 w-5 animate-spin" aria-hidden="true" />
          Đang tải yêu cầu kết nối…
        </div>

        <!-- Redirecting after a decision -->
        <div v-else-if="phase === 'redirecting'" class="flex items-center gap-3 py-10 text-sm text-zinc-600" role="status" data-testid="redirecting">
          <Loader2 class="h-5 w-5 animate-spin" aria-hidden="true" />
          Đang chuyển về ứng dụng…
        </div>

        <!-- Not allowed (ADMIN, no organization, MCP disabled): access_denied -->
        <div v-else-if="phase === 'denied'" data-testid="consent-denied" class="space-y-4">
          <div class="flex items-start gap-3">
            <ShieldAlert class="mt-0.5 h-6 w-6 shrink-0 text-rose-600" aria-hidden="true" />
            <div class="space-y-1">
              <h1 class="text-lg font-semibold">Không thể kết nối Claude</h1>
              <p class="text-sm text-zinc-700" role="alert">{{ denied?.message || 'Tài khoản của bạn không được phép kết nối Claude.' }}</p>
            </div>
          </div>
          <p v-if="denied?.redirectTo" class="text-sm text-zinc-600">Bạn sẽ được chuyển về ứng dụng sau vài giây.</p>
          <Button v-if="denied?.redirectTo" type="button" variant="outline" class="h-11 w-full" @click="returnNow">
            Quay lại ứng dụng ngay
          </Button>
        </div>

        <!-- Terminal or load error -->
        <div v-else-if="phase === 'error'" data-testid="consent-error" class="space-y-4">
          <div class="flex items-start gap-3">
            <AlertTriangle class="mt-0.5 h-6 w-6 shrink-0 text-amber-600" aria-hidden="true" />
            <div class="space-y-1">
              <h1 class="text-lg font-semibold">Không thể tiếp tục kết nối</h1>
              <p class="text-sm text-zinc-700" role="alert" data-testid="error-message">{{ fatal?.message }}</p>
            </div>
          </div>
          <Button v-if="fatal?.retry" type="button" class="h-11 w-full" @click="load">Thử lại</Button>
          <Button
            v-if="fatal?.action === 'switch-account'"
            type="button"
            variant="outline"
            class="h-11 w-full"
            data-testid="switch-account"
            @click="switchAccount"
          >
            Đăng xuất và đăng nhập tài khoản khác
          </Button>
        </div>

        <!-- Consent form -->
        <form v-else-if="phase === 'ready'" class="space-y-6" novalidate data-testid="consent-form" @submit.prevent="decide('approve')">
          <header class="space-y-4">
            <div class="flex items-start gap-3">
              <ShieldCheck class="mt-0.5 h-6 w-6 shrink-0 text-blue-600" aria-hidden="true" />
              <h1 class="text-lg font-semibold leading-snug sm:text-xl">Một ứng dụng muốn truy cập eWork thay bạn</h1>
            </div>
            <div class="rounded-xl border border-blue-200 bg-blue-50 p-4">
              <p class="text-xs font-medium uppercase tracking-wide text-blue-800">Sau khi cho phép, bạn sẽ được chuyển về</p>
              <p class="mt-1 break-all font-mono text-xl font-semibold text-blue-950 sm:text-2xl" data-testid="redirect-host">
                {{ consent?.client?.redirectHost }}
              </p>
              <p class="mt-2 text-sm text-zinc-600" data-testid="client-name">
                Tên ứng dụng tự khai: <span class="font-medium text-zinc-800">{{ consent?.client?.name || 'không có' }}</span>
              </p>
            </div>
            <p class="text-xs text-zinc-500">Chỉ cho phép nếu bạn vừa bấm Connect trong Claude và địa chỉ trên đúng là nơi bạn đang dùng.</p>
          </header>

          <div class="space-y-1 text-sm">
            <p class="text-zinc-500">Tài khoản của bạn</p>
            <p class="font-medium text-zinc-900" data-testid="user-line">{{ userLine }}</p>
          </div>

          <div class="space-y-2 text-sm" data-testid="capabilities">
            <p class="font-medium text-zinc-900">
              Ứng dụng sẽ làm việc trong đúng quyền <span class="whitespace-nowrap">{{ summary.roleLabel }}</span> hiện tại của bạn:
            </p>
            <ul class="list-disc space-y-1 pl-5 text-zinc-700">
              <li v-for="item in summary.can" :key="item">{{ item }}</li>
            </ul>
            <p class="font-medium text-zinc-900">Không thể:</p>
            <ul class="list-disc space-y-1 pl-5 text-zinc-700">
              <li v-for="item in summary.cannot" :key="item">{{ item }}</li>
            </ul>
            <p class="text-zinc-600">{{ summary.dataNotice }}</p>
          </div>

          <fieldset class="space-y-2">
            <legend class="text-sm font-medium text-zinc-900">Thời hạn kết nối</legend>
            <div class="grid grid-cols-3 gap-2">
              <label
                v-for="days in durations"
                :key="days"
                class="flex h-11 cursor-pointer items-center justify-center gap-2 rounded-full border text-sm font-medium transition-colors has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-blue-500 has-[:focus-visible]:ring-offset-2"
                :class="durationDays === days ? 'border-zinc-900 bg-zinc-900 text-white' : 'border-zinc-300 bg-white text-zinc-800'"
              >
                <input v-model="durationDays" type="radio" name="durationDays" :value="days" class="sr-only" :data-testid="`duration-${days}`" />
                {{ days }} ngày
              </label>
            </div>
            <p class="text-xs text-zinc-500">Hết thời hạn, bạn cần kết nối lại. Bạn có thể thu hồi bất cứ lúc nào trong Cài đặt > MCP.</p>
          </fieldset>

          <div
            v-if="consent?.existingConnection"
            class="flex items-start gap-3 rounded-xl border border-amber-300 bg-amber-50 p-4 text-sm text-amber-900"
            data-testid="replace-warning"
          >
            <AlertTriangle class="mt-0.5 h-5 w-5 shrink-0" aria-hidden="true" />
            <p>
              Bạn đang có một kết nối<span v-if="consent.existingConnection.clientName"> ({{ consent.existingConnection.clientName }})</span><span v-if="consent.existingConnection.expiresAt">, hết hạn {{ formatDate(consent.existingConnection.expiresAt) }}</span>.
              Cho phép kết nối mới sẽ thu hồi kết nối đó.
            </p>
          </div>

          <div class="space-y-2">
            <label for="consent-password" class="text-sm font-medium text-zinc-900">Nhập lại mật khẩu eWork để xác nhận</label>
            <div class="relative">
              <input
                id="consent-password"
                ref="passwordInput"
                v-model="password"
                :type="showPassword ? 'text' : 'password'"
                name="password"
                autocomplete="current-password"
                autocapitalize="off"
                spellcheck="false"
                :disabled="Boolean(submitting)"
                :aria-invalid="formError ? 'true' : 'false'"
                :aria-describedby="formError ? 'consent-form-error' : undefined"
                class="h-11 w-full rounded-full border border-zinc-300 bg-white pl-4 pr-12 text-base outline-none focus-visible:border-zinc-500 disabled:opacity-60 sm:text-sm"
              />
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
          </div>

          <p
            v-if="formError"
            id="consent-form-error"
            ref="errorBox"
            tabindex="-1"
            role="alert"
            class="rounded-xl border border-rose-200 bg-rose-50 p-3 text-sm text-rose-800 outline-none"
            data-testid="form-error"
          >
            {{ formError }}
          </p>

          <div class="grid grid-cols-2 gap-3">
            <Button
              type="button"
              variant="outline"
              class="h-11"
              :disabled="Boolean(submitting)"
              data-testid="deny"
              @click="decide('deny')"
            >
              <Loader2 v-if="submitting === 'deny'" class="animate-spin" aria-hidden="true" />
              Từ chối
            </Button>
            <Button type="submit" class="h-11" :disabled="Boolean(submitting)" data-testid="approve">
              <Loader2 v-if="submitting === 'approve'" class="animate-spin" aria-hidden="true" />
              Cho phép
            </Button>
          </div>

          <p v-if="consent?.expiresAt" class="text-center text-xs text-zinc-500">
            Yêu cầu này hết hạn lúc {{ formatTime(consent.expiresAt) }}.
          </p>
        </form>
      </section>
    </div>
  </main>
</template>

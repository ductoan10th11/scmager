<script setup>
import { ref, onMounted, onUnmounted, computed } from 'vue'
import { useRouter } from 'vue-router'
import {
  Building2,
  Award,
  Sparkles,
  CheckCircle2,
  RefreshCw,
} from 'lucide-vue-next'
import { CommuneStatService } from './services/commune-stat.service'
import IocMetricCard from './components/IocMetricCard.vue'
import MetricSourceDialog from './components/MetricSourceDialog.vue'

const router = useRouter()

const dashboardFilter = ref('ALL') // 'ALL' | 'CHUNG' | 'DANG_UY' | 'UBND' | 'MTTQ'
const isLoading = ref(false)
const isSyncing = ref(false)

// Đồng hồ thời gian thực (Live System Clock)
const currentTime = ref('')
const currentDate = ref('')
let clockTimer = null

const updateClock = () => {
  const now = new Date()
  currentTime.value = now.toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit', second: '2-digit' })
  currentDate.value = now.toLocaleDateString('vi-VN', { weekday: 'long', day: '2-digit', month: '2-digit', year: 'numeric' })
}

// Dialog xem báo cáo nguồn
const isSourceDialogOpen = ref(false)
const activeMetric = ref(null)
const activeSourceReport = ref(null)
const toastMessage = ref(null)

const overviewData = ref({
  communeName: 'Xã Thiện Tân',
  year: 2026,
  metrics: [],
  recentReports: [],
})

const showToast = (message) => {
  toastMessage.value = message
  setTimeout(() => {
    toastMessage.value = null
  }, 3500)
}

const loadData = async () => {
  isLoading.value = true
  try {
    const data = await CommuneStatService.getIocOverview({
      year: 2026,
      period: 'Tháng 9/2026',
      category: 'ALL',
    })
    overviewData.value = data
  } catch (err) {
    console.error('Lỗi tải dữ liệu điều hành:', err)
  } finally {
    isLoading.value = false
  }
}

// Map các chỉ tiêu theo mã code để render động
const metricsMap = computed(() => {
  const map = {}
  for (const m of overviewData.value.metrics || []) {
    map[m.code] = m
  }
  return map
})

// Đồng bộ tự động số hồ sơ từ eWork
const handleSyncEwork = async () => {
  isSyncing.value = true
  try {
    const res = await CommuneStatService.syncFromEwork(2026, 'Tháng 9/2026')
    if (res?.success) {
      showToast('Đã đồng bộ số liệu hồ sơ từ eWork vào CSDL!')
      await loadData()
    } else {
      showToast(res?.message || 'Chưa có đủ dữ liệu eWork để đồng bộ.')
    }
  } catch (err) {
    console.error(err)
    showToast('Không thể đồng bộ eWork lúc này.')
  } finally {
    isSyncing.value = false
  }
}

// 19 chỉ tiêu tiêu chuẩn toàn diện KTXH & Hệ thống chính trị xã
const STANDARD_METRICS_META = {
  DAN_SO: { name: 'Dân số toàn xã', category: 'CHUNG', unit: 'người', icon: 'Users', isCore: true },
  HO_DAN: { name: 'Tổng số hộ gia đình', category: 'CHUNG', unit: 'hộ', icon: 'Home', isCore: true },
  DIEN_TICH: { name: 'Diện tích tự nhiên', category: 'CHUNG', unit: 'km²', icon: 'MapPin', isCore: true },
  THON_TDP: { name: 'Thôn, tổ dân phố', category: 'CHUNG', unit: 'thôn', icon: 'Building2', isCore: true },
  CAN_BO_CC: { name: 'Cán bộ, công chức, VC', category: 'CHUNG', unit: 'người', icon: 'UserCheck', isCore: false },
  DANG_VIEN: { name: 'Tổng số đảng viên', category: 'CHUNG', unit: 'đồng chí', icon: 'Award', isCore: true },
  TO_CHUC_DANG: { name: 'Tổ chức đảng, chi bộ trực thuộc', category: 'DANG_UY', unit: 'chi bộ', icon: 'Building2', isCore: false },
  DANG_VIEN_KET_NAP: { name: 'Đảng viên kết nạp trong năm', category: 'DANG_UY', unit: 'đảng viên', icon: 'Award', isCore: false },
  CHI_BO_HOAN_THANH_TOT: { name: 'Tỷ lệ chi bộ HT tốt nhiệm vụ', category: 'DANG_UY', unit: '%', icon: 'Award', isCore: false },
  NV_CAP_UY_HOAN_THANH: { name: 'Tỷ lệ nhiệm vụ cấp ủy hoàn thành', category: 'DANG_UY', unit: '%', icon: 'CheckCircle2', isCore: false },
  HO_SO_HANH_CHINH: { name: 'Hồ sơ hành chính tiếp nhận', category: 'UBND', unit: 'hồ sơ', icon: 'FileText', isCore: true },
  HO_SO_DUNG_HAN: { name: 'Tỷ lệ giải quyết đúng hạn', category: 'UBND', unit: '%', icon: 'CheckCircle2', isCore: true },
  THU_NGAN_SACH: { name: 'Kết quả thu ngân sách địa bàn', category: 'UBND', unit: 'triệu đồng', icon: 'Coins', isCore: true },
  GIAI_NGAN_VON: { name: 'Giải ngân vốn đầu tư công', category: 'UBND', unit: 'triệu đồng', icon: 'TrendingUp', isCore: false },
  HO_NGHEO_CAN_NGHEO: { name: 'Số hộ nghèo và cận nghèo', category: 'UBND', unit: 'hộ', icon: 'Heart', isCore: true },
  TY_LE_BHYT: { name: 'Tỷ lệ người dân tham gia BHYT', category: 'UBND', unit: '%', icon: 'TrendingUp', isCore: false },
  PHAN_ANH_KIEN_NGHI: { name: 'Phản ánh, kiến nghị xử lý', category: 'UBND', unit: 'đơn', icon: 'MessageSquare', isCore: true },
  DOAN_VIEN_HOI_VIEN: { name: 'Tổng số đoàn viên, hội viên', category: 'MTTQ', unit: 'người', icon: 'Users', isCore: false },
  PHONG_TRAO_TRIEN_KHAI: { name: 'Số cuộc vận động, phong trào', category: 'MTTQ', unit: 'cuộc', icon: 'Sparkles', isCore: false },
}

// 10 chỉ tiêu cốt lõi đại diện toàn cảnh KTXH & Hệ thống chính trị xã
const core10MetricCodes = [
  'DAN_SO',
  'HO_DAN',
  'DIEN_TICH',
  'THON_TDP',
  'DANG_VIEN',
  'HO_SO_HANH_CHINH',
  'HO_SO_DUNG_HAN',
  'THU_NGAN_SACH',
  'HO_NGHEO_CAN_NGHEO',
  'PHAN_ANH_KIEN_NGHI',
]

// Lấy thông tin chỉ tiêu theo mã, luôn đảm bảo giá trị mặc định = 0 nếu chưa có
const getMetricByCode = (code) => {
  const found = (overviewData.value.metrics || []).find((m) => m.code === code)
  if (found) {
    return {
      ...found,
      actualValue: found.actualValue ?? 0,
    }
  }
  const meta = STANDARD_METRICS_META[code] || {}
  return {
    code,
    name: meta.name || code,
    category: meta.category || 'CHUNG',
    unit: meta.unit || '',
    actualValue: 0,
    targetValue: null,
    completionRate: 0,
    icon: meta.icon || 'TrendingUp',
    isCore: meta.isCore || false,
    sourceEvidence: 'Chưa có số liệu phát sinh từ báo cáo cho chỉ tiêu này (mặc định = 0).',
    sourceReportId: overviewData.value.recentReports?.find((r) => r.category === meta.category) || overviewData.value.recentReports?.[0] || null,
  }
}

const getMetricValue = (code) => {
  const m = getMetricByCode(code)
  return m.actualValue ?? 0
}

const getFormattedMetricValue = (code) => {
  const val = getMetricValue(code)
  if (typeof val === 'number') {
    return val.toLocaleString('vi-VN')
  }
  return String(val)
}

const getMetricRate = (code) => {
  const m = getMetricByCode(code)
  return m.completionRate ?? 0
}

// Số theo định dạng VN (97,8 thay vì 97.8) cho phần trăm/tỷ lệ
const formatNumber = (val) => (typeof val === 'number' ? val.toLocaleString('vi-VN') : String(val ?? 0))
const getFormattedMetricRate = (code) => formatNumber(getMetricRate(code))

// Tab lọc khối chuyên ngành
const FILTER_TABS = [
  { key: 'ALL', label: 'Tất cả' },
  { key: 'CHUNG', label: 'Toàn xã' },
  { key: 'DANG_UY', label: 'Đảng ủy' },
  { key: 'UBND', label: 'UBND' },
  { key: 'MTTQ', label: 'MTTQ' },
]

// Ba trụ cột: Đảng ủy - UBND - MTTQ (mỗi dòng bấm được để xem báo cáo nguồn)
const pillars = computed(() => [
  {
    key: 'DANG_UY',
    title: 'Đảng ủy',
    icon: Award,
    badge: { code: 'TO_CHUC_DANG', text: `${getFormattedMetricValue('TO_CHUC_DANG')} chi bộ`, title: 'Xem báo cáo số liệu Chi bộ' },
    rows: [
      { code: 'DANG_VIEN', label: 'Đảng viên', value: `${getFormattedMetricValue('DANG_VIEN')} đồng chí`, title: 'Xem báo cáo Đảng viên' },
      { code: 'DANG_VIEN_KET_NAP', label: 'Kết nạp mới', value: `${getFormattedMetricValue('DANG_VIEN_KET_NAP')} (${getFormattedMetricRate('DANG_VIEN_KET_NAP')}%)`, title: 'Xem báo cáo Kết nạp Đảng' },
      { code: 'CHI_BO_HOAN_THANH_TOT', label: 'Chi bộ hoàn thành tốt', value: `${getFormattedMetricValue('CHI_BO_HOAN_THANH_TOT')}%`, title: 'Xem báo cáo Đánh giá Chi bộ' },
      { code: 'NV_CAP_UY_HOAN_THANH', label: 'Hoàn thành nhiệm vụ cấp ủy', value: `${getFormattedMetricValue('NV_CAP_UY_HOAN_THANH')}%`, title: 'Xem báo cáo Hoàn thành nhiệm vụ cấp ủy' },
    ],
  },
  {
    key: 'UBND',
    title: 'UBND',
    icon: Building2,
    badge: { code: 'CAN_BO_CC', text: `${getFormattedMetricValue('CAN_BO_CC')} cán bộ`, title: 'Xem báo cáo Đội ngũ cán bộ' },
    rows: [
      { code: 'HO_SO_HANH_CHINH', label: 'Hồ sơ TTHC', value: `${getFormattedMetricValue('HO_SO_HANH_CHINH')} hồ sơ`, title: 'Xem báo cáo Tiếp nhận Hồ sơ TTHC' },
      { code: 'HO_SO_DUNG_HAN', label: 'Giải quyết đúng hạn', value: `${getFormattedMetricValue('HO_SO_DUNG_HAN')}%`, title: 'Xem báo cáo Tỷ lệ giải quyết đúng hạn' },
      { code: 'THU_NGAN_SACH', label: 'Thu ngân sách', value: `${getFormattedMetricValue('THU_NGAN_SACH')} triệu (${getFormattedMetricRate('THU_NGAN_SACH')}%)`, title: 'Xem báo cáo Thu ngân sách' },
      { code: 'GIAI_NGAN_VON', label: 'Giải ngân vốn ĐTC', value: `${getFormattedMetricValue('GIAI_NGAN_VON')} triệu (${getFormattedMetricRate('GIAI_NGAN_VON')}%)`, title: 'Xem báo cáo Giải ngân vốn đầu tư công' },
    ],
  },
  {
    key: 'MTTQ',
    title: 'MTTQ',
    icon: Sparkles,
    badge: { code: 'DOAN_VIEN_HOI_VIEN', text: `${getFormattedMetricValue('DOAN_VIEN_HOI_VIEN')} đoàn viên`, title: 'Xem báo cáo Đoàn viên, hội viên' },
    rows: [
      { code: 'PHONG_TRAO_TRIEN_KHAI', label: 'Phong trào, cuộc vận động', value: `${getFormattedMetricValue('PHONG_TRAO_TRIEN_KHAI')} phong trào`, title: 'Xem báo cáo Phong trào NTM' },
      { code: 'TY_LE_BHYT', label: 'Tỷ lệ tham gia BHYT', value: `${getFormattedMetricValue('TY_LE_BHYT')}%`, title: 'Xem báo cáo Tỷ lệ BHYT' },
      { code: 'HO_NGHEO_CAN_NGHEO', label: 'Hộ nghèo, cận nghèo', value: `${getFormattedMetricValue('HO_NGHEO_CAN_NGHEO')} hộ`, title: 'Xem báo cáo Hộ nghèo và cận nghèo' },
      { code: 'PHAN_ANH_KIEN_NGHI', label: 'Xử lý kiến nghị', value: `${getFormattedMetricValue('PHAN_ANH_KIEN_NGHI')} đơn (${getFormattedMetricRate('PHAN_ANH_KIEN_NGHI')}%)`, title: 'Xem báo cáo Xử lý phản ánh, kiến nghị' },
    ],
  },
])

// Danh sách thẻ hiển thị trên Dashboard theo bộ lọc khối (luôn hiển thị đủ và = 0 nếu chưa có số liệu)
const displayMetrics = computed(() => {
  if (dashboardFilter.value === 'ALL') {
    return core10MetricCodes.map((code) => getMetricByCode(code))
  }
  const categoryCodes = Object.keys(STANDARD_METRICS_META).filter(
    (code) => STANDARD_METRICS_META[code].category === dashboardFilter.value
  )
  return categoryCodes.map((code) => getMetricByCode(code))
})

// Click vào card số liệu hoặc dòng chỉ tiêu -> Mở dialog trích dẫn báo cáo gốc gần nhất
const handleCardClick = async (metric) => {
  if (!metric) return
  activeMetric.value = metric
  activeSourceReport.value = await CommuneStatService.getSourceReportForMetric(
    metric,
    overviewData.value.recentReports || []
  )
  isSourceDialogOpen.value = true
}

// Click theo mã code
const handleMetricClickByCode = async (code) => {
  const metric = getMetricByCode(code)
  await handleCardClick(metric)
}

// Từ dialog chuyển thẳng sang trang Báo cáo
const handleJumpToReport = (report) => {
  isSourceDialogOpen.value = false
  const repId = report?._id || report?.id
  if (repId) {
    router.push({ path: '/commune-reports', query: { reportId: repId } })
  } else {
    router.push('/commune-reports')
  }
}

onMounted(() => {
  updateClock()
  clockTimer = setInterval(updateClock, 1000)
  loadData()
})

onUnmounted(() => {
  if (clockTimer) clearInterval(clockTimer)
})
</script>

<template>
  <!-- Desktop: vừa khít 1 màn hình (không cuộn). Mobile: cuộn bình thường. -->
  <div class="mx-auto flex w-full min-w-0 max-w-7xl flex-col gap-4 font-sans select-none md:h-full lg:gap-5">
    <!-- Toast thông báo kết quả -->
    <transition
      enter-active-class="transform ease-out duration-200 transition"
      enter-from-class="translate-y-2 opacity-0"
      enter-to-class="translate-y-0 opacity-100"
      leave-active-class="transition ease-in duration-100"
      leave-from-class="opacity-100"
      leave-to-class="opacity-0"
    >
      <div
        v-if="toastMessage"
        class="fixed bottom-20 md:bottom-5 right-5 z-50 flex items-center gap-2.5 bg-zinc-900 text-white px-4 py-3 rounded-2xl shadow-xl text-xs font-semibold max-w-md ml-auto"
      >
        <CheckCircle2 :size="16" class="text-emerald-400 shrink-0" />
        <span>{{ toastMessage }}</span>
      </div>
    </transition>

    <!-- Tiêu đề + đồng hồ -->
    <header class="flex shrink-0 flex-wrap items-end justify-between gap-x-6 gap-y-3">
      <div class="min-w-0">
        <p class="text-xs font-medium text-white/75">Trung tâm điều hành</p>
        <h1 class="mt-1 text-2xl font-semibold tracking-tight text-white sm:text-[28px]">Ủy ban nhân dân xã Thiện Tân</h1>
      </div>
      <div class="text-left sm:text-right">
        <div class="text-2xl font-semibold leading-none tabular-nums text-white">{{ currentTime || '--:--:--' }}</div>
        <div class="mt-1.5 text-xs capitalize text-white/75">{{ currentDate }}</div>
      </div>
    </header>

    <!-- Bộ lọc khối + tác vụ -->
    <div class="flex shrink-0 flex-wrap items-center justify-between gap-3">
      <div class="flex max-w-full items-center gap-0.5 overflow-x-auto no-scrollbar rounded-full bg-white/20 p-1 ring-1 ring-inset ring-white/25 backdrop-blur-2xl">
        <button
          v-for="tab in FILTER_TABS"
          :key="tab.key"
          type="button"
          class="h-7 shrink-0 whitespace-nowrap rounded-full px-3.5 text-xs font-medium transition-colors cursor-pointer"
          :class="dashboardFilter === tab.key ? 'bg-white text-zinc-900' : 'text-white hover:bg-white/15'"
          :aria-pressed="dashboardFilter === tab.key"
          @click="dashboardFilter = tab.key"
        >
          {{ tab.label }}
        </button>
      </div>

      <div class="flex items-center gap-2">
        <button
          type="button"
          class="inline-flex h-8 items-center gap-1.5 rounded-full bg-white/20 px-3.5 text-xs font-medium text-white ring-1 ring-inset ring-white/25 backdrop-blur-2xl transition-colors hover:bg-white/30 disabled:cursor-not-allowed disabled:opacity-60 cursor-pointer"
          :disabled="isLoading || isSyncing"
          @click="loadData"
        >
          <RefreshCw :size="13" :class="{ 'animate-spin': isLoading }" />
          Làm mới
        </button>
        <button
          type="button"
          class="inline-flex h-8 items-center gap-1.5 rounded-full bg-white/20 px-3.5 text-xs font-medium text-white ring-1 ring-inset ring-white/25 backdrop-blur-2xl transition-colors hover:bg-white/30 disabled:cursor-not-allowed disabled:opacity-60 cursor-pointer"
          :disabled="isSyncing"
          @click="handleSyncEwork"
        >
          <RefreshCw :size="13" :class="{ 'animate-spin': isSyncing }" />
          Đồng bộ eWork
        </button>
      </div>
    </div>

    <!-- Thẻ chỉ tiêu -->
    <div class="grid shrink-0 grid-cols-2 gap-3 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5" :aria-busy="isLoading">
      <IocMetricCard
        v-for="(card, idx) in displayMetrics"
        :key="card._id || card.id || card.code || idx"
        :metric="card"
        :index="idx"
        @click="handleCardClick"
      />
    </div>

    <!-- Đảng ủy - UBND - MTTQ -->
    <div class="grid grid-cols-1 gap-3 md:min-h-0 md:grid-cols-3 md:grid-rows-1">
      <section
        v-for="pillar in pillars"
        :key="pillar.key"
        class="flex min-h-0 flex-col rounded-2xl bg-white/60 p-4 ring-1 ring-inset ring-white/50 backdrop-blur-2xl backdrop-saturate-150"
      >
        <header class="flex shrink-0 items-center justify-between gap-3">
          <h3 class="flex items-center gap-2 text-sm font-semibold text-zinc-900">
            <component :is="pillar.icon" :size="16" class="text-zinc-500" />
            {{ pillar.title }}
          </h3>
          <button
            type="button"
            class="text-xs tabular-nums text-zinc-600 underline-offset-2 hover:text-zinc-900 hover:underline cursor-pointer"
            :title="pillar.badge.title"
            @click="handleMetricClickByCode(pillar.badge.code)"
          >
            {{ pillar.badge.text }}
          </button>
        </header>

        <div class="mt-2 min-h-0 flex-1 overflow-y-auto no-scrollbar">
          <button
            v-for="row in pillar.rows"
            :key="row.code"
            type="button"
            class="flex w-full items-center justify-between gap-3 border-b border-zinc-900/5 py-2 text-left text-[13px] last:border-0 hover:text-zinc-900 cursor-pointer"
            :title="row.title"
            @click="handleMetricClickByCode(row.code)"
          >
            <span class="min-w-0 truncate text-zinc-700">{{ row.label }}</span>
            <span class="shrink-0 font-semibold tabular-nums text-zinc-900">{{ row.value }}</span>
          </button>
        </div>
      </section>
    </div>

    <!-- Dialog xem báo cáo nguồn khi click vào card chỉ tiêu -->
    <MetricSourceDialog
      v-model:open="isSourceDialogOpen"
      :metric="activeMetric"
      :source-report="activeSourceReport"
      @select-report="handleJumpToReport"
    />
  </div>
</template>

<script setup>
import { computed } from 'vue'
import {
  Users,
  Home,
  MapPin,
  Building2,
  Award,
  FileText,
  CheckCircle2,
  Coins,
  Heart,
  MessageSquare,
  TrendingUp,
} from 'lucide-vue-next'

const props = defineProps({
  metric: {
    type: Object,
    required: true,
  },
  index: {
    type: Number,
    default: 0,
  },
})

const emit = defineEmits(['click'])

const code = computed(() => props.metric.code || '')

// Icon đơn sắc theo mã chỉ tiêu
const ICON_BY_CODE = {
  DAN_SO: Users,
  HO_DAN: Home,
  DIEN_TICH: MapPin,
  THON_TDP: Building2,
  DANG_VIEN: Award,
  HO_SO_HANH_CHINH: FileText,
  HO_SO_DUNG_HAN: CheckCircle2,
  DUNG_HAN: CheckCircle2,
  THU_NGAN_SACH: Coins,
  HO_NGHEO_CAN_NGHEO: Heart,
  HO_NGHEO: Heart,
  PHAN_ANH_KIEN_NGHI: MessageSquare,
  KIEN_NGHI: MessageSquare,
}

const icon = computed(() => ICON_BY_CODE[code.value] || TrendingUp)

const completionRate = computed(() => {
  const rate = Number(props.metric.completionRate)
  return Number.isFinite(rate) && rate > 0 ? rate : null
})

// Định dạng giá trị hiển thị chuẩn Việt Nam
const formattedValue = computed(() => {
  const val = props.metric.actualValue
  if (val === null || val === undefined) return '0'
  if (typeof val === 'number') {
    if (val % 1 !== 0) {
      return val.toLocaleString('vi-VN', { minimumFractionDigits: 1, maximumFractionDigits: 1 })
    }
    return val.toLocaleString('vi-VN')
  }
  return String(val)
})

const onActivate = () => emit('click', props.metric)
</script>

<template>
  <div
    role="button"
    tabindex="0"
    :title="`${metric.name} — xem báo cáo nguồn`"
    class="flex flex-col rounded-2xl bg-white/60 p-4 ring-1 ring-inset ring-white/50 backdrop-blur-2xl backdrop-saturate-150 transition-colors hover:bg-white/75 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white cursor-pointer select-none"
    @click="onActivate"
    @keydown.enter.prevent="onActivate"
    @keydown.space.prevent="onActivate"
  >
    <div class="flex items-start justify-between gap-2">
      <span class="line-clamp-2 min-h-[2lh] text-[13px] font-medium leading-snug text-zinc-700">{{ metric.name }}</span>
      <component :is="icon" :size="16" class="mt-0.5 shrink-0 text-zinc-500" />
    </div>

    <div class="mt-2 flex items-baseline gap-1.5">
      <span class="text-[26px] font-semibold leading-none tracking-tight tabular-nums text-zinc-900">{{ formattedValue }}</span>
      <span v-if="metric.unit" class="text-xs text-zinc-600">{{ metric.unit }}</span>
    </div>

    <div class="mt-2 h-4 text-xs tabular-nums text-zinc-600">
      <template v-if="completionRate !== null">Đạt {{ completionRate.toLocaleString('vi-VN') }}% kế hoạch</template>
    </div>
  </div>
</template>

<script setup>
import { computed } from 'vue'
import { AlertTriangle, Ban, CheckCircle2, Clock3, Loader2, ShieldCheck } from 'lucide-vue-next'
import { Button } from '@/components/ui/button'
import { CARD_STATUS_TEXT } from './useAssistant'

// Preview of a write proposed by the assistant: nothing happens until "Xác nhận".
const props = defineProps({ card: { type: Object, required: true } })
const emit = defineEmits(['confirm', 'cancel'])

const statusMeta = computed(() => ({
  pending: { icon: ShieldCheck, class: 'bg-amber-50 text-amber-700' },
  done: { icon: CheckCircle2, class: 'bg-emerald-50 text-emerald-700' },
  stale: { icon: AlertTriangle, class: 'bg-amber-50 text-amber-800' },
  failed: { icon: AlertTriangle, class: 'bg-rose-50 text-rose-700' },
  cancelled: { icon: Ban, class: 'bg-zinc-100 text-zinc-600' },
  expired: { icon: Clock3, class: 'bg-zinc-100 text-zinc-600' },
}[props.card.status] ?? { icon: AlertTriangle, class: 'bg-zinc-100 text-zinc-600' }))

const statusText = computed(() => CARD_STATUS_TEXT[props.card.status] ?? props.card.status)
const detailMessage = computed(() => {
  const message = props.card.message
  if (!message || message === statusText.value) return ''
  return message
})
</script>

<template>
  <div class="rounded-xl border border-zinc-200 bg-white p-3 shadow-xs" data-testid="assistant-action-card" :data-status="card.status">
    <div class="flex items-start justify-between gap-2">
      <p class="text-sm font-bold text-zinc-900">{{ card.title }}</p>
      <span class="inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-bold" :class="statusMeta.class" data-testid="assistant-card-status">
        <component :is="statusMeta.icon" class="h-3 w-3" />
        {{ statusText }}
      </span>
    </div>
    <p class="mt-1.5 text-xs leading-5 text-zinc-600">{{ card.summary }}</p>

    <ul v-if="card.changes?.length" class="mt-2 space-y-1 rounded-lg bg-zinc-50 px-2.5 py-2 text-xs">
      <li v-for="(change, index) in card.changes" :key="`c-${index}`" class="flex flex-wrap gap-x-1.5">
        <span class="font-semibold text-zinc-500">{{ change.label }}:</span>
        <span class="text-zinc-500 line-through decoration-zinc-300">{{ change.before }}</span>
        <span class="text-zinc-400">→</span>
        <span class="font-semibold text-zinc-900">{{ change.after }}</span>
      </li>
    </ul>

    <dl v-if="card.details?.length" class="mt-2 grid grid-cols-[auto_minmax(0,1fr)] gap-x-2 gap-y-1 text-xs">
      <template v-for="(detail, index) in card.details" :key="`d-${index}`">
        <dt class="font-semibold text-zinc-500">{{ detail.label }}</dt>
        <dd class="break-words text-zinc-800">{{ detail.value }}</dd>
      </template>
    </dl>

    <p v-if="card.people?.length" class="mt-2 text-xs text-zinc-600">
      <span class="font-semibold text-zinc-500">Người liên quan:</span> {{ card.people.join('; ') }}
    </p>

    <p v-if="detailMessage" class="mt-2 rounded-lg bg-zinc-50 px-2.5 py-1.5 text-xs text-zinc-700" data-testid="assistant-card-message">{{ detailMessage }}</p>

    <div v-if="card.status === 'pending'" class="mt-3 flex justify-end gap-2">
      <Button variant="outline" size="sm" class="h-8 rounded-full px-3 text-xs" :disabled="card.busy" data-testid="assistant-card-cancel" @click="emit('cancel', card.actionId)">
        Hủy
      </Button>
      <Button size="sm" class="h-8 rounded-full bg-indigo-600 px-3 text-xs text-white hover:bg-indigo-700" :disabled="card.busy" data-testid="assistant-card-confirm" @click="emit('confirm', card.actionId)">
        <Loader2 v-if="card.busy" class="h-3.5 w-3.5 animate-spin" />
        Xác nhận
      </Button>
    </div>
  </div>
</template>

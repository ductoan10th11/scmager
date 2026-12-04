<script setup>
import { watch } from 'vue'
import { Sparkles } from 'lucide-vue-next'
import { useAuth } from '@/features/auth/composables/useAuth'
import { resetAssistantState, useAssistant } from './useAssistant'

// Fixed "Trợ lý" entry of the nav, right above the notifications (Epic 10).
// Shown only when the server says the assistant is available to this user.
defineProps({ collapsed: { type: Boolean, default: false } })

const { user } = useAuth()
const assistant = useAssistant()

watch(() => user.value?.id ?? user.value?._id ?? null, (id, previous) => {
  if (previous !== undefined && id !== previous) resetAssistantState()
  if (id && user.value?.role?.code !== 'ADMIN') void assistant.loadStatus({ force: previous !== undefined })
}, { immediate: true })
</script>

<template>
  <!-- No "open" look: while the window is out the button itself has become it (hidden). -->
  <div v-if="user && user.role?.code !== 'ADMIN' && assistant.available.value" class="w-full">
    <button
      type="button"
      class="relative flex h-11 w-full items-center gap-3 overflow-hidden rounded-full px-3 transition-colors"
      :class="[
        collapsed ? 'md:justify-center' : '',
        'text-zinc-500 hover:bg-zinc-200/50 hover:text-zinc-900',
      ]"
      title="Trợ lý eWork"
      aria-label="Trợ lý eWork"
      data-testid="assistant-nav-button"
      data-assistant-trigger
      @click="assistant.state.open ? assistant.closeAssistant() : assistant.openAssistant({ from: $event.currentTarget })"
    >
      <Sparkles class="h-5 w-5 shrink-0 text-indigo-500" />
      <span class="whitespace-nowrap text-[10px] font-medium md:text-sm" :class="collapsed ? 'md:hidden' : ''">Trợ lý</span>
    </button>
  </div>
</template>

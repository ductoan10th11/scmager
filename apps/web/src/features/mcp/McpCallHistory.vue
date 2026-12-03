<script setup>
import { onMounted, ref } from 'vue'
import { AlertCircle, ChevronLeft, ChevronRight, History, Loader2, RefreshCw } from 'lucide-vue-next'
import { Button } from '@/components/ui/button'
import { McpConnectionService } from './services/mcp-connection.service'
import { OUTCOME_LABELS, argsSummary, callLabel, formatDateTime } from './mcp-format'

const PAGE_SIZE = 10

const rows = ref([])
const pagination = ref({ page: 1, totalPages: 0, total: 0, hasMore: false })
const loading = ref(false)
const error = ref('')

const OUTCOME_CLASSES = {
  ok: 'bg-emerald-50 text-emerald-700',
  denied: 'bg-amber-50 text-amber-700',
  error: 'bg-rose-50 text-rose-700',
}

const load = async (page = 1) => {
  loading.value = true
  error.value = ''
  try {
    const result = await McpConnectionService.listMyCalls({ page, limit: PAGE_SIZE })
    rows.value = result?.data ?? []
    pagination.value = result?.pagination ?? { page, totalPages: 0, total: 0, hasMore: false }
  } catch (err) {
    error.value = err.message || 'Không thể tải lịch sử sử dụng.'
  } finally {
    loading.value = false
  }
}

onMounted(() => load(1))
</script>

<template>
  <article class="bg-white border border-zinc-200/70 rounded-[32px] p-5 sm:p-6 shadow-sm" data-testid="mcp-history">
    <div class="flex items-center justify-between gap-3">
      <div class="flex items-center gap-3 min-w-0">
        <div class="h-10 w-10 rounded-xl bg-zinc-100 text-zinc-600 flex items-center justify-center shrink-0">
          <History class="w-5 h-5" />
        </div>
        <div class="min-w-0">
          <h2 class="font-bold text-zinc-900">Lịch sử sử dụng</h2>
          <p class="text-sm text-zinc-500 font-medium">Các lần Claude gọi eWork bằng tài khoản của bạn.</p>
        </div>
      </div>
      <Button variant="ghost" size="icon" class="shrink-0" :disabled="loading" aria-label="Tải lại lịch sử" @click="load(pagination.page || 1)">
        <RefreshCw class="w-4 h-4" :class="loading ? 'animate-spin' : ''" />
      </Button>
    </div>

    <div v-if="loading && !rows.length" class="mt-4 flex items-center gap-2 text-sm text-zinc-500" data-testid="mcp-history-loading" role="status">
      <Loader2 class="w-4 h-4 animate-spin" /> Đang tải…
    </div>
    <div v-else-if="error" class="mt-4 flex flex-col sm:flex-row sm:items-center gap-2" data-testid="mcp-history-error" role="alert">
      <p class="flex items-center gap-2 text-sm font-medium text-rose-600 flex-1"><AlertCircle class="w-4 h-4 shrink-0" />{{ error }}</p>
      <Button variant="outline" class="rounded-full font-bold min-h-11" @click="load(pagination.page || 1)">Thử lại</Button>
    </div>
    <p v-else-if="!rows.length" class="mt-4 rounded-xl bg-zinc-50 px-4 py-3 text-sm font-medium text-zinc-600" data-testid="mcp-history-empty">
      Chưa có lần gọi nào.
    </p>
    <template v-else>
      <ul class="mt-4 divide-y divide-zinc-100" data-testid="mcp-history-list">
        <li v-for="row in rows" :key="row.id" class="py-3 flex flex-col sm:flex-row sm:items-center gap-1 sm:gap-4" data-testid="mcp-history-row">
          <span class="text-xs font-medium text-zinc-500 sm:w-36 shrink-0">{{ formatDateTime(row.createdAt) }}</span>
          <span class="min-w-0 flex-1">
            <span class="block font-mono text-sm font-bold text-zinc-900 break-all">{{ callLabel(row) }}</span>
            <span v-if="argsSummary(row.args)" class="block text-xs text-zinc-500 break-words">{{ argsSummary(row.args) }}</span>
          </span>
          <span class="flex items-center gap-2 shrink-0">
            <span class="rounded-full px-2.5 py-0.5 text-xs font-bold" :class="OUTCOME_CLASSES[row.outcome] || 'bg-zinc-100 text-zinc-600'">
              {{ OUTCOME_LABELS[row.outcome] || row.outcome }}<template v-if="row.code"> · {{ row.code }}</template>
            </span>
            <span class="text-xs text-zinc-400">{{ row.durationMs }} ms</span>
          </span>
        </li>
      </ul>
      <div v-if="pagination.totalPages > 1" class="mt-3 flex items-center justify-between gap-2" data-testid="mcp-history-pager">
        <Button variant="outline" class="rounded-full min-h-11 gap-1" :disabled="loading || pagination.page <= 1" data-testid="mcp-history-prev" @click="load(pagination.page - 1)">
          <ChevronLeft class="w-4 h-4" /> Trước
        </Button>
        <span class="text-sm font-medium text-zinc-600">Trang {{ pagination.page }}/{{ pagination.totalPages }}</span>
        <Button variant="outline" class="rounded-full min-h-11 gap-1" :disabled="loading || !pagination.hasMore" data-testid="mcp-history-next" @click="load(pagination.page + 1)">
          Sau <ChevronRight class="w-4 h-4" />
        </Button>
      </div>
    </template>
  </article>
</template>

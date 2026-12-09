<script setup>
import { computed, onMounted, ref } from 'vue'
import { AlertCircle, ListOrdered, Loader2, Plus, Save, Trash2, Undo2 } from 'lucide-vue-next'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { http } from '@/shared/api/http'

// Score of an outgoing document by its "Hình thức" (documentForm), per organization.
// The server decides who may edit (canEdit); this card only follows it.
const entries = ref([])
const saved = ref([])
const isDefault = ref(true)
const canEdit = ref(false)
const loading = ref(false)
const saving = ref(false)
const error = ref('')
const success = ref('')

const keyOf = (name) => String(name ?? '')
  .normalize('NFD').replace(/\p{Diacritic}/gu, '').replace(/[đĐ]/g, 'd').replace(/\s+/gu, '').toLowerCase()

const duplicates = computed(() => {
  const seen = new Map()
  for (const entry of entries.value) {
    const key = keyOf(entry.name)
    if (key) seen.set(key, (seen.get(key) ?? 0) + 1)
  }
  return new Set([...seen].filter(([, count]) => count > 1).map(([key]) => key))
})
const dirty = computed(() => JSON.stringify(entries.value) !== JSON.stringify(saved.value))
const invalid = computed(() => entries.value.some((entry) =>
  !String(entry.name ?? '').trim()
  || entry.point === '' || entry.point === null
  || !Number.isFinite(Number(entry.point)) || Number(entry.point) < 0 || Number(entry.point) > 1000
  || duplicates.value.has(keyOf(entry.name))))

const apply = (data) => {
  const rows = (data?.entries ?? []).map((entry) => ({ name: entry.name, point: entry.point }))
  entries.value = rows
  saved.value = rows.map((row) => ({ ...row }))
  isDefault.value = data?.isDefault !== false
  canEdit.value = data?.canEdit === true
}

const load = async () => {
  loading.value = true
  error.value = ''
  try {
    apply((await http('/api/configs/document-form-scores')).data)
  } catch (err) {
    error.value = err.message || 'Không thể tải bảng điểm.'
  } finally {
    loading.value = false
  }
}

const save = async () => {
  saving.value = true
  error.value = ''
  success.value = ''
  try {
    const body = { entries: entries.value.map((entry) => ({ name: String(entry.name).trim(), point: Number(entry.point) })) }
    apply((await http('/api/configs/document-form-scores', { method: 'PUT', body })).data)
    success.value = 'Đã lưu. Bảng mới áp dụng cho văn bản gửi lên từ bây giờ; văn bản đã chấm giữ điểm cũ.'
  } catch (err) {
    error.value = err.message || 'Không thể lưu bảng điểm.'
  } finally {
    saving.value = false
  }
}

const addRow = () => entries.value.push({ name: '', point: 0 })
const removeRow = (index) => entries.value.splice(index, 1)
const undo = () => { entries.value = saved.value.map((row) => ({ ...row })); success.value = '' }

onMounted(load)
</script>

<template>
  <article class="lg:col-span-2 bg-white border border-zinc-200/70 !rounded-[32px] p-6 shadow-sm">
    <div class="flex flex-wrap items-center gap-3">
      <div class="h-10 w-10 rounded-xl bg-amber-50 text-amber-600 flex items-center justify-center">
        <ListOrdered class="w-5 h-5" />
      </div>
      <div class="min-w-0 flex-1">
        <h2 class="font-bold text-zinc-900">Bảng điểm theo hình thức văn bản</h2>
        <p class="text-sm text-zinc-500 font-medium mt-1">
          Văn bản đi gửi lên không kèm điểm được chấm tự động theo "Hình thức". Hình thức không có trong bảng được 0 điểm.
        </p>
      </div>
      <Badge v-if="isDefault" variant="secondary">Bảng mặc định</Badge>
    </div>

    <div v-if="loading" class="mt-5 flex items-center gap-2 text-sm text-zinc-500">
      <Loader2 class="h-4 w-4 animate-spin" /> Đang tải…
    </div>
    <template v-else>
      <div class="mt-5 grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-3 gap-x-6 gap-y-2">
        <div v-for="(entry, index) in entries" :key="index" class="flex items-center gap-2">
          <Input
            v-model="entry.name"
            :disabled="!canEdit || saving"
            :class="['h-9 rounded-full px-3 flex-1', duplicates.has(keyOf(entry.name)) ? 'border-rose-400' : '']"
            placeholder="Hình thức"
            aria-label="Hình thức"
          />
          <Input
            v-model.number="entry.point"
            type="number" min="0" max="1000" step="0.5"
            :disabled="!canEdit || saving"
            class="h-9 w-20 rounded-full px-3 text-right"
            aria-label="Điểm"
          />
          <Button v-if="canEdit" type="button" variant="ghost" size="icon" class="h-8 w-8 text-zinc-400 hover:text-rose-600" :disabled="saving" aria-label="Xóa dòng" @click="removeRow(index)">
            <Trash2 class="h-4 w-4" />
          </Button>
        </div>
      </div>

      <p v-if="duplicates.size" class="mt-3 flex items-center gap-2 text-sm font-medium text-rose-600">
        <AlertCircle class="h-4 w-4" /> Có hình thức bị trùng (so không dấu, không khoảng trắng).
      </p>
      <p v-if="error" class="mt-3 text-sm font-medium text-rose-600">{{ error }}</p>
      <p v-else-if="success" class="mt-3 text-sm font-medium text-emerald-600">{{ success }}</p>

      <div v-if="canEdit" class="mt-5 flex flex-wrap gap-2">
        <Button type="button" variant="outline" class="rounded-full" :disabled="saving" @click="addRow">
          <Plus class="mr-2 h-4 w-4" /> Thêm hình thức
        </Button>
        <Button type="button" variant="outline" class="rounded-full" :disabled="saving || !dirty" @click="undo">
          <Undo2 class="mr-2 h-4 w-4" /> Hoàn tác
        </Button>
        <Button type="button" class="rounded-full bg-zinc-900 text-white hover:bg-zinc-700" :disabled="saving || !dirty || invalid" @click="save">
          <Loader2 v-if="saving" class="mr-2 h-4 w-4 animate-spin" />
          <Save v-else class="mr-2 h-4 w-4" /> Lưu bảng điểm
        </Button>
      </div>
    </template>
  </article>
</template>

<script setup>
import { computed, nextTick, ref, watch } from 'vue'
import { AlertCircle, CheckCircle2, Info, Loader2, Pencil, Plus, Save, Search, Trash2, X } from 'lucide-vue-next'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { http } from '@/shared/api/http'

// Score of an outgoing document by its "Hình thức" (documentForm), one table per
// organization (A7). Read-only until "Sửa bảng điểm"; the server decides who may
// edit (canEdit) and this tab only follows it.
const props = defineProps({
  organizationId: { type: String, required: true },
})

const entries = ref([])
const saved = ref([])
const isDefault = ref(true)
const updatedAt = ref(null)
const canEdit = ref(false)
const editing = ref(false)
const loading = ref(false)
const saving = ref(false)
const error = ref('')
const success = ref('')
const search = ref('')
const list = ref(null)

const keyOf = (name) => String(name ?? '')
  .normalize('NFD').replace(/\p{Diacritic}/gu, '').replace(/[đĐ]/g, 'd').replace(/\s+/gu, '').toLowerCase()
const formatPoint = (point) => Number(point).toLocaleString('vi-VN', { maximumFractionDigits: 2 })
const formatTime = (value) => (value ? new Date(value).toLocaleString('vi-VN') : '')

const duplicates = computed(() => {
  const seen = new Map()
  for (const entry of entries.value) {
    const key = keyOf(entry.name)
    if (key) seen.set(key, (seen.get(key) ?? 0) + 1)
  }
  return new Set([...seen].filter(([, count]) => count > 1).map(([key]) => key))
})

const nameProblem = (entry) => {
  if (!String(entry.name ?? '').trim()) return 'Nhập tên hình thức'
  if (duplicates.value.has(keyOf(entry.name))) return 'Trùng với hình thức khác'
  return ''
}
const pointProblem = (entry) => {
  const point = entry.point
  if (point === '' || point === null || !Number.isFinite(Number(point))) return 'Nhập điểm'
  if (Number(point) < 0 || Number(point) > 1000) return 'Điểm từ 0 đến 1000'
  return ''
}
const problemOf = (entry) => nameProblem(entry) || pointProblem(entry)

const problems = computed(() => entries.value.filter((entry) => problemOf(entry)).length)
const changes = computed(() => {
  const nameOf = (row) => String(row.name ?? '').trim()
  const before = new Map(saved.value.map((row) => [nameOf(row), Number(row.point)]))
  const after = new Map(entries.value.map((row) => [nameOf(row), Number(row.point)]))
  let count = 0
  for (const [key, point] of after) if (!before.has(key) || before.get(key) !== point) count += 1
  for (const key of before.keys()) if (!after.has(key)) count += 1
  return count
})

/** Rows to show, with their index in entries so edits and deletes hit the right row. */
const visibleRows = computed(() => {
  const term = keyOf(search.value)
  return entries.value
    .map((entry, index) => ({ entry, index }))
    .filter(({ entry }) => !term || keyOf(entry.name).includes(term) || (editing.value && !String(entry.name ?? '').trim()))
})

const apply = (data) => {
  const rows = (data?.entries ?? []).map((entry) => ({ name: entry.name, point: entry.point }))
  entries.value = rows
  saved.value = rows.map((row) => ({ ...row }))
  isDefault.value = data?.isDefault !== false
  updatedAt.value = data?.updatedAt ?? null
  canEdit.value = data?.canEdit === true
}

const load = async () => {
  loading.value = true
  error.value = ''
  try {
    const query = new URLSearchParams({ organizationId: props.organizationId })
    apply((await http(`/api/configs/document-form-scores?${query}`)).data)
  } catch (err) {
    error.value = err.message || 'Không thể tải bảng điểm.'
  } finally {
    loading.value = false
  }
}

const startEditing = () => {
  editing.value = true
  error.value = ''
  success.value = ''
}

const cancel = () => {
  entries.value = saved.value.map((row) => ({ ...row }))
  editing.value = false
  error.value = ''
}

const save = async () => {
  saving.value = true
  error.value = ''
  success.value = ''
  try {
    const body = {
      organizationId: props.organizationId,
      entries: entries.value.map((entry) => ({ name: String(entry.name).trim(), point: Number(entry.point) })),
    }
    apply((await http('/api/configs/document-form-scores', { method: 'PUT', body })).data)
    editing.value = false
    success.value = 'Đã lưu bảng điểm. Bảng mới áp dụng cho văn bản gửi lên từ bây giờ; văn bản đã chấm giữ nguyên điểm.'
  } catch (err) {
    error.value = err.message || 'Không thể lưu bảng điểm.'
  } finally {
    saving.value = false
  }
}

const addRow = async () => {
  search.value = ''
  entries.value.push({ name: '', point: 1 })
  await nextTick()
  const inputs = list.value?.querySelectorAll('input[data-field="name"]')
  const input = inputs?.[inputs.length - 1]
  input?.scrollIntoView({ block: 'center' })
  input?.focus()
}
const removeRow = (index) => entries.value.splice(index, 1)

watch(() => props.organizationId, (id) => {
  editing.value = false
  success.value = ''
  search.value = ''
  if (id) load()
}, { immediate: true })
</script>

<template>
  <section class="flex min-h-full flex-col gap-4" :class="editing ? '' : 'pb-6'">
    <!-- Toolbar: same shape as the other tabs of this page -->
    <div class="flex flex-wrap items-center gap-3">
      <div class="relative w-full sm:w-[280px]">
        <Search class="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-zinc-400" />
        <Input
          v-model="search"
          placeholder="Tìm hình thức…"
          aria-label="Tìm hình thức"
          class="h-10 rounded-full border-zinc-200 bg-white pl-9 shadow-sm"
        />
      </div>
      <div class="flex items-center gap-2 text-sm text-zinc-500">
        <span class="font-semibold text-zinc-900">{{ entries.length }}</span> hình thức
        <span class="text-zinc-300">·</span>
        <span :class="isDefault ? '' : 'font-medium text-blue-700'">{{ isDefault ? 'Bảng mặc định' : 'Đã tùy chỉnh' }}</span>
        <template v-if="updatedAt"><span class="text-zinc-300">·</span><span>cập nhật {{ formatTime(updatedAt) }}</span></template>
      </div>
      <div class="ml-auto flex items-center gap-2">
        <Button
          v-if="editing"
          type="button"
          variant="outline"
          class="h-10 rounded-full border-zinc-200 bg-white px-4 font-semibold"
          :disabled="saving"
          @click="addRow"
        >
          <Plus class="mr-1.5 h-4 w-4" /> Thêm hình thức
        </Button>
        <Button
          v-else-if="canEdit && !loading"
          type="button"
          class="h-10 rounded-full bg-blue-600 px-5 font-bold text-white shadow-lg shadow-blue-600/10 hover:bg-blue-700"
          @click="startEditing"
        >
          <Pencil class="mr-1.5 h-4 w-4" /> Sửa bảng điểm
        </Button>
      </div>
    </div>

    <p class="flex items-start gap-2 text-sm text-zinc-500">
      <Info class="mt-0.5 h-4 w-4 shrink-0 text-zinc-400" />
      <span>
        Văn bản đi không kèm điểm được chấm theo bảng này: dự thảo tạm chấm theo trích yếu, khi văn thư ban hành thì chốt theo "Hình thức". Loại không có trong bảng được 0 điểm.
        <strong v-if="!canEdit && !loading" class="font-semibold text-amber-700">Bạn chỉ có quyền xem; chỉ Quản trị hệ thống, Chánh văn phòng và Chuyên viên giám sát được sửa.</strong>
      </span>
    </p>

    <p v-if="success" class="flex items-center gap-2 rounded-2xl border border-emerald-100 bg-emerald-50 px-4 py-3 text-sm font-medium text-emerald-700">
      <CheckCircle2 class="h-4 w-4 shrink-0" /> {{ success }}
    </p>
    <p v-if="error && !editing" class="flex items-center gap-2 rounded-2xl border border-rose-100 bg-rose-50 px-4 py-3 text-sm font-medium text-rose-700">
      <AlertCircle class="h-4 w-4 shrink-0" /> {{ error }}
    </p>

    <div v-if="loading" class="flex h-48 items-center justify-center text-zinc-400">
      <Loader2 class="h-7 w-7 animate-spin" />
    </div>

    <div
      v-else
      ref="list"
      class="rounded-2xl border border-zinc-200/70 bg-white shadow-sm"
    >
      <div v-if="!visibleRows.length" class="py-12 text-center text-sm text-zinc-400">Không có hình thức nào khớp.</div>
      <ul v-else class="columns-1 gap-0 md:columns-2 2xl:columns-3 [column-rule:1px_solid_#f4f4f5]">
        <li
          v-for="{ entry, index } in visibleRows"
          :key="index"
          class="break-inside-avoid border-b border-zinc-100 px-4"
          :class="[editing ? 'py-2' : 'py-3', editing && problemOf(entry) ? 'bg-rose-50/60' : '']"
        >
          <div v-if="!editing" class="flex items-center justify-between gap-3">
            <span class="truncate text-sm font-medium text-zinc-800" :title="entry.name">{{ entry.name }}</span>
            <span
              class="shrink-0 rounded-full px-2.5 py-0.5 text-sm font-bold tabular-nums"
              :class="Number(entry.point) ? 'bg-blue-50 text-blue-700' : 'bg-zinc-100 text-zinc-400'"
            >{{ formatPoint(entry.point) }}</span>
          </div>
          <template v-else>
            <div class="flex items-center gap-2">
              <Input
                v-model="entry.name"
                data-field="name"
                :disabled="saving"
                placeholder="Tên hình thức"
                aria-label="Hình thức"
                :class="['h-9 flex-1 rounded-xl px-3', nameProblem(entry) ? 'border-rose-300 focus-visible:ring-rose-200' : '']"
              />
              <Input
                v-model.number="entry.point"
                type="number" min="0" max="1000" step="0.5"
                :disabled="saving"
                aria-label="Điểm"
                :class="['h-9 w-20 rounded-xl px-2 text-right font-semibold tabular-nums', pointProblem(entry) ? 'border-rose-300' : '']"
              />
              <button
                type="button"
                class="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-zinc-400 transition-colors hover:bg-rose-50 hover:text-rose-600 disabled:opacity-50"
                :disabled="saving"
                :aria-label="`Xóa ${entry.name || 'dòng này'}`"
                @click="removeRow(index)"
              >
                <Trash2 class="h-4 w-4" />
              </button>
            </div>
            <p v-if="problemOf(entry)" class="mt-1 pl-1 text-xs font-medium text-rose-600">{{ problemOf(entry) }}</p>
          </template>
        </li>
      </ul>
    </div>

    <!-- Save bar: stays at the bottom of the screen while editing -->
    <div
      v-if="editing"
      class="sticky bottom-0 z-10 -mx-6 mt-auto flex flex-wrap items-center gap-3 border-t border-zinc-200/70 bg-white/95 px-6 py-3 shadow-[0_-8px_24px_-12px_rgba(0,0,0,0.15)] backdrop-blur"
    >
      <p class="flex-1 text-sm font-medium" :class="error || problems ? 'text-rose-600' : 'text-zinc-600'">
        <template v-if="error">{{ error }}</template>
        <template v-else-if="problems">Còn {{ problems }} dòng cần sửa trước khi lưu.</template>
        <template v-else-if="changes">{{ changes }} thay đổi chưa lưu.</template>
        <template v-else>Chưa có thay đổi. Sửa tên hoặc điểm ngay trong danh sách.</template>
      </p>
      <Button type="button" variant="outline" class="h-10 rounded-full border-zinc-200 px-5 font-semibold" :disabled="saving" @click="cancel">
        <X class="mr-1.5 h-4 w-4" /> Hủy
      </Button>
      <Button
        type="button"
        class="h-10 rounded-full bg-blue-600 px-5 font-bold text-white hover:bg-blue-700"
        :disabled="saving || !changes || problems > 0"
        @click="save"
      >
        <Loader2 v-if="saving" class="mr-1.5 h-4 w-4 animate-spin" />
        <Save v-else class="mr-1.5 h-4 w-4" /> Lưu bảng điểm
      </Button>
    </div>
  </section>
</template>

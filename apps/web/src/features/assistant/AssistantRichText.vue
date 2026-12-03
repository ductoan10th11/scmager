<script setup>
import { computed } from 'vue'
import { parseBlocks } from './rich-text'

// Renders model text as data (text interpolation only): no HTML from the model reaches the DOM.
const props = defineProps({ text: { type: String, default: '' } })
const blocks = computed(() => parseBlocks(props.text))
</script>

<template>
  <div class="space-y-2 break-words text-sm leading-6">
    <template v-for="(block, blockIndex) in blocks" :key="blockIndex">
      <p v-if="block.type === 'p'">
        <template v-for="(line, lineIndex) in block.lines" :key="lineIndex">
          <br v-if="lineIndex > 0" />
          <template v-for="(part, partIndex) in line" :key="partIndex">
            <strong v-if="part.type === 'bold'" class="font-semibold">{{ part.text }}</strong>
            <code v-else-if="part.type === 'code'" class="rounded bg-zinc-100 px-1 py-0.5 text-[12px]">{{ part.text }}</code>
            <template v-else>{{ part.text }}</template>
          </template>
        </template>
      </p>
      <component :is="block.type" v-else :class="block.type === 'ul' ? 'list-disc' : 'list-decimal'" class="space-y-1 pl-5">
        <li v-for="(item, itemIndex) in block.items" :key="itemIndex">
          <template v-for="(part, partIndex) in item" :key="partIndex">
            <strong v-if="part.type === 'bold'" class="font-semibold">{{ part.text }}</strong>
            <code v-else-if="part.type === 'code'" class="rounded bg-zinc-100 px-1 py-0.5 text-[12px]">{{ part.text }}</code>
            <template v-else>{{ part.text }}</template>
          </template>
        </li>
      </component>
    </template>
  </div>
</template>

<script lang="ts" setup>
import type { LayoutHeaderProps } from './types'

import BasicHeader from './basic-header.vue'

// fill：页面要「占满可视区、只让内部某块自己滚动」时开启（如长列表页）。
// 开启后页头固定、内容区变成 flex 容器并吃掉剩余高度，页面用 flex-1 min-h-0 分配。
// 高度由页面自己给（class="h-[calc(100svh-…)]"），不开启时行为与原来完全一致。
defineProps<LayoutHeaderProps & { fill?: boolean }>()
</script>

<template>
  <main :class="fill ? 'flex flex-col' : ''">
    <BasicHeader
      :title="title"
      :description="description"
      :sticky="sticky"
    >
      <template #header-actions>
        <slot name="header-actions" />
      </template>
      <template #actions>
        <slot name="actions" />
      </template>
    </BasicHeader>

    <main :class="fill ? 'py-2 flex-1 min-h-0 flex flex-col' : 'py-2'">
      <slot />
    </main>
  </main>
</template>

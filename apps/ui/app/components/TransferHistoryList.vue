<script setup lang="ts">
import type { TransferHistoryEntry } from '~/types/management'

// Finished transfers from GET /transfers/history, newest first. On a friend's
// card it shows the last few files for that friend's keys and peer; under Live
// traffic it shows everything, with a direction filter and paging.
const props = withDefaults(defineProps<{
  // Only these parties (`key:<id>`, `peer:<id>`); everyone when absent.
  parties?: string[]
  pageSize?: number
  // A short list without filter or paging, for a friend's card.
  compact?: boolean
  // Shown instead of the friend's name on a friend's card, where it is obvious.
  hidePeer?: boolean
}>(), { pageSize: 25, compact: false, hidePeer: false })

const { request } = useManagement()

type Filter = 'all' | 'upload' | 'download'
const filter = ref<Filter>('all')
const filterItems = [
  { label: 'All', value: 'all' },
  { label: 'Shared with friends', value: 'upload' },
  { label: 'Downloaded from friends', value: 'download' },
]

function query(before?: string): string {
  const params = new URLSearchParams({ limit: String(props.pageSize) })
  if (props.parties?.length)
    params.set('party', props.parties.join(','))
  if (filter.value !== 'all')
    params.set('direction', filter.value)
  if (before)
    params.set('before', before)
  return `transfers/history?${params}`
}

const key = computed(() => `history:${props.parties?.join(',') ?? 'all'}:${filter.value}:${props.pageSize}`)
const { data, pending, error, refresh } = useLazyAsyncData(key, () => request<{ entries: TransferHistoryEntry[] }>(query()), { watch: [filter] })

const more = ref<TransferHistoryEntry[]>([])
const exhausted = ref(false)
const loadingMore = ref(false)
watch(data, () => {
  more.value = []
  exhausted.value = (data.value?.entries.length ?? 0) < props.pageSize
})

const entries = computed(() => [...(data.value?.entries ?? []), ...more.value])

async function loadMore() {
  const last = entries.value.at(-1)
  if (!last)
    return
  loadingMore.value = true
  try {
    const page = await request<{ entries: TransferHistoryEntry[] }>(query(last.endedAt))
    more.value.push(...page.entries)
    exhausted.value = page.entries.length < props.pageSize
  }
  finally {
    loadingMore.value = false
  }
}

const directionMeta = {
  download: { label: 'Downloaded from', icon: 'i-ph-arrow-down', color: 'text-primary' },
  upload: { label: 'Shared with', icon: 'i-ph-arrow-up', color: 'text-success' },
} as const

function sizeText(e: TransferHistoryEntry): string {
  const moved = formatBytes(e.bytes)
  return e.extraBytes > 0 ? `${moved} + subtitles` : moved
}

function statusText(e: TransferHistoryEntry): string | null {
  if (e.completed)
    return null
  return e.totalBytes ? `stopped at ${formatPercent(Math.min(1, e.bytes / e.totalBytes))}` : 'stopped'
}
</script>

<template>
  <div class="space-y-2">
    <div v-if="!compact" class="flex flex-wrap items-center justify-between gap-2">
      <USelect v-model="filter" :items="filterItems" size="sm" class="w-60" />
      <UButton icon="i-ph-arrow-clockwise" size="sm" color="neutral" variant="ghost" label="Refresh" :loading="pending" @click="() => refresh()" />
    </div>

    <LoadErrorAlert v-if="error" :error="error" :retry="refresh" what="the history" />

    <p v-else-if="pending && !data" class="flex items-center gap-2 text-sm text-muted">
      <UIcon name="i-ph-circle-notch" class="size-4 animate-spin" />
      Loading…
    </p>

    <p v-else-if="entries.length === 0" class="text-sm text-muted">
      {{ compact ? 'Nothing yet.' : 'Nothing yet. Every file a friend downloads from you, and every file you download from a friend, is listed here when it finishes.' }}
    </p>

    <ul v-else class="divide-y divide-default">
      <li v-for="e in entries" :key="e.id" class="flex items-start gap-2 py-2 first:pt-0">
        <UIcon
          :name="directionMeta[e.direction].icon"
          class="mt-0.5 size-4 shrink-0" :class="[directionMeta[e.direction].color]"
          :title="`${directionMeta[e.direction].label} ${e.peer}`"
        />
        <div class="min-w-0 flex-1">
          <p class="text-sm font-medium break-words text-default" :title="e.filename">
            {{ e.filename }}
          </p>
          <p class="flex flex-wrap gap-x-2 text-xs text-muted">
            <span v-if="!hidePeer">{{ directionMeta[e.direction].label }} {{ e.peer }}</span>
            <span :title="formatDate(e.endedAt)">{{ formatClockOrDay(e.endedAt) }}</span>
            <span class="tabular-nums">{{ sizeText(e) }}</span>
            <span v-if="statusText(e)" class="text-warning">{{ statusText(e) }}</span>
          </p>
        </div>
      </li>
    </ul>

    <div v-if="!compact && entries.length > 0 && !exhausted" class="flex justify-center pt-1">
      <UButton label="Show older" size="sm" color="neutral" variant="soft" :loading="loadingMore" @click="loadMore" />
    </div>
  </div>
</template>

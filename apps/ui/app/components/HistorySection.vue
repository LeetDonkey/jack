<script setup lang="ts">
import type { Form, FormSchema } from '@nuxt/ui'
import type { HistoryConfig, HistoryConfigPatch } from '~/types/management'

const { request, extractError, extractFieldError } = useManagement()
const form = useTemplateRef<Form<FormSchema>>('form')
const { onError, showFixHint } = useFormErrorFocus(form)

const { data: history, pending, error: loadError, refresh } = useLazyAsyncData(
  'history-config',
  () => request<HistoryConfig | null>('config/history'),
)

const DEFAULTS = { retentionDays: 180 }

// null means "use jack's default"; the GET returns defaults applied, so a value
// equal to the default is shown as empty.
function blankState() {
  return { retentionDays: null as number | null }
}

const state = reactive(blankState())
const serverErrors = useServerFieldErrors(form, name => valueAtPath(state, name))
const baseline = ref(JSON.stringify(blankState()))

function seed(config: HistoryConfig | null | undefined) {
  Object.assign(state, blankState())
  if (config) {
    state.retentionDays = config.retentionDays === DEFAULTS.retentionDays ? null : config.retentionDays
  }
  baseline.value = JSON.stringify(state)
}

watch(() => history.value, seed, { immediate: true })

const dirty = computed(() => JSON.stringify(state) !== baseline.value)
useUnsavedGuard().track('Transfer history', dirty)
const saving = ref(false)
const { saveError, failed: saveFailed } = useSaveError()
const saved = ref(false)
watch(dirty, (isDirty) => {
  if (isDirty)
    saved.value = false
})

async function save() {
  saving.value = true
  saveError.value = null
  saved.value = false
  serverErrors.clear()
  const patch: HistoryConfigPatch = { retentionDays: state.retentionDays }
  try {
    await request('config/history', { method: 'PATCH', body: patch })
    await refresh()
    saved.value = true
  }
  catch (err) {
    // jack's verdict on one field goes on that field, without its config name.
    const field = extractFieldError(err)
    if (field && field.name in DEFAULTS) {
      serverErrors.show([field])
      void onError()
    }
    else {
      saveFailed(err, extractError(err, 'Could not save the history settings.'))
    }
  }
  finally {
    saving.value = false
  }
}

function revert() {
  seed(history.value ?? null)
  serverErrors.clear()
  form.value?.clear()
  saveError.value = null
  saved.value = false
}
</script>

<template>
  <SettingsSection
    id="history"
    title="Transfer history"
    description="jack keeps a list of every file a friend downloaded from you and every file you downloaded from a friend. You find it under Live traffic and on each friend's card."
  >
    <LoadErrorAlert v-if="loadError" :error="loadError" :retry="refresh" what="the history settings" />

    <p v-else-if="pending && history === undefined" class="flex items-center gap-2 text-sm text-muted">
      <UIcon name="i-ph-circle-notch" class="size-4 animate-spin" />
      Loading…
    </p>

    <UForm v-else ref="form" :state="state" class="space-y-3" @submit="save">
      <UCard variant="subtle" :ui="{ body: 'space-y-4' }">
        <ConfigNumberField
          v-model="state.retentionDays"
          :disabled="saving"
          name="retentionDays"
          label="Days to keep the history"
          description="Older entries are deleted. A shorter time deletes them within six hours."
          :default-value="DEFAULTS.retentionDays"
          :min="1"
          :max="3650"
        />
      </UCard>

      <UAlert v-if="saveError" color="error" variant="soft" icon="i-ph-warning" :title="saveError" />
      <UAlert v-else-if="saved" color="success" variant="soft" icon="i-ph-check-circle" title="Saved." />

      <div class="flex flex-wrap items-center justify-end gap-2 pt-1">
        <p v-if="showFixHint" class="mr-auto text-xs text-error">
          Fix the highlighted fields to save.
        </p>
        <p v-else class="mr-auto text-xs text-muted">
          Clear the field to use jack's default.
        </p>
        <UButton v-if="dirty" label="Revert" color="neutral" variant="ghost" :disabled="saving" @click="revert" />
        <UButton type="submit" :disabled="!dirty" :loading="saving" :label="saving ? 'Saving…' : 'Save changes'" />
      </div>
    </UForm>
  </SettingsSection>
</template>

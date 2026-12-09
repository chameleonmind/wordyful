<script setup lang="ts">
import { computed } from 'vue'

import type { ApplicationScreen } from '../application/workspace-controller'
import type { SaveState } from '../domain/contracts'

const props = defineProps<{
  screen: ApplicationScreen
  saveState: SaveState
  metadataDegraded: boolean
  liveUpdatesUnavailable: boolean
  conflictDialogOpen: boolean
}>()

const emit = defineEmits<{ resolve: []; refresh: [] }>()

const label = computed(() => {
  if (props.screen === 'document-loading') return 'Opening…'
  if (props.screen === 'document-read-only') return 'Read only'
  if (props.saveState === 'conflicted') return 'Conflict'
  if (props.saveState === 'failed') return 'Save failed'
  if (props.saveState === 'saving') return 'Saving…'
  if (props.saveState === 'dirty' || props.saveState === 'scheduled') return 'Unsaved'
  return 'Saved'
})

const needsAttention = computed(() => ['failed', 'conflicted'].includes(props.saveState))
</script>

<template>
  <div class="status-stack">
    <p
      class="document-status"
      :class="{ 'needs-attention': needsAttention }"
      :aria-live="needsAttention ? 'polite' : 'off'"
    >
      {{ label }}
    </p>
    <p v-if="metadataDegraded" class="metadata-status">Metadata unavailable</p>
    <button
      v-if="saveState === 'conflicted' && !conflictDialogOpen"
      class="resolve-conflict"
      type="button"
      @click="emit('resolve')"
    >
      Resolve
    </button>
    <div class="live-updates-status" aria-live="polite">
      <template v-if="liveUpdatesUnavailable">
        <p>Outside changes not tracked</p>
        <button type="button" @click="emit('refresh')">Refresh</button>
      </template>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue'

import type { ApplicationScreen } from '../application/workspace-controller'
import type { SaveState } from '../domain/contracts'

const props = defineProps<{
  screen: ApplicationScreen
  saveState: SaveState
  saveFailed: boolean
  metadataDegraded: boolean
  liveUpdatesUnavailable: boolean
  conflictDialogOpen: boolean
  /** The documents screen is in front of the text, and says itself what is wrong with the tree. */
  documentsOpen: boolean
}>()

const emit = defineEmits<{ resolve: []; refresh: [] }>()

const label = computed(() => {
  if (props.screen === 'document-loading') return 'Opening…'
  if (props.screen === 'document-read-only') return 'Read only'
  if (props.saveState === 'conflicted') return 'Conflict'
  if (props.saveFailed) return 'Save failed'
  if (props.saveState === 'saving') return 'Saving…'
  if (props.saveState === 'dirty' || props.saveState === 'scheduled') return 'Unsaved'
  return 'Saved'
})

const needsAttention = computed(() => props.saveFailed || props.saveState === 'conflicted')
</script>

<template>
  <!-- Not in the title bar element, because a failed save has to stay visible without it. -->
  <div
    v-show="needsAttention || !documentsOpen"
    class="save-status"
    :class="{ 'needs-attention': needsAttention }"
    data-tauri-drag-region="deep"
  >
    <p class="document-status" :aria-live="needsAttention ? 'polite' : 'off'">{{ label }}</p>
    <button
      v-if="saveState === 'conflicted' && !conflictDialogOpen"
      class="resolve-conflict"
      type="button"
      @click="emit('resolve')"
    >
      Resolve
    </button>
  </div>
  <div class="workspace-warnings">
    <p v-if="metadataDegraded">Metadata unavailable</p>
    <div class="live-updates-status" aria-live="polite">
      <template v-if="liveUpdatesUnavailable && !documentsOpen">
        <p>Outside changes not tracked</p>
        <button type="button" @click="emit('refresh')">Refresh</button>
      </template>
    </div>
  </div>
</template>

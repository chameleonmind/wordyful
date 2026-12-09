<script setup lang="ts">
import { trapDialogFocus } from './dialog-focus'

import type { RecoveryDraft } from '../domain/contracts'

defineProps<{ draft: RecoveryDraft }>()

const emit = defineEmits<{
  discard: []
  restore: []
}>()
</script>

<template>
  <div class="modal-backdrop">
    <dialog
      open
      class="recovery-dialog"
      aria-modal="true"
      aria-labelledby="recovery-title"
      @keydown="trapDialogFocus"
    >
      <h2 id="recovery-title">Unsaved writing was found</h2>
      <p>
        A recovery draft from {{ new Date(draft.updatedAt).toLocaleString() }} differs from the
        document on disk.
      </p>
      <div class="dialog-actions">
        <button autofocus type="button" @click="emit('discard')">Discard Recovery</button>
        <button type="button" class="confirm-action" @click="emit('restore')">
          Restore as Local Copy…
        </button>
      </div>
    </dialog>
  </div>
</template>

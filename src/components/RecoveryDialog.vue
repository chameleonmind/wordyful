<script setup lang="ts">
import ModalDialog from './ModalDialog.vue'

import type { RecoveryDraft } from '../domain/contracts'

defineProps<{ draft: RecoveryDraft }>()

const emit = defineEmits<{
  discard: []
  restore: []
}>()
</script>

<template>
  <!-- Escape does nothing here: neither choice is a safe default. -->
  <ModalDialog title-id="recovery-title">
    <h2 id="recovery-title">Unsaved writing was found</h2>
    <p>
      A recovery draft from {{ new Date(draft.updatedAt).toLocaleString() }} differs from the
      document on disk.
    </p>
    <div class="dialog-actions">
      <button type="button" @click="emit('discard')">Discard Recovery</button>
      <!-- Focused first so that a stray Enter cannot discard the draft. -->
      <button autofocus type="button" class="confirm-action" @click="emit('restore')">
        Restore as Local Copy…
      </button>
    </div>
  </ModalDialog>
</template>

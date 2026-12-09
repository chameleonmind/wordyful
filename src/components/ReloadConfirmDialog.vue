<script setup lang="ts">
import { trapDialogFocus } from './dialog-focus'

defineProps<{ documentName?: string }>()

const emit = defineEmits<{
  cancel: []
  confirm: []
}>()
</script>

<template>
  <div class="modal-backdrop modal-confirmation">
    <dialog
      open
      class="recovery-dialog"
      aria-modal="true"
      aria-labelledby="reload-title"
      @keydown="trapDialogFocus"
    >
      <h2 id="reload-title">Discard local changes?</h2>
      <p>
        Reloading “{{ documentName }}” replaces the text in this window with the version on disk.
      </p>
      <div class="dialog-actions">
        <button autofocus type="button" @click="emit('cancel')">Cancel</button>
        <button type="button" class="danger-confirm" @click="emit('confirm')">
          Discard and Reload
        </button>
      </div>
    </dialog>
  </div>
</template>

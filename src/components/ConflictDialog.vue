<script setup lang="ts">
import { trapDialogFocus } from './dialog-focus'

const emit = defineEmits<{
  'keep-editing': []
  'save-copy': []
  reload: []
}>()
</script>

<template>
  <div class="modal-backdrop">
    <dialog
      open
      class="recovery-dialog"
      aria-modal="true"
      aria-labelledby="conflict-title"
      @keydown="trapDialogFocus"
    >
      <h2 id="conflict-title">This document changed on disk</h2>
      <p>
        Your local text is still safe in this window. Wordyful has paused autosave so neither
        version is overwritten.
      </p>
      <div class="dialog-actions">
        <button autofocus type="button" @click="emit('keep-editing')">Keep Editing</button>
        <button type="button" @click="emit('save-copy')">Save Local Copy…</button>
        <button type="button" class="danger-text" @click="emit('reload')">Reload from Disk</button>
      </div>
    </dialog>
  </div>
</template>

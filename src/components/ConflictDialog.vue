<script setup lang="ts">
import ModalDialog from './ModalDialog.vue'

const emit = defineEmits<{
  'keep-editing': []
  'save-copy': []
  reload: []
}>()
</script>

<template>
  <ModalDialog title-id="conflict-title" @cancel="emit('keep-editing')">
    <h2 id="conflict-title">This document changed on disk</h2>
    <p>
      Your local text is still safe in this window. Wordyful has paused autosave so neither version
      is overwritten.
    </p>
    <div class="dialog-actions">
      <button autofocus type="button" @click="emit('keep-editing')">Keep Editing</button>
      <button type="button" @click="emit('save-copy')">Save Local Copy…</button>
      <button type="button" class="danger-text" @click="emit('reload')">Reload from Disk</button>
    </div>
  </ModalDialog>
</template>

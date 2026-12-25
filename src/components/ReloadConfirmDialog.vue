<script setup lang="ts">
import ModalDialog from './ModalDialog.vue'

defineProps<{ documentName?: string }>()

const emit = defineEmits<{
  cancel: []
  confirm: []
}>()
</script>

<template>
  <ModalDialog title-id="reload-title" @cancel="emit('cancel')">
    <h2 id="reload-title">Discard local changes?</h2>
    <p>Reloading “{{ documentName }}” replaces the text in this window with the version on disk.</p>
    <div class="dialog-actions">
      <button autofocus type="button" @click="emit('cancel')">Cancel</button>
      <button type="button" class="danger-confirm" @click="emit('confirm')">
        Discard and Reload
      </button>
    </div>
  </ModalDialog>
</template>

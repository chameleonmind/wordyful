<script setup lang="ts">
defineProps<{
  message?: string
  closeBlocked: boolean
}>()

const emit = defineEmits<{
  'cancel-close': []
  'save-copy': []
  retry: []
}>()
</script>

<template>
  <div class="save-error-panel" role="alertdialog" aria-labelledby="save-error-title">
    <h2 id="save-error-title">Your latest writing is only in this window</h2>
    <p>{{ message ?? 'Wordyful could not save this document.' }}</p>
    <div class="dialog-actions">
      <button v-if="closeBlocked" type="button" @click="emit('cancel-close')">Cancel Close</button>
      <button type="button" @click="emit('save-copy')">Save Copy…</button>
      <button type="button" class="confirm-action" @click="emit('retry')">Retry</button>
    </div>
  </div>
</template>

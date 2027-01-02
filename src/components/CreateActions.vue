<script setup lang="ts">
const emit = defineEmits<{ 'create-document': []; 'create-folder': [] }>()
</script>

<template>
  <div class="create-actions">
    <button type="button" class="secondary-action" @click="emit('create-folder')">
      <svg viewBox="0 0 24 24" aria-hidden="true">
        <path d="M3.75 6.75h5l1.5 1.5h10v10.5H3.75v-12Z" />
        <path d="M12 11.25v4.5m-2.25-2.25h4.5" />
      </svg>
      New folder
    </button>
    <button type="button" class="primary-action" @click="emit('create-document')">
      <svg viewBox="0 0 24 24" aria-hidden="true">
        <path d="M6 3.75h8.25L18 7.5v12.75H6V3.75Z" />
        <path d="M14.25 3.75V7.5H18M9 13.5h6m-3-3v6" />
      </svg>
      New document
    </button>
  </div>
</template>

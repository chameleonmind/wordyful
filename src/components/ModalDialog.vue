<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from 'vue'

/**
 * A modal for as long as it is rendered: the browser makes everything behind it inert, keeps
 * focus inside, and puts focus on the control marked `autofocus`. Render it with `v-if`.
 */
defineProps<{ titleId: string }>()

const emit = defineEmits<{
  /** Escape was pressed. The dialog stays open unless the parent stops rendering it. */
  cancel: []
}>()

const dialog = ref<HTMLDialogElement>()

// Also the `close` handler: browsers close a dialog on a repeated Escape even when `cancel` was
// prevented, and a decision that is still pending must not disappear from view.
function show() {
  if (dialog.value && !dialog.value.open) dialog.value.showModal()
}

onMounted(show)

// Removing an open dialog drops focus; closing it first returns focus to where it was.
onBeforeUnmount(() => dialog.value?.close())
</script>

<template>
  <dialog
    ref="dialog"
    class="modal-dialog"
    :aria-labelledby="titleId"
    @cancel.prevent="emit('cancel')"
    @close="show"
  >
    <slot />
  </dialog>
</template>

<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from 'vue'

/** The drawer for the workspace settings. Render it with `v-if`. */
const props = defineProps<{
  typewriterEnabled: boolean
  /** A modal dialog is open in front of the drawer, so Escape belongs to the dialog. */
  modalOpen: boolean
}>()

const emit = defineEmits<{
  /** Changes apply at once, and the drawer stays open so that their effect can be seen. */
  'set-typewriter-mode': [enabled: boolean]
  close: []
}>()

const typewriterSwitch = ref<HTMLInputElement>()

function onWindowKeydown(event: KeyboardEvent) {
  if (event.key !== 'Escape' || props.modalOpen) return
  event.preventDefault()
  emit('close')
}

onMounted(() => {
  typewriterSwitch.value?.focus()
  window.addEventListener('keydown', onWindowKeydown)
})

onBeforeUnmount(() => window.removeEventListener('keydown', onWindowKeydown))
</script>

<template>
  <button
    class="drawer-backdrop"
    type="button"
    aria-label="Close workspace settings"
    @click="emit('close')"
  />

  <aside id="workspace-settings" class="drawer" aria-labelledby="workspace-settings-title">
    <div class="drawer-heading">
      <h2 id="workspace-settings-title">Workspace settings</h2>
      <button
        class="icon-button"
        type="button"
        aria-label="Close workspace settings"
        @click="emit('close')"
      >
        <svg viewBox="0 0 24 24" aria-hidden="true">
          <path d="m6.75 6.75 10.5 10.5m0-10.5-10.5 10.5" />
        </svg>
      </button>
    </div>

    <div class="settings-list">
      <div class="setting">
        <label for="typewriter-mode">Typewriter mode</label>
        <input
          id="typewriter-mode"
          ref="typewriterSwitch"
          type="checkbox"
          role="switch"
          aria-describedby="typewriter-mode-description"
          :checked="typewriterEnabled"
          @change="emit('set-typewriter-mode', ($event.target as HTMLInputElement).checked)"
        />
        <p id="typewriter-mode-description">
          Keeps the line you are typing at a fixed height in the window.
        </p>
      </div>
    </div>

    <p class="drawer-shortcut">⌘, to open · Esc to close</p>
  </aside>
</template>

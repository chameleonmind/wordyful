<script setup lang="ts">
import { computed, ref } from 'vue'

import DocumentStatus from './DocumentStatus.vue'

import { displayPath, nameOf } from '../domain/entry-names'
import { documentsShortcut, onMac, settingsShortcut, sidebarShortcut } from './keyboard'

import type { ApplicationState } from '../application/workspace-controller'

/**
 * Floats over the text. `data-tauri-drag-region` lets the window be moved and zoomed by it; Tauri
 * leaves the buttons out.
 */
const props = defineProps<{
  state: ApplicationState
  /** Before that there is nothing the buttons could open. */
  workspaceShown: boolean
  /** Faded out, except for a failed save or a conflict. */
  hidden: boolean
  /** How long it takes to go or to come back. */
  fadeMs: number
  sidebarOpen: boolean
  documentsOpen: boolean
  settingsOpen: boolean
}>()

const emit = defineEmits<{
  'open-sidebar': []
  'toggle-documents': []
  'open-settings': []
  'resolve-conflict': []
  refresh: []
  /** One of the buttons got focus, so it has to be visible. */
  show: []
}>()

const bar = ref<HTMLElement>()
const sidebarButton = ref<HTMLButtonElement>()
const documentsButton = ref<HTMLButtonElement>()
const settingsButton = ref<HTMLButtonElement>()

const name = computed(() => {
  const { activePath, workspace } = props.state
  return activePath && !props.documentsOpen
    ? displayPath(nameOf(activePath))
    : workspace?.displayName
})

/** Pressing anything but a button would take the focus, and with it the caret, from the text. */
function keepFocus(event: MouseEvent) {
  if (!(event.target as Element).closest('button')) event.preventDefault()
}

defineExpose({
  /** Where it ends in the window. */
  bottom: () => bar.value?.getBoundingClientRect().bottom ?? 0,
  focusSidebarButton: () => sidebarButton.value?.focus(),
  focusDocumentsButton: () => documentsButton.value?.focus(),
  focusSettingsButton: () => settingsButton.value?.focus(),
})
</script>

<template>
  <!-- The buttons stay in the tab order while it is hidden. -->
  <header
    :class="{ 'is-title-bar-hidden': hidden }"
    :style="{ '--title-bar-fade': `${fadeMs}ms` }"
    @focusin="emit('show')"
    @mousedown="keepFocus"
  >
    <div
      ref="bar"
      class="title-bar"
      :class="{ 'is-on-welcome': state.screen === 'welcome' }"
      data-tauri-drag-region="deep"
    >
      <template v-if="workspaceShown">
        <button
          ref="sidebarButton"
          class="sidebar-trigger"
          type="button"
          aria-label="Sidebar"
          :title="onMac ? `Sidebar (${sidebarShortcut})` : 'Sidebar'"
          :aria-expanded="sidebarOpen"
          aria-controls="workspace-sidebar"
          @click="emit('open-sidebar')"
        >
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <rect x="3.75" y="4.75" width="16.5" height="14.5" rx="2" />
            <path d="M9.5 4.75v14.5" />
          </svg>
        </button>
        <button
          ref="documentsButton"
          class="documents-trigger"
          type="button"
          aria-label="Documents"
          :title="`Documents (${documentsShortcut})`"
          :aria-pressed="documentsOpen"
          @click="emit('toggle-documents')"
        >
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <path d="M3.75 6.75h5l1.5 1.5h10v9a1.5 1.5 0 0 1-1.5 1.5h-15v-12Z" />
            <path d="M3.75 8.25v-3h5l1.5 1.5" />
          </svg>
        </button>
        <button
          ref="settingsButton"
          class="settings-trigger"
          type="button"
          aria-label="Workspace settings"
          :title="`Workspace settings (${settingsShortcut})`"
          :aria-expanded="settingsOpen"
          aria-controls="workspace-settings"
          @click="emit('open-settings')"
        >
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <path d="M4.5 7.5h7.25m5 0h2.75M4.5 16.5h2.75m5 0h7.25" />
            <circle cx="14.25" cy="7.5" r="2.5" />
            <circle cx="9.75" cy="16.5" r="2.5" />
          </svg>
        </button>
        <p class="title-bar-name" :title="state.workspace?.displayName">{{ name }}</p>
      </template>
    </div>

    <DocumentStatus
      v-if="workspaceShown"
      :screen="state.screen"
      :save-state="state.saveState"
      :save-failed="state.saveFailed"
      :metadata-degraded="state.metadataDegraded"
      :live-updates-unavailable="state.liveUpdatesUnavailable"
      :conflict-dialog-open="state.conflictDialogOpen"
      :documents-open="documentsOpen"
      @resolve="emit('resolve-conflict')"
      @refresh="emit('refresh')"
    />
  </header>
</template>

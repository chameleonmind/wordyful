<script setup lang="ts">
import { nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'

import RecentDocuments from './RecentDocuments.vue'

import { documentsShortcut, onMac, sidebarShortcut } from './keyboard'

import type { ApplicationState, WorkspaceController } from '../application/workspace-controller'
import type { RelativePath } from '../domain/contracts'

const props = defineProps<{
  state: ApplicationState
  controller: WorkspaceController
  /** A modal dialog is open in front of the sidebar, so Escape belongs to the dialog. */
  modalOpen: boolean
}>()

const emit = defineEmits<{
  /** A recent document was chosen. */
  open: [path: RelativePath]
  'all-documents': []
  /** The sidebar closed and focus should return to its button. */
  'restore-focus': []
}>()

const open = defineModel<boolean>('open', { required: true })

const sidebar = ref<HTMLElement>()
const newWindowError = ref('')

watch(open, async (isOpen) => {
  newWindowError.value = ''
  if (!isOpen) return
  void props.controller.refreshRecentDocuments()
  await nextTick()
  const first = ['[aria-current]', '.recent-document', '.all-documents']
    .map((selector) => sidebar.value?.querySelector<HTMLElement>(selector))
    .find(Boolean)
  first?.focus()
})

function close() {
  open.value = false
  emit('restore-focus')
}

async function openWorkspaceWindow() {
  newWindowError.value = ''
  newWindowError.value = (await props.controller.openWorkspaceWindow())?.message ?? ''
}

function onWindowKeydown(event: KeyboardEvent) {
  if (event.key !== 'Escape' || !open.value || props.modalOpen) return
  event.preventDefault()
  close()
}

onMounted(() => window.addEventListener('keydown', onWindowKeydown))
onBeforeUnmount(() => window.removeEventListener('keydown', onWindowKeydown))

defineExpose({ close })
</script>

<template>
  <button
    v-if="open"
    class="drawer-backdrop"
    type="button"
    aria-label="Close sidebar"
    @click="close"
  />

  <aside v-if="open" id="workspace-sidebar" ref="sidebar" class="drawer" aria-label="Sidebar">
    <div class="drawer-heading" data-tauri-drag-region="deep">
      <div class="workspace-identity">
        <p class="workspace-name" :title="state.workspace?.displayName">
          {{ state.workspace?.displayName }}
        </p>
        <p class="workspace-path" :title="state.workspace?.displayPath">
          {{ state.workspace?.displayPath }}
        </p>
      </div>
      <button class="icon-button" type="button" aria-label="Close sidebar" @click="close">
        <svg viewBox="0 0 24 24" aria-hidden="true">
          <path d="m6.75 6.75 10.5 10.5m0-10.5-10.5 10.5" />
        </svg>
      </button>
    </div>

    <RecentDocuments
      :documents="state.recentDocuments"
      :active-path="state.activePath"
      :workspace-name="state.workspace?.displayName"
      @choose="({ path }) => emit('open', path)"
    />
    <button type="button" class="all-documents" @click="emit('all-documents')">
      <svg viewBox="0 0 24 24" aria-hidden="true">
        <path d="M3.75 6.75h5l1.5 1.5h10v10.5H3.75v-12Z" />
      </svg>
      All documents
      <kbd aria-hidden="true">{{ documentsShortcut }}</kbd>
    </button>

    <div class="sidebar-footer">
      <p v-if="newWindowError" class="new-window-error" role="alert">{{ newWindowError }}</p>
      <button type="button" class="new-workspace-window" @click="openWorkspaceWindow">
        Open Workspace in New Window
      </button>
    </div>
    <p v-if="onMac" class="drawer-shortcut">{{ sidebarShortcut }} to open · Esc to close</p>
  </aside>
</template>

<script setup lang="ts">
import {
  computed,
  markRaw,
  nextTick,
  onBeforeUnmount,
  onMounted,
  ref,
  shallowRef,
  watch,
} from 'vue'

import { MilkdownEditorAdapter } from './adapters/milkdown/milkdown-adapter'
import { createApplicationRuntime } from './application/runtime'
import { WorkspaceController } from './application/workspace-controller'
import ConflictDialog from './components/ConflictDialog.vue'
import DocumentStatus from './components/DocumentStatus.vue'
import LinkPopover from './components/LinkPopover.vue'
import RecoveryDialog from './components/RecoveryDialog.vue'
import ReloadConfirmDialog from './components/ReloadConfirmDialog.vue'
import SaveErrorPanel from './components/SaveErrorPanel.vue'
import WelcomeState from './components/WelcomeState.vue'
import WorkspaceNavigator from './components/WorkspaceNavigator.vue'
import WorkspaceSettings from './components/WorkspaceSettings.vue'

import type { ApplicationState } from './application/workspace-controller'
import type { LinkRequest } from './domain/contracts'

const editorRoot = ref<HTMLElement>()
const navigatorButton = ref<HTMLButtonElement>()
const settingsButton = ref<HTMLButtonElement>()
const workspaceNavigator = ref<InstanceType<typeof WorkspaceNavigator>>()
const navigatorOpen = ref(false)
const settingsOpen = ref(false)
const reloadConfirmation = ref(false)
const defaultEditorError = ref('')
const linkRequest = shallowRef<LinkRequest | null>(null)
const linkError = ref('')

const port = new MilkdownEditorAdapter()
const runtime = createApplicationRuntime()
// The constructor has no side effects; start() runs once the editor is mounted.
const controller = markRaw(
  new WorkspaceController({
    ...runtime,
    editor: port,
    getScrollTop: () => port.getScrollTop(),
    setScrollTop: (value) => port.restoreScrollTop(value),
    autoOpen: runtime.autoOpen,
  }),
)
const state = ref<ApplicationState>(controller.current)
let unsubscribeState = () => {}
let unsubscribeLinkRequest = () => {}

const activeDocument = computed(() =>
  state.value.entries.find(({ path }) => path === state.value.activePath),
)

const editorFailed = computed(() =>
  state.value.diagnostics.some(({ category }) => category === 'editor-failure'),
)

const conflictOpen = computed(
  () => state.value.saveState === 'conflicted' && state.value.conflictDialogOpen,
)
const hasDocuments = computed(() => state.value.entries.some(({ kind }) => kind === 'document'))
const modalOpen = computed(
  () => conflictOpen.value || reloadConfirmation.value || Boolean(state.value.recoveryDraft),
)

// The editor cannot take focus while a modal is open, so it does once the last one is gone.
// With a drawer open, focus goes back to the control in it that had it.
watch(
  modalOpen,
  (open) => {
    if (open) port.cancelLinkRequest()
    else if (!navigatorOpen.value && !settingsOpen.value) port.focus()
  },
  { flush: 'post' },
)

// The link popover took focus from the editor. It goes back unless something else has it by now.
watch(
  linkRequest,
  (request) => {
    if (!request && document.activeElement === document.body) port.focus()
  },
  { flush: 'post' },
)

watch(
  () => state.value.activePath,
  () => {
    defaultEditorError.value = ''
  },
)

async function openInDefaultEditor() {
  const path = state.value.activePath
  defaultEditorError.value = ''
  const error = await controller.openInDefaultEditor()
  // Another document may have been opened meanwhile, and must not get this message.
  if (state.value.activePath === path) defaultEditorError.value = error?.message ?? ''
}

function applyLink(href: string) {
  linkError.value = port.execute({ type: 'set-link', href }).reason ?? ''
}

/** A drawer may have been opened while the document was loading. It keeps focus then. */
function focusOpenedDocument() {
  if (!settingsOpen.value && !navigatorOpen.value) port.focus()
}

async function openWorkspace(path?: string) {
  await controller.openWorkspace(path)
  focusOpenedDocument()
}

async function retryWorkspace() {
  await controller.refreshTree()
  // Otherwise focus stays on the button, to try once more.
  if (state.value.screen !== 'fatal-workspace-error') focusOpenedDocument()
}

/** The button in the empty workspace that opened the navigator, if one did. */
let navigatorInvoker: HTMLElement | undefined

function openNavigatorFrom(event: MouseEvent, open: () => void) {
  navigatorInvoker = event.currentTarget as HTMLElement
  open()
}

function restoreNavigatorFocus() {
  const invoker = navigatorInvoker
  void nextTick(() => {
    // It is gone once a document was opened.
    if (invoker?.isConnected) invoker.focus()
    else navigatorButton.value?.focus()
  })
}

// Only one drawer is open at a time.
watch(navigatorOpen, (open) => {
  if (open) settingsOpen.value = false
  else navigatorInvoker = undefined
})

function openSettings() {
  workspaceNavigator.value?.close(false)
  settingsOpen.value = true
}

async function closeSettings() {
  settingsOpen.value = false
  await nextTick()
  // The previous text is still there while a document loads, or once the open one was trashed.
  if (state.value.activePath && state.value.screen !== 'document-loading') port.focus()
  // An empty workspace or a read-only document has no text that could take focus.
  if (!editorRoot.value?.contains(document.activeElement)) settingsButton.value?.focus()
}

function toggleSettings() {
  if (settingsOpen.value) void closeSettings()
  else if (state.value.workspace) openSettings()
}

// Window shortcuts still arrive while a modal is open. They do nothing then, but are still
// consumed so that the webview does not act on them.
function onWindowKeydown(event: KeyboardEvent) {
  if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 's') {
    event.preventDefault()
    if (!modalOpen.value) void controller.manualSave()
    return
  }
  if ((event.metaKey || event.ctrlKey) && event.shiftKey && event.key.toLowerCase() === 'o') {
    event.preventDefault()
    if (!modalOpen.value) workspaceNavigator.value?.toggle()
    return
  }
  if ((event.metaKey || event.ctrlKey) && event.key === ',') {
    event.preventDefault()
    if (!modalOpen.value) toggleSettings()
  }
}

async function confirmReload() {
  reloadConfirmation.value = false
  await controller.reloadFromDisk()
}

onMounted(async () => {
  await port.mount(editorRoot.value!)
  unsubscribeState = controller.subscribe((next) => {
    state.value = next
  })
  unsubscribeLinkRequest = port.onLinkRequest((request) => {
    linkRequest.value = request
    linkError.value = ''
  })
  window.addEventListener('keydown', onWindowKeydown)
  await controller.start()
  workspaceNavigator.value?.expandFirstFolders()
  focusOpenedDocument()
})

onBeforeUnmount(async () => {
  unsubscribeState()
  unsubscribeLinkRequest()
  controller.dispose()
  window.removeEventListener('keydown', onWindowKeydown)
  await port.destroy()
})
</script>

<template>
  <main class="editor-shell">
    <WelcomeState
      v-if="state.screen === 'welcome'"
      :recent-workspaces="state.recentWorkspaces"
      :open-failure="state.openFailure"
      @open-workspace="openWorkspace"
      @forget-workspace="(path) => void controller.forgetRecentWorkspace(path)"
    />

    <div
      v-show="state.screen !== 'welcome' && state.screen !== 'workspace-opening'"
      class="workspace-surface"
    >
      <div class="corner-controls">
        <button
          ref="navigatorButton"
          class="navigator-trigger"
          type="button"
          aria-label="Browse files"
          :aria-expanded="navigatorOpen"
          aria-controls="workspace-navigator"
          @click="workspaceNavigator?.show()"
        >
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <path d="M3.75 6.75h5l1.5 1.5h10v9a1.5 1.5 0 0 1-1.5 1.5h-15v-12Z" />
            <path d="M3.75 8.25v-3h5l1.5 1.5" />
          </svg>
          <span>{{ activeDocument?.name ?? 'Choose a document' }}</span>
        </button>

        <button
          v-if="state.workspace"
          ref="settingsButton"
          class="settings-trigger"
          type="button"
          aria-label="Workspace settings"
          :aria-expanded="settingsOpen"
          aria-controls="workspace-settings"
          @click="openSettings"
        >
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <path d="M4.5 7.5h7.25m5 0h2.75M4.5 16.5h2.75m5 0h7.25" />
            <circle cx="14.25" cy="7.5" r="2.5" />
            <circle cx="9.75" cy="16.5" r="2.5" />
          </svg>
        </button>
      </div>

      <DocumentStatus
        :screen="state.screen"
        :save-state="state.saveState"
        :metadata-degraded="state.metadataDegraded"
        :live-updates-unavailable="state.liveUpdatesUnavailable"
        :conflict-dialog-open="state.conflictDialogOpen"
        @resolve="controller.showConflict()"
        @refresh="controller.refreshWorkspace()"
      />

      <section class="writing-stage" aria-label="Document editor" data-typewriter-scroll-viewport>
        <div v-if="state.screen === 'workspace-empty'" class="empty-workspace">
          <h1>This workspace is ready.</h1>
          <div v-if="state.openFailure" class="open-failure" role="alert">
            {{ state.openFailure }}
          </div>
          <p v-if="hasDocuments">Open a document, or create one to begin writing.</p>
          <p v-else>Create a Markdown document to begin writing.</p>
          <div class="empty-workspace-actions">
            <button
              type="button"
              @click="openNavigatorFrom($event, () => workspaceNavigator?.startCreateDocument())"
            >
              New Document
            </button>
            <button
              v-if="hasDocuments"
              class="browse-documents"
              type="button"
              @click="openNavigatorFrom($event, () => workspaceNavigator?.show())"
            >
              Browse Documents
            </button>
          </div>
        </div>
        <div ref="editorRoot" class="editor-root" data-testid="editor-root" />

        <section v-if="state.diagnostics.length" class="unsupported-diagnostics" aria-live="polite">
          <h2>This document is protected</h2>
          <p v-if="!editorFailed">
            Editing is off because saving could change syntax Wordyful does not support.
          </p>
          <ul>
            <li v-for="item in state.diagnostics" :key="item.category">
              {{ item.message }}
              <span v-if="item.position">
                Line {{ item.position.line }}, column {{ item.position.column }}
              </span>
            </li>
          </ul>
          <button
            v-if="runtime.filesystem.canOpenInDefaultEditor"
            type="button"
            @click="openInDefaultEditor"
          >
            Open in Default Editor
          </button>
          <p v-if="defaultEditorError">{{ defaultEditorError }}</p>
        </section>

        <p v-if="state.externalReloaded" class="reload-notice" role="status">
          Reloaded the version saved on disk.
        </p>
        <section
          v-if="state.screen === 'fatal-workspace-error'"
          class="workspace-error"
          role="alert"
        >
          <h2>The workspace is unavailable</h2>
          <p>
            {{ state.error?.message }}
            <template v-if="state.activePath">Your open text remains in this window.</template>
          </p>
          <div>
            <button type="button" @click="retryWorkspace">Retry</button>
            <button v-if="state.activePath" type="button" @click="controller.saveLocalCopy()">
              Save Copy…
            </button>
          </div>
        </section>
      </section>

      <WorkspaceNavigator
        ref="workspaceNavigator"
        v-model:open="navigatorOpen"
        :state="state"
        :controller="controller"
        :modal-open="modalOpen"
        @document-opened="focusOpenedDocument"
        @restore-focus="restoreNavigatorFocus"
      />
      <WorkspaceSettings
        v-if="settingsOpen"
        :typewriter-enabled="state.typewriterEnabled"
        :modal-open="modalOpen"
        @set-typewriter-mode="(enabled) => void controller.setTypewriterMode(enabled)"
        @close="closeSettings"
      />
    </div>

    <Teleport to="body">
      <LinkPopover
        v-if="linkRequest"
        :request="linkRequest"
        :error="linkError"
        :get-coordinates="() => port.getLinkCoordinates()"
        @apply="applyLink"
        @cancel="port.cancelLinkRequest()"
      />
      <ConflictDialog
        v-if="conflictOpen"
        @keep-editing="controller.keepEditing()"
        @save-copy="controller.saveLocalCopy()"
        @reload="reloadConfirmation = true"
      />
      <ReloadConfirmDialog
        v-if="reloadConfirmation"
        :document-name="activeDocument?.name"
        @cancel="reloadConfirmation = false"
        @confirm="confirmReload"
      />
      <RecoveryDialog
        v-if="state.recoveryDraft"
        :draft="state.recoveryDraft"
        @discard="controller.discardRecovery()"
        @restore="controller.restoreRecoveryAsCopy()"
      />
      <SaveErrorPanel
        v-if="state.saveState === 'failed' || state.closeBlocked"
        :message="state.error?.message"
        :close-blocked="state.closeBlocked"
        @cancel-close="controller.dismissCloseBlocked()"
        @save-copy="controller.saveLocalCopy()"
        @retry="controller.retrySave()"
      />
    </Teleport>
  </main>
</template>

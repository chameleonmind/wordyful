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
import { connectMenuBar } from './application/menu-bar'
import { createApplicationRuntime } from './application/runtime'
import { WorkspaceController } from './application/workspace-controller'
import ConflictDialog from './components/ConflictDialog.vue'
import FormattingBar from './components/FormattingBar.vue'
import LinkPopover from './components/LinkPopover.vue'
import RecoveryDialog from './components/RecoveryDialog.vue'
import ReloadConfirmDialog from './components/ReloadConfirmDialog.vue'
import SaveErrorPanel from './components/SaveErrorPanel.vue'
import TitleBar from './components/TitleBar.vue'
import WelcomeState from './components/WelcomeState.vue'
import WorkspaceNavigator from './components/WorkspaceNavigator.vue'
import WorkspaceSettings from './components/WorkspaceSettings.vue'
import { useFormattingBar } from './components/formatting-bar'
import { isNewDocumentShortcut } from './components/keyboard'
import { useTitleBarFade } from './components/title-bar-fade'
import { useDragBehindOverlay, useWindowControls } from './components/title-bar-window'

import type { ApplicationState } from './application/workspace-controller'
import type { LinkRequest, MenuState } from './domain/contracts'

const editorRoot = ref<HTMLElement>()
const titleBar = ref<InstanceType<typeof TitleBar>>()
const formattingBar = ref<InstanceType<typeof FormattingBar>>()
const workspaceNavigator = ref<InstanceType<typeof WorkspaceNavigator>>()
const navigatorOpen = ref(false)
const settingsOpen = ref(false)
const reloadConfirmation = ref(false)
const defaultEditorError = ref('')
const newDocumentError = ref('')
const linkRequest = shallowRef<LinkRequest | null>(null)
const linkError = ref('')
const formatting = shallowRef<MenuState>()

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
const menuBar = connectMenuBar({
  editor: port,
  fieldHistory: runtime.fieldHistory,
  menu: runtime.menuBar,
  scheduler: runtime.scheduler,
  readOnly: () => state.value.screen === 'document-read-only',
  canCreateDocument: () => canCreateDocument.value,
  createDocument: () => void createDocument(),
  onShow: (items) => {
    formatting.value = items
  },
})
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
const workspaceShown = computed(
  () => state.value.screen !== 'welcome' && state.value.screen !== 'workspace-opening',
)
const hasDocuments = computed(() => state.value.entries.some(({ kind }) => kind === 'document'))
const modalOpen = computed(
  () => conflictOpen.value || reloadConfirmation.value || Boolean(state.value.recoveryDraft),
)
const canCreateDocument = computed(() => workspaceShown.value && !modalOpen.value)

const {
  hidden: titleBarHidden,
  fadeMs: titleBarFadeMs,
  show: showTitleBar,
} = useTitleBarFade({
  editor: port,
  window: runtime.window,
  allowed: () =>
    state.value.titleBarFadeEnabled &&
    ['document-editable', 'document-conflicted'].includes(state.value.screen) &&
    !navigatorOpen.value &&
    !settingsOpen.value &&
    !modalOpen.value &&
    !state.value.closeBlocked,
})

const { shown: formattingBarShown, close: closeFormattingBar } = useFormattingBar({
  editor: port,
  bar: formattingBar,
  allowed: () => !navigatorOpen.value && !settingsOpen.value && !modalOpen.value,
  refresh: menuBar.refresh,
})

const hasWindowControls = useWindowControls(runtime.window, {
  hidden: titleBarHidden,
  fadeMs: titleBarFadeMs,
})
useDragBehindOverlay(runtime.window, () => titleBar.value?.bottom() ?? 0)

watch([() => state.value.screen, canCreateDocument], menuBar.update)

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
    newDocumentError.value = ''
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

/** What **New Document** does, in the menu and the empty workspace, and the shortcut. */
async function createDocument() {
  if (navigatorOpen.value) {
    await workspaceNavigator.value?.createDocument()
    return
  }
  if (settingsOpen.value) await closeSettings()
  newDocumentError.value = ''
  if (await controller.createDocument()) return
  // A dialog that came up in the meantime says why.
  if (modalOpen.value) return
  const { screen, saveState, error } = controller.current
  const message = error?.message ?? 'The document could not be created.'
  if (screen === 'workspace-empty') newDocumentError.value = message
  // The open document could not be saved. That has a dialog, which may have been dismissed.
  else if (saveState === 'conflicted') controller.showConflict()
  // These show the reason themselves.
  else if (saveState !== 'failed' && screen !== 'fatal-workspace-error')
    workspaceNavigator.value?.showNewDocumentError(message)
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

/** The button in the empty workspace that opened the navigator, if it did. */
let navigatorInvoker: HTMLElement | undefined

function browseDocuments(event: MouseEvent) {
  navigatorInvoker = event.currentTarget as HTMLElement
  workspaceNavigator.value?.show()
}

function restoreNavigatorFocus() {
  const invoker = navigatorInvoker
  void nextTick(() => {
    // It is gone once a document was opened.
    if (invoker?.isConnected) invoker.focus()
    else titleBar.value?.focusNavigatorButton()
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
  if (!editorRoot.value?.contains(document.activeElement)) titleBar.value?.focusSettingsButton()
}

function toggleSettings() {
  if (settingsOpen.value) void closeSettings()
  else if (state.value.workspace) openSettings()
}

// Window shortcuts still arrive while a modal is open. They do nothing then, but are still
// consumed so that the webview does not act on them.
function onWindowKeydown(event: KeyboardEvent) {
  if (isNewDocumentShortcut(event)) {
    event.preventDefault()
    menuBar.choose('new-document')
    return
  }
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
  menuBar.dispose()
  controller.dispose()
  window.removeEventListener('keydown', onWindowKeydown)
  await port.destroy()
})
</script>

<template>
  <main class="editor-shell" :class="{ 'has-window-controls': hasWindowControls }">
    <TitleBar
      ref="titleBar"
      :state="state"
      :workspace-shown="workspaceShown"
      :hidden="titleBarHidden"
      :fade-ms="titleBarFadeMs"
      :navigator-open="navigatorOpen"
      :settings-open="settingsOpen"
      @open-navigator="workspaceNavigator?.show()"
      @open-settings="openSettings"
      @resolve-conflict="controller.showConflict()"
      @refresh="controller.refreshWorkspace()"
      @show="showTitleBar"
    />

    <WelcomeState
      v-if="state.screen === 'welcome'"
      :recent-workspaces="state.recentWorkspaces"
      :open-failure="state.openFailure"
      @open-workspace="openWorkspace"
      @forget-workspace="(path) => void controller.forgetRecentWorkspace(path)"
    />

    <div v-show="workspaceShown" class="workspace-surface">
      <section class="writing-stage" aria-label="Document editor" data-typewriter-scroll-viewport>
        <div v-if="state.screen === 'workspace-empty'" class="empty-workspace">
          <h1>This workspace is ready.</h1>
          <div v-if="state.openFailure" class="open-failure" role="alert">
            {{ state.openFailure }}
          </div>
          <div v-if="newDocumentError" class="open-failure" role="alert">
            {{ newDocumentError }}
          </div>
          <p v-if="hasDocuments">Open a document, or create one to begin writing.</p>
          <p v-else>Create a Markdown document to begin writing.</p>
          <div class="empty-workspace-actions">
            <button type="button" @click="createDocument">New Document</button>
            <button
              v-if="hasDocuments"
              class="browse-documents"
              type="button"
              @click="browseDocuments"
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
        :title-bar-fade-enabled="state.titleBarFadeEnabled"
        :modal-open="modalOpen"
        @set-typewriter-mode="(enabled) => void controller.setTypewriterMode(enabled)"
        @set-title-bar-fade="(enabled) => void controller.setTitleBarFade(enabled)"
        @close="closeSettings"
      />
    </div>

    <Teleport to="body">
      <FormattingBar
        v-if="formattingBarShown && formatting"
        ref="formattingBar"
        :editor="port"
        :items="formatting"
        :get-top="() => titleBar?.bottom() ?? 0"
        @choose="menuBar.choose"
        @close="closeFormattingBar"
      />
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

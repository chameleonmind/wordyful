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
import DocumentsScreen from './components/DocumentsScreen.vue'
import FormattingBar from './components/FormattingBar.vue'
import LinkPopover from './components/LinkPopover.vue'
import RecoveryDialog from './components/RecoveryDialog.vue'
import ReloadConfirmDialog from './components/ReloadConfirmDialog.vue'
import SaveErrorPanel from './components/SaveErrorPanel.vue'
import TitleBar from './components/TitleBar.vue'
import WelcomeState from './components/WelcomeState.vue'
import WorkspaceSettings from './components/WorkspaceSettings.vue'
import WorkspaceSidebar from './components/WorkspaceSidebar.vue'
import { useFormattingBar } from './components/formatting-bar'
import { isNewDocumentShortcut, isSidebarShortcut } from './components/keyboard'
import { useTitleBarFade } from './components/title-bar-fade'
import { useDragBehindOverlay, useWindowControls } from './components/title-bar-window'

import { displayName } from './domain/entry-names'

import type { ApplicationState } from './application/workspace-controller'
import type { LinkRequest, MenuState, RelativePath } from './domain/contracts'

const editorRoot = ref<HTMLElement>()
const titleBar = ref<InstanceType<typeof TitleBar>>()
const formattingBar = ref<InstanceType<typeof FormattingBar>>()
const workspaceSidebar = ref<InstanceType<typeof WorkspaceSidebar>>()
const documentsScreen = ref<InstanceType<typeof DocumentsScreen>>()
/** The documents screen is in front of the text. Without a document it always is. */
const documentsOpen = ref(false)
/** The writer chose a document, and did not ask for the documents screen since. */
let textWanted = false
const sidebarOpen = ref(false)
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
/** There is no text to go to, because no document is open or about to be. */
const withoutDocument = computed(
  () =>
    !state.value.activePath &&
    ['workspace-empty', 'fatal-workspace-error'].includes(state.value.screen),
)
const workspaceShown = computed(
  () => state.value.screen !== 'welcome' && state.value.screen !== 'workspace-opening',
)
/** A dialog about the open document, which can come up at any time. */
const documentDialogOpen = computed(
  () => conflictOpen.value || reloadConfirmation.value || Boolean(state.value.recoveryDraft),
)
const modalOpen = computed(
  () => documentDialogOpen.value || Boolean(documentsScreen.value?.dialogOpen),
)
const drawerOpen = computed(() => sidebarOpen.value || settingsOpen.value)
/** Whether nothing is in front of the text, so that it may have the focus. */
const textInFront = computed(() => !documentsOpen.value && !drawerOpen.value && !modalOpen.value)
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
    textInFront.value &&
    !state.value.closeBlocked,
})

const { shown: formattingBarShown, close: closeFormattingBar } = useFormattingBar({
  editor: port,
  bar: formattingBar,
  allowed: () => textInFront.value,
  refresh: menuBar.refresh,
})

const hasWindowControls = useWindowControls(runtime.window, {
  hidden: titleBarHidden,
  fadeMs: titleBarFadeMs,
})
useDragBehindOverlay(runtime.window, () => titleBar.value?.bottom() ?? 0)

watch([() => state.value.screen, canCreateDocument], menuBar.update)

// At once, so that the text of a document that was trashed is never to be seen.
watch(
  withoutDocument,
  (without) => {
    if (without) documentsOpen.value = true
  },
  { flush: 'sync' },
)

// The editor cannot take focus while a modal is open, so it does once the last one is gone.
// In a drawer and on the documents screen, focus goes back to the control that had it.
watch(
  modalOpen,
  (open) => {
    if (open) port.cancelLinkRequest()
    else if (textInFront.value) port.focus()
  },
  { flush: 'post' },
)

// The link popover took focus from the editor. It goes back unless something else has it by now.
watch(
  linkRequest,
  (request) => {
    if (!request && textInFront.value && document.activeElement === document.body) port.focus()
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

/** Something may have been opened in front of the text while the document was loading. */
function focusOpenedDocument() {
  if (textInFront.value) port.focus()
}

function closeDrawers() {
  sidebarOpen.value = false
  settingsOpen.value = false
}

function showDocuments() {
  closeDrawers()
  if (documentsOpen.value) {
    void documentsScreen.value?.focusItem()
    return
  }
  port.cancelLinkRequest()
  textWanted = false
  documentsOpen.value = true
  void controller.saveForDocumentsScreen()
}

/** Shows the open document again, as it was. */
async function showText() {
  documentsOpen.value = false
  newDocumentError.value = ''
  await nextTick()
  focusOpenedDocument()
  // A read-only document has no text that could take focus.
  if (document.activeElement === document.body) titleBar.value?.focusDocumentsButton()
}

/** Shows a document that was just opened, unless the writer went on to something else. */
async function showOpenedDocument() {
  if (textWanted && !documentsScreen.value?.dialogOpen) await showText()
}

function toggleDocuments() {
  if (!documentsOpen.value || !controller.hasOpenText) {
    showDocuments()
    return
  }
  closeDrawers()
  void showText()
}

/** Opens a document from the documents screen or the sidebar. */
async function openDocument(path: RelativePath) {
  const fromSidebar = sidebarOpen.value
  textWanted = true
  if (await controller.openDocument(path, false)) {
    if (fromSidebar) sidebarOpen.value = false
    await showOpenedDocument()
  }
  // The open document has to be saved first. The dialog that says so may have been dismissed.
  else controller.showConflict()
}

/** What **New Document** does, in the menu and on the documents screen, and the shortcut. */
async function createDocument() {
  closeDrawers()
  newDocumentError.value = ''
  textWanted = true
  const folder = documentsOpen.value ? documentsScreen.value?.folder : undefined
  if (await controller.createDocument(folder)) {
    await showOpenedDocument()
    return
  }
  // A dialog that came up in the meantime says why.
  if (modalOpen.value) return
  const { screen, saveState, error } = controller.current
  // The open document could not be saved. That has a dialog, which may have been dismissed.
  if (saveState === 'conflicted') controller.showConflict()
  // These show the reason themselves.
  else if (saveState !== 'failed' && screen !== 'fatal-workspace-error') {
    // There, the focus stays on the button.
    if (!documentsOpen.value) showDocuments()
    newDocumentError.value = error?.message ?? 'The document could not be created.'
  }
}

async function openWorkspace(path?: string) {
  await controller.openWorkspace(path)
  focusOpenedDocument()
}

/** If the workspace was unavailable at the start, its last used document only opens now. */
async function refreshWorkspace(read: () => Promise<void>) {
  const hadText = controller.hasOpenText
  await read()
  if (documentsOpen.value && !hadText && controller.hasOpenText) await showText()
}

async function retryWorkspace() {
  await refreshWorkspace(() => controller.refreshTree())
  // Otherwise focus stays on the button, to try once more.
  if (state.value.screen === 'fatal-workspace-error') return
  if (documentsOpen.value) void documentsScreen.value?.focusItem()
  else focusOpenedDocument()
}

function openSidebar() {
  settingsOpen.value = false
  sidebarOpen.value = true
}

function toggleSidebar() {
  if (sidebarOpen.value) workspaceSidebar.value?.close()
  else openSidebar()
}

function openSettings() {
  sidebarOpen.value = false
  settingsOpen.value = true
}

async function closeSettings() {
  settingsOpen.value = false
  await nextTick()
  // The previous text is still there while a document loads, or once the open one was trashed.
  if (!documentsOpen.value && controller.hasOpenText) port.focus()
  // The documents screen and a read-only document have no text that could take focus.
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
  if (isSidebarShortcut(event)) {
    event.preventDefault()
    if (workspaceShown.value && !modalOpen.value) toggleSidebar()
    return
  }
  if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 's') {
    event.preventDefault()
    if (!modalOpen.value) void controller.manualSave()
    return
  }
  if ((event.metaKey || event.ctrlKey) && event.shiftKey && event.key.toLowerCase() === 'o') {
    event.preventDefault()
    if (workspaceShown.value && !modalOpen.value) toggleDocuments()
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
      :sidebar-open="sidebarOpen"
      :documents-open="documentsOpen"
      :settings-open="settingsOpen"
      @open-sidebar="openSidebar"
      @toggle-documents="toggleDocuments"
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
      <!-- It keeps its size behind the documents screen, and with it the scroll position. -->
      <section
        class="writing-stage"
        aria-label="Document editor"
        data-typewriter-scroll-viewport
        :inert="documentsOpen"
      >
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
      </section>

      <DocumentsScreen
        v-if="documentsOpen"
        ref="documentsScreen"
        v-model:new-document-error="newDocumentError"
        :state="state"
        :controller="controller"
        :covered="drawerOpen || documentDialogOpen"
        @open="openDocument"
        @create-document="createDocument"
        @refresh="refreshWorkspace(() => controller.refreshWorkspace())"
        @leave="controller.hasOpenText && showText()"
      />

      <section v-if="state.screen === 'fatal-workspace-error'" class="workspace-error" role="alert">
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

      <WorkspaceSidebar
        ref="workspaceSidebar"
        v-model:open="sidebarOpen"
        :state="state"
        :controller="controller"
        :modal-open="modalOpen"
        @open="openDocument"
        @all-documents="showDocuments"
        @restore-focus="nextTick(() => titleBar?.focusSidebarButton())"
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
        :document-name="activeDocument && displayName(activeDocument)"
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

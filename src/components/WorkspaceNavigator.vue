<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'

import RecentDocuments from './RecentDocuments.vue'

import { joinPath, parentOf, validatedName } from '../domain/entry-names'

import type { ApplicationState, WorkspaceController } from '../application/workspace-controller'
import type { TreeEntry } from '../domain/contracts'

type FileOperation = 'create-folder' | 'rename' | 'move' | 'trash'

interface VisibleEntry extends TreeEntry {
  level: number
}

const props = defineProps<{
  state: ApplicationState
  controller: WorkspaceController
  /** A modal dialog is open in front of the navigator, so Escape belongs to the dialog. */
  modalOpen: boolean
}>()

const emit = defineEmits<{
  /** A document was opened from the tree or the recent ones; the editor should take focus. */
  'document-opened': []
  /** The navigator closed and focus should return to its trigger. */
  'restore-focus': []
}>()

const open = defineModel<boolean>('open', { required: true })

const moreButton = ref<HTMLButtonElement>()
const entryMenu = ref<HTMLElement>()
const expandedFolders = ref(new Set<string>())
const selectedEntryPath = ref<string>()
const entryActionsOpen = ref(false)
const activeOperation = ref<FileOperation>()
const entryMenuStyle = ref({ top: '0px', left: '0px' })
const operationName = ref('')
/** Changes with each operation, so that its field does not undo or redo a name from another one. */
const operationKey = ref(0)
const operationDestination = ref('root')
const operationError = ref('')
const newDocumentError = ref('')
const newWindowError = ref('')

const selectedEntry = computed(() =>
  props.state.entries.find(({ path }) => path === selectedEntryPath.value),
)

const visibleEntries = computed<VisibleEntry[]>(() => {
  const visible: VisibleEntry[] = []
  const appendChildren = (parentPath: string | null, level: number) => {
    const children = props.state.entries
      .filter((entry) => entry.parentPath === parentPath)
      .sort((left, right) => {
        if (left.kind !== right.kind) return left.kind === 'directory' ? -1 : 1
        return left.name.localeCompare(right.name, undefined, { sensitivity: 'base' })
      })
    for (const child of children) {
      visible.push({ ...child, level })
      if (child.kind === 'directory' && expandedFolders.value.has(child.path))
        appendChildren(child.path, level + 1)
    }
  }
  appendChildren(null, 1)
  return visible
})

const moveDestinations = computed(() => {
  const selected = selectedEntry.value
  return props.state.entries
    .filter(
      ({ path, kind }) =>
        kind === 'directory' &&
        path !== selected?.path &&
        !path.startsWith(`${selected?.path ?? ''}/`),
    )
    .sort((left, right) => left.name.localeCompare(right.name))
})

// Select the open document whenever nothing else is selected. It can get its name at any time.
watch(
  () => props.state.activePath,
  (next, previous) => {
    if (!selectedEntryPath.value || selectedEntryPath.value === previous)
      selectedEntryPath.value = next
  },
  { immediate: true },
)

// An entry with another path is another element, and focus would be lost with the one before.
watch(
  () => props.state.entries,
  async () => {
    const focused = document.activeElement
    if (!(focused instanceof HTMLElement) || !focused.dataset.entryPath) return
    await nextTick()
    if (!focused.isConnected) focusSelectedEntry()
  },
)

watch(open, (isOpen) => {
  if (isOpen) void props.controller.refreshRecentDocuments()
})

function toggleFolder(path: string) {
  const next = new Set(expandedFolders.value)
  if (next.has(path)) next.delete(path)
  else next.add(path)
  expandedFolders.value = next
}

async function chooseEntry(entry: TreeEntry) {
  selectedEntryPath.value = entry.path
  closeEntryMenu()
  cancelOperation()
  if (entry.kind === 'directory') {
    toggleFolder(entry.path)
    return
  }
  if (await props.controller.openDocument(entry.path, false)) {
    close(false)
    emit('document-opened')
  }
}

async function show() {
  open.value = true
  await nextTick()
  focusSelectedEntry()
}

function focusSelectedEntry() {
  const path = selectedEntryPath.value ?? props.state.activePath
  const entry = path && `[data-entry-path="${CSS.escape(path)}"]`
  // Nothing may be selected, or it may be in a folder that is not expanded.
  const target =
    (entry && document.querySelector<HTMLElement>(entry)) ||
    document.querySelector<HTMLElement>('[data-entry-path]')
  target?.focus()
}

function close(restoreTrigger = true) {
  open.value = false
  newDocumentError.value = ''
  newWindowError.value = ''
  closeEntryMenu()
  cancelOperation()
  if (restoreTrigger) emit('restore-focus')
}

function toggle() {
  if (open.value) close()
  else void show()
}

async function createDocument() {
  closeEntryMenu()
  cancelOperation()
  newDocumentError.value = ''
  const { controller } = props
  if (!(await controller.createDocument(selectedParentPath()))) {
    newDocumentError.value =
      controller.current.error?.message ?? 'The document could not be created.'
    return
  }
  selectedEntryPath.value = controller.current.activePath
  expandParentOf(selectedEntryPath.value)
  close(false)
}

/** Opens the navigator to say why a document could not be created from elsewhere. */
function showNewDocumentError(message: string) {
  newDocumentError.value = message
  void show()
}

function expandParentOf(path: string | undefined) {
  const parent = path && parentOf(path)
  if (parent) expandedFolders.value = new Set([...expandedFolders.value, parent])
}

/** Expands the first two top-level folders, as on first launch. */
function expandFirstFolders() {
  expandedFolders.value = new Set(
    props.state.entries
      .filter(({ kind }) => kind === 'directory')
      .slice(0, 2)
      .map(({ path }) => path),
  )
}

function selectedParentPath(): string | null {
  const selected = selectedEntry.value
  if (!selected) return null
  return selected.kind === 'directory' ? selected.path : selected.parentPath
}

function beginOperation(operation: FileOperation) {
  closeEntryMenu()
  activeOperation.value = operation
  operationKey.value += 1
  operationError.value = ''
  operationName.value = operation === 'rename' ? (selectedEntry.value?.name ?? '') : ''
  operationDestination.value = selectedEntry.value?.parentPath ?? 'root'
  void nextTick(() => document.querySelector<HTMLElement>('[data-operation-focus]')?.focus())
}

function cancelOperation() {
  activeOperation.value = undefined
  operationError.value = ''
  operationName.value = ''
}

async function submitNamedOperation() {
  const renamed = activeOperation.value === 'rename' ? selectedEntry.value : undefined
  if (activeOperation.value !== 'create-folder' && !renamed) return
  const kind = renamed?.kind ?? 'directory'
  if (operationName.value.trim().startsWith('.')) {
    operationError.value = 'Names cannot start with a dot, because Wordyful hides those items.'
    return
  }
  const name = validatedName(operationName.value, kind)
  if (!name) {
    operationError.value =
      'Choose a portable name without reserved characters or trailing punctuation.'
    return
  }
  const parent = renamed ? renamed.parentPath : selectedParentPath()
  const destination = joinPath(parent, name)
  const collision = props.state.entries.some(
    ({ path }) =>
      path !== renamed?.path &&
      path.localeCompare(destination, undefined, { sensitivity: 'accent' }) === 0,
  )
  if (collision) {
    operationError.value = 'An item with this name already exists here.'
    return
  }
  const succeeded = renamed
    ? await props.controller.renameEntry(renamed.path, destination)
    : await props.controller.createDirectory(destination)
  if (!succeeded) {
    operationError.value = props.state.error?.message ?? 'The operation could not be completed.'
    return
  }
  selectedEntryPath.value = destination
  expandParentOf(destination)
  cancelOperation()
}

async function submitMove() {
  const entry = selectedEntry.value
  if (!entry) return
  const parent = operationDestination.value === 'root' ? null : operationDestination.value
  const destination = joinPath(parent, entry.name)
  if (!(await props.controller.moveEntry(entry.path, destination))) {
    operationError.value = props.state.error?.message ?? 'The item could not be moved.'
    return
  }
  selectedEntryPath.value = destination
  expandParentOf(destination)
  cancelOperation()
}

async function confirmTrash() {
  const entry = selectedEntry.value
  if (!entry) return
  if (!(await props.controller.trashEntry(entry.path))) {
    operationError.value = props.state.error?.message ?? 'The item could not be moved to Trash.'
    return
  }
  selectedEntryPath.value = props.state.activePath
  cancelOperation()
  closeEntryMenu()
}

async function openWorkspaceWindow() {
  newWindowError.value = ''
  newWindowError.value = (await props.controller.openWorkspaceWindow())?.message ?? ''
}

function positionEntryMenu() {
  const trigger = moreButton.value
  if (!trigger || !entryActionsOpen.value) return
  const triggerRect = trigger.getBoundingClientRect()
  const menuWidth = entryMenu.value?.offsetWidth ?? 212
  const menuHeight = entryMenu.value?.offsetHeight ?? 148
  const left = Math.min(
    Math.max(triggerRect.right - menuWidth, 8),
    window.innerWidth - menuWidth - 8,
  )
  const preferredTop = triggerRect.bottom + 6
  const top =
    preferredTop + menuHeight <= window.innerHeight - 8
      ? preferredTop
      : Math.max(8, triggerRect.top - menuHeight - 6)
  entryMenuStyle.value = { top: `${Math.round(top)}px`, left: `${Math.round(left)}px` }
}

function onEntryMenuPointerDown(event: PointerEvent) {
  const target = event.target as Node
  if (entryMenu.value?.contains(target) || moreButton.value?.contains(target)) return
  closeEntryMenu()
}

function closeEntryMenu(restoreFocus = false) {
  if (!entryActionsOpen.value) return
  entryActionsOpen.value = false
  document.removeEventListener('pointerdown', onEntryMenuPointerDown, true)
  document.removeEventListener('scroll', positionEntryMenu, true)
  window.removeEventListener('resize', positionEntryMenu)
  if (restoreFocus) void nextTick(() => moreButton.value?.focus())
}

async function toggleEntryActions() {
  if (entryActionsOpen.value) {
    closeEntryMenu(true)
    return
  }
  cancelOperation()
  entryActionsOpen.value = true
  await nextTick()
  positionEntryMenu()
  document.addEventListener('pointerdown', onEntryMenuPointerDown, true)
  document.addEventListener('scroll', positionEntryMenu, true)
  window.addEventListener('resize', positionEntryMenu)
  entryMenu.value?.querySelector<HTMLButtonElement>('[role="menuitem"]')?.focus()
}

function onTreeKeydown(event: KeyboardEvent, index: number) {
  const entry = visibleEntries.value[index]
  if (!entry) return
  const focusAt = (nextIndex: number) => {
    const buttons = document.querySelectorAll<HTMLElement>('[data-entry-path]')
    buttons[Math.max(0, Math.min(buttons.length - 1, nextIndex))]?.focus()
  }
  if (event.key === 'ArrowDown') {
    event.preventDefault()
    focusAt(index + 1)
  } else if (event.key === 'ArrowUp') {
    event.preventDefault()
    focusAt(index - 1)
  } else if (event.key === 'ArrowRight' && entry.kind === 'directory') {
    event.preventDefault()
    if (!expandedFolders.value.has(entry.path)) toggleFolder(entry.path)
    else focusAt(index + 1)
  } else if (event.key === 'ArrowLeft' && entry.kind === 'directory') {
    event.preventDefault()
    if (expandedFolders.value.has(entry.path)) toggleFolder(entry.path)
  }
}

// Escape unwinds one layer at a time: the entry menu, then an operation, then the navigator.
function onWindowKeydown(event: KeyboardEvent) {
  if (event.key !== 'Escape' || !open.value || props.modalOpen) return
  event.preventDefault()
  if (entryActionsOpen.value) closeEntryMenu(true)
  else if (activeOperation.value) cancelOperation()
  else close()
}

onMounted(() => window.addEventListener('keydown', onWindowKeydown))

onBeforeUnmount(() => {
  closeEntryMenu()
  window.removeEventListener('keydown', onWindowKeydown)
})

defineExpose({
  show,
  close,
  toggle,
  createDocument,
  showNewDocumentError,
  expandFirstFolders,
})
</script>

<template>
  <button
    v-if="open"
    class="drawer-backdrop"
    type="button"
    aria-label="Close file browser"
    @click="close()"
  />

  <aside v-if="open" id="workspace-navigator" class="drawer" aria-label="Files and folders">
    <div class="drawer-heading" data-tauri-drag-region="deep">
      <div class="workspace-identity">
        <p class="workspace-name" :title="state.workspace?.displayName">
          {{ state.workspace?.displayName }}
        </p>
        <p class="workspace-path" :title="state.workspace?.displayPath">
          {{ state.workspace?.displayPath }}
        </p>
      </div>
      <button class="icon-button" type="button" aria-label="Close file browser" @click="close()">
        <svg viewBox="0 0 24 24" aria-hidden="true">
          <path d="m6.75 6.75 10.5 10.5m0-10.5-10.5 10.5" />
        </svg>
      </button>
    </div>

    <div class="create-actions" aria-label="Create">
      <button type="button" class="primary-action" @click="createDocument">
        <svg viewBox="0 0 24 24" aria-hidden="true">
          <path d="M6 3.75h8.25L18 7.5v12.75H6V3.75Z" />
          <path d="M14.25 3.75V7.5H18M9 13.5h6m-3-3v6" />
        </svg>
        New document
      </button>
      <button type="button" class="secondary-action" @click="beginOperation('create-folder')">
        <svg viewBox="0 0 24 24" aria-hidden="true">
          <path d="M3.75 6.75h5l1.5 1.5h10v10.5H3.75v-12Z" />
          <path d="M12 11.25v4.5m-2.25-2.25h4.5" />
        </svg>
        New folder
      </button>
    </div>
    <p v-if="newDocumentError" class="new-document-error" role="alert">{{ newDocumentError }}</p>

    <RecentDocuments
      :documents="state.recentDocuments"
      :active-path="state.activePath"
      :workspace-name="state.workspace?.displayName"
      @choose="chooseEntry"
    />

    <div class="tree-region">
      <div class="tree-heading">
        <span>Files</span>
        <button
          v-if="selectedEntry"
          ref="moreButton"
          class="more-button"
          type="button"
          aria-label="File management options"
          :aria-expanded="entryActionsOpen"
          @click="toggleEntryActions"
        >
          <span aria-hidden="true">•••</span>
        </button>
      </div>
      <div v-if="state.liveUpdatesUnavailable" class="tree-notice">
        <p>Changes made outside Wordyful will not appear here until you refresh.</p>
        <button type="button" @click="controller.refreshWorkspace()">Refresh</button>
      </div>
      <div v-if="state.skippedPaths.length" class="tree-notice skipped-notice">
        <p id="skipped-notice-title">
          Wordyful could not read these items, so what they contain is not shown:
        </p>
        <ul aria-labelledby="skipped-notice-title">
          <li v-for="(path, index) in state.skippedPaths" :key="index">{{ path }}</li>
        </ul>
      </div>
      <div role="tree" :aria-label="`${state.workspace?.displayName} files`">
        <button
          v-for="(entry, index) in visibleEntries"
          :key="entry.path"
          class="tree-entry"
          :class="{
            'is-selected': selectedEntryPath === entry.path,
            'is-active': state.activePath === entry.path,
          }"
          type="button"
          role="treeitem"
          :aria-level="entry.level"
          :aria-selected="selectedEntryPath === entry.path"
          :aria-expanded="entry.kind === 'directory' ? expandedFolders.has(entry.path) : undefined"
          :style="{ '--entry-level': entry.level }"
          :data-entry-path="entry.path"
          @click="chooseEntry(entry)"
          @keydown="onTreeKeydown($event, index)"
        >
          <span
            v-if="entry.kind === 'directory'"
            class="entry-chevron"
            :class="{ 'is-expanded': expandedFolders.has(entry.path) }"
            aria-hidden="true"
            >›</span
          >
          <span v-else class="entry-chevron" aria-hidden="true" />
          <svg v-if="entry.kind === 'directory'" viewBox="0 0 24 24" aria-hidden="true">
            <path d="M3.75 6.75h5l1.5 1.5h10v10.5H3.75v-12Z" />
          </svg>
          <svg v-else viewBox="0 0 24 24" aria-hidden="true">
            <path d="M6 3.75h8.25L18 7.5v12.75H6V3.75Z" />
            <path d="M14.25 3.75V7.5H18" />
          </svg>
          <span>{{ entry.name }}</span>
          <span
            v-if="state.activePath === entry.path"
            class="active-indicator"
            aria-label="Open document"
          />
        </button>
      </div>
    </div>

    <form
      v-if="activeOperation === 'create-folder' || activeOperation === 'rename'"
      class="operation-panel"
      @submit.prevent="submitNamedOperation"
    >
      <label for="entry-name">{{ activeOperation === 'rename' ? 'Rename' : 'New folder' }}</label>
      <input
        id="entry-name"
        :key="operationKey"
        v-model="operationName"
        data-operation-focus
        type="text"
        :placeholder="activeOperation === 'create-folder' ? 'Folder name' : 'Document name'"
        autocomplete="off"
      />
      <p v-if="operationError" class="operation-error" role="alert">{{ operationError }}</p>
      <div class="operation-buttons">
        <button type="button" @click="cancelOperation">Cancel</button>
        <button type="submit" class="confirm-action">
          {{ activeOperation === 'rename' ? 'Save' : 'Create' }}
        </button>
      </div>
    </form>

    <form
      v-else-if="activeOperation === 'move'"
      class="operation-panel"
      @submit.prevent="submitMove"
    >
      <label for="move-destination">Move “{{ selectedEntry?.name }}” to</label>
      <select id="move-destination" v-model="operationDestination" data-operation-focus>
        <option value="root">{{ state.workspace?.displayName }}</option>
        <option v-for="folder in moveDestinations" :key="folder.path" :value="folder.path">
          {{ folder.path }}
        </option>
      </select>
      <p v-if="operationError" class="operation-error" role="alert">{{ operationError }}</p>
      <div class="operation-buttons">
        <button type="button" @click="cancelOperation">Cancel</button>
        <button type="submit" class="confirm-action">Move</button>
      </div>
    </form>

    <section
      v-else-if="activeOperation === 'trash'"
      class="operation-panel"
      aria-labelledby="trash-title"
    >
      <h2 id="trash-title">Move “{{ selectedEntry?.name }}” to Trash?</h2>
      <p>
        {{
          selectedEntry?.kind === 'directory'
            ? 'Everything inside this folder will move with it.'
            : 'You can recover it from the system Trash.'
        }}
      </p>
      <p v-if="operationError" class="operation-error" role="alert">{{ operationError }}</p>
      <div class="operation-buttons">
        <button data-operation-focus type="button" @click="cancelOperation">Cancel</button>
        <button type="button" class="trash-confirm" @click="confirmTrash">Move to Trash</button>
      </div>
    </section>

    <p v-if="newWindowError" class="new-window-error" role="alert">{{ newWindowError }}</p>
    <button type="button" class="new-workspace-window" @click="openWorkspaceWindow">
      Open Workspace in New Window
    </button>
    <p class="drawer-shortcut">⌘⇧O to open · Esc to close</p>
  </aside>

  <Teleport to="body">
    <div
      v-if="entryActionsOpen && selectedEntry"
      ref="entryMenu"
      class="entry-actions-menu"
      :style="entryMenuStyle"
      role="menu"
      aria-label="File management"
    >
      <p>Manage “{{ selectedEntry.name }}”</p>
      <button role="menuitem" type="button" @click="beginOperation('rename')">Rename</button>
      <button role="menuitem" type="button" @click="beginOperation('move')">Move…</button>
      <button role="menuitem" type="button" class="danger-action" @click="beginOperation('trash')">
        Move to Trash
      </button>
    </div>
  </Teleport>
</template>

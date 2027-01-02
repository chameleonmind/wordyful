<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'

import CreateActions from './CreateActions.vue'
import EntryMenu from './EntryMenu.vue'
import OrganizeDialog from './OrganizeDialog.vue'

import { displayName, displayPath, nameOf, parentOf } from '../domain/entry-names'
import { folderContents, foldersAbove, itemCounts, nearestFolder } from '../domain/folder-contents'
import { lastChanged } from '../domain/last-changed'
import { onMac } from './keyboard'
import { focusVisibly } from './move-focus'

import type { ApplicationState, WorkspaceController } from '../application/workspace-controller'
import type { DocumentSort, RelativePath, TreeEntry } from '../domain/contracts'
import type { Folder } from '../domain/folder-contents'
import type { EntryAction, EntryTask, MenuAnchor } from './entry-actions'

/**
 * The documents and folders of the workspace, one folder at a time. It starts in the folder of the
 * open document each time, so render it with `v-if`.
 */
const props = defineProps<{
  state: ApplicationState
  controller: WorkspaceController
  /** A drawer or another dialog is in front, so the keys belong to that. */
  covered: boolean
}>()

const emit = defineEmits<{
  open: [path: RelativePath]
  'create-document': []
  refresh: []
  /** The writer wants to go back to the text. */
  leave: []
}>()

/** Why a document could not be created, until the writer goes on. */
const newDocumentError = defineModel<string>('newDocumentError', { required: true })

const columns: { sort: DocumentSort; label: string; arrow: string }[] = [
  { sort: 'name', label: 'Name', arrow: '↑' },
  { sort: 'changed', label: 'Last changed', arrow: '↓' },
]

const screen = ref<HTMLElement>()
const list = ref<HTMLElement>()
const folder = ref<Folder>(folderOf(props.state.activePath))
/** The item that has the focus, or gets it next. */
const currentPath = ref(props.state.activePath)
const menu = ref<{ entry: TreeEntry; at: MenuAnchor }>()
/** What the open dialog is about. */
const task = ref<EntryTask>()
const now = ref(new Date())

const items = computed(() =>
  folderContents(props.state.entries, folder.value, props.state.documentSort),
)
const counts = computed(() => itemCounts(props.state.entries))
/** Of the items, the one that Tab reaches. */
const tabStop = computed(
  () => (items.value.find(({ path }) => path === currentPath.value) ?? items.value[0])?.path,
)
const above = computed(() => foldersAbove(folder.value))
const title = computed(() => labelOf(folder.value))

function folderOf(document: RelativePath | undefined): Folder {
  return nearestFolder(props.state.entries, document ? parentOf(document) : null)
}

function labelOf(shown: Folder): string {
  return shown === null ? (props.state.workspace?.displayName ?? '') : nameOf(shown)
}

function isUnreadable(shown: Folder): boolean {
  return shown !== null && props.state.skippedPaths.includes(shown)
}

function countOf(shown: Folder): string {
  const count = counts.value.get(shown) ?? 0
  return count === 1 ? '1 item' : `${count} items`
}

function detailOf(entry: TreeEntry): string {
  if (entry.kind === 'document')
    return entry.modifiedNs ? lastChanged(entry.modifiedNs, now.value) : ''
  return isUnreadable(entry.path) ? 'Could not be read' : countOf(entry.path)
}

// The open document can get its name at any time. The tree has the new path only after this.
watch(
  () => props.state.activePath,
  (next, previous) => {
    if (!next || !previous || props.state.entries.some(({ path }) => path === next)) return
    if (currentPath.value === previous) currentPath.value = next
    for (const about of [menu.value, task.value])
      if (about && 'entry' in about && about.entry.path === previous)
        about.entry = { ...about.entry, path: next, name: nameOf(next) }
  },
)

watch(
  () => props.state.entries,
  (entries) => {
    now.value = new Date()
    const nearest = nearestFolder(entries, folder.value)
    if (nearest !== folder.value) goTo(nearest)
  },
)

// An item that moves in the list, or gets another path, would lose the focus.
watch(items, (next, previous) => {
  const hadFocus = list.value?.contains(document.activeElement)
  const index = previous.findIndex((entry) => entry.path === currentPath.value)
  if (index !== -1 && !next.some((entry) => entry.path === currentPath.value))
    currentPath.value = next[Math.min(index, next.length - 1)]?.path
  if (!hadFocus) return
  void nextTick(() => {
    if (!list.value?.contains(document.activeElement)) void focusItem()
  })
})

watch(
  () => props.covered,
  (covered) => {
    if (covered) menu.value = undefined
  },
)

const rowButtons = () => [...(list.value?.querySelectorAll<HTMLElement>('[data-entry-path]') ?? [])]

/** Puts the focus on the current item, or on what an empty folder offers instead. */
async function focusItem() {
  await nextTick()
  const button =
    rowButtons().find(({ dataset }) => dataset.entryPath === tabStop.value) ??
    screen.value?.querySelector<HTMLElement>('.primary-action')
  // Until it has laid out the page again, WebKit refuses the focus to what a dialog just covered.
  button?.getBoundingClientRect()
  button?.focus()
}

/** Shows a folder, with the focus on `current`, or on its first item. */
function goTo(next: Folder, current?: RelativePath) {
  folder.value = next
  newDocumentError.value = ''
  currentPath.value = current ?? items.value[0]?.path
  screen.value?.scrollTo(0, 0)
  // The writer may be somewhere else when a folder is deleted outside Wordyful.
  if (!props.covered && !task.value) void focusItem()
}

/** Goes to a folder above this one, with the focus on the one that leads back here. */
function goUpTo(target: Folder) {
  const way = [...above.value, folder.value]
  goTo(target, way[way.indexOf(target) + 1] ?? undefined)
}

function choose(entry: TreeEntry, event: MouseEvent) {
  // The second click of a double-click is on what took the place of a folder.
  if (event.detail > 1) return
  currentPath.value = entry.path
  if (entry.kind === 'directory') goTo(entry.path)
  else emit('open', entry.path)
}

function openMenu(entry: TreeEntry, at: MenuAnchor) {
  currentPath.value = entry.path
  menu.value = { entry, at }
}

function closeMenu() {
  const at = menu.value?.at
  menu.value = undefined
  // The button is another one once the item has another name.
  if (at instanceof HTMLElement && at.isConnected) focusVisibly(at)
  else void focusItem()
}

function ask(action: EntryAction) {
  const entry = menu.value?.entry
  menu.value = undefined
  if (entry) task.value = { action, entry }
}

function askForFolder() {
  task.value = { action: 'create-folder', parent: folder.value }
}

/** Puts the focus on the item that the dialog was about, or on the next one if it is gone. */
function closeDialog(path = currentPath.value) {
  currentPath.value = path
  task.value = undefined
  void focusItem()
}

function moveBy(step: 1 | -1) {
  const buttons = rowButtons()
  const row = document.activeElement?.closest('li')
  const current = buttons.findIndex((button) => row?.contains(button))
  focusVisibly(
    current === -1 ? buttons.find(({ tabIndex }) => tabIndex === 0) : buttons[current + step],
  )
}

// Escape unwinds one layer at a time: the menu, and then the screen.
function onWindowKeydown(event: KeyboardEvent) {
  // A drawer that just closed for this key does not cover the screen any more.
  if (event.defaultPrevented || props.covered || task.value) return
  const { key } = event
  if (menu.value) {
    if (key !== 'Escape') return
    closeMenu()
  } else if (key === 'Escape') emit('leave')
  else if (key === 'ArrowUp' && (onMac ? event.metaKey : event.ctrlKey)) {
    if (folder.value !== null) goUpTo(parentOf(folder.value))
  } else if (
    (key === 'ArrowUp' || key === 'ArrowDown') &&
    !(event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) &&
    // The title bar has controls of its own.
    (document.activeElement === document.body || screen.value?.contains(document.activeElement))
  )
    moveBy(key === 'ArrowDown' ? 1 : -1)
  else return
  event.preventDefault()
}

/** What was changed today may be from yesterday by now. */
function onWindowFocus() {
  now.value = new Date()
}

onMounted(() => {
  window.addEventListener('keydown', onWindowKeydown)
  window.addEventListener('focus', onWindowFocus)
  if (!props.covered) void focusItem()
})

onBeforeUnmount(() => {
  window.removeEventListener('keydown', onWindowKeydown)
  window.removeEventListener('focus', onWindowFocus)
})

defineExpose({ folder, dialogOpen: computed(() => task.value !== undefined), focusItem })
</script>

<template>
  <section ref="screen" class="documents-screen" aria-labelledby="documents-title">
    <div class="documents-content">
      <div v-if="state.openFailure" class="open-failure" role="alert">{{ state.openFailure }}</div>
      <div v-if="state.liveUpdatesUnavailable" class="documents-notice">
        <p>Changes made outside Wordyful will not appear here until you refresh.</p>
        <button type="button" @click="emit('refresh')">Refresh</button>
      </div>
      <div v-if="state.skippedPaths.length" class="documents-notice">
        <p id="skipped-notice-title">
          Wordyful could not read these items, so what they contain is not shown:
        </p>
        <ul aria-labelledby="skipped-notice-title">
          <li v-for="(skipped, index) in state.skippedPaths" :key="index">
            {{ displayPath(skipped) }}
          </li>
        </ul>
      </div>

      <header class="documents-heading">
        <div class="documents-place">
          <nav class="documents-path" aria-label="Folders above">
            <template v-for="(target, index) in above" :key="index">
              <span v-if="index > 0" aria-hidden="true">›</span>
              <button type="button" @click="goUpTo(target)">{{ labelOf(target) }}</button>
            </template>
          </nav>
          <h1 id="documents-title" :title="title">{{ title }}</h1>
          <p v-if="items.length" class="documents-count">{{ countOf(folder) }}</p>
        </div>
        <CreateActions
          v-if="items.length"
          @create-document="emit('create-document')"
          @create-folder="askForFolder"
        />
      </header>
      <p v-if="newDocumentError" class="new-document-error" role="alert">{{ newDocumentError }}</p>

      <template v-if="items.length">
        <div class="documents-columns" role="group" aria-label="Sort documents by">
          <button
            v-for="{ sort, label, arrow } in columns"
            :key="sort"
            type="button"
            :aria-pressed="state.documentSort === sort"
            @click="controller.setDocumentSort(sort)"
          >
            {{ label }}
            <span v-if="state.documentSort === sort" aria-hidden="true">{{ arrow }}</span>
          </button>
        </div>
        <ul ref="list" class="documents-list" :aria-label="title">
          <li
            v-for="entry in items"
            :key="entry.path"
            @contextmenu.prevent="openMenu(entry, $event)"
          >
            <button
              type="button"
              class="document-row"
              :title="displayName(entry)"
              :data-entry-path="entry.path"
              :tabindex="entry.path === tabStop ? 0 : -1"
              :aria-current="entry.path === state.activePath || undefined"
              @focus="currentPath = entry.path"
              @click="choose(entry, $event)"
            >
              <span class="document-row-name">
                <svg viewBox="0 0 24 24" aria-hidden="true">
                  <path
                    v-if="entry.kind === 'directory'"
                    d="M3.75 6.75h5l1.5 1.5h10v10.5H3.75v-12Z"
                  />
                  <template v-else>
                    <path d="M6 3.75h8.25L18 7.5v12.75H6V3.75Z" />
                    <path d="M14.25 3.75V7.5H18" />
                  </template>
                </svg>
                <span>{{ displayName(entry) }}</span>
                <span
                  v-if="entry.path === state.activePath"
                  class="active-indicator"
                  aria-hidden="true"
                />
              </span>
              <span class="document-row-detail">{{ detailOf(entry) }}</span>
            </button>
            <button
              type="button"
              class="more-button"
              :aria-label="`Actions for “${displayName(entry)}”`"
              aria-haspopup="menu"
              :aria-expanded="menu?.entry.path === entry.path"
              :tabindex="entry.path === tabStop ? 0 : -1"
              @click="openMenu(entry, $event.currentTarget as HTMLElement)"
            >
              <span aria-hidden="true">•••</span>
            </button>
          </li>
        </ul>
      </template>
      <!-- Nothing is known about what a workspace that is unavailable has in it. -->
      <div v-else-if="state.screen !== 'fatal-workspace-error'" class="documents-empty">
        <template v-if="isUnreadable(folder)">
          <h2>This folder could not be read</h2>
          <p>Wordyful cannot show what it contains.</p>
        </template>
        <template v-else>
          <h2>{{ folder === null ? 'This workspace is empty' : 'This folder is empty' }}</h2>
          <p v-if="folder === null">Create a document to begin writing.</p>
          <p v-else>Create a document here, or move one into it.</p>
          <CreateActions @create-document="emit('create-document')" @create-folder="askForFolder" />
        </template>
      </div>
    </div>

    <Teleport to="body">
      <EntryMenu
        v-if="menu"
        :name="displayName(menu.entry)"
        :at="menu.at"
        @choose="ask"
        @close="closeMenu"
      />
      <OrganizeDialog
        v-if="task"
        :task="task"
        :state="state"
        :controller="controller"
        @close="closeDialog"
      />
    </Teleport>
  </section>
</template>

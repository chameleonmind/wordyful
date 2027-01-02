<script setup lang="ts">
import { computed, nextTick, ref, useTemplateRef, watch } from 'vue'

import EntryDialog from './EntryDialog.vue'

import { checkName, displayName, joinPath, nameOf } from '../domain/entry-names'
import { moveDestinations } from '../domain/folder-contents'

import type { ApplicationState, WorkspaceController } from '../application/workspace-controller'
import type { RelativePath } from '../domain/contracts'
import type { Folder } from '../domain/folder-contents'
import type { EntryTask } from './entry-actions'

/**
 * Creates a folder, or renames, moves or trashes an item, once the writer confirms it. Render it
 * with `v-if`.
 */
const props = defineProps<{
  task: EntryTask
  state: ApplicationState
  controller: WorkspaceController
}>()

const emit = defineEmits<{
  /** It was canceled, or done. `path` is the item that is new in its folder then. */
  close: [path?: RelativePath]
}>()

const entry = computed(() => ('entry' in props.task ? props.task.entry : undefined))
const enteredName = ref(entry.value ? displayName(entry.value) : '')
const nameField = useTemplateRef('nameField')
const destination = ref<Folder>(entry.value?.parentPath ?? null)

// The open document can get its name at any time, also while the writer is asked for another one.
watch(
  () => entry.value && displayName(entry.value),
  async (next, previous) => {
    if (next === undefined || enteredName.value !== previous) return
    enteredName.value = next
    await nextTick()
    nameField.value?.select()
  },
)

/** What the dialog says. */
const wording = computed(() => {
  const name = entry.value && displayName(entry.value)
  switch (props.task.action) {
    case 'create-folder': {
      const { parent } = props.task
      const folder = parent === null ? props.state.workspace?.displayName : nameOf(parent)
      return { title: `New folder in “${folder}”`, action: 'Create' }
    }
    case 'rename':
      return { title: `Rename “${name}”`, action: 'Rename' }
    case 'move':
      return { title: `Move “${name}” to`, action: 'Move' }
    default:
      return { title: `Move “${name}” to Trash?`, action: 'Move to Trash', danger: true }
  }
})

const destinations = computed(() =>
  entry.value ? moveDestinations(props.state.entries, entry.value.path) : [],
)

/** Returns why it could not be done. */
async function submit(): Promise<string | undefined> {
  const { controller, state, task } = props
  let path: RelativePath | undefined
  let done: boolean
  if (task.action === 'trash') done = await controller.trashEntry(task.entry.path)
  else if (task.action === 'move') {
    const to = joinPath(destination.value, task.entry.name)
    done = to === task.entry.path || (await controller.moveEntry(task.entry.path, to))
  } else {
    const checked = checkName(enteredName.value, {
      entries: state.entries,
      ...(task.action === 'create-folder'
        ? { kind: 'directory', parent: task.parent }
        : { kind: task.entry.kind, parent: task.entry.parentPath, current: task.entry }),
    })
    if ('problem' in checked) return checked.problem
    path = checked.path
    if (task.action === 'create-folder') done = await controller.createDirectory(path)
    else done = path === task.entry.path || (await controller.renameEntry(task.entry.path, path))
  }
  if (!done) return controller.current.error?.message ?? 'The operation could not be completed.'
  emit('close', path)
  return undefined
}
</script>

<template>
  <EntryDialog v-bind="wording" :submit="submit" @cancel="emit('close')">
    <select v-if="task.action === 'move'" v-model="destination" autofocus aria-label="Folder">
      <option :value="null">{{ state.workspace?.displayName }}</option>
      <option v-for="path in destinations" :key="path" :value="path">{{ path }}</option>
    </select>
    <p v-else-if="task.action === 'trash'">
      {{
        task.entry.kind === 'directory'
          ? 'Everything inside this folder will move with it.'
          : 'You can recover it from the system Trash.'
      }}
    </p>
    <input
      v-else
      ref="nameField"
      v-model="enteredName"
      autofocus
      type="text"
      :aria-label="task.action === 'rename' ? 'Name' : 'Folder name'"
      :placeholder="task.action === 'rename' ? undefined : 'Folder name'"
      autocomplete="off"
    />
  </EntryDialog>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from 'vue'

import { formattingItems, shortcutLabel, styleOf } from '../domain/formatting'
import { GAP, placeBeside, useFollowText, WINDOW_MARGIN } from './beside-text'

import type { EditorPort, FormatMenuState, FormattingId, Unsubscribe } from '../domain/contracts'
import type { FormattingItem } from '../domain/formatting'

/** The controls for the text, next to it. Render it with `v-if`. */
const props = defineProps<{
  editor: EditorPort
  /** How the controls look. They are the same as in the Format menu. */
  items: FormatMenuState
  /** Where the title bar ends in the window. */
  getTop: () => number
}>()

const emit = defineEmits<{
  choose: [id: FormattingId]
  /** Escape was pressed. */
  close: []
}>()

const icons: Partial<Record<FormattingId, string>> = {
  bold: 'M7.5 5.25h5.25a3.375 3.375 0 0 1 0 6.75H7.5zM7.5 12h6a3.375 3.375 0 0 1 0 6.75h-6z',
  italic: 'M10.5 5.25h6m-9 13.5h6m0-13.5-3 13.5',
  'inline-code': 'M8.25 7.5 3.75 12l4.5 4.5m7.5-9 4.5 4.5-4.5 4.5',
  link: 'M13.19 8.69a4.5 4.5 0 0 1 1.24 7.24l-4.5 4.5a4.5 4.5 0 0 1-6.36-6.36l1.76-1.76m13.35-.62 1.75-1.76a4.5 4.5 0 0 0-6.36-6.36l-4.5 4.5a4.5 4.5 0 0 0 1.24 7.24',
}
const marks = { active: 'm5.25 12.75 4.5 4.5 9-10.5', mixed: 'M6.75 12h10.5', inactive: '' }
const pressed = { active: 'true', mixed: 'mixed', inactive: 'false' } as const

const onMac = /Mac/.test(navigator.platform)
const formats = formattingItems.filter(({ id }) => icons[id])

const bar = ref<HTMLElement>()
const list = ref<HTMLElement>()
const styleButton = ref<HTMLButtonElement>()
const listOpen = ref(false)
const place = ref({ top: '0px', left: '0px', visibility: 'visible' as 'visible' | 'hidden' })
const listPlace = ref<{ maxHeight?: string; opensAbove: boolean }>({ opensAbove: false })
/** Whether there is a caret, and no selected text. */
const atCaret = ref(false)

const style = computed(() => styleOf(props.items))
const styles = computed(() =>
  formattingItems.filter(({ id }) => !icons[id] && (id !== 'horizontal-rule' || atCaret.value)),
)

function tooltip({ id, name, shortcut }: FormattingItem): string {
  return (
    props.items[id].tooltip ?? (shortcut ? `${name} (${shortcutLabel(shortcut, onMac)})` : name)
  )
}

const hasFocus = () => Boolean(bar.value?.contains(document.activeElement))

function update() {
  const { anchor, head } = props.editor.getSelection()
  atCaret.value = anchor === head
  const lines = props.editor.getSelectionLines()
  if (!bar.value || !lines) return
  const highest = props.getTop()
  const { top, left, side, inView } = placeBeside(lines, bar.value, highest)
  place.value = {
    top: `${top}px`,
    left: `${left}px`,
    // Hiding it would take the focus away.
    visibility: inView || hasFocus() ? 'visible' : 'hidden',
  }
  if (!list.value) return
  const above = top - GAP - highest
  const below = window.innerHeight - WINDOW_MARGIN - top - bar.value.offsetHeight - GAP
  const [away, towards] = side === 'above' ? [above, below] : [below, above]
  const goesAway = away >= Math.min(list.value.scrollHeight, towards)
  listPlace.value = {
    opensAbove: (side === 'above') === goesAway,
    maxHeight: `${goesAway ? away : towards}px`,
  }
}
const updateInNextFrame = useFollowText(update)

const focusOn = (control: HTMLElement | null | undefined) =>
  // WebKit would leave out the focus ring after `Option+Tab`.
  control?.focus({ focusVisible: true } as FocusOptions)

async function openList() {
  listOpen.value = true
  await nextTick()
  update()
  // Only now is it as high as it can be, so that the browser can scroll to what gets the focus.
  await nextTick()
  // With the pointer, the focus stays in the text.
  if (!hasFocus()) return
  const shown =
    style.value && list.value?.querySelector<HTMLElement>(`[data-id="${style.value.id}"]`)
  focusOn(shown ?? list.value?.querySelector('button'))
}

function closeList() {
  if (list.value?.contains(document.activeElement)) focusOn(styleButton.value)
  listOpen.value = false
}

function choose(id: FormattingId) {
  if (!props.items[id].enabled) return
  closeList()
  emit('choose', id)
}

/** Moves the focus by some places among controls, and around at the ends. */
function moveFocus(controls: HTMLElement[], from: number, by: number) {
  focusOn(controls[(from + by + controls.length) % controls.length])
}

function moveInBar(by: number) {
  closeList()
  const controls = [...bar.value!.querySelectorAll<HTMLElement>('.formatting-control')]
  moveFocus(controls, controls.indexOf(document.activeElement as HTMLElement), by)
}

function moveInList(by: number) {
  const controls = [...list.value!.querySelectorAll<HTMLElement>('button')]
  moveFocus(controls, controls.indexOf(document.activeElement as HTMLElement), by)
}

/** What a key does with the focus in the bar. Returns false for one that it does not know. */
function handleKey({ key, shiftKey }: KeyboardEvent): boolean {
  if (key === 'Tab') moveInBar(shiftKey ? -1 : 1)
  else if (key === 'ArrowRight') moveInBar(1)
  else if (key === 'ArrowLeft') moveInBar(-1)
  else if (key === 'ArrowDown' || key === 'ArrowUp') {
    if (list.value?.contains(document.activeElement)) moveInList(key === 'ArrowDown' ? 1 : -1)
    else if (key === 'ArrowDown' && document.activeElement === styleButton.value) void openList()
  } else return false
  return true
}

function onKeyDown(event: KeyboardEvent) {
  const handled =
    props.editor.runShortcut(event) || (!event.metaKey && !event.ctrlKey && handleKey(event))
  if (handled) event.preventDefault()
}

// On the document, because the focus is in the text after the pointer was used.
function onEscape(event: KeyboardEvent) {
  if (event.key !== 'Escape' || event.isComposing) return
  event.preventDefault()
  event.stopPropagation()
  if (listOpen.value) closeList()
  else emit('close')
}

function onFocusIn() {
  props.editor.setControlsFocused(true)
  // It may have been hidden, or out of the way of a line that is out of view.
  update()
}

/** The focus also seems to leave when it moves on in the bar, or the window goes to the back. */
function onFocusOut() {
  window.setTimeout(() => {
    if (bar.value && !hasFocus()) props.editor.setControlsFocused(false)
  }, 0)
}

let stopFollowing: Unsubscribe = () => {}
onMounted(() => {
  // A command can move the text, or leave another selection.
  stopFollowing = props.editor.onCommandStateChange(updateInNextFrame)
  document.addEventListener('keydown', onEscape)
})
onBeforeUnmount(() => {
  stopFollowing()
  document.removeEventListener('keydown', onEscape)
})

defineExpose({ focus: () => focusOn(styleButton.value), hasFocus })
</script>

<template>
  <!-- Pressing it must not take the focus, and with it the selection, from the text. -->
  <div
    ref="bar"
    class="formatting-bar"
    role="toolbar"
    aria-label="Formatting bar"
    :style="place"
    @mousedown.prevent
    @keydown="onKeyDown"
    @focusin="onFocusIn"
    @focusout="onFocusOut"
  >
    <button
      ref="styleButton"
      class="formatting-control formatting-style"
      type="button"
      title="Style"
      :aria-label="`Style: ${style?.name ?? 'Mixed'}`"
      aria-haspopup="menu"
      :aria-expanded="listOpen"
      @click="listOpen ? closeList() : openList()"
    >
      <span>{{ style?.name ?? 'Mixed' }}</span>
      <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m8.25 10.5 3.75 3.75 3.75-3.75" /></svg>
    </button>
    <button
      v-for="item in formats"
      :key="item.id"
      class="formatting-control"
      type="button"
      :title="tooltip(item)"
      :aria-label="item.name"
      :aria-pressed="pressed[items[item.id].state]"
      :aria-haspopup="item.id === 'link' ? 'dialog' : undefined"
      :aria-disabled="!items[item.id].enabled"
      @click="choose(item.id)"
    >
      <svg viewBox="0 0 24 24" aria-hidden="true"><path :d="icons[item.id]" /></svg>
    </button>

    <div
      v-if="listOpen"
      ref="list"
      class="formatting-styles"
      :class="{ 'opens-above': listPlace.opensAbove }"
      :style="{ maxHeight: listPlace.maxHeight }"
      role="menu"
      aria-label="Style"
    >
      <button
        v-for="item in styles"
        :key="item.id"
        type="button"
        :data-id="item.id"
        :role="item.id === 'horizontal-rule' ? 'menuitem' : 'menuitemcheckbox'"
        :title="tooltip(item)"
        :aria-checked="item.id === 'horizontal-rule' ? undefined : pressed[items[item.id].state]"
        :aria-disabled="!items[item.id].enabled"
        @click="choose(item.id)"
      >
        <svg viewBox="0 0 24 24" aria-hidden="true"><path :d="marks[items[item.id].state]" /></svg>
        <span>{{ item.name }}</span>
      </button>
    </div>
  </div>
</template>

<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from 'vue'

import { GAP, WINDOW_MARGIN } from './beside-text'
import { moveFocus } from './move-focus'

import type { EntryAction, MenuAnchor } from './entry-actions'

/** What can be done to an item, next to the button or the point it was asked for at. */
const props = defineProps<{
  /** What the item is called. */
  name: string
  at: MenuAnchor
}>()

const emit = defineEmits<{
  choose: [action: EntryAction]
  /** Something else was clicked, Tab was pressed, or what the menu is next to may have moved. */
  close: []
}>()

const actions: { id: EntryAction; label: string }[] = [
  { id: 'rename', label: 'Rename…' },
  { id: 'move', label: 'Move…' },
  { id: 'trash', label: 'Move to Trash…' },
]

const menu = ref<HTMLElement>()
const place = ref({ top: '0px', left: '0px' })

const buttons = () => [...menu.value!.querySelectorAll('button')]

function placeMenu() {
  const { offsetWidth: width, offsetHeight: height } = menu.value!
  const { at } = props
  const beside =
    at instanceof HTMLElement
      ? at.getBoundingClientRect()
      : { top: at.y, bottom: at.y, right: at.x + width }
  const gap = at instanceof HTMLElement ? GAP : 0
  const left = Math.min(beside.right - width, window.innerWidth - width - WINDOW_MARGIN)
  const below = beside.bottom + gap
  const fitsBelow = below + height <= window.innerHeight - WINDOW_MARGIN
  const top = fitsBelow ? below : beside.top - height - gap
  place.value = {
    top: `${Math.round(Math.max(WINDOW_MARGIN, top))}px`,
    left: `${Math.round(Math.max(WINDOW_MARGIN, left))}px`,
  }
}

const close = () => emit('close')

function onKeyDown(event: KeyboardEvent) {
  if (event.key === 'ArrowDown') moveFocus(buttons(), 1)
  else if (event.key === 'ArrowUp') moveFocus(buttons(), -1)
  else if (event.key === 'Tab') emit('close')
  else return
  event.preventDefault()
}

onMounted(() => {
  placeMenu()
  buttons()[0]?.focus({ preventScroll: true })
  window.addEventListener('resize', close)
})
onBeforeUnmount(() => window.removeEventListener('resize', close))
</script>

<template>
  <!-- Keeps the click that closes the menu from what is below it. -->
  <div class="entry-menu-backdrop" @click="close" @contextmenu.prevent="close" />
  <div
    ref="menu"
    class="entry-menu"
    :style="place"
    role="menu"
    :aria-label="`Actions for “${name}”`"
    @keydown="onKeyDown"
    @contextmenu.prevent
  >
    <button
      v-for="{ id, label } in actions"
      :key="id"
      role="menuitem"
      type="button"
      :class="{ 'danger-action': id === 'trash' }"
      @click="emit('choose', id)"
    >
      {{ label }}
    </button>
  </div>
</template>

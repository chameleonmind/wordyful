<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, watch } from 'vue'

import type { LinkRequest, TextCoordinates } from '../domain/contracts'

/** Asks where a link should point, next to its text. Render it with `v-if`. */
const props = defineProps<{
  request: LinkRequest
  /** Why the last destination was refused, or empty. */
  error: string
  /** Where the text is in the window at the moment. */
  getCoordinates: () => TextCoordinates | undefined
}>()

const emit = defineEmits<{
  /** An empty destination removes the link. */
  apply: [href: string]
  /** Escape was pressed, or the writer went on somewhere else. */
  cancel: []
}>()

const GAP = 6
const WINDOW_MARGIN = 8

const popover = ref<HTMLElement>()
const input = ref<HTMLInputElement>()
const href = ref(props.request.href ?? '')
const style = ref({ top: '0px', left: '0px' })

/** Puts the popover below the text, or above it where there is no room below. */
function place() {
  if (!popover.value) return
  const { left, top, bottom } = props.getCoordinates() ?? { left: 0, top: 0, bottom: 0 }
  const { offsetWidth: width, offsetHeight: height } = popover.value
  const lowestTop = window.innerHeight - height - WINDOW_MARGIN
  const below = bottom + GAP
  const within = (value: number, max: number) =>
    `${Math.round(Math.max(WINDOW_MARGIN, Math.min(value, max)))}px`
  style.value = {
    top: within(below <= lowestTop ? below : top - height - GAP, lowestTop),
    left: within(left, window.innerWidth - width - WINDOW_MARGIN),
  }
}

// Typewriter mode moves the text once more, in the first frame after the window was resized.
const placeInNextFrame = () => void requestAnimationFrame(place)

function onPointerDown(event: PointerEvent) {
  if (!popover.value?.contains(event.target as Node)) emit('cancel')
}

// Without a new target only the window lost focus, for example to copy the address elsewhere.
function onFocusOut(event: FocusEvent) {
  const target = event.relatedTarget as Node | null
  if (target && !popover.value?.contains(target)) emit('cancel')
}

function onEscape(event: KeyboardEvent) {
  event.preventDefault()
  event.stopPropagation()
  emit('cancel')
}

/**
 * Goes around the controls. Left to WebKit, `Tab` would skip the buttons or move the focus out of
 * the popover, depending on the keyboard settings of the Mac.
 */
function onTab(event: KeyboardEvent) {
  event.preventDefault()
  const controls = [...popover.value!.querySelectorAll<HTMLElement>('input, button')]
  // -1 when the focus is on the popover itself or on nothing.
  const current = controls.indexOf(document.activeElement as HTMLElement)
  const next = controls[current + (event.shiftKey ? -1 : 1)]
  const target = next ?? controls[event.shiftKey ? controls.length - 1 : 0]
  // WebKit would leave out the focus ring after `Option+Tab`.
  target?.focus({ focusVisible: true })
  if (document.activeElement === input.value) input.value?.select()
}

// On the document, because the focus may be on nothing while the popover is open.
function onKeyDown(event: KeyboardEvent) {
  // These belong to the input method.
  if (event.isComposing) return
  if (event.key === 'Escape') onEscape(event)
  else if (event.key === 'Tab' && !event.ctrlKey && !event.metaKey) onTab(event)
}

// The message changes the height.
watch(() => props.error, place, { flush: 'post' })

onMounted(() => {
  place()
  input.value?.focus()
  input.value?.select()
  document.addEventListener('pointerdown', onPointerDown, true)
  document.addEventListener('keydown', onKeyDown)
  document.addEventListener('scroll', placeInNextFrame, true)
  window.addEventListener('resize', placeInNextFrame)
})

onBeforeUnmount(() => {
  document.removeEventListener('pointerdown', onPointerDown, true)
  document.removeEventListener('keydown', onKeyDown)
  document.removeEventListener('scroll', placeInNextFrame, true)
  window.removeEventListener('resize', placeInNextFrame)
})
</script>

<template>
  <!-- Focusable so that a click between the controls does not take focus out of the popover. -->
  <div
    ref="popover"
    class="link-popover"
    role="dialog"
    aria-label="Link"
    tabindex="-1"
    :style="style"
    @focusout="onFocusOut"
  >
    <form @submit.prevent="emit('apply', href)">
      <label for="link-destination">Link destination</label>
      <input
        id="link-destination"
        ref="input"
        v-model="href"
        type="text"
        inputmode="url"
        placeholder="https://example.com"
        autocomplete="off"
        autocorrect="off"
        autocapitalize="off"
        spellcheck="false"
        :aria-invalid="Boolean(error)"
        :aria-describedby="error ? 'link-error' : undefined"
      />
      <p v-if="error" id="link-error" role="alert">{{ error }}</p>
      <div class="operation-buttons">
        <button v-if="request.href !== null" type="button" @click="emit('apply', '')">
          Remove Link
        </button>
        <button type="submit" class="confirm-action">Apply</button>
      </div>
    </form>
  </div>
</template>

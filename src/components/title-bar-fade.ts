import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'

import type { EditorPort, Unsubscribe, WindowAdapter } from '../domain/contracts'

/** How long the title bar takes to go and to come back. To be tuned by feel in the real app. */
const FADE_OUT_MS = 300
const FADE_IN_MS = 150

/** The part of the window, from the top, in which moving the pointer brings the title bar back. */
const POINTER_AREA = 0.3

/** Hides the title bar while the writer types. */
export function useTitleBarFade(options: {
  editor: EditorPort
  window: WindowAdapter
  /** Whether typing may hide it now. It comes back as soon as this is no longer so. */
  allowed: () => boolean
}) {
  const hidden = ref(false)
  const fadeMs = computed(() => (hidden.value ? FADE_OUT_MS : FADE_IN_MS))
  const show = () => {
    hidden.value = false
  }

  let pointer: { x: number; y: number } | undefined
  let subscriptions: Unsubscribe[] = []

  function onMouseMove({ clientX: x, clientY: y }: MouseEvent) {
    // WebKit also sends this event when text scrolls under a pointer that rests. The first one says
    // nothing yet about where the pointer was before.
    const moved = pointer && (pointer.x !== x || pointer.y !== y)
    pointer = { x, y }
    if (moved && y < window.innerHeight * POINTER_AREA) show()
  }

  watch(options.allowed, (allowed) => {
    if (!allowed) show()
  })

  onMounted(() => {
    subscriptions = [
      options.editor.onTyping(() => {
        if (options.allowed()) hidden.value = true
      }),
      // The buttons of a window in the background could not be found otherwise.
      options.window.onBlur(show),
    ]
    window.addEventListener('mousemove', onMouseMove)
  })

  onBeforeUnmount(() => {
    subscriptions.forEach((unsubscribe) => unsubscribe())
    window.removeEventListener('mousemove', onMouseMove)
  })

  return { hidden, fadeMs, show }
}

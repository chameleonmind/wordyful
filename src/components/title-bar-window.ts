import { onBeforeUnmount, onMounted, ref, watch } from 'vue'

import type { Ref } from 'vue'
import type { Unsubscribe, WindowAdapter } from '../domain/contracts'

/**
 * Fades the macOS window buttons together with the title bar they are drawn over. Returns whether
 * they are there, so that the page can leave room for them.
 */
export function useWindowControls(
  adapter: WindowAdapter,
  titleBar: { hidden: Ref<boolean>; fadeMs: Ref<number> },
): Ref<boolean> {
  const inTitleBar = ref(false)
  let stop: Unsubscribe = () => {}

  watch(
    // In full screen macOS hides and shows them itself, so they must not stay hidden there.
    () => !titleBar.hidden.value || !inTitleBar.value,
    (visible) => {
      const still = window.matchMedia('(prefers-reduced-motion: reduce)').matches
      void adapter.setControlsVisible(visible, still ? 0 : titleBar.fadeMs.value)
    },
    { immediate: true },
  )

  onMounted(() => {
    stop = adapter.onControlsInTitleBar((value) => {
      inTitleBar.value = value
    })
  })
  onBeforeUnmount(() => stop())

  return inTitleBar
}

/** How far the pointer has to move before a click that was meant to close a drawer is a drag. */
const DRAG_THRESHOLD = 4

/**
 * Lets the window be moved by its title bar while a drawer or a dialog is open. What is behind them
 * gets no pointer events, so Tauri would not know that the title bar is there.
 */
export function useDragBehindOverlay(
  adapter: WindowAdapter,
  /** Where the title bar ends in the window. */
  titleBarBottom: () => number,
) {
  let start: { x: number; y: number } | undefined
  let dragged = false

  function isBesideOverlay({ target, clientX: x, clientY: y }: PointerEvent): boolean {
    if (!(target instanceof HTMLElement)) return false
    if (!(target instanceof HTMLDialogElement)) return target.matches('.drawer-backdrop')
    // A press beside a modal dialog also arrives there.
    const box = target.getBoundingClientRect()
    return x < box.left || x >= box.right || y < box.top || y >= box.bottom
  }

  function onPointerDown(event: PointerEvent) {
    dragged = false
    const { button, clientX: x, clientY: y } = event
    start = button === 0 && y < titleBarBottom() && isBesideOverlay(event) ? { x, y } : undefined
  }

  function onPointerMove({ buttons, clientX: x, clientY: y }: PointerEvent) {
    if (!start || !(buttons & 1)) return
    if (Math.hypot(x - start.x, y - start.y) < DRAG_THRESHOLD) return
    start = undefined
    dragged = true
    void adapter.startDragging()
  }

  /** The press that moved the window must not close the drawer as well. */
  function onClick(event: MouseEvent) {
    // A click from the keyboard has no press before it.
    if (!dragged || event.detail === 0) return
    dragged = false
    event.stopPropagation()
  }

  onMounted(() => {
    window.addEventListener('pointerdown', onPointerDown, true)
    window.addEventListener('pointermove', onPointerMove, true)
    window.addEventListener('click', onClick, true)
  })
  onBeforeUnmount(() => {
    window.removeEventListener('pointerdown', onPointerDown, true)
    window.removeEventListener('pointermove', onPointerMove, true)
    window.removeEventListener('click', onClick, true)
  })
}

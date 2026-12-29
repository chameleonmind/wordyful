import { Plugin, PluginKey } from '@milkdown/kit/prose/state'
import { $prose } from '@milkdown/kit/utils'

/** ProseMirror's own margin, for the sides that nothing covers. */
const SCROLL_MARGIN = 5

/** How long the second press of a double-click may take. The text must not move before it. */
const DOUBLE_CLICK_MS = 300

/**
 * Keeps the caret out of the top of the scrolling element that something else covers. Its
 * `scroll-padding-top` says how much that is.
 */
export function createCoveredTopPlugin(viewport: HTMLElement | null) {
  const covered = (viewport && parseFloat(getComputedStyle(viewport).scrollPaddingTop)) || 0
  return $prose(() => {
    let timer: number | undefined
    return new Plugin({
      key: new PluginKey('wordyful-covered-top'),
      props: {
        scrollThreshold: { top: covered, right: 0, bottom: 0, left: 0 },
        scrollMargin: {
          top: Math.max(covered, SCROLL_MARGIN),
          right: SCROLL_MARGIN,
          bottom: SCROLL_MARGIN,
          left: SCROLL_MARGIN,
        },
        handleDOMEvents: {
          mousedown: () => {
            window.clearTimeout(timer)
            return false
          },
          // ProseMirror does not scroll for a click, but the line may be partly covered.
          mouseup: (view) => {
            window.clearTimeout(timer)
            timer = window.setTimeout(() => {
              if (!viewport || !view.state.selection.empty) return
              const caret = view.coordsAtPos(view.state.selection.head, 1)
              if (caret.top < viewport.getBoundingClientRect().top + covered)
                view.dispatch(view.state.tr.scrollIntoView())
            }, DOUBLE_CLICK_MS)
            return false
          },
        },
      },
      view: () => ({ destroy: () => window.clearTimeout(timer) }),
    })
  })
}

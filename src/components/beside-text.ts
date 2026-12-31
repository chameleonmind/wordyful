import { onBeforeUnmount, onMounted } from 'vue'

import type { SelectionLines, TextCoordinates } from '../domain/contracts'

/** Between the text and what is beside it. */
export const GAP = 6
/** Between that and the edges of the window. */
export const WINDOW_MARGIN = 8

export interface Placement {
  top: number
  left: number
  /** On which side of the text. */
  side: 'above' | 'below'
  /** Whether the line it belongs to can be seen. */
  inView: boolean
}

const overlaps = (first: TextCoordinates, last: TextCoordinates) =>
  last.top < (first.top + first.bottom) / 2

/**
 * Finds a place for an element beside selected text: at the end where the writer stopped, or on the
 * other side if there is no room. If there is none there either, it covers selected text, but not
 * the line where the writer stopped. While that line is out of view, it waits at the edge.
 */
export function placeBeside(
  { first, last, stoppedIn }: SelectionLines,
  { offsetWidth: width, offsetHeight: height }: HTMLElement,
  /** How far down it has to stay from the top of the window. */
  highest = WINDOW_MARGIN,
): Placement {
  const lowest = window.innerHeight - height - WINDOW_MARGIN
  const above = ({ top, left }: TextCoordinates) =>
    ({ side: 'above', top: top - GAP - height, left }) as const
  const below = ({ bottom, left }: TextCoordinates) =>
    ({ side: 'below', top: bottom + GAP, left }) as const

  const upward = stoppedIn === 'first' && !overlaps(first, last)
  const places = upward
    ? ([above(first), below(last), below(first)] as const)
    : ([below(last), above(first), above(last)] as const)
  const line = upward ? first : last
  const inView = line.bottom > highest && line.top < window.innerHeight
  const fits = ({ top }: { top: number }) => top >= highest && top <= lowest
  const { side, top, left } = (inView && places.find(fits)) || places[2]
  const within = (value: number, min: number, max: number) =>
    Math.round(Math.max(min, Math.min(value, max)))
  return {
    top: within(top, highest, lowest),
    left: within(left, WINDOW_MARGIN, window.innerWidth - width - WINDOW_MARGIN),
    side,
    inView,
  }
}

/**
 * Calls `place` once the component is there, and whenever the text may have moved in the window.
 * Returns a function for other reasons, which waits until the text is laid out.
 */
export function useFollowText(place: () => void): () => void {
  // Typewriter mode moves the text once more, in the first frame after the window was resized.
  const placeInNextFrame = () => void requestAnimationFrame(place)

  onMounted(() => {
    place()
    document.addEventListener('scroll', placeInNextFrame, true)
    window.addEventListener('resize', placeInNextFrame)
    // WebKit does not always send `loadingdone`. A font that never loads moves nothing.
    for (const font of document.fonts)
      if (font.status !== 'loaded') font.loaded.then(placeInNextFrame, () => {})
  })
  onBeforeUnmount(() => {
    document.removeEventListener('scroll', placeInNextFrame, true)
    window.removeEventListener('resize', placeInNextFrame)
  })
  return placeInNextFrame
}

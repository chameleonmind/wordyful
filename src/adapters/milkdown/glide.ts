// How long the text takes to its place (WRITE-003), chosen by feel.
const SHORTEST_MS = 150
const LONGEST_MS = 300
/** Up to a new paragraph of body text, which has some space above it, a glide is the shortest. */
const SHORT_PX = 75
/** From about half a window on, it is the longest. */
const LONG_PX = 400

/** The first frame already shows some of the movement, so that it starts without a delay. */
const HEAD_START_MS = 8

export function glideDuration(distance: number): number {
  const share = (Math.abs(distance) - SHORT_PX) / (LONG_PX - SHORT_PX)
  return SHORTEST_MS + (LONGEST_MS - SHORTEST_MS) * Math.min(Math.max(share, 0), 1)
}

/**
 * One movement of the text to its place, which slows down at the end. The caret moves with it, on
 * the same clock. All values are in pixels.
 */
export class Glide {
  private readonly startedAt: number
  private readonly duration: number

  constructor(
    private readonly from: number,
    /** The scroll position it ends at. */
    readonly to: number,
    /** How far below its line the caret starts. */
    private readonly caretFrom: number,
    now: number,
  ) {
    this.startedAt = now - HEAD_START_MS
    this.duration = glideDuration(to - from)
  }

  at(now: number): { scrollTop: number; caretBelowLine: number; done: boolean } {
    const time = Math.min(Math.max((now - this.startedAt) / this.duration, 0), 1)
    const rest = (1 - time) ** 3
    return {
      scrollTop: this.to + (this.from - this.to) * rest,
      caretBelowLine: this.caretFrom * rest,
      done: time === 1,
    }
  }
}

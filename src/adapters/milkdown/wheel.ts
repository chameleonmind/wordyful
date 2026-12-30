/** A fling sends an event for every frame. After this long without one, it is over. */
const PAUSE_MS = 100

/**
 * Scrolling by the writer with a wheel or a trackpad. After a fling, a trackpad goes on sending
 * events for a second or two, also when the text cannot scroll any further.
 */
export class WheelScrolling {
  private lastEventAt = -Infinity
  /** Frames in a row without an event, while a fling is stopped. */
  private quietFrames = 0
  /** Set while a fling is stopped. */
  private frame?: number

  constructor(
    private readonly viewport: HTMLElement,
    /** Runs when the writer scrolls, but not for what is left of a stopped fling. */
    private readonly onScroll: () => void,
  ) {
    viewport.addEventListener('wheel', this.onWheel, { passive: true })
  }

  /**
   * Stops the text if a fling is moving it, and keeps the rest of the fling from moving it again.
   * `preventDefault` cannot do that after the first event, so the writer cannot scroll at all until
   * the events end. The app still can.
   */
  stop(): void {
    if (this.frame !== undefined || !this.isGoingOn()) return
    this.viewport.style.overflow = 'hidden'
    this.quietFrames = 0
    this.waitForEnd()
  }

  detach(): void {
    this.viewport.removeEventListener('wheel', this.onWheel)
    this.letScroll()
  }

  private readonly onWheel = () => {
    this.lastEventAt = performance.now()
    this.quietFrames = 0
    if (this.frame === undefined) this.onScroll()
  }

  private isGoingOn(): boolean {
    return performance.now() - this.lastEventAt < PAUSE_MS
  }

  private waitForEnd(): void {
    this.frame = requestAnimationFrame(() => {
      this.quietFrames += 1
      // After a slow frame, events may still be waiting, so the time alone does not tell.
      if (this.quietFrames > 2 && !this.isGoingOn()) this.letScroll()
      else this.waitForEnd()
    })
  }

  private letScroll(): void {
    if (this.frame === undefined) return
    cancelAnimationFrame(this.frame)
    this.frame = undefined
    this.viewport.style.removeProperty('overflow')
  }
}

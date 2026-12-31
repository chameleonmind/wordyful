import { TextSelection } from '@milkdown/kit/prose/state'

import { Glide } from './glide'
import { WheelScrolling } from './wheel'

import type { EditorState } from '@milkdown/kit/prose/state'
import type { EditorView } from '@milkdown/kit/prose/view'
import type { DrawnCaret } from './caret'

export const TYPEWRITER_TARGET_RATIO = 0.42
export const TYPEWRITER_TOLERANCE_PX = 2
/**
 * With the mode off, how many lines of body text have to fit below the caret: three free ones, and
 * in a code block the space between the letters and the end of their own line, which the measured
 * text does not reach.
 * `--three-lines` in `_editor.scss` makes the room for them at the end of a document.
 */
const LINES_BELOW_CARET = 3.25

export function calculateTypewriterTarget(viewportTop: number, viewportHeight: number): number {
  return viewportTop + viewportHeight * TYPEWRITER_TARGET_RATIO
}

export function clampTypewriterScroll(
  currentScrollTop: number,
  delta: number,
  maximumScrollTop: number,
): number {
  // WebKit drops the fraction, which would leave the line up to a pixel too low.
  return Math.min(Math.max(Math.round(currentScrollTop + delta), 0), Math.max(0, maximumScrollTop))
}

export function isWithinTypewriterTolerance(delta: number): boolean {
  return Math.abs(delta) <= TYPEWRITER_TOLERANCE_PX
}

export function isTypewriterInsertion(inputType: string): boolean {
  return [
    'insertText',
    'insertCompositionText',
    // How WebKit enters the final text of a composition. A cancelled one ends without it.
    'insertFromComposition',
    'insertReplacementText',
    'insertParagraph',
    'insertLineBreak',
  ].includes(inputType)
}

/** Whether a `keypress` event is for a character, and not for a shortcut. */
export function isTypedCharacter(event: KeyboardEvent): boolean {
  return Boolean(event.charCode) && !event.metaKey && (!event.ctrlKey || event.altKey)
}

/** Whether a key press deletes text, so that ProseMirror may do it itself. */
export function isDeletionKey({ key, shiftKey, ctrlKey }: KeyboardEvent): boolean {
  // Shift+Delete cuts on Windows. Where it deletes, the browser does it.
  if (key === 'Delete') return !shiftKey
  // On macOS, Control+H and Control+D are Backspace and Delete.
  return key === 'Backspace' || (ctrlKey && (key === 'h' || key === 'd'))
}

export function calculateBoundaryPadding(input: {
  viewportHeight: number
  firstNaturalTop: number
  trailingAfterLast: number
}): { top: number; bottom: number } {
  const targetOffset = input.viewportHeight * TYPEWRITER_TARGET_RATIO
  return {
    top: Math.max(0, targetOffset - input.firstNaturalTop),
    bottom: Math.max(0, input.viewportHeight - targetOffset - input.trailingAfterLast),
  }
}

/**
 * The stored position of a document scrolled to where its text starts without the padding. It is
 * about the padding in a window of 800 × 600, the size every window once opened with, so positions
 * from before the mode could be turned off, which are plain scroll positions, still fit.
 */
const STORED_TEXT_START = 154

/**
 * Turns a scroll position into one to store, which does not depend on the padding above the text
 * and so neither on the mode nor on the window height. It must not be negative, so positions
 * within the padding are stored as a share of it.
 */
export function storedScrollTop(scrollTop: number, topPadding: number): number {
  // WebKit reports a negative position while it bounces at the top.
  const position = Math.max(0, scrollTop)
  return position >= topPadding
    ? position - topPadding + STORED_TEXT_START
    : (position / topPadding) * STORED_TEXT_START
}

/** The reverse of `storedScrollTop`, for the padding there is now. */
export function restoredScrollTop(stored: number, topPadding: number): number {
  return stored >= STORED_TEXT_START
    ? stored - STORED_TEXT_START + topPadding
    : (stored / STORED_TEXT_START) * topPadding
}

type ViewportBox = { top: number; height: number; scale: number }

function viewportBox(viewport: HTMLElement): ViewportBox {
  const rect = viewport.getBoundingClientRect()
  const scale = viewport.offsetHeight > 0 ? rect.height / viewport.offsetHeight : 1
  return {
    top: rect.top + viewport.clientTop * scale,
    height: viewport.clientHeight * scale,
    scale: measurable(scale) && scale > 0 ? scale : 1,
  }
}

function measurable(value: number): boolean {
  return Number.isFinite(value)
}

function motionIsReduced(): boolean {
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches
}

/** Where the line with the caret is in the window, in pixels of the window. */
type CaretMeasurement = {
  caretTop: number
  targetY: number
  /** Pixels of the window in one of the text. */
  scale: number
  /** How far the text has to scroll to show the line, or 0 if it is in view. */
  outOfViewBy: number
}

/**
 * What the next frame has to look at:
 * - `typed`: text was entered, which takes the line to its place.
 * - `changed`: the document changed otherwise, which leaves the text where it is if it can.
 * - `composed`: text was composed, or the composition ended.
 * - `layout`: the text may wrap differently, without a change to the document.
 */
type FrameReason = 'typed' | 'changed' | 'composed' | 'layout'

export class TypewriterController {
  private view?: EditorView
  private viewport?: HTMLElement
  private wheel?: WheelScrolling
  private enabled = false
  private restoring = true
  /**
   * What the mode does with the line that has the caret. A `held` line keeps its place when the text
   * wraps differently. It is `away` after a change that is not typing, such as a paste or an undo,
   * took the caret elsewhere: the text then stays where it is, until typing or another change
   * brings the two together. `free` is before anything was typed, and after the writer let go.
   */
  private line: 'held' | 'away' | 'free' = 'free'
  private composing = false
  private pendingTextInsertion = false
  private scrollTopBeforeDeletion?: number
  private paddingDirty = true
  private topPadding = 0
  private bottomPadding = 0
  /**
   * Height below the bottom padding that lets the text glide down when the document got shorter, or
   * stay where the writer stopped it. It goes away as the text moves down.
   */
  private roomAtEnd = 0
  private frame?: number
  private readonly frameReasons = new Set<FrameReason>()
  private glide?: Glide
  /** The place of a held line is checked once more in the frame after the text reached it. */
  private checkRequested = false
  private programmaticScrollUntil = 0
  private adjustmentCount = 0
  private resizeObserver?: ResizeObserver

  private readonly onTouchMove = () => this.letGoOfLine()
  private readonly onScroll = () => {
    if (!this.enabled || this.restoring) return
    if (!this.glide) this.trimRoomAtEnd()
    if (performance.now() <= this.programmaticScrollUntil || this.frame !== undefined) return
    this.letGoOfLine()
  }
  private readonly onViewportPointerDown = (event: PointerEvent) => {
    const viewport = this.viewport
    if (!viewport || this.view?.dom.contains(event.target as Node)) return
    const rect = viewport.getBoundingClientRect()
    const scrollbarWidth = viewport.offsetWidth - viewport.clientWidth
    if (scrollbarWidth > 0 && event.clientX >= rect.right - scrollbarWidth) this.letGoOfLine()
  }
  private readonly onFontLayout = () => this.invalidateLayout()

  constructor(
    /** Moves along with the text. */
    private readonly caret: DrawnCaret,
  ) {}

  /**
   * Turning the mode on moves the caret line to the target, if there is a caret. Otherwise, and
   * when the mode is turned off, the visible text stays where it is as far as the scroll range
   * allows.
   */
  setEnabled(enabled: boolean): void {
    if (this.enabled === enabled) return
    this.enabled = enabled
    this.line = 'free'
    this.cancelMovement()
    const viewport = this.viewport
    if (!viewport) return

    const scrollTopWithoutPadding = viewport.scrollTop - this.topPadding
    if (enabled) {
      this.applyActivePresentation()
      this.recalculatePadding()
    } else {
      this.clearPresentation()
    }
    this.programmaticScrollUntil = performance.now() + 200
    viewport.scrollTop = scrollTopWithoutPadding + this.topPadding
    // The control that turned the mode on has the focus, not the editor.
    if (enabled) this.positionCaret({ focusRequired: false, glides: !motionIsReduced() })
  }

  /** Does something for which the browser would scroll, and leaves the text where it is. */
  withoutScrolling(action: () => void): void {
    const { viewport } = this
    const before = viewport?.scrollTop
    action()
    if (viewport && viewport.scrollTop !== before) viewport.scrollTop = before!
  }

  /** The scroll position to store, or 0 without an editor. During a glide, the one it ends at. */
  getScrollTop(): number {
    return this.viewport ? storedScrollTop(this.destination(this.viewport), this.topPadding) : 0
  }

  /** Takes a position from `getScrollTop`. */
  restoreScrollTop(stored: number): void {
    this.comeToRest()
    if (this.viewport) this.viewport.scrollTop = restoredScrollTop(stored, this.topPadding)
  }

  setRestoring(restoring: boolean): void {
    this.restoring = restoring
    if (restoring) {
      this.line = 'free'
      this.composing = false
      this.pendingTextInsertion = false
      this.cancelMovement()
      return
    }
    this.paddingDirty = true
    this.schedule('layout')
  }

  attach(view: EditorView): void {
    this.detach()
    this.view = view
    this.viewport = view.dom.closest<HTMLElement>('[data-typewriter-scroll-viewport]') ?? undefined
    const viewport = this.viewport
    if (!viewport) return

    this.wheel = new WheelScrolling(viewport, () => this.letGoOfLine())
    viewport.addEventListener('touchmove', this.onTouchMove, { passive: true })
    viewport.addEventListener('scroll', this.onScroll, { passive: true })
    viewport.addEventListener('pointerdown', this.onViewportPointerDown, true)

    if (typeof ResizeObserver !== 'undefined') {
      this.resizeObserver = new ResizeObserver(() => this.invalidateLayout())
      this.resizeObserver.observe(viewport)
      this.resizeObserver.observe(view.dom)
    }

    window.addEventListener('resize', this.onFontLayout)
    window.visualViewport?.addEventListener('resize', this.onFontLayout)
    document.fonts?.addEventListener('loadingdone', this.onFontLayout)
    void document.fonts?.ready.then(() => {
      if (this.view === view) this.invalidateLayout()
    })

    this.paddingDirty = true
    this.applyActivePresentation()
    this.schedule('layout')
  }

  detach(): void {
    this.cancelMovement()
    const viewport = this.viewport
    if (viewport) {
      viewport.removeEventListener('touchmove', this.onTouchMove)
      viewport.removeEventListener('scroll', this.onScroll)
      viewport.removeEventListener('pointerdown', this.onViewportPointerDown, true)
    }
    this.wheel?.detach()
    this.wheel = undefined
    this.resizeObserver?.disconnect()
    this.resizeObserver = undefined
    window.removeEventListener('resize', this.onFontLayout)
    window.visualViewport?.removeEventListener('resize', this.onFontLayout)
    document.fonts?.removeEventListener('loadingdone', this.onFontLayout)
    this.clearPresentation()
    this.view = undefined
    this.viewport = undefined
    this.line = 'free'
    this.composing = false
    this.pendingTextInsertion = false
  }

  update(view: EditorView, previousState: EditorState): void {
    if (view !== this.view) return
    const documentChanged = !view.state.doc.eq(previousState.doc)
    if (documentChanged) {
      // Otherwise a fling would take the text away from the change.
      if (!this.restoring) this.wheel?.stop()
      this.undoScrollOfDeletion()
    }
    if (!this.enabled) return
    const selectionChanged = !view.state.selection.eq(previousState.selection)

    if (documentChanged) {
      this.paddingDirty = true
      // It would follow the caret, also when this change must not move the text.
      this.checkRequested = false
      // During a composition the line may be elsewhere only because nothing is repositioned then.
      if (this.composing) {
        this.schedule('composed')
        return
      }
      const typed = this.pendingTextInsertion
      this.pendingTextInsertion = false
      // Until the next frame knows whether the text moves, and the caret with it.
      if (typed && !motionIsReduced()) this.caret.pin()
      this.schedule(typed ? 'typed' : 'changed')
      return
    }

    // While composing, it is the input method that moves the selection, and not the writer.
    if (selectionChanged && !this.composing) this.letGoOfLine()
  }

  /** Runs before ProseMirror scrolls a selection into view. It still does so afterwards. */
  handleScrollToSelection(): boolean {
    if (!this.enabled && this.pendingTextInsertion) this.makeRoomBelowCaret()
    return false
  }

  onBeforeInput(event: InputEvent): void {
    this.pendingTextInsertion = isTypewriterInsertion(event.inputType)
    // Also while composing: WebKit takes the ´ out of the text before it puts in the é.
    if (this.replacesSelection() || event.inputType.startsWith('delete'))
      this.rememberScrollTopForEvent()
    if (this.pendingTextInsertion && !event.isComposing) this.clearPendingInsertionAfterEvent()
  }

  /**
   * ProseMirror itself replaces a selection that spans blocks with the typed character, so the
   * browser then sends no `beforeinput`.
   */
  onKeyPress(event: KeyboardEvent): void {
    if (!isTypedCharacter(event)) return
    this.pendingTextInsertion = true
    this.clearPendingInsertionAfterEvent()
    if (this.replacesSelection()) this.rememberScrollTopForEvent()
  }

  /** ProseMirror cuts the text itself. */
  onCut(): void {
    this.rememberScrollTopForEvent()
  }

  /**
   * The text must be still while it is composed, so it goes to its place at once. So does a line
   * out of view: the browser would show it as soon as there is text, but at the edge.
   */
  onCompositionStart(): void {
    this.wheel?.stop()
    if (this.frame !== undefined) this.handleFrameReasons({ glides: false })
    if (this.glide) this.advanceGlide(Infinity)
    if (this.measureCaret()?.outOfViewBy) this.positionCaret({ focusRequired: true, glides: false })
    this.composing = true
    this.cancelMovement()
  }

  onCompositionEnd(view: EditorView): void {
    this.composing = false
    window.setTimeout(() => {
      if (this.view !== view) return
      const typed = this.pendingTextInsertion
      this.pendingTextInsertion = false
      this.paddingDirty = true
      this.schedule(typed ? 'typed' : 'composed')
    }, 0)
  }

  onPointerStart(): void {
    this.pendingTextInsertion = false
    this.letGoOfLine()
  }

  onKeyDown(event: KeyboardEvent): void {
    if (event.key === 'Enter' && !event.metaKey && !event.ctrlKey && !event.altKey) {
      this.pendingTextInsertion = true
      this.clearPendingInsertionAfterEvent()
      if (this.replacesSelection()) this.rememberScrollTopForEvent()
      return
    }
    // ProseMirror handles some deletions itself, and the browser then sends no `beforeinput`.
    if (isDeletionKey(event)) this.rememberScrollTopForEvent()

    if (
      ![
        'ArrowUp',
        'ArrowDown',
        'ArrowLeft',
        'ArrowRight',
        'Home',
        'End',
        'PageUp',
        'PageDown',
      ].includes(event.key)
    )
      return
    this.pendingTextInsertion = false
    this.letGoOfLine()
  }

  private clearPendingInsertionAfterEvent(): void {
    window.setTimeout(() => {
      if (!this.composing) this.pendingTextInsertion = false
    }, 0)
  }

  /** Whether text that is entered now also deletes some. */
  private replacesSelection(): boolean {
    return this.view?.state.selection.empty === false
  }

  private rememberScrollTopForEvent(): void {
    this.scrollTopBeforeDeletion = this.viewport?.scrollTop
    window.setTimeout(() => (this.scrollTopBeforeDeletion = undefined), 0)
  }

  /**
   * At the end of a document the browser scrolls up when the text gets shorter. A line that only
   * loses its last character has no height until ProseMirror puts a line break in it, so then the
   * text can go back to where it was. If a line is gone, it needs some room to glide down from
   * there. ProseMirror still scrolls to the caret afterwards if it is out of view.
   */
  private undoScrollOfDeletion(): void {
    const viewport = this.viewport
    const before = this.scrollTopBeforeDeletion
    this.scrollTopBeforeDeletion = undefined
    if (!viewport || before === undefined || viewport.scrollTop >= before) return
    this.programmaticScrollUntil = performance.now() + 100
    viewport.scrollTop = before
    const missing = before - viewport.scrollTop
    if (missing < 1 || !this.enabled || this.restoring || this.composing || motionIsReduced())
      return
    this.caret.pin()
    this.setRoomAtEnd(this.roomAtEnd + missing)
    viewport.scrollTop = before
  }

  private invalidateLayout(): void {
    if (!this.enabled) return
    this.programmaticScrollUntil = performance.now() + 200
    this.paddingDirty = true
    this.schedule('layout')
  }

  private schedule(reason: FrameReason): void {
    if (!this.enabled) return
    this.frameReasons.add(reason)
    this.requestFrame()
  }

  private requestFrame(): void {
    this.frame ??= requestAnimationFrame((now) => {
      this.frame = undefined
      this.handleFrameReasons({ glides: !motionIsReduced() })
      if (this.glide) this.advanceGlide(now)
      else this.comeToRest()
    })
  }

  private handleFrameReasons({ glides }: { glides: boolean }): void {
    const reasons = new Set(this.frameReasons)
    this.frameReasons.clear()
    if (this.paddingDirty) this.recalculatePadding()

    if (reasons.has('typed')) this.positionCaret({ focusRequired: true, glides })
    else if (reasons.has('changed')) this.handleOtherChange()
    else if (reasons.size) {
      // The focus can be in a drawer or a popover while the window is resized. The line must not
      // leave its place then, not even for a moment.
      if (this.line === 'held')
        this.positionCaret({ focusRequired: false, glides: glides && !reasons.has('layout') })
    } else if (this.checkRequested) {
      this.checkRequested = false
      this.verifyPosition()
    }
  }

  private recalculatePadding(): void {
    this.paddingDirty = false
    const view = this.view
    const viewport = this.viewport
    if (!view || !viewport || !viewport.isConnected || viewport.clientHeight <= 0) return

    try {
      const box = viewportBox(viewport)
      const firstPosition = TextSelection.atStart(view.state.doc).head
      const lastPosition = TextSelection.atEnd(view.state.doc).head
      const first = view.coordsAtPos(firstPosition, 1)
      const last = view.coordsAtPos(lastPosition, 1)
      const firstContentTop = (first.top - box.top) / box.scale + viewport.scrollTop
      const firstNaturalTop = firstContentTop - this.topPadding
      // Not from `scrollHeight`, which is never less than the height of the viewport.
      const contentBottom =
        view.dom.getBoundingClientRect().bottom - (this.bottomPadding + this.roomAtEnd) * box.scale
      const trailingAfterLast =
        (contentBottom - last.top) / box.scale +
        parseFloat(getComputedStyle(viewport).paddingBottom)
      const padding = calculateBoundaryPadding({
        viewportHeight: box.height / box.scale,
        firstNaturalTop,
        trailingAfterLast,
      })

      if (
        Math.abs(padding.top - this.topPadding) <= 0.5 &&
        Math.abs(padding.bottom - this.bottomPadding) <= 0.5
      )
        return

      // The text must not lose the room it needs while it glides down.
      if (this.roomAtEnd) this.roomAtEnd += Math.max(0, this.bottomPadding - padding.bottom)
      this.topPadding = padding.top
      this.bottomPadding = padding.bottom
      this.programmaticScrollUntil = performance.now() + 200
      view.dom.style.setProperty('--typewriter-padding-top', `${padding.top}px`)
      this.applyBottomPadding()
      viewport.dataset.typewriterTopPadding = padding.top.toFixed(2)
      viewport.dataset.typewriterBottomPadding = padding.bottom.toFixed(2)
    } catch {
      // Layout can be temporarily unavailable while Milkdown updates its DOM.
    }
  }

  private applyBottomPadding(): void {
    const height = this.bottomPadding + this.roomAtEnd
    this.view?.dom.style.setProperty('--typewriter-padding-bottom', `${height}px`)
  }

  /**
   * After a change that is not typing, the text stays where it is, or goes on to where it was
   * going if that is still the place of the line. It cannot stay below the end of the document.
   */
  private handleOtherChange(): void {
    const viewport = this.viewport
    if (!viewport) return
    const end = this.endOfDocument(viewport)
    if (this.destination(viewport) - end >= 1) this.startGlide(end)

    if (this.line !== 'free') this.line = this.endsInPlace(viewport) ? 'held' : 'away'
    if (this.line !== 'held' && viewport.scrollTop - end < 1) this.comeToRest()
  }

  /** Whether the line with the caret is in its place now, or will be after the glide. */
  private endsInPlace(viewport: HTMLElement): boolean {
    const measurement = this.measureCaret()
    if (!measurement) return false
    const { caretTop, targetY, scale } = measurement
    const toCome = this.destination(viewport) - viewport.scrollTop
    return isWithinTypewriterTolerance(caretTop - toCome * scale - targetY)
  }

  /** Where the text is, or where the glide takes it. */
  private destination(viewport: HTMLElement): number {
    return this.glide?.to ?? viewport.scrollTop
  }

  private positionCaret({
    focusRequired,
    glides,
  }: {
    focusRequired: boolean
    glides: boolean
  }): void {
    if (!this.isEligible(focusRequired)) return
    const measurement = this.measureCaret()
    if (!measurement) return
    this.line = 'held'
    const delta = measurement.caretTop - measurement.targetY
    this.recordMeasurement(measurement.caretTop, measurement.targetY, delta)

    const to = this.scrollTopAfter(delta)
    // Typing on in the same line must not slow the text down.
    if (this.glide && isWithinTypewriterTolerance(to - this.glide.to)) return
    if (!this.glide && isWithinTypewriterTolerance(delta)) return
    if (glides) {
      this.startGlide(to, measurement.outOfViewBy)
    } else {
      this.comeToRest()
      this.scrollTo(to)
      this.requestCheck()
    }
  }

  private requestCheck(): void {
    this.checkRequested = true
    this.requestFrame()
  }

  private verifyPosition(): void {
    if (!this.isEligible(false)) return
    let measurement = this.measureCaret()
    if (!measurement) return
    let delta = measurement.caretTop - measurement.targetY
    if (!isWithinTypewriterTolerance(delta)) {
      this.scrollTo(this.scrollTopAfter(delta))
      const corrected = this.measureCaret()
      if (corrected) {
        measurement = corrected
        delta = corrected.caretTop - corrected.targetY
      }
    }
    this.recordMeasurement(measurement.caretTop, measurement.targetY, delta)
  }

  /** Starts to move the text to its place, or redirects it there from where it is. */
  private startGlide(to: number, outOfViewBy = 0): void {
    const viewport = this.viewport
    if (!viewport) return
    if (outOfViewBy) this.scrollTo(this.scrollTopAfter(outOfViewBy))
    const { scrollTop } = viewport
    const last = this.glide?.position ?? { exact: scrollTop, applied: scrollTop }
    const from = scrollTop - (last.applied - last.exact)
    this.caret.pin()
    // During a glide, ProseMirror may have scrolled since the last frame to show the line. The
    // caret stays where it is in the window then.
    const caretFrom = this.caret.distanceFromLine + from - last.applied
    this.glide = new Glide(from, to, caretFrom, performance.now())
    this.countAdjustment()
    this.requestFrame()
  }

  private advanceGlide(now: number): void {
    const { glide, viewport } = this
    if (!glide || !viewport) return
    const { scrollTop, caretBelowLine, done } = glide.at(now)
    this.programmaticScrollUntil = performance.now() + 100
    viewport.scrollTop = Math.round(scrollTop)
    const applied = viewport.scrollTop
    glide.position = { exact: scrollTop, applied }
    // On a new line it stays exactly where it is, although the text moves by whole pixels.
    this.caret.distanceFromLine = caretBelowLine + applied - scrollTop
    if (!done) return this.requestFrame()
    this.comeToRest()
    if (this.line === 'held') this.requestCheck()
  }

  /** Ends a glide if there is one, leaves the text where it is, and lets the caret go to its line. */
  private comeToRest(): void {
    this.glide = undefined
    this.trimRoomAtEnd()
    this.caret.unpin()
  }

  private setRoomAtEnd(height: number): void {
    if (height === this.roomAtEnd) return
    this.roomAtEnd = height
    this.applyBottomPadding()
  }

  /** Takes away the room below the document that the text does not need where it is now. */
  private trimRoomAtEnd(): void {
    const viewport = this.viewport
    if (!viewport || !this.roomAtEnd) return
    const needed = viewport.scrollTop - this.endOfDocument(viewport)
    this.setRoomAtEnd(needed <= TYPEWRITER_TOLERANCE_PX ? 0 : Math.min(this.roomAtEnd, needed))
  }

  /** The last position that the text can stay at. */
  private endOfDocument(viewport: HTMLElement): number {
    return Math.max(0, viewport.scrollHeight - viewport.clientHeight - this.roomAtEnd)
  }

  private isEligible(focusRequired: boolean): boolean {
    const view = this.view
    const viewport = this.viewport
    return Boolean(
      this.enabled &&
      !this.restoring &&
      !this.composing &&
      view &&
      viewport &&
      viewport.isConnected &&
      view.editable &&
      (!focusRequired || view.hasFocus()) &&
      view.state.selection.empty &&
      !view.composing,
    )
  }

  /** Scrolls only as far as needed, so the text stays still while the line has enough room. */
  private makeRoomBelowCaret(): void {
    const view = this.view
    const viewport = this.viewport
    if (!view || !viewport) return
    try {
      const caret = view.coordsAtPos(view.state.selection.head, 1)
      const box = viewportBox(viewport)
      const line = parseFloat(getComputedStyle(view.dom).lineHeight) * box.scale
      const missing = caret.bottom + LINES_BELOW_CARET * line - (box.top + box.height)
      if (measurable(missing) && missing > 0) viewport.scrollTop += missing / box.scale
    } catch {
      // Without a layout there is nothing to scroll.
    }
  }

  private measureCaret(): CaretMeasurement | undefined {
    const view = this.view
    const viewport = this.viewport
    if (!view || !viewport) return undefined
    try {
      const caret = view.coordsAtPos(view.state.selection.head, 1)
      const box = viewportBox(viewport)
      const targetY = calculateTypewriterTarget(box.top, box.height)
      if (box.height <= 0 || !measurable(caret.top) || !measurable(targetY)) return undefined
      const covered = parseFloat(getComputedStyle(viewport).scrollPaddingTop) || 0
      const above = Math.min(0, caret.top - (box.top + covered * box.scale))
      const below = Math.max(0, caret.bottom - (box.top + box.height))
      return { caretTop: caret.top, targetY, scale: box.scale, outOfViewBy: above || below }
    } catch {
      return undefined
    }
  }

  /** The scroll position that moves the text up by a distance in the window, as far as possible. */
  private scrollTopAfter(delta: number): number {
    const viewport = this.viewport!
    const { scale } = viewportBox(viewport)
    return clampTypewriterScroll(viewport.scrollTop, delta / scale, this.endOfDocument(viewport))
  }

  private scrollTo(scrollTop: number): void {
    const viewport = this.viewport
    if (!viewport || Math.abs(scrollTop - viewport.scrollTop) < 0.01) return
    this.programmaticScrollUntil = performance.now() + 100
    viewport.scrollTop = scrollTop
    this.countAdjustment()
  }

  private countAdjustment(): void {
    this.adjustmentCount += 1
    if (this.viewport) this.viewport.dataset.typewriterAdjustments = String(this.adjustmentCount)
  }

  private recordMeasurement(caretTop: number, targetY: number, delta: number): void {
    const viewport = this.viewport
    if (!viewport) return
    viewport.dataset.typewriterCaretY = caretTop.toFixed(2)
    viewport.dataset.typewriterTargetY = targetY.toFixed(2)
    viewport.dataset.typewriterError = Math.abs(delta).toFixed(2)
    viewport.dataset.typewriterStatus = 'positioned'
  }

  private letGoOfLine(): void {
    if (!this.enabled) return
    this.line = 'free'
    this.cancelMovement()
    if (this.viewport) this.viewport.dataset.typewriterStatus = 'free'
  }

  /** Leaves the text where it is, and forgets what the next frame was for. */
  private cancelMovement(): void {
    if (this.frame !== undefined) cancelAnimationFrame(this.frame)
    this.frame = undefined
    this.frameReasons.clear()
    this.checkRequested = false
    this.comeToRest()
  }

  private applyActivePresentation(): void {
    const viewport = this.viewport
    if (!viewport || !this.enabled) return
    viewport.dataset.typewriterActive = 'true'
    viewport.dataset.typewriterTargetRatio = String(TYPEWRITER_TARGET_RATIO)
    viewport.dataset.typewriterAdjustments = String(this.adjustmentCount)
  }

  private clearPresentation(): void {
    const viewport = this.viewport
    const view = this.view
    if (viewport) {
      delete viewport.dataset.typewriterActive
      delete viewport.dataset.typewriterTargetRatio
      delete viewport.dataset.typewriterTopPadding
      delete viewport.dataset.typewriterBottomPadding
      delete viewport.dataset.typewriterCaretY
      delete viewport.dataset.typewriterTargetY
      delete viewport.dataset.typewriterError
      delete viewport.dataset.typewriterStatus
      delete viewport.dataset.typewriterAdjustments
    }
    view?.dom.style.removeProperty('--typewriter-padding-top')
    view?.dom.style.removeProperty('--typewriter-padding-bottom')
    this.topPadding = 0
    this.bottomPadding = 0
    this.roomAtEnd = 0
  }
}

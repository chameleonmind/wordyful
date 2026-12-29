import { TextSelection } from '@milkdown/kit/prose/state'

import type { EditorState } from '@milkdown/kit/prose/state'
import type { EditorView } from '@milkdown/kit/prose/view'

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
    'insertReplacementText',
    'insertParagraph',
    'insertLineBreak',
  ].includes(inputType)
}

/** Whether a `keypress` event is for a character, and not for a shortcut. */
export function isTypedCharacter(event: KeyboardEvent): boolean {
  return Boolean(event.charCode) && !event.metaKey && (!event.ctrlKey || event.altKey)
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

export class TypewriterController {
  private view?: EditorView
  private viewport?: HTMLElement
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
  private positionRequested = false
  private textChanged = false
  private scrollTopBeforeDeletion?: number
  private paddingDirty = true
  private topPadding = 0
  private bottomPadding = 0
  private frame?: number
  private verificationFrame?: number
  private programmaticScrollUntil = 0
  private adjustmentCount = 0
  private resizeObserver?: ResizeObserver

  private readonly onWheel = () => this.letGoOfLine()
  private readonly onTouchMove = () => this.letGoOfLine()
  private readonly onScroll = () => {
    if (!this.enabled || this.restoring) return
    if (
      performance.now() <= this.programmaticScrollUntil ||
      this.frame !== undefined ||
      this.verificationFrame !== undefined
    )
      return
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

  /**
   * Turning the mode on moves the caret line to the target, if there is a caret. Otherwise, and
   * when the mode is turned off, the visible text stays where it is as far as the scroll range
   * allows.
   */
  setEnabled(enabled: boolean): void {
    if (this.enabled === enabled) return
    this.enabled = enabled
    this.line = 'free'
    this.cancelFrames()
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
    if (enabled) this.positionCaret(false)
  }

  /** The scroll position to store, or 0 without an editor. */
  getScrollTop(): number {
    return this.viewport ? storedScrollTop(this.viewport.scrollTop, this.topPadding) : 0
  }

  /** Takes a position from `getScrollTop`. */
  restoreScrollTop(stored: number): void {
    if (this.viewport) this.viewport.scrollTop = restoredScrollTop(stored, this.topPadding)
  }

  setRestoring(restoring: boolean): void {
    this.restoring = restoring
    if (restoring) {
      this.line = 'free'
      this.composing = false
      this.pendingTextInsertion = false
      this.cancelFrames()
      return
    }
    this.paddingDirty = true
    this.schedule(false)
  }

  attach(view: EditorView): void {
    this.detach()
    this.view = view
    this.viewport = view.dom.closest<HTMLElement>('[data-typewriter-scroll-viewport]') ?? undefined
    const viewport = this.viewport
    if (!viewport) return

    viewport.addEventListener('wheel', this.onWheel, { passive: true })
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
    this.schedule(false)
  }

  detach(): void {
    this.cancelFrames()
    const viewport = this.viewport
    if (viewport) {
      viewport.removeEventListener('wheel', this.onWheel)
      viewport.removeEventListener('touchmove', this.onTouchMove)
      viewport.removeEventListener('scroll', this.onScroll)
      viewport.removeEventListener('pointerdown', this.onViewportPointerDown, true)
    }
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
    if (documentChanged) this.undoScrollOfDeletion()
    if (!this.enabled) return
    const selectionChanged = !view.state.selection.eq(previousState.selection)

    if (documentChanged) {
      this.paddingDirty = true
      const shouldPosition = this.pendingTextInsertion && !this.composing
      if (!this.composing) {
        this.pendingTextInsertion = false
        // During a composition the line may be elsewhere only because nothing is repositioned then.
        this.textChanged = true
      }
      // It would follow the caret, also when this change must not move the text.
      this.cancelVerification()
      this.schedule(shouldPosition)
      return
    }

    if (!selectionChanged) return
    this.letGoOfLine()
  }

  /** Runs before ProseMirror scrolls a selection into view. It still does so afterwards. */
  handleScrollToSelection(): boolean {
    if (!this.enabled && this.pendingTextInsertion) this.makeRoomBelowCaret()
    return false
  }

  onBeforeInput(event: InputEvent): void {
    this.pendingTextInsertion = isTypewriterInsertion(event.inputType)
    if (event.isComposing) return
    if (this.pendingTextInsertion) this.clearPendingInsertionAfterEvent()
    else if (event.inputType.startsWith('delete')) this.rememberScrollTopForEvent()
  }

  /**
   * ProseMirror itself replaces a selection that spans blocks with the typed character, so the
   * browser then sends no `beforeinput`.
   */
  onKeyPress(event: KeyboardEvent): void {
    if (!isTypedCharacter(event)) return
    this.pendingTextInsertion = true
    this.clearPendingInsertionAfterEvent()
  }

  onCompositionStart(): void {
    this.composing = true
    this.cancelPositionFrames()
  }

  onCompositionEnd(view: EditorView): void {
    this.composing = false
    window.setTimeout(() => {
      if (this.view !== view) return
      const shouldPosition = this.pendingTextInsertion
      this.pendingTextInsertion = false
      this.paddingDirty = true
      this.schedule(shouldPosition)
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
      return
    }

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

  private rememberScrollTopForEvent(): void {
    this.scrollTopBeforeDeletion = this.viewport?.scrollTop
    window.setTimeout(() => (this.scrollTopBeforeDeletion = undefined), 0)
  }

  /**
   * A line that loses its last character has no height until ProseMirror puts a line break in it.
   * At the end of a document the browser scrolls up in that moment, because the text got shorter.
   * ProseMirror still scrolls to the caret afterwards if it is out of view.
   */
  private undoScrollOfDeletion(): void {
    const viewport = this.viewport
    const before = this.scrollTopBeforeDeletion
    this.scrollTopBeforeDeletion = undefined
    if (!viewport || before === undefined || viewport.scrollTop >= before) return
    this.programmaticScrollUntil = performance.now() + 100
    viewport.scrollTop = before
  }

  private invalidateLayout(): void {
    if (!this.enabled) return
    this.programmaticScrollUntil = performance.now() + 200
    this.paddingDirty = true
    this.schedule(false)
  }

  private schedule(shouldPosition: boolean): void {
    if (!this.enabled) return
    if (shouldPosition) this.positionRequested = true
    if (this.frame !== undefined) return
    this.frame = requestAnimationFrame(() => {
      this.frame = undefined
      const positionRequested = this.positionRequested
      this.positionRequested = false
      const textChanged = this.textChanged
      this.textChanged = false
      if (this.paddingDirty) this.recalculatePadding()
      if (positionRequested) this.positionCaret()
      else if (textChanged) this.checkLine()
      // The focus can be in a drawer or a popover while the window is resized.
      else if (this.line === 'held') this.positionCaret(false)
    })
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
      const contentBottom = view.dom.getBoundingClientRect().bottom - this.bottomPadding * box.scale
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

      this.topPadding = padding.top
      this.bottomPadding = padding.bottom
      this.programmaticScrollUntil = performance.now() + 200
      view.dom.style.setProperty('--typewriter-padding-top', `${padding.top}px`)
      view.dom.style.setProperty('--typewriter-padding-bottom', `${padding.bottom}px`)
      viewport.dataset.typewriterTopPadding = padding.top.toFixed(2)
      viewport.dataset.typewriterBottomPadding = padding.bottom.toFixed(2)
    } catch {
      // Layout can be temporarily unavailable while Milkdown updates its DOM.
    }
  }

  /** After a change that did not move the text, notes whether the line with the caret is in place. */
  private checkLine(): void {
    if (this.line === 'free') return
    const measurement = this.measureCaret()
    const isInPlace =
      measurement && isWithinTypewriterTolerance(measurement.caretTop - measurement.targetY)
    this.line = isInPlace ? 'held' : 'away'
  }

  private positionCaret(focusRequired = true): void {
    if (!this.isEligible(focusRequired)) return
    const measurement = this.measureCaret()
    if (!measurement) return
    this.line = 'held'
    const delta = measurement.caretTop - measurement.targetY
    this.recordMeasurement(measurement.caretTop, measurement.targetY, delta)
    if (isWithinTypewriterTolerance(delta)) return

    this.applyScrollDelta(delta)
    this.verificationFrame = requestAnimationFrame(() => {
      this.verificationFrame = undefined
      this.verifyPosition(focusRequired)
    })
  }

  private verifyPosition(focusRequired: boolean): void {
    if (!this.isEligible(focusRequired)) return
    let measurement = this.measureCaret()
    if (!measurement) return
    let delta = measurement.caretTop - measurement.targetY
    if (!isWithinTypewriterTolerance(delta)) {
      this.applyScrollDelta(delta)
      const corrected = this.measureCaret()
      if (corrected) {
        measurement = corrected
        delta = corrected.caretTop - corrected.targetY
      }
    }
    this.recordMeasurement(measurement.caretTop, measurement.targetY, delta)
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

  private measureCaret(): { caretTop: number; targetY: number } | undefined {
    const view = this.view
    const viewport = this.viewport
    if (!view || !viewport) return undefined
    try {
      const caret = view.coordsAtPos(view.state.selection.head, 1)
      const box = viewportBox(viewport)
      const targetY = calculateTypewriterTarget(box.top, box.height)
      if (box.height <= 0 || !measurable(caret.top) || !measurable(targetY)) return undefined
      return { caretTop: caret.top, targetY }
    } catch {
      return undefined
    }
  }

  private applyScrollDelta(delta: number): void {
    const viewport = this.viewport
    if (!viewport) return
    const maximum = viewport.scrollHeight - viewport.clientHeight
    const scale = viewportBox(viewport).scale
    const next = clampTypewriterScroll(viewport.scrollTop, delta / scale, maximum)
    if (Math.abs(next - viewport.scrollTop) < 0.01) return
    this.programmaticScrollUntil = performance.now() + 100
    viewport.scrollTop = next
    this.adjustmentCount += 1
    viewport.dataset.typewriterAdjustments = String(this.adjustmentCount)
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
    this.cancelPositionFrames()
    if (this.viewport) this.viewport.dataset.typewriterStatus = 'free'
  }

  private cancelPositionFrames(): void {
    if (this.frame !== undefined) cancelAnimationFrame(this.frame)
    this.frame = undefined
    this.positionRequested = false
    this.cancelVerification()
  }

  private cancelVerification(): void {
    if (this.verificationFrame !== undefined) cancelAnimationFrame(this.verificationFrame)
    this.verificationFrame = undefined
  }

  private cancelFrames(): void {
    this.cancelPositionFrames()
    this.textChanged = false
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
  }
}

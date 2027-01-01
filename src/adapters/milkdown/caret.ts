import type { EditorState } from '@milkdown/kit/prose/state'
import type { EditorView } from '@milkdown/kit/prose/view'

// The look of the caret (WRITE-013), in pixels of body text. `_editor.scss` has its color, glide and
// blink.
const WIDTH = 3.5
const RAISED_BY = -3
const TALLER_BY = 10
/** Space above the tallest and below the lowest letter, in em. */
const OVERSHOOT = 0.05

const RIGHT_TO_LEFT = /[\u0590-\u08ff\ufb1d-\ufdff\ufe70-\ufefc]/

/** What moved the caret last. Vertical positions are those of the lines of text. */
export type CaretMove =
  | { by: 'pointer'; y: number }
  | { by: 'line-end' }
  | { by: 'arrow'; down: boolean; from: number }
  | { by: 'other' }

/** The move a key makes, or nothing for a modifier on its own. */
export function moveByKey(
  event: Pick<KeyboardEvent, 'key' | 'metaKey' | 'ctrlKey'>,
  from: number,
): CaretMove | undefined {
  const { key, metaKey, ctrlKey } = event
  if (['Meta', 'Control', 'Shift', 'Alt'].includes(key)) return undefined
  // macOS also has Control+E, Control+N and Control+P for the end of the line, down and up.
  if ((key === 'ArrowRight' && metaKey) || key === 'End' || (ctrlKey && key === 'e'))
    return { by: 'line-end' }
  if (key === 'ArrowDown' || (ctrlKey && key === 'n')) return { by: 'arrow', down: true, from }
  if (key === 'ArrowUp' || (ctrlKey && key === 'p')) return { by: 'arrow', down: false, from }
  return { by: 'other' }
}

/**
 * At the end of a wrapped line, one position in the text has two places: there, and at the start of
 * the next line. The browser does not say which of them its caret is in, so it follows from what
 * moved it. Takes the vertical positions of both lines.
 */
export function isAtLineEnd(
  move: CaretMove,
  line: { top: number; bottom: number },
  nextLine: { top: number },
): boolean {
  switch (move.by) {
    case 'line-end':
      return true
    case 'pointer':
      return move.y < (line.bottom + nextLine.top) / 2
    case 'arrow':
      // The nearest of the two lines in the direction of the arrow.
      return move.down ? line.top > move.from + 1 : nextLine.top > move.from - 1
    case 'other':
      return false
  }
}

/** A place for the caret at a rectangle of text, and the node that the text is in. */
type Place = { left: number; top: number; bottom: number; node: Node }

interface FontMetrics {
  size: number
  /** Of the font, which is how high a rectangle of text is. */
  ascent: number
  descent: number
  /** Of the tallest and the lowest letters. */
  letterAscent: number
  letterDescent: number
}

function elementOf(node: Node): Element {
  return node instanceof Element ? node : node.parentElement!
}

/** How far down an element is drawn by its `transform`, also while that changes. */
function drawnTop(element: Element): number {
  return new DOMMatrixReadOnly(getComputedStyle(element).transform).m42
}

function placeAt(view: EditorView, position: number, side: -1 | 1): Place {
  const { left, top, bottom } = view.coordsAtPos(position, side)
  return { left, top, bottom, node: view.domAtPos(position, side).node }
}

function rectsOf(text: Text, from: number, to: number): DOMRect[] {
  const range = document.createRange()
  range.setStart(text, from)
  range.setEnd(text, to)
  return [...range.getClientRects()]
}

/**
 * The places of the caret in text with right-to-left letters. All blocks are left-to-right. The
 * browser reports the right edge of the next letter, but its caret is elsewhere where the direction
 * changes and at both ends of a line. `coordsAtPos` does not tell the two sides apart here either.
 */
function placesInMixedText(node: Node, offset: number): { before?: Place; after?: Place } {
  if (!(node instanceof Text) || !RIGHT_TO_LEFT.test(node.data)) return {}
  const at = (rect: DOMRect, left: number) => ({ left, top: rect.top, bottom: rect.bottom, node })
  const onLineOf = (rect: DOMRect, rects: DOMRect[]) =>
    rects.filter(({ top }) => Math.abs(top - rect.top) < 1)
  const lineEnd = (rect: DOMRect) =>
    at(rect, Math.max(...onLineOf(rect, rectsOf(node, 0, offset)).map(({ right }) => right)))
  const lineStart = (rect: DOMRect) =>
    at(rect, Math.min(...onLineOf(rect, rectsOf(node, offset, node.length)).map((r) => r.left)))

  const previous = offset > 0 ? rectsOf(node, offset - 1, offset).slice(-1)[0] : undefined
  const next = offset < node.length ? rectsOf(node, offset, offset + 1)[0] : undefined
  if (previous && !next)
    return RIGHT_TO_LEFT.test(node.data[offset - 1]!) ? { after: lineEnd(previous) } : {}

  const sameLine = previous && next && Math.abs(previous.top - next.top) < next.height / 2
  const before = previous && !sameLine ? lineEnd(previous) : undefined
  if (!next || !RIGHT_TO_LEFT.test(node.data[offset]!)) return { before }
  if (!previous || !sameLine) return { before, after: lineStart(next) }
  const directionChanges = Math.abs(previous.left - next.right) > 1
  return directionChanges ? { after: at(previous, previous.right) } : {}
}

/**
 * Draws the caret in place of the system caret, which WebKit makes as high as the whole line. The
 * system caret stays while text is composed, and wherever the drawn one cannot be placed.
 */
export class DrawnCaret {
  private view?: EditorView
  /** The parent of the editor, which scrolls with the text. */
  private host?: HTMLElement
  private element?: HTMLElement
  private composing = false
  private lastMove: CaretMove = { by: 'other' }
  /** The last position with two places, and in which of them the caret is. */
  private wrap = { position: -1, atLineEnd: false }
  /** The top of the line with the caret, from the top of the host. */
  private lineTop = 0
  /** Where the caret comes to rest in the host. */
  private spot = { x: 0, y: 0 }
  /** While typewriter mode moves it up and down, how far it is below where it comes to rest. */
  private belowLine = 0
  private pinned = false
  private readonly fonts = new Map<string, FontMetrics>()
  private resizeObservers: ResizeObserver[] = []

  private readonly onSelectionChange = () => this.place('move')
  private readonly onLayout = () => this.place('layout')
  private readonly onFontsLoaded = () => {
    this.fonts.clear()
    this.place('layout')
  }

  attach(view: EditorView): void {
    this.detach()
    this.view = view
    this.element = document.createElement('div')
    this.element.className = 'drawn-caret'
    this.element.setAttribute('aria-hidden', 'true')
    this.element.style.display = 'none'
    this.element.style.width = `${WIDTH}px`
    this.element.append(document.createElement('div'))

    document.addEventListener('selectionchange', this.onSelectionChange)
    window.addEventListener('focus', this.onLayout)
    window.addEventListener('blur', this.onLayout)
    window.addEventListener('resize', this.onLayout)
    document.fonts?.addEventListener('loadingdone', this.onFontsLoaded)
    // The padding of typewriter mode changes only one of the two, depending on the document length.
    if (typeof ResizeObserver !== 'undefined')
      this.resizeObservers = (['content-box', 'border-box'] as const).map((box) => {
        const observer = new ResizeObserver(this.onLayout)
        observer.observe(view.dom, { box })
        return observer
      })
    this.placeInNextFrame('layout')
  }

  detach(): void {
    document.removeEventListener('selectionchange', this.onSelectionChange)
    window.removeEventListener('focus', this.onLayout)
    window.removeEventListener('blur', this.onLayout)
    window.removeEventListener('resize', this.onLayout)
    document.fonts?.removeEventListener('loadingdone', this.onFontsLoaded)
    this.resizeObservers.forEach((observer) => observer.disconnect())
    this.resizeObservers = []
    this.element?.remove()
    delete this.host?.dataset.caret
    this.element = undefined
    this.host = undefined
    this.view = undefined
    this.composing = false
    this.lastMove = { by: 'other' }
    this.wrap = { position: -1, atLineEnd: false }
    this.pinned = false
    this.belowLine = 0
  }

  /**
   * Keeps the caret at its height in the text, also when it gets into another line, until `unpin`.
   * It still moves sideways on its own.
   */
  pin(): void {
    const { element } = this
    if (this.pinned || !element) return
    // It may still be on its way.
    this.belowLine = this.isShown(element) ? drawnTop(element) - this.spot.y : 0
    this.pinned = true
    element.toggleAttribute('data-pinned', true)
    this.drawHeight(element)
  }

  /** How far the pinned caret is below its line. */
  get distanceFromLine(): number {
    return this.belowLine
  }

  set distanceFromLine(distance: number) {
    const { element } = this
    if (!this.pinned || !element) return
    this.belowLine = this.isShown(element) ? distance : 0
    this.drawHeight(element)
  }

  /** Lets the caret go to its line, unless it is there. */
  unpin(): void {
    const { element } = this
    if (!this.pinned || !element) return
    this.pinned = false
    this.belowLine = 0
    element.toggleAttribute('data-pinned', false)
    this.drawHeight(element)
  }

  /** Which of its two places at the end of a wrapped line the caret is in: -1 for the end. */
  sideAt(position: number): -1 | 1 {
    return this.wrap.atLineEnd && this.wrap.position === position ? -1 : 1
  }

  update(view: EditorView, previousState: EditorState): void {
    if (view !== this.view) return
    const documentChanged = view.state.doc !== previousState.doc
    if (documentChanged) this.lastMove = { by: 'other' }
    else if (view.state.selection.eq(previousState.selection)) return
    this.place('move')
    if (documentChanged) this.restartBlink()
  }

  onKeyDown(event: KeyboardEvent): void {
    this.lastMove = moveByKey(event, this.lineTop) ?? this.lastMove
    this.placeInNextFrame('move')
  }

  onPointerDown(event: MouseEvent): void {
    const top = this.host?.getBoundingClientRect().top ?? 0
    this.lastMove = { by: 'pointer', y: event.clientY - top }
    this.placeInNextFrame('move')
  }

  onFocusChange(): void {
    // The editor notices the change after this event.
    window.setTimeout(this.onLayout, 0)
  }

  onCompositionStart(): void {
    this.composing = true
    this.place('layout')
  }

  onCompositionEnd(): void {
    this.composing = false
    window.setTimeout(this.onLayout, 0)
  }

  /**
   * After a key or click the browser has moved its caret by the next frame. Between the two places
   * at the end of a wrapped line, it does so without a `selectionchange`.
   */
  private placeInNextFrame(change: 'move' | 'layout'): void {
    const { view } = this
    requestAnimationFrame(() => {
      if (view === this.view) this.place(change)
    })
  }

  /** `layout` is for when the text moved and not the caret in it, which must not glide then. */
  private place(change: 'move' | 'layout'): void {
    const { view, element } = this
    if (!view || !element) return
    // Milkdown puts the editor into its own element only after the plugins have been created.
    if (element.parentElement !== view.dom.parentElement) {
      this.host = view.dom.parentElement ?? undefined
      this.host?.append(element)
    }
    const { host } = this
    if (!host) return

    const isDrawable = !this.composing && this.hasCaret(view)
    const spot = isDrawable ? this.measure(view, host, change) : undefined
    host.dataset.caret = this.composing || (isDrawable && !spot) ? 'system' : 'drawn'
    if (!spot) {
      element.style.display = 'none'
      return
    }

    const wasHidden = !this.isShown(element)
    if (wasHidden) this.belowLine = 0
    else if (this.pinned && change === 'move') this.belowLine += this.spot.y - spot.y
    if (wasHidden || this.spot.x !== spot.x || this.spot.y !== spot.y) {
      element.toggleAttribute('data-jumps', wasHidden || change === 'layout')
      this.spot = { x: spot.x, y: spot.y }
      this.drawHeight(element)
      const bar = element.firstElementChild as HTMLElement
      bar.style.transform = `translateX(${spot.x}px)`
      this.restartBlink()
    }
    element.style.display = ''
    element.style.height = `${spot.height}px`
    element.toggleAttribute('data-in-code', spot.inCodeBlock)
  }

  private isShown(element: HTMLElement): boolean {
    return element.style.display !== 'none'
  }

  private drawHeight(element: HTMLElement): void {
    element.style.transform = `translateY(${this.spot.y + this.belowLine}px)`
  }

  private hasCaret(view: EditorView): boolean {
    return view.editable && view.hasFocus() && document.hasFocus() && view.state.selection.empty
  }

  /** The caret is solid while it moves. */
  private restartBlink(): void {
    // The bar also has the transition that moves it sideways.
    const blink = this.element?.firstElementChild
      ?.getAnimations?.()
      .find((animation) => animation instanceof CSSAnimation)
    if (blink) blink.currentTime = 0
  }

  private measure(view: EditorView, host: HTMLElement, change: 'move' | 'layout') {
    try {
      const { head, $head } = view.state.selection
      const hostRect = host.getBoundingClientRect()
      const live = this.browserPlace(view)
      const mixed = live ? placesInMixedText(live.place.node, live.offset) : {}
      const after = mixed.after ?? live?.place ?? placeAt(view, head, 1)
      const before = mixed.before ?? placeAt(view, head, -1)

      const isWrapped =
        Boolean($head.nodeBefore?.isText && $head.nodeAfter?.isText) &&
        !$head.nodeBefore!.text!.endsWith('\n') &&
        after.top - before.top > (before.bottom - before.top) / 2
      if (isWrapped && (change === 'move' || this.wrap.position !== head)) {
        const line = { top: before.top - hostRect.top, bottom: before.bottom - hostRect.top }
        const nextLine = { top: after.top - hostRect.top }
        this.wrap = { position: head, atLineEnd: isAtLineEnd(this.lastMove, line, nextLine) }
      }
      const atLineEnd = isWrapped && this.wrap.atLineEnd
      const place = this.placeOutsideCode(view, after.node) ?? (atLineEnd ? before : after)
      this.lineTop = place.top - hostRect.top

      const inCodeBlock = Boolean($head.parent.type.spec.code)
      const block = view.nodeDOM($head.before()) as Element
      const letters = this.metricsOf(inCodeBlock ? block.firstElementChild! : block)
      const text = this.metricsOf(elementOf(place.node))
      const baseline =
        place.top + ((place.bottom - place.top) * text.ascent) / (text.ascent + text.descent)

      const scale = hostRect.width / host.offsetWidth || 1
      // One pixel of body text, in the size of this block.
      const pixel = letters.size / parseFloat(getComputedStyle(view.dom).fontSize)
      const overshoot = OVERSHOOT * letters.size
      const above = letters.letterAscent + overshoot + (RAISED_BY + TALLER_BY) * pixel
      const below = letters.letterDescent + overshoot - RAISED_BY * pixel

      // On whole pixels of the screen, so that its edges are sharp.
      const snap = (value: number) => Math.round(value * devicePixelRatio) / devicePixelRatio
      return {
        x: (snap(place.left - (WIDTH / 2) * scale) - hostRect.left) / scale,
        y: (snap(baseline - above * scale) - hostRect.top) / scale,
        height: snap((above + below) * scale) / scale,
        inCodeBlock,
      }
    } catch {
      // Without a layout there is nothing to measure.
      return undefined
    }
  }

  /** Where the browser has its caret. At the end of a wrapped line, the start of the next one. */
  private browserPlace(view: EditorView) {
    const selection = document.getSelection()
    const node = selection?.focusNode
    if (!selection?.isCollapsed || !node || !view.dom.contains(node)) return undefined
    const rect = selection.getRangeAt(0).getClientRects()[0]
    if (!rect?.height) return undefined
    const { left, top, bottom } = rect
    return { place: { left, top, bottom, node }, offset: selection.focusOffset }
  }

  /**
   * At both ends of inline code, the next letter is plain text and so appears outside the padding of
   * the code. The browser has its caret inside.
   */
  private placeOutsideCode(view: EditorView, nextNode: Node): Place | undefined {
    const { state } = view
    const { head, $head } = state.selection
    const isCode = ({ type }: { type: { name: string } }) => type.name === 'inlineCode'
    if ((state.storedMarks ?? $head.marks()).some(isCode)) return undefined

    const afterCode = Boolean($head.nodeBefore?.marks.some(isCode))
    if (!afterCode && !$head.nodeAfter?.marks.some(isCode)) return undefined
    // Before the code, the browser may have its caret at the end of the text in front, outside.
    if (!afterCode && !elementOf(nextNode).closest('code')) return undefined
    const place = placeAt(view, head, afterCode ? -1 : 1)
    const rects = elementOf(place.node).closest('code')?.getClientRects()
    if (!rects?.length) return undefined
    return { ...place, left: afterCode ? rects[rects.length - 1]!.right : rects[0]!.left }
  }

  private metricsOf(element: Element): FontMetrics {
    const { fontStyle, fontWeight, fontSize, fontFamily } = getComputedStyle(element)
    const font = `${fontStyle} ${fontWeight} ${fontSize} ${fontFamily}`
    let metrics = this.fonts.get(font)
    if (!metrics) {
      const canvas = document.createElement('canvas').getContext('2d')!
      canvas.font = font
      const text = canvas.measureText('lp')
      metrics = {
        size: parseFloat(fontSize),
        ascent: text.fontBoundingBoxAscent,
        descent: text.fontBoundingBoxDescent,
        letterAscent: text.actualBoundingBoxAscent,
        letterDescent: text.actualBoundingBoxDescent,
      }
      this.fonts.set(font, metrics)
    }
    return metrics
  }
}

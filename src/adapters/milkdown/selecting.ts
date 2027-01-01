import { isHistoryTransaction } from '@milkdown/kit/prose/history'
import { AllSelection, Plugin, PluginKey, TextSelection } from '@milkdown/kit/prose/state'
import { Decoration, DecorationSet } from '@milkdown/kit/prose/view'
import { $prose } from '@milkdown/kit/utils'

import type { EditorState, Transaction } from '@milkdown/kit/prose/state'
import type { EditorView } from '@milkdown/kit/prose/view'
import type { SelectionLines, TextCoordinates } from '../../domain/contracts'

/** How long to wait for a third click. 300 felt slow in the real app. */
const TRIPLE_CLICK_MS = 150

const formattingKey = 'wordyful-formatting'

/** Marks a change as formatting, which leaves the writer where they were. */
export function asFormatting(transaction: Transaction): Transaction {
  return transaction.setMeta(formattingKey, true)
}

/** Whether a transaction means that the writer went on from the selection there was. */
function endsSelection(transaction: Transaction, { selection }: EditorState): boolean {
  // The press has already said so. The browser can report what it selected after the release.
  if (transaction.getMeta('pointer') && !transaction.docChanged) return false
  // Whatever took it away, the text is no longer selected.
  if (!selection.empty && transaction.selection.empty) return true
  // The last kind only follows from another transaction, which says more.
  if (
    transaction.getMeta(formattingKey) ||
    isHistoryTransaction(transaction) ||
    transaction.getMeta('appendedTransaction')
  )
    return false
  return transaction.docChanged || !transaction.selection.eq(selection)
}

/** Follows the presses of the main button that can select text, until the button is released. */
class PointerSelecting {
  private readonly listeners = new AbortController()
  private forgetPress = () => {}

  constructor(
    private readonly view: EditorView,
    /** How often the writer went on. */
    private readonly timesDone: () => number,
    private readonly onSelect: () => void,
  ) {
    const options = { capture: true, signal: this.listeners.signal }
    window.addEventListener('mousedown', (event) => this.onPress(event), options)
    // On macOS, also after a click with Control. WebKit selects a word for it.
    window.addEventListener('contextmenu', () => this.forgetPress(), options)
    // Text that is dragged somewhere else is selected there.
    window.addEventListener('dragstart', () => this.forgetPress(), options)
  }

  destroy() {
    this.forgetPress()
    this.listeners.abort()
  }

  private onPress({ button, target }: MouseEvent) {
    this.forgetPress()
    const { view } = this
    const inText = view.dom.contains(target as Node)
    // WebKit also selects text from the margins, which are part of what is around the editor.
    if (button !== 0 || !(inText || (target as Node).contains(view.dom))) return

    const { selection: before } = view.state
    const release = new AbortController()
    let frame = 0
    let timer = 0
    this.forgetPress = () => {
      release.abort()
      cancelAnimationFrame(frame)
      window.clearTimeout(timer)
    }

    const onRelease = ({ detail: clicks }: MouseEvent) => {
      release.abort()
      // The browser and the editor only agree on the selection after this event.
      frame = requestAnimationFrame(() => {
        const doneBefore = this.timesDone()
        const report = () => {
          const { selection } = view.state
          if (!(selection instanceof TextSelection) || selection.empty) return
          if (!inText && selection.eq(before)) return
          if (this.timesDone() === doneBefore) this.onSelect()
        }
        timer = window.setTimeout(report, clicks === 2 ? TRIPLE_CLICK_MS : 0)
      })
    }
    // The button can be released anywhere, also outside the window, which is not always reported.
    const options = { capture: true, signal: release.signal }
    window.addEventListener('mouseup', onRelease, options)
    window.addEventListener(
      'mousemove',
      (event) => {
        if (!(event.buttons & 1)) onRelease(event)
      },
      options,
    )
  }
}

/** Tells when the writer selects text with the pointer, and when they go on from the selection. */
export function createSelectingPlugin(callbacks: {
  onPointerSelection: () => void
  onSelectionDone: () => void
}) {
  /** How often the writer went on. */
  const key = new PluginKey<number>('wordyful-selecting')
  const onDone = () => {
    callbacks.onSelectionDone()
    return false
  }
  return $prose(
    () =>
      new Plugin<number>({
        key,
        state: {
          init: () => 0,
          apply: (transaction, count, previousState) =>
            count + Number(endsSelection(transaction, previousState)),
        },
        props: {
          handleDOMEvents: {
            // Before `mousedown`, so that the text no longer changes when the browser looks for the
            // place that was clicked.
            pointerdown: onDone,
            compositionstart: onDone,
          },
        },
        view: (view) => {
          const timesDone = () => key.getState(view.state) ?? 0
          const selecting = new PointerSelecting(view, timesDone, callbacks.onPointerSelection)
          return {
            update(_view, previousState) {
              if (timesDone() !== key.getState(previousState)) onDone()
            },
            destroy: () => selecting.destroy(),
          }
        },
      }),
  )
}

const highlightKey = new PluginKey<boolean>('wordyful-selection-highlight')

/** Marks the selected text while the browser does not draw the selection. */
export function createSelectionHighlightPlugin() {
  return $prose(
    () =>
      new Plugin<boolean>({
        key: highlightKey,
        state: {
          init: () => false,
          apply: (transaction, shown) => transaction.getMeta(highlightKey) ?? shown,
        },
        props: {
          decorations(state) {
            const { from, to, empty } = state.selection
            if (empty || !highlightKey.getState(state)) return null
            return DecorationSet.create(state.doc, [
              Decoration.inline(from, to, { class: 'selection-highlight' }),
            ])
          },
        },
      }),
  )
}

export function highlightSelection(view: EditorView, shown: boolean): void {
  view.dispatch(view.state.tr.setMeta(highlightKey, shown))
}

/** The line of the text at a position, from the left edge of what is selected in it. */
function lineAt(
  view: EditorView,
  { position, side, from, to }: { position: number; side: -1 | 1; from: number; to: number },
): TextCoordinates {
  const { left, top, bottom } = view.coordsAtPos(position, side)
  const $position = view.state.doc.resolve(position)
  const start = Math.max(from, $position.start())
  const end = Math.min(to, $position.end())
  if (start >= end) return { left, top, bottom }

  // Only this block: there can be thousands of others.
  const range = document.createRange()
  const [startsAt, endsAt] = [view.domAtPos(start, 1), view.domAtPos(end, -1)]
  range.setStart(startsAt.node, startsAt.offset)
  range.setEnd(endsAt.node, endsAt.offset)
  const inLine = [...range.getClientRects()].filter((rect) => {
    const middle = (rect.top + rect.bottom) / 2
    return rect.width > 0 && top < middle && middle < bottom
  })
  return {
    left: Math.min(...(inLine.length ? inLine.map((rect) => rect.left) : [left])),
    top: Math.min(top, ...inLine.map((rect) => rect.top)),
    bottom: Math.max(bottom, ...inLine.map((rect) => rect.bottom)),
  }
}

/**
 * Where the selection is in the window. `caretSide` says which of its two places the caret is in at
 * the end of a wrapped line: -1 for the end, and 1 for the start of the next line.
 */
export function selectionLines(view: EditorView, caretSide: -1 | 1): SelectionLines | undefined {
  let { selection } = view.state
  // Its ends are outside the text.
  if (selection instanceof AllSelection)
    selection = TextSelection.between(selection.$from, selection.$to)
  const { from, to, empty, anchor, head } = selection
  try {
    const first = lineAt(view, { position: from, side: empty ? caretSide : 1, from, to })
    const last = empty ? first : lineAt(view, { position: to, side: -1, from, to })
    return { first, last, stoppedIn: head < anchor ? 'first' : 'last' }
  } catch {
    // Without a layout there is nothing to measure.
    return undefined
  }
}

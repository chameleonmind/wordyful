import type { FieldHistory, HistoryId, Unsubscribe } from '../domain/contracts'

type TextField = HTMLInputElement | HTMLTextAreaElement

/** What a text field holds at one moment. */
interface Moment {
  value: string
  start: number
  end: number
}

/** A change that is undone or redone as a whole. */
interface Step {
  before: Moment
  after: Moment
}

function textField(target: EventTarget | null): TextField | undefined {
  const isTextField =
    target instanceof HTMLElement && target.matches('input[type="text"], textarea')
  return isTextField ? (target as TextField) : undefined
}

function momentOf({ value, selectionStart, selectionEnd }: TextField): Moment {
  return { value, start: selectionStart ?? value.length, end: selectionEnd ?? value.length }
}

/** Changes of the same kind right after each other are one step. Others are a step each. */
function kindOf(inputType: string): 'typing' | 'deleting' | undefined {
  if (inputType === 'insertText' || inputType === 'insertFromComposition') return 'typing'
  return /^deleteContent(Backward|Forward)$/.test(inputType) ? 'deleting' : undefined
}

/** What the browser is about to do with its own history, if anything. */
function historyRequest(inputType: string): HistoryId | undefined {
  if (inputType === 'historyUndo') return 'undo'
  return inputType === 'historyRedo' ? 'redo' : undefined
}

function historyShortcut(event: KeyboardEvent): HistoryId | undefined {
  if (!(event.metaKey || event.ctrlKey) || event.altKey) return undefined
  if (event.key.toLowerCase() !== 'z') return undefined
  return event.shiftKey ? 'redo' : 'undo'
}

/**
 * A history for the text field that was used last. The browser's own cannot be used: WebKit has one
 * for the whole page, so in a field it also undoes what was typed in the document.
 *
 * It follows the fields for as long as the page is open.
 */
export class BrowserFieldHistory implements FieldHistory {
  private field?: TextField
  /** The field after its last change, or right before the one that is on its way. */
  private current: Moment = { value: '', start: 0, end: 0 }
  private steps: Record<HistoryId, Step[]> = { undo: [], redo: [] }
  /** What the last step can still grow by. */
  private open: ReturnType<typeof kindOf>
  private composing = false
  /** Whether this request of the browser to undo or redo was answered already. */
  private answered = false

  constructor() {
    document.addEventListener('focusin', ({ target }) => this.follow(textField(target)))
    document.addEventListener('beforeinput', (event) => this.onBeforeInput(event))
    document.addEventListener('input', (event) => {
      this.onChanged(textField(event.target), (event as InputEvent).inputType)
    })
    // An input method changes the text many times before it is done. All of that is one change.
    document.addEventListener('compositionstart', ({ target }) => {
      const field = textField(target)
      this.prepare(field)
      this.composing = Boolean(field)
    })
    document.addEventListener('compositionend', ({ target }) => {
      this.composing = false
      this.onChanged(textField(target), 'insertFromComposition')
    })
    document.addEventListener('keydown', (event) => {
      const id = historyShortcut(event)
      if (!id || !textField(event.target)) return
      event.preventDefault()
      this.run(id)
    })
  }

  can(id: HistoryId): boolean {
    const field = textField(document.activeElement)
    if (!field) return false
    this.follow(field)
    return !this.composing && this.steps[id].length > 0
  }

  run(id: HistoryId): void {
    if (!this.can(id)) return
    const field = this.field!
    const step = this.steps[id].pop()!
    this.steps[id === 'undo' ? 'redo' : 'undo'].push(step)
    this.current = id === 'undo' ? step.before : step.after
    this.open = undefined
    const { value, start, end } = this.current
    field.value = value
    field.setSelectionRange(start, end)
    // The caret may be out of sight in a long value. About the right place will do.
    field.scrollLeft = (end / (value.length || 1)) * field.scrollWidth - field.clientWidth / 2
    // The browser only tells the page about its own changes.
    const inputType = id === 'undo' ? 'historyUndo' : 'historyRedo'
    field.dispatchEvent(new InputEvent('input', { bubbles: true, inputType }))
  }

  onChange(listener: () => void): Unsubscribe {
    const events = ['focusin', 'focusout', 'input', 'compositionend']
    events.forEach((event) => document.addEventListener(event, listener))
    return () => events.forEach((event) => document.removeEventListener(event, listener))
  }

  /** Starts over in another field, or when the page has set another value itself. */
  private follow(field: TextField | undefined) {
    if (!field) return
    if (field === this.field && (this.composing || field.value === this.current.value)) return
    this.field = field
    this.current = momentOf(field)
    this.steps = { undo: [], redo: [] }
    this.open = undefined
    this.composing = false
  }

  private onBeforeInput(event: InputEvent) {
    const field = textField(event.target)
    const id = historyRequest(event.inputType)
    if (!field || !id) {
      this.prepare(field)
      return
    }
    // For example from a context menu. The steps that the browser knows are not the ones here.
    event.preventDefault()
    // WebKit can send several of these at once, although the writer only asked for one step.
    if (this.answered) return
    this.answered = true
    window.setTimeout(() => (this.answered = false), 0)
    this.run(id)
  }

  /** Remembers the field right before a change. */
  private prepare(field: TextField | undefined) {
    if (!field) return
    this.follow(field)
    if (this.composing) return
    const { start, end } = this.current
    this.current = momentOf(field)
    // The writer went on somewhere else in the text.
    if (this.current.start !== start || this.current.end !== end) this.open = undefined
  }

  private onChanged(field: TextField | undefined, inputType: string) {
    if (!field || field !== this.field || this.composing) return
    const after = momentOf(field)
    if (after.value === this.current.value) return
    const kind = kindOf(inputType)
    const { undo } = this.steps
    if (kind && kind === this.open) undo[undo.length - 1]!.after = after
    else undo.push({ before: this.current, after })
    this.steps.redo = []
    this.open = kind
    this.current = after
  }
}

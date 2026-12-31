import type { FieldHistory, HistoryId, Unsubscribe } from '../domain/contracts'

function textFieldHasFocus(): boolean {
  return Boolean(document.activeElement?.matches('input[type="text"], textarea'))
}

/**
 * The browser's own history. In the desktop app that is the one of the system, which Undo and Redo
 * in the Edit menu of any other app use. These functions are deprecated, but nothing replaces them.
 */
export class BrowserFieldHistory implements FieldHistory {
  can(id: HistoryId): boolean {
    return textFieldHasFocus() && document.queryCommandEnabled(id)
  }

  run(id: HistoryId): void {
    if (textFieldHasFocus()) document.execCommand(id)
  }

  onChange(listener: () => void): Unsubscribe {
    const events = ['focusin', 'focusout', 'input']
    events.forEach((event) => document.addEventListener(event, listener))
    return () => events.forEach((event) => document.removeEventListener(event, listener))
  }
}

import { formattingItems } from '../domain/formatting'

import type {
  EditorCommand,
  EditorPort,
  FieldHistory,
  FormatMenu,
  FormatMenuItem,
  FormatMenuItemId,
  FormatMenuState,
  FormattingId,
  HistoryId,
  Scheduler,
} from '../domain/contracts'

interface FormatMenuOptions {
  editor: EditorPort
  /** Undo and Redo go here while a text field outside the document has the focus. */
  fieldHistory: FieldHistory
  menu: FormatMenu
  scheduler: Scheduler
  /** Whether the open document cannot be edited. Call `update` when this changes. */
  readOnly: () => boolean
}

const isHistoryId = (id: FormatMenuItemId): id is HistoryId => id === 'undo' || id === 'redo'

/**
 * Keeps the Format menu, and Undo and Redo in the Edit menu, up to date with the text, and runs what
 * the writer chooses there.
 */
export function connectFormatMenu({
  editor,
  fieldHistory,
  menu,
  scheduler,
  readOnly,
}: FormatMenuOptions): {
  update: () => void
  dispose: () => void
} {
  let shown = ''
  let waiting = false
  let disposed = false

  function itemFor(command: EditorCommand): FormatMenuItem {
    const accepts = editor.acceptsCommands()
    // Where there is no text to edit, a reason would only be in the way.
    const reason = accepts || readOnly() ? editor.unavailableReason(command) : undefined
    return {
      enabled: accepts && reason === undefined,
      state: accepts ? editor.commandState(command) : 'inactive',
      tooltip: reason ?? null,
    }
  }

  function historyItemFor(id: HistoryId): FormatMenuItem {
    const enabled = editor.acceptsCommands()
      ? editor.unavailableReason({ type: id }) === undefined
      : fieldHistory.can(id)
    // It goes without saying that there is nothing to undo.
    return { enabled, state: 'inactive', tooltip: null }
  }

  function show() {
    waiting = false
    if (disposed) return
    const formatting = formattingItems.map(({ id, command }) => [id, itemFor(command)])
    const state: FormatMenuState = {
      ...(Object.fromEntries(formatting) as Record<FormattingId, FormatMenuItem>),
      undo: historyItemFor('undo'),
      redo: historyItemFor('redo'),
    }
    // Most keystrokes change nothing in the menu.
    const next = JSON.stringify(state)
    if (next === shown) return
    shown = next
    void menu.show(state)
  }

  function update() {
    if (waiting) return
    waiting = true
    scheduler.nextFrame(show)
  }

  const subscriptions = [
    editor.onCommandStateChange(update),
    fieldHistory.onChange(update),
    menu.onChoose((id) => {
      // The menu can be a moment behind the text.
      if (!editor.acceptsCommands()) {
        if (isHistoryId(id)) fieldHistory.run(id)
        return
      }
      if (isHistoryId(id)) {
        editor.execute({ type: id })
        return
      }
      const { command } = formattingItems.find((item) => item.id === id)!
      if (command.type === 'set-link') editor.requestLink()
      else editor.execute(command)
    }),
  ]
  update()

  return {
    update,
    dispose: () => {
      disposed = true
      subscriptions.forEach((unsubscribe) => unsubscribe())
    },
  }
}

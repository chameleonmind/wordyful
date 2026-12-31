import { formattingItems } from '../domain/formatting'

import type {
  EditorCommand,
  EditorPort,
  FormatMenu,
  FormatMenuItem,
  FormatMenuState,
  Scheduler,
} from '../domain/contracts'

interface FormatMenuOptions {
  editor: EditorPort
  menu: FormatMenu
  scheduler: Scheduler
  /** Whether the open document cannot be edited. Call `update` when this changes. */
  readOnly: () => boolean
}

/** Keeps the Format menu up to date with the text, and runs what the writer chooses in it. */
export function connectFormatMenu({ editor, menu, scheduler, readOnly }: FormatMenuOptions): {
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

  function show() {
    waiting = false
    if (disposed) return
    const state = Object.fromEntries(
      formattingItems.map(({ id, command }) => [id, itemFor(command)]),
    ) as FormatMenuState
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
    menu.onChoose((id) => {
      // The menu can be a moment behind the text.
      if (!editor.acceptsCommands()) return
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

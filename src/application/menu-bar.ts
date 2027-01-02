import { formattingItems } from '../domain/formatting'

import type {
  EditorCommand,
  EditorPort,
  FieldHistory,
  FormattingId,
  HistoryId,
  MenuBar,
  MenuItemId,
  MenuItemLook,
  MenuState,
  Scheduler,
} from '../domain/contracts'

interface MenuBarOptions {
  editor: EditorPort
  /** Undo and Redo go here while a text field outside the document has the focus. */
  fieldHistory: FieldHistory
  menu: MenuBar
  scheduler: Scheduler
  /** Whether the open document cannot be edited. Call `update` when this changes. */
  readOnly: () => boolean
  /** Whether the window can have a new document now. Call `update` when this changes. */
  canCreateDocument: () => boolean
  createDocument: () => void
  /** Hears how the menu looks, for other controls that offer the same. */
  onShow: (state: MenuState) => void
}

const isHistoryId = (id: MenuItemId): id is HistoryId => id === 'undo' || id === 'redo'

/**
 * Keeps the items of our own in the menu bar up to date with the text and the window, and runs what
 * the writer chooses there.
 */
export function connectMenuBar({
  editor,
  fieldHistory,
  menu,
  scheduler,
  readOnly,
  canCreateDocument,
  createDocument,
  onShow,
}: MenuBarOptions): {
  /** Runs an item, as if the writer chose it in the menu. */
  choose: (id: MenuItemId) => void
  /** Has the next frame look at everything again. */
  update: () => void
  /** Does so now. */
  refresh: () => void
  dispose: () => void
} {
  let shown = ''
  let waiting = false
  let disposed = false

  function itemFor(command: EditorCommand): MenuItemLook {
    const accepts = editor.acceptsCommands()
    // Where there is no text to edit, a reason would only be in the way.
    const reason = accepts || readOnly() ? editor.unavailableReason(command) : undefined
    return {
      enabled: accepts && reason === undefined,
      state: accepts ? editor.commandState(command) : 'inactive',
      tooltip: reason ?? null,
    }
  }

  function historyItemFor(id: HistoryId): MenuItemLook {
    const enabled = editor.acceptsCommands()
      ? editor.unavailableReason({ type: id }) === undefined
      : fieldHistory.can(id)
    // It goes without saying that there is nothing to undo.
    return { enabled, state: 'inactive', tooltip: null }
  }

  function refresh() {
    waiting = false
    if (disposed) return
    const formatting = Object.fromEntries(
      formattingItems.map(({ id, command }) => [id, itemFor(command)]),
    ) as Record<FormattingId, MenuItemLook>
    const accepts = editor.acceptsCommands()
    const state: MenuState = {
      ...formatting,
      // Without text to edit, the reason is the same for everything.
      'formatting-bar': {
        enabled: accepts,
        state: 'inactive',
        tooltip: accepts ? null : formatting.paragraph.tooltip,
      },
      'new-document': { enabled: canCreateDocument(), state: 'inactive', tooltip: null },
      undo: historyItemFor('undo'),
      redo: historyItemFor('redo'),
    }
    // Most keystrokes change nothing in the menu.
    const next = JSON.stringify(state)
    if (next === shown) return
    shown = next
    onShow(state)
    void menu.show(state)
  }

  function update() {
    if (waiting) return
    waiting = true
    scheduler.nextFrame(refresh)
  }

  function choose(id: MenuItemId) {
    if (id === 'new-document') {
      if (canCreateDocument()) createDocument()
      return
    }
    // The controls can be a moment behind the text.
    if (!editor.acceptsCommands()) {
      if (isHistoryId(id)) fieldHistory.run(id)
      return
    }
    if (isHistoryId(id)) {
      editor.execute({ type: id })
      return
    }
    if (id === 'formatting-bar') {
      editor.requestFormattingBar()
      return
    }
    const { command } = formattingItems.find((item) => item.id === id)!
    if (command.type === 'set-link') editor.requestLink()
    else editor.execute(command)
  }

  const subscriptions = [
    editor.onCommandStateChange(update),
    fieldHistory.onChange(update),
    menu.onChoose(choose),
  ]
  update()

  return {
    choose,
    update,
    refresh,
    dispose: () => {
      disposed = true
      subscriptions.forEach((unsubscribe) => unsubscribe())
    },
  }
}

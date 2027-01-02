import {
  commandsCtx,
  defaultValueCtx,
  Editor,
  editorViewCtx,
  remarkStringifyOptionsCtx,
  rootAttrsCtx,
  rootCtx,
} from '@milkdown/kit/core'
import { history, redoCommand, undoCommand } from '@milkdown/kit/plugin/history'
import { keydownHandler } from '@milkdown/kit/prose/keymap'
import { Plugin, PluginKey, TextSelection as ProseTextSelection } from '@milkdown/kit/prose/state'
import { $prose, getMarkdown } from '@milkdown/kit/utils'

import {
  blockCommandRefusal,
  blockCommandState,
  insertThematicBreak,
  notApplicable,
  runBlockCommand,
  horizontalRuleRefusal,
} from './blocks'
import { DrawnCaret } from './caret'
import { createCoveredTopPlugin } from './covered-top'
import { createLinkHighlightPlugin, highlightLink, linkState, linkTarget } from './link'
import { markCommandRefusal, markCommandState, markRefusal, runMarkCommand } from './marks'
import {
  createCaretPlugin,
  createObserverPlugin,
  createSafePastePlugin,
  createTypewriterPlugin,
  editingKeymap,
  isSafeLinkDestination,
  supportedBehaviorPlugins,
  supportedCommandPlugins,
  supportedInputRulePlugins,
  supportedSchemaPlugins,
  unfocusedGuard,
} from './plugins'
import {
  createSelectingPlugin,
  createSelectionHighlightPlugin,
  highlightSelection,
  selectionLines,
} from './selecting'
import { TypewriterController } from './typewriter'
import { createTypingPlugin } from './typing'
import { formattingBarItem, formattingItems } from '../../domain/formatting'

import type { EditorState } from '@milkdown/kit/prose/state'
import type { EditorView } from '@milkdown/kit/prose/view'
import type { LinkTarget } from './link'
import type {
  EditorCommand,
  EditorLoad,
  EditorPort,
  LinkRequest,
  FormattingState,
  SelectionLines,
  SerializeResult,
  TextCoordinates,
  TextSelection,
  Unsubscribe,
} from '../../domain/contracts'

/** The commands that Milkdown has itself. */
const milkdownCommands = {
  undo: undoCommand,
  redo: redoCommand,
}

/** The keys that the editor has for these itself, which only work with the focus in the text. */
const historyShortcuts = { 'Mod-z': 'undo', 'Shift-Mod-z': 'redo', 'Mod-y': 'redo' } as const

function linkRefusal(state: EditorState, destination: string): string | undefined {
  const target = linkTarget(state)
  if (!target)
    return markRefusal(state, state.schema.marks.link!) ?? 'Select the text to link first.'
  const href = destination.trim()
  // A document can hold destinations that are refused here. Leaving one as it is is fine.
  if (!href || href === target.link?.attrs.href || isSafeLinkDestination(href)) return undefined
  return 'Enter a web address, a mailto: link, a path without spaces, or a #heading.'
}

export class MilkdownEditorAdapter implements EditorPort {
  private root?: HTMLElement
  private editor?: Editor
  private view?: EditorView
  private mode: EditorLoad['mode'] = 'read-only-unsupported'
  private revision = 0
  private loadsStarted = 0
  private suppressEvents = true
  /** The text of the open link request. */
  private linkRequest?: LinkTarget
  private controlsFocused = false
  private readonly caret = new DrawnCaret()
  private readonly typewriter = new TypewriterController(this.caret)
  private readonly changeListeners = new Set<(event: { revision: number }) => void>()
  private readonly typingListeners = new Set<() => void>()
  private readonly pointerSelectionListeners = new Set<() => void>()
  private readonly selectionDoneListeners = new Set<() => void>()
  private readonly commandStateListeners = new Set<() => void>()
  private readonly formattingBarListeners = new Set<() => void>()
  private readonly linkListeners = new Set<(request: LinkRequest | null) => void>()
  private readonly handleShortcut = keydownHandler({
    ...Object.fromEntries(
      formattingItems.flatMap(({ shortcut, command }) => {
        if (!shortcut) return []
        const asksFirst = command.type === 'set-link'
        return [[shortcut, () => (asksFirst ? this.requestLink() : this.execute(command).applied)]]
      }),
    ),
    ...Object.fromEntries(
      Object.entries(historyShortcuts).map(([shortcut, type]) => [
        shortcut,
        () => this.execute({ type }).applied,
      ]),
    ),
    [formattingBarItem.shortcut]: () => this.requestFormattingBar(),
  })

  async mount(root: HTMLElement): Promise<void> {
    this.root = root
    root.replaceChildren()
  }

  async load(input: EditorLoad): Promise<void> {
    if (!this.root) throw new Error('EditorPort must be mounted before load().')
    const load = ++this.loadsStarted
    // Nothing is editable until an editor for this document exists.
    this.mode = 'read-only-unsupported'
    await this.destroyEditor()
    this.root.replaceChildren()
    this.revision = 0
    this.suppressEvents = true
    this.typewriter.setRestoring(true)

    if (input.mode === 'read-only-unsupported') {
      const pre = document.createElement('pre')
      pre.className = 'unsupported-source'
      pre.tabIndex = 0
      pre.setAttribute('aria-label', 'Read-only document source')
      pre.textContent =
        input.source ?? 'Source cannot be displayed because the file is not valid UTF-8.'
      this.root.append(pre)
      this.suppressEvents = false
      this.typewriter.setRestoring(false)
      this.emitCommandState()
      return
    }

    try {
      await this.createEditor(this.root, input)
    } catch (error) {
      // Milkdown can take seconds to give up. By then the editor may belong to a later load.
      if (load === this.loadsStarted) {
        await this.destroyEditor()
        this.root.replaceChildren()
      }
      throw error
    }
    this.mode = 'editable'
    this.suppressEvents = false
    this.typewriter.setRestoring(false)
    this.emitCommandState()
  }

  serialize(): SerializeResult {
    if (!this.editor || this.mode !== 'editable') return { ok: false, reason: 'read-only' }
    try {
      return { ok: true, markdown: this.editor.action(getMarkdown()) }
    } catch (error) {
      // Milkdown throws on a node or mark it has no Markdown for.
      return {
        ok: false,
        reason: 'serializer-error',
        detail: error instanceof Error ? error.message : String(error),
      }
    }
  }

  endsInEmptyBlock(): boolean {
    if (!this.view || this.mode !== 'editable') return false
    let last = this.view.state.doc.lastChild
    while (last && !last.isTextblock) last = last.lastChild
    return last?.content.size === 0
  }

  focus(): void {
    // Something is in front of the text. WebKit may give it the focus even so.
    if (this.root?.closest('[inert]')) return
    // ProseMirror asks the browser not to scroll to the caret, but WebKit does.
    this.typewriter.withoutScrolling(() => this.view?.focus())
  }

  getScrollTop(): number {
    return this.typewriter.getScrollTop()
  }

  restoreScrollTop(value: number): void {
    this.typewriter.restoreScrollTop(value)
  }

  setTypewriterMode(enabled: boolean): void {
    this.typewriter.setEnabled(enabled)
  }

  getSelection(): TextSelection {
    const { anchor, head } = this.view?.state.selection ?? { anchor: 0, head: 0 }
    return { anchor, head }
  }

  getSelectionLines(): SelectionLines | undefined {
    const { view } = this
    return view && selectionLines(view, this.caret.sideAt(view.state.selection.head))
  }

  acceptsCommands(): boolean {
    const { view } = this
    if (this.mode !== 'editable' || !view || view.composing) return false
    return this.controlsFocused || view.hasFocus()
  }

  setControlsFocused(focused: boolean): void {
    if (focused === this.controlsFocused) return
    this.controlsFocused = focused
    if (this.view) highlightSelection(this.view, focused)
    this.emitCommandState()
  }

  runShortcut(event: KeyboardEvent): boolean {
    return this.view !== undefined && this.handleShortcut(this.view, event)
  }

  commandState(command: EditorCommand): FormattingState {
    if (!this.view || this.mode !== 'editable') return 'inactive'
    const { state } = this.view
    switch (command.type) {
      case 'toggle-strong':
      case 'toggle-emphasis':
      case 'toggle-inline-code':
        return markCommandState(state, command)
      case 'set-link':
        return linkState(state)
      case 'set-block':
      case 'toggle-bullet-list':
      case 'toggle-ordered-list':
        return blockCommandState(state, command)
      default:
        return 'inactive'
    }
  }

  unavailableReason(command: EditorCommand): string | undefined {
    if (!this.editor || !this.view || this.mode !== 'editable') return 'Document is read-only.'
    if (this.view.composing) return 'Formatting is unavailable during text composition.'
    const { state } = this.view
    switch (command.type) {
      case 'toggle-strong':
      case 'toggle-emphasis':
      case 'toggle-inline-code':
        return markCommandRefusal(state, command)
      case 'set-link':
        return linkRefusal(state, command.href)
      case 'set-block':
      case 'toggle-bullet-list':
      case 'toggle-ordered-list':
        return blockCommandRefusal(state, command)
      case 'insert-thematic-break':
        return horizontalRuleRefusal(state)
      default: {
        const { key } = milkdownCommands[command.type]
        // Without a dispatch function, a command only says whether it applies.
        const applies = this.editor.ctx.get(commandsCtx).get(key)()(state)
        return applies ? undefined : notApplicable
      }
    }
  }

  execute(command: EditorCommand): { applied: boolean; reason?: string } {
    const reason = this.unavailableReason(command)
    if (reason !== undefined || !this.editor || !this.view) return { applied: false, reason }
    switch (command.type) {
      case 'toggle-strong':
      case 'toggle-emphasis':
      case 'toggle-inline-code':
        runMarkCommand(this.view, command)
        break
      case 'set-link':
        this.setLink(this.view, command)
        break
      case 'set-block':
      case 'toggle-bullet-list':
      case 'toggle-ordered-list':
        runBlockCommand(this.view, command)
        break
      case 'insert-thematic-break':
        insertThematicBreak(this.view)
        break
      default:
        this.editor.ctx.get(commandsCtx).call(milkdownCommands[command.type].key)
    }
    return { applied: true }
  }

  onChange(listener: (event: { revision: number }) => void): Unsubscribe {
    this.changeListeners.add(listener)
    return () => this.changeListeners.delete(listener)
  }

  onTyping(listener: () => void): Unsubscribe {
    this.typingListeners.add(listener)
    return () => this.typingListeners.delete(listener)
  }

  onPointerSelection(listener: () => void): Unsubscribe {
    this.pointerSelectionListeners.add(listener)
    return () => this.pointerSelectionListeners.delete(listener)
  }

  onSelectionDone(listener: () => void): Unsubscribe {
    this.selectionDoneListeners.add(listener)
    return () => this.selectionDoneListeners.delete(listener)
  }

  onCommandStateChange(listener: () => void): Unsubscribe {
    this.commandStateListeners.add(listener)
    return () => this.commandStateListeners.delete(listener)
  }

  onLinkRequest(listener: (request: LinkRequest | null) => void): Unsubscribe {
    this.linkListeners.add(listener)
    return () => this.linkListeners.delete(listener)
  }

  onFormattingBarRequest(listener: () => void): Unsubscribe {
    this.formattingBarListeners.add(listener)
    return () => this.formattingBarListeners.delete(listener)
  }

  requestFormattingBar(): boolean {
    if (!this.view || this.view.composing || this.mode !== 'editable') return false
    this.formattingBarListeners.forEach((listener) => listener())
    return true
  }

  requestLink(): boolean {
    const view = this.view
    if (!view || view.composing || this.mode !== 'editable') return false
    const target = linkTarget(view.state)
    if (!target) return false
    this.linkRequest = target
    highlightLink(view, target)
    const request = { href: target.link ? String(target.link.attrs.href) : null }
    this.linkListeners.forEach((listener) => listener(request))
    return true
  }

  cancelLinkRequest(): void {
    if (!this.linkRequest) return
    this.linkRequest = undefined
    if (this.view) highlightLink(this.view, null)
    this.linkListeners.forEach((listener) => listener(null))
  }

  getLinkCoordinates(): TextCoordinates | undefined {
    if (!this.view || !this.linkRequest) return undefined
    try {
      const start = this.view.coordsAtPos(this.linkRequest.from, 1)
      const end = this.view.coordsAtPos(this.linkRequest.to, -1)
      return { left: start.left, top: start.top, bottom: end.bottom }
    } catch {
      // As for a selection, there may be no layout.
      return undefined
    }
  }

  async destroy(): Promise<void> {
    await this.destroyEditor()
    this.root?.replaceChildren()
    this.changeListeners.clear()
    this.typingListeners.clear()
    this.pointerSelectionListeners.clear()
    this.selectionDoneListeners.clear()
    this.commandStateListeners.clear()
    this.formattingBarListeners.clear()
    this.linkListeners.clear()
  }

  private async createEditor(
    root: HTMLElement,
    input: Extract<EditorLoad, { mode: 'editable' }>,
  ): Promise<void> {
    const observer = createObserverPlugin({
      onDocumentChange: () => {
        if (this.suppressEvents) return
        this.revision += 1
        const event = { revision: this.revision }
        this.changeListeners.forEach((listener) => listener(event))
      },
      onCommandStateChange: () => this.emitCommandState(),
    })

    this.editor = await Editor.make()
      .config((ctx) => {
        ctx.set(rootCtx, root)
        ctx.set(defaultValueCtx, input.markdown)
        ctx.set(rootAttrsCtx, {
          'aria-label': 'Document editor',
          spellcheck: 'true',
          autocorrect: 'off',
          autocapitalize: 'off',
        })
        ctx.set(remarkStringifyOptionsCtx, {
          bullet: '-',
          emphasis: '*',
          strong: '*',
          fences: true,
          fence: '`',
          listItemIndent: 'one',
          incrementListMarker: true,
          rule: '-',
          ruleRepetition: 3,
          setext: false,
          resourceLink: false,
        })
      })
      .use(supportedSchemaPlugins)
      .use(supportedCommandPlugins)
      .use(supportedInputRulePlugins)
      .use(supportedBehaviorPlugins)
      .use(unfocusedGuard)
      .use(history)
      .use(this.createShortcutsPlugin())
      .use(createLinkHighlightPlugin())
      .use(createSelectionHighlightPlugin())
      .use(
        createSelectingPlugin({
          onPointerSelection: () =>
            this.pointerSelectionListeners.forEach((listener) => listener()),
          onSelectionDone: () => this.emitSelectionDone(),
        }),
      )
      .use(createSafePastePlugin())
      .use(createTypewriterPlugin(this.typewriter))
      .use(createCaretPlugin(this.caret))
      .use(createCoveredTopPlugin(root.closest<HTMLElement>('[data-typewriter-scroll-viewport]')))
      .use(
        createTypingPlugin(() => {
          if (!this.suppressEvents) this.typingListeners.forEach((listener) => listener())
        }),
      )
      .use(observer)
      .use(editingKeymap)
      .create()

    this.view = this.editor.action((ctx) => ctx.get(editorViewCtx))
    this.view.dom.setAttribute('spellcheck', 'true')
    this.view.dom.setAttribute('autocorrect', 'off')
    this.view.dom.setAttribute('autocapitalize', 'off')
    this.view.dom.setAttribute('aria-label', 'Document editor')

    if (input.selection) {
      const max = this.view.state.doc.content.size
      const anchor = Math.max(1, Math.min(input.selection.anchor, max))
      const head = Math.max(1, Math.min(input.selection.head, max))
      const transaction = this.view.state.tr.setSelection(
        ProseTextSelection.create(this.view.state.doc, anchor, head),
      )
      this.view.dispatch(transaction)
    }

    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
  }

  private emitCommandState() {
    this.commandStateListeners.forEach((listener) => listener())
  }

  private emitSelectionDone() {
    this.selectionDoneListeners.forEach((listener) => listener())
  }

  private createShortcutsPlugin() {
    return $prose(
      () =>
        new Plugin({
          key: new PluginKey('wordyful-shortcuts'),
          props: { handleKeyDown: this.handleShortcut },
        }),
    )
  }

  private setLink(view: EditorView, command: Extract<EditorCommand, { type: 'set-link' }>) {
    const { state } = view
    const { from, to, link } = linkTarget(state)!
    const type = state.schema.marks.link!
    const href = command.href.trim()
    const transaction = state.tr
    if (!href) transaction.removeMark(from, to, type)
    else {
      const title =
        command.title === undefined ? (link?.attrs.title ?? null) : command.title.trim() || null
      transaction.addMark(from, to, type.create({ href, title }))
    }
    if (transaction.docChanged) view.dispatch(transaction.scrollIntoView())
    this.cancelLinkRequest()
  }

  private async destroyEditor() {
    this.cancelLinkRequest()
    this.emitSelectionDone()
    this.controlsFocused = false
    this.view = undefined
    this.emitCommandState()
    if (this.editor) await this.editor.destroy(true)
    this.editor = undefined
  }
}

import {
  commandsCtx,
  defaultValueCtx,
  Editor,
  editorViewCtx,
  remarkStringifyOptionsCtx,
  rootAttrsCtx,
  rootCtx,
} from '@milkdown/kit/core'
import { setBlockType } from '@milkdown/kit/prose/commands'
import { history, redoCommand, undoCommand } from '@milkdown/kit/plugin/history'
import {
  headingSchema,
  insertHrCommand,
  paragraphSchema,
  toggleEmphasisCommand,
  toggleInlineCodeCommand,
  toggleStrongCommand,
  wrapInBlockquoteCommand,
  wrapInBulletListCommand,
  wrapInOrderedListCommand,
} from '@milkdown/kit/preset/commonmark'
import { getMarkdown } from '@milkdown/kit/utils'
import { TextSelection as ProseTextSelection } from '@milkdown/kit/prose/state'

import { DrawnCaret } from './caret'
import { createCoveredTopPlugin } from './covered-top'
import { createLinkHighlightPlugin, createLinkKeymap, highlightLink, linkTarget } from './link'
import {
  createCaretPlugin,
  createObserverPlugin,
  createSafeCodeBlockCommand,
  createSafePastePlugin,
  createTypewriterPlugin,
  editingKeymap,
  formattingKeymap,
  isSafeLinkDestination,
  supportedBehaviorPlugins,
  supportedCommandPlugins,
  supportedInputRulePlugins,
  supportedSchemaPlugins,
} from './plugins'
import { TypewriterController } from './typewriter'
import { createTypingPlugin } from './typing'

import type { EditorState } from '@milkdown/kit/prose/state'
import type { EditorView } from '@milkdown/kit/prose/view'
import type { LinkTarget } from './link'
import type {
  EditorCommand,
  EditorLoad,
  EditorPort,
  LinkRequest,
  MarkState,
  SelectionSnapshot,
  SerializeResult,
  SupportedBlock,
  TextCoordinates,
  Unsubscribe,
} from '../../domain/contracts'

const notApplicable = 'The command is not valid for this selection.'

const emptySelection: SelectionSnapshot = {
  anchor: 0,
  head: 0,
  collapsed: true,
  marks: {
    strong: 'inactive',
    emphasis: 'inactive',
    link: 'inactive',
    inlineCode: 'inactive',
  },
  block: { type: 'paragraph' },
}

function markState(
  state: EditorState,
  markName: 'strong' | 'emphasis' | 'link' | 'inlineCode',
): MarkState {
  const markType = state.schema.marks[markName]
  if (!markType) return 'inactive'
  const { from, to, empty, $from } = state.selection
  if (empty) {
    const marks = state.storedMarks ?? $from.marks()
    return marks.some((mark) => mark.type === markType) ? 'active' : 'inactive'
  }

  let textNodes = 0
  let markedNodes = 0
  state.doc.nodesBetween(from, to, (node) => {
    if (!node.isText) return
    textNodes += 1
    if (markType.isInSet(node.marks)) markedNodes += 1
  })
  if (!textNodes || !markedNodes) return 'inactive'
  return markedNodes === textNodes ? 'active' : 'mixed'
}

function blockAt(state: EditorState, position: number): SupportedBlock {
  const resolved = state.doc.resolve(Math.max(0, Math.min(position, state.doc.content.size)))
  let paragraph: SupportedBlock = { type: 'paragraph' }
  for (let depth = resolved.depth; depth >= 0; depth -= 1) {
    const node = resolved.node(depth)
    if (node.type.name === 'heading')
      return { type: 'heading', level: node.attrs.level as 1 | 2 | 3 }
    if (node.type.name === 'code_block') {
      const info = [node.attrs.language, node.attrs.meta].filter(Boolean).join(' ')
      return { type: 'code', info }
    }
    if (node.type.name === 'bullet_list') return { type: 'bullet-list' }
    if (node.type.name === 'ordered_list')
      return { type: 'ordered-list', start: Number(node.attrs.order ?? 1) }
    if (node.type.name === 'blockquote') return { type: 'blockquote' }
    if (node.type.name === 'paragraph') paragraph = { type: 'paragraph' }
  }
  return paragraph
}

function sameBlock(left: SupportedBlock, right: SupportedBlock): boolean {
  return JSON.stringify(left) === JSON.stringify(right)
}

function selectionSnapshot(view: EditorView): SelectionSnapshot {
  const { state } = view
  const { anchor, head, empty, from, to } = state.selection
  const startBlock = blockAt(state, from)
  const endBlock = blockAt(state, Math.max(from, to - 1))
  const snapshot: SelectionSnapshot = {
    anchor,
    head,
    collapsed: empty,
    marks: {
      strong: markState(state, 'strong'),
      emphasis: markState(state, 'emphasis'),
      link: markState(state, 'link'),
      inlineCode: markState(state, 'inlineCode'),
    },
    block: sameBlock(startBlock, endBlock) ? startBlock : 'mixed',
  }

  try {
    const coordinates = view.coordsAtPos(head)
    snapshot.coordinates = {
      left: coordinates.left,
      top: coordinates.top,
      bottom: coordinates.bottom,
    }
  } catch {
    // Coordinates are optional before layout or in a headless DOM.
  }
  return snapshot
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
  private readonly caret = new DrawnCaret()
  private readonly typewriter = new TypewriterController(this.caret)
  private readonly changeListeners = new Set<(event: { revision: number }) => void>()
  private readonly typingListeners = new Set<() => void>()
  private readonly selectionListeners = new Set<(selection: SelectionSnapshot) => void>()
  private readonly linkListeners = new Set<(request: LinkRequest | null) => void>()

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

  focus(): void {
    this.view?.focus()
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

  getSelection(): SelectionSnapshot {
    return this.view ? selectionSnapshot(this.view) : structuredClone(emptySelection)
  }

  execute(command: EditorCommand): { applied: boolean; reason?: string } {
    if (!this.editor || !this.view || this.mode !== 'editable')
      return { applied: false, reason: 'Document is read-only.' }
    if (this.view.composing)
      return { applied: false, reason: 'Formatting is unavailable during text composition.' }
    if (command.type === 'set-link') return this.setLink(this.view, command)

    const applied = this.editor.action((ctx) => {
      const commands = ctx.get(commandsCtx)
      switch (command.type) {
        case 'toggle-strong':
          return commands.call(toggleStrongCommand.key)
        case 'toggle-emphasis':
          return commands.call(toggleEmphasisCommand.key)
        case 'toggle-inline-code':
          return commands.call(toggleInlineCodeCommand.key)
        case 'toggle-bullet-list':
          return commands.call(wrapInBulletListCommand.key)
        case 'toggle-ordered-list':
          return commands.call(wrapInOrderedListCommand.key)
        case 'insert-thematic-break':
          return commands.call(insertHrCommand.key)
        case 'undo':
          return commands.call(undoCommand.key)
        case 'redo':
          return commands.call(redoCommand.key)
        case 'set-block': {
          if (command.block === 'paragraph')
            return setBlockType(paragraphSchema.type(ctx))(
              this.view!.state,
              this.view!.dispatch,
              this.view,
            )
          if (command.block === 'heading') {
            if (!command.level || command.level < 1 || command.level > 3) return false
            return setBlockType(headingSchema.type(ctx), { level: command.level })(
              this.view!.state,
              this.view!.dispatch,
              this.view,
            )
          }
          if (command.block === 'code') return commands.call(createSafeCodeBlockCommand.key)
          return commands.call(wrapInBlockquoteCommand.key)
        }
      }
    })

    return applied ? { applied: true } : { applied: false, reason: notApplicable }
  }

  onChange(listener: (event: { revision: number }) => void): Unsubscribe {
    this.changeListeners.add(listener)
    return () => this.changeListeners.delete(listener)
  }

  onTyping(listener: () => void): Unsubscribe {
    this.typingListeners.add(listener)
    return () => this.typingListeners.delete(listener)
  }

  onSelectionChange(listener: (selection: SelectionSnapshot) => void): Unsubscribe {
    this.selectionListeners.add(listener)
    return () => this.selectionListeners.delete(listener)
  }

  onLinkRequest(listener: (request: LinkRequest | null) => void): Unsubscribe {
    this.linkListeners.add(listener)
    return () => this.linkListeners.delete(listener)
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
    this.selectionListeners.clear()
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
      onSelectionChange: (view) => {
        if (!this.suppressEvents) this.emitSelection(view)
      },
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
      .use(history)
      .use(formattingKeymap)
      .use(createLinkKeymap(() => this.requestLink()))
      .use(createLinkHighlightPlugin())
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

  private emitSelection(view: EditorView) {
    const snapshot = selectionSnapshot(view)
    this.selectionListeners.forEach((listener) => listener(snapshot))
  }

  private requestLink(): boolean {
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

  private setLink(
    view: EditorView,
    command: Extract<EditorCommand, { type: 'set-link' }>,
  ): { applied: boolean; reason?: string } {
    const { state } = view
    const target = linkTarget(state)
    if (!target) return { applied: false, reason: notApplicable }

    const { from, to, link } = target
    const type = state.schema.marks.link!
    const href = command.href.trim()
    const transaction = state.tr
    if (!href) transaction.removeMark(from, to, type)
    else {
      // A document can hold destinations that are refused here. Leaving one as it is is fine.
      if (href !== link?.attrs.href && !isSafeLinkDestination(href))
        return {
          applied: false,
          reason: 'Enter a web address, a mailto: link, a path without spaces, or a #heading.',
        }
      const title =
        command.title === undefined ? (link?.attrs.title ?? null) : command.title.trim() || null
      transaction.addMark(from, to, type.create({ href, title }))
    }
    if (transaction.docChanged) view.dispatch(transaction.scrollIntoView())
    this.cancelLinkRequest()
    return { applied: true }
  }

  private async destroyEditor() {
    this.cancelLinkRequest()
    this.view = undefined
    if (this.editor) await this.editor.destroy(true)
    this.editor = undefined
  }
}

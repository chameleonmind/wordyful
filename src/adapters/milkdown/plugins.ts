import DOMPurify from 'dompurify'

import { editorViewCtx } from '@milkdown/kit/core'
import { textblockTypeInputRule } from '@milkdown/kit/prose/inputrules'
import { DOMParser as ProseDOMParser, Fragment, Slice } from '@milkdown/kit/prose/model'
import { Plugin, PluginKey, Selection, TextSelection } from '@milkdown/kit/prose/state'
import {
  blockquoteAttr,
  blockquoteSchema,
  bulletListAttr,
  bulletListSchema,
  docSchema,
  downgradeHeadingCommand,
  emphasisAttr,
  emphasisSchema,
  emphasisStarInputRule,
  emphasisUnderscoreInputRule,
  hardbreakAttr,
  hardbreakClearMarkPlugin,
  hardbreakFilterNodes,
  hardbreakFilterPlugin,
  hardbreakKeymap,
  hardbreakSchema,
  insertHardbreakCommand,
  headingAttr,
  headingIdGenerator,
  headingSchema,
  hrAttr,
  hrSchema,
  inlineCodeAttr,
  inlineCodeInputRule,
  inlineCodeSchema,
  inlineNodesCursorPlugin,
  insertHrInputRule,
  linkAttr,
  linkSchema,
  liftFirstListItemCommand,
  liftListItemCommand,
  listItemAttr,
  listItemKeymap,
  listItemSchema,
  orderedListAttr,
  orderedListSchema,
  paragraphAttr,
  paragraphSchema,
  remarkAddOrderInListPlugin,
  remarkInlineLinkPlugin,
  remarkLineBreak,
  remarkMarker,
  sinkListItemCommand,
  splitListItemCommand,
  strongAttr,
  strongInputRule,
  strongSchema,
  syncListOrderPlugin,
  textSchema,
  wrapInBlockquoteInputRule,
  wrapInBulletListInputRule,
  wrapInOrderedListInputRule,
} from '@milkdown/kit/preset/commonmark'
import { $inputRule, $nodeSchema, $prose, $useKeymap } from '@milkdown/kit/utils'

import { runBlockCommand } from './blocks'
import { runMarkCommand } from './marks'

import type { MilkdownPlugin } from '@milkdown/kit/ctx'
import type { Ctx } from '@milkdown/kit/ctx'
import type { Node as ProseNode, Schema } from '@milkdown/kit/prose/model'
import type { EditorView } from '@milkdown/kit/prose/view'
import type { BlockCommand, MarkCommand } from '../../domain/contracts'
import type { DrawnCaret } from './caret'
import type { TypewriterController } from './typewriter'

const allowedHtmlTags = [
  'p',
  'br',
  'h1',
  'h2',
  'h3',
  'strong',
  'b',
  'em',
  'i',
  'a',
  'blockquote',
  'ul',
  'ol',
  'li',
  'code',
  'pre',
  'hr',
]

export const safeCodeBlockSchema = $nodeSchema('code_block', () => ({
  content: 'text*',
  group: 'block',
  marks: '',
  defining: true,
  code: true,
  attrs: {
    language: { default: '', validate: 'string' },
    meta: { default: '', validate: 'string' },
  },
  parseDOM: [
    {
      tag: 'pre',
      preserveWhitespace: 'full',
      getAttrs: (dom) => {
        if (!(dom instanceof HTMLElement)) return false
        return {
          language: dom.dataset.language ?? '',
          meta: dom.dataset.meta ?? '',
        }
      },
    },
  ],
  toDOM: (node) => [
    'pre',
    {
      'data-language': node.attrs.language || undefined,
      'data-meta': node.attrs.meta || undefined,
    },
    ['code', 0],
  ],
  parseMarkdown: {
    match: (node) => node.type === 'code',
    runner: (state, node, type) => {
      state.openNode(type, {
        language: typeof node.lang === 'string' ? node.lang : '',
        meta: typeof node.meta === 'string' ? node.meta : '',
      })
      if (typeof node.value === 'string' && node.value) state.addText(node.value)
      state.closeNode()
    },
  },
  toMarkdown: {
    match: (node) => node.type.name === 'code_block',
    runner: (state, node) => {
      state.addNode('code', undefined, node.textContent, {
        lang: node.attrs.language || null,
        meta: node.attrs.meta || null,
      })
    },
  },
}))

/**
 * The schema makes every list item start with a paragraph, so an item that starts with another block
 * gets an empty one. Saved as a blank line, it would end the item and move the rest out of the list.
 */
const safeListItemSchema = listItemSchema.extendSchema((previous) => (ctx) => ({
  ...previous(ctx),
  toMarkdown: {
    match: (node) => node.type.name === 'list_item',
    runner: (state, node) => {
      let content = node.content
      while (
        content.childCount > 1 &&
        content.firstChild?.type.name === 'paragraph' &&
        content.firstChild.content.size === 0
      )
        content = content.cut(content.firstChild.nodeSize)
      state.openNode('listItem', undefined, { spread: node.attrs.spread })
      state.next(content)
      state.closeNode()
    },
  },
}))

const createSafeCodeBlockInputRule = $inputRule((ctx) =>
  textblockTypeInputRule(/^```(?<info>[^`]*)\s$/, safeCodeBlockSchema.type(ctx), (match) => {
    const [language = '', ...meta] = (match.groups?.info ?? '').trim().split(/\s+/)
    return { language, meta: meta.join(' ') }
  }),
)

const safeHeadingInputRule = $inputRule((ctx) =>
  textblockTypeInputRule(/^(?<hashes>#{1,3})\s$/, headingSchema.type(ctx), (match) => ({
    level: match.groups?.hashes?.length ?? 1,
  })),
)

export const supportedSchemaPlugins: MilkdownPlugin[] = [
  docSchema,
  paragraphAttr,
  paragraphSchema,
  headingIdGenerator,
  headingAttr,
  headingSchema,
  hardbreakAttr,
  hardbreakSchema,
  blockquoteAttr,
  blockquoteSchema,
  safeCodeBlockSchema,
  hrAttr,
  hrSchema,
  bulletListAttr,
  bulletListSchema,
  orderedListAttr,
  orderedListSchema,
  listItemAttr,
  safeListItemSchema,
  emphasisAttr,
  emphasisSchema,
  strongAttr,
  strongSchema,
  inlineCodeAttr,
  inlineCodeSchema,
  linkAttr,
  linkSchema,
  textSchema,
].flat()

export const supportedCommandPlugins: MilkdownPlugin[] = [
  downgradeHeadingCommand,
  insertHardbreakCommand,
  splitListItemCommand,
  sinkListItemCommand,
  liftListItemCommand,
  liftFirstListItemCommand,
].flat()

export const supportedInputRulePlugins: MilkdownPlugin[] = [
  safeHeadingInputRule,
  wrapInBlockquoteInputRule,
  createSafeCodeBlockInputRule,
  insertHrInputRule,
  wrapInBulletListInputRule,
  wrapInOrderedListInputRule,
  emphasisStarInputRule,
  emphasisUnderscoreInputRule,
  strongInputRule,
  inlineCodeInputRule,
].flat()

export const supportedBehaviorPlugins: MilkdownPlugin[] = [
  hardbreakClearMarkPlugin,
  hardbreakFilterNodes,
  hardbreakFilterPlugin,
  inlineNodesCursorPlugin,
  remarkAddOrderInListPlugin,
  remarkInlineLinkPlugin,
  remarkLineBreak,
  remarkMarker,
  syncListOrderPlugin,
  listItemKeymap,
  hardbreakKeymap,
].flat()

export function isSafeLinkDestination(href: string): boolean {
  const hasControlCharacter = [...href].some((character) => {
    const code = character.charCodeAt(0)
    return code <= 31 || code === 127
  })
  if (!href || hasControlCharacter) return false
  if (href.startsWith('//')) return false
  if (
    href.startsWith('#') ||
    href.startsWith('/') ||
    href.startsWith('./') ||
    href.startsWith('../')
  )
    return true
  if (/^mailto:/i.test(href)) return true
  if (/^[a-z][a-z\d+.-]*:/i.test(href)) return !/^(?:javascript|vbscript|data):/i.test(href)
  return !/\s/.test(href)
}

function replaceUnsupportedHtml(root: DocumentFragment) {
  root.querySelectorAll('h4, h5, h6').forEach((heading) => {
    const paragraph = document.createElement('p')
    paragraph.append(...heading.childNodes)
    heading.replaceWith(paragraph)
  })

  root.querySelectorAll('img').forEach((image) => {
    const alt = image.getAttribute('alt')?.trim() ?? ''
    image.replaceWith(document.createTextNode(alt))
  })

  root.querySelectorAll('table').forEach((table) => {
    const replacement = document.createDocumentFragment()
    table.querySelectorAll('tr').forEach((row) => {
      const paragraph = document.createElement('p')
      paragraph.textContent = [...row.querySelectorAll('th, td')]
        .map((cell) => cell.textContent?.trim() ?? '')
        .join('\t')
      replacement.append(paragraph)
    })
    table.replaceWith(replacement)
  })
}

export function sanitizePastedHtml(html: string): DocumentFragment {
  const template = document.createElement('template')
  template.innerHTML = html
  replaceUnsupportedHtml(template.content)

  const sanitized = DOMPurify.sanitize(template.innerHTML, {
    ALLOWED_TAGS: allowedHtmlTags,
    ALLOWED_ATTR: ['href', 'title', 'start'],
    FORBID_TAGS: ['script', 'style', 'iframe', 'object', 'embed', 'svg', 'math'],
    FORBID_CONTENTS: ['script', 'style', 'iframe', 'object', 'embed'],
    RETURN_DOM_FRAGMENT: true,
  }) as unknown as DocumentFragment

  sanitized.querySelectorAll('a').forEach((anchor) => {
    const href = anchor.getAttribute('href') ?? ''
    if (!isSafeLinkDestination(href)) anchor.removeAttribute('href')
  })
  return sanitized
}

export function plainTextSlice(text: string, schema: Schema): Slice {
  const normalized = text.replace(/\r\n?/g, '\n')
  if (!normalized) return Slice.empty
  const paragraphs = normalized.split(/\n{2,}/).map((paragraphText) => {
    const content: ProseNode[] = []
    paragraphText.split('\n').forEach((line, index) => {
      if (index > 0) content.push(schema.nodes.hardbreak!.create())
      if (line) content.push(schema.text(line))
    })
    return schema.nodes.paragraph!.create(null, Fragment.fromArray(content))
  })
  return new Slice(Fragment.fromArray(paragraphs), 0, 0)
}

export function createSafePastePlugin() {
  return $prose(
    () =>
      new Plugin({
        key: new PluginKey('wordyful-safe-paste'),
        props: {
          handlePaste(view, event) {
            const clipboard = event.clipboardData
            if (!clipboard) return false
            const html = clipboard.getData('text/html')
            const plain = clipboard.getData('text/plain')
            let slice: Slice
            if (html) {
              const fragment = sanitizePastedHtml(html)
              slice = ProseDOMParser.fromSchema(view.state.schema).parseSlice(fragment)
              if (!slice.content.size && plain) slice = plainTextSlice(plain, view.state.schema)
            } else {
              slice = plainTextSlice(plain, view.state.schema)
            }
            if (!slice.content.size) return true
            event.preventDefault()
            view.dispatch(view.state.tr.replaceSelection(slice).scrollIntoView())
            return true
          },
        },
      }),
  )
}

/**
 * Refuses the browser's own undo and redo while something else has the focus. WebKit has one history
 * for the whole page, so it also sends them here from a text field or a button. The history plugin
 * would answer by changing the document, so this one has to come before it.
 */
export const historyGuard = $prose(
  () =>
    new Plugin({
      key: new PluginKey('wordyful-history-guard'),
      props: {
        handleDOMEvents: {
          beforeinput: (view, event) => {
            const { inputType } = event as InputEvent
            if (!inputType.startsWith('history') || view.hasFocus()) return false
            event.preventDefault()
            return true
          },
        },
      },
    }),
)

export function createObserverPlugin(callbacks: {
  onDocumentChange: (view: EditorView) => void
  onSelectionChange: (view: EditorView) => void
  /** The result of a command, or whether there can be one, may be another now. */
  onCommandStateChange: () => void
}) {
  // The editor and the browser only notice these changes after their event.
  const onInputChange = () => {
    window.setTimeout(callbacks.onCommandStateChange, 0)
    return false
  }
  return $prose(
    () =>
      new Plugin({
        key: new PluginKey('wordyful-editor-observer'),
        props: {
          handleDOMEvents: {
            focus: onInputChange,
            blur: onInputChange,
            compositionstart: onInputChange,
            compositionend: onInputChange,
          },
        },
        view: () => ({
          update(view, previousState) {
            const documentChanged = !view.state.doc.eq(previousState.doc)
            const selectionChanged = !view.state.selection.eq(previousState.selection)
            if (documentChanged) callbacks.onDocumentChange(view)
            if (documentChanged || selectionChanged) callbacks.onSelectionChange(view)
            // Without selected text, turning bold on or off only changes the stored marks.
            const marksChanged = view.state.storedMarks !== previousState.storedMarks
            if (documentChanged || selectionChanged || marksChanged)
              callbacks.onCommandStateChange()
          },
        }),
      }),
  )
}

export function createTypewriterPlugin(controller: TypewriterController) {
  return $prose(
    () =>
      new Plugin({
        key: new PluginKey('wordyful-typewriter'),
        props: {
          handleScrollToSelection() {
            return controller.handleScrollToSelection()
          },
          handleDOMEvents: {
            beforeinput: (_view, event) => {
              controller.onBeforeInput(event as InputEvent)
              return false
            },
            compositionstart: () => {
              controller.onCompositionStart()
              return false
            },
            compositionend: (view) => {
              controller.onCompositionEnd(view)
              return false
            },
            pointerdown: () => {
              controller.onPointerStart()
              return false
            },
            cut: () => {
              controller.onCut()
              return false
            },
            keydown: (_view, event) => {
              controller.onKeyDown(event)
              return false
            },
            keypress: (_view, event) => {
              controller.onKeyPress(event)
              return false
            },
          },
        },
        view: (view) => {
          controller.attach(view)
          return {
            update: (updatedView, previousState) => controller.update(updatedView, previousState),
            destroy: () => controller.detach(),
          }
        },
      }),
  )
}

export function createCaretPlugin(caret: DrawnCaret) {
  return $prose(
    () =>
      new Plugin({
        key: new PluginKey('wordyful-caret'),
        props: {
          handleDOMEvents: {
            keydown: (_view, event) => {
              caret.onKeyDown(event)
              return false
            },
            mousedown: (_view, event) => {
              caret.onPointerDown(event)
              return false
            },
            focus: () => {
              caret.onFocusChange()
              return false
            },
            blur: () => {
              caret.onFocusChange()
              return false
            },
            compositionstart: () => {
              caret.onCompositionStart()
              return false
            },
            compositionend: () => {
              caret.onCompositionEnd()
              return false
            },
          },
        },
        view: (view) => {
          caret.attach(view)
          return {
            update: (updatedView, previousState) => caret.update(updatedView, previousState),
            destroy: () => caret.detach(),
          }
        },
      }),
  )
}

export const editingKeymap = $useKeymap('wordyfulEditing', {
  BackwardDelete: {
    shortcuts: 'Backspace',
    priority: 100,
    command: (ctx) => (state, dispatch) => {
      const selection = state.selection
      if (!(selection instanceof TextSelection) || !selection.$cursor) return false
      const { $cursor } = selection
      const paragraphType = paragraphSchema.type(ctx)
      const headingType = headingSchema.type(ctx)
      const isDeletableTextblock = (node: ProseNode) =>
        node.type === paragraphType || node.type === headingType
      if (!isDeletableTextblock($cursor.parent) || $cursor.parentOffset !== 0) return false

      const containerDepth = $cursor.depth - 1
      const blockIndex = $cursor.index(containerDepth)
      const previousBlock =
        blockIndex > 0 ? $cursor.node(containerDepth).child(blockIndex - 1) : undefined
      const currentIsEmpty = $cursor.parent.content.size === 0
      const previousIsEmpty =
        previousBlock !== undefined &&
        isDeletableTextblock(previousBlock) &&
        previousBlock.content.size === 0
      if (!currentIsEmpty && !previousIsEmpty) return false

      const currentStart = $cursor.before()
      if (previousIsEmpty) {
        dispatch?.(
          state.tr.delete(currentStart - previousBlock.nodeSize, currentStart).scrollIntoView(),
        )
        return true
      }
      if (!previousBlock) return false

      const transaction = state.tr.delete(currentStart, $cursor.after())
      transaction.setSelection(
        Selection.near(
          transaction.doc.resolve(Math.min(currentStart, transaction.doc.content.size)),
          -1,
        ),
      )
      dispatch?.(transaction.scrollIntoView())
      return true
    },
  },
})

function editableView(ctx: Ctx): EditorView | undefined {
  const view = ctx.get(editorViewCtx)
  return view.composing || !view.editable ? undefined : view
}

function callMarkCommand(ctx: Ctx, type: MarkCommand['type']) {
  return () => {
    const view = editableView(ctx)
    return view !== undefined && runMarkCommand(view, { type })
  }
}

function callBlockCommand(ctx: Ctx, command: BlockCommand) {
  return () => {
    const view = editableView(ctx)
    return view !== undefined && runBlockCommand(view, command)
  }
}

export const formattingKeymap = $useKeymap('wordyfulFormatting', {
  Bold: {
    shortcuts: 'Mod-b',
    command: (ctx) => callMarkCommand(ctx, 'toggle-strong'),
  },
  Italic: {
    shortcuts: 'Mod-i',
    command: (ctx) => callMarkCommand(ctx, 'toggle-emphasis'),
  },
  InlineCode: {
    shortcuts: 'Mod-e',
    command: (ctx) => callMarkCommand(ctx, 'toggle-inline-code'),
  },
  OrderedList: {
    shortcuts: 'Mod-Shift-7',
    command: (ctx) => callBlockCommand(ctx, { type: 'toggle-ordered-list' }),
  },
  BulletList: {
    shortcuts: 'Mod-Shift-8',
    command: (ctx) => callBlockCommand(ctx, { type: 'toggle-bullet-list' }),
  },
  Paragraph: {
    shortcuts: 'Mod-Alt-0',
    command: (ctx) => callBlockCommand(ctx, { type: 'set-block', block: 'paragraph' }),
  },
  Heading1: {
    shortcuts: 'Mod-Alt-1',
    command: (ctx) => callBlockCommand(ctx, { type: 'set-block', block: 'heading', level: 1 }),
  },
  Heading2: {
    shortcuts: 'Mod-Alt-2',
    command: (ctx) => callBlockCommand(ctx, { type: 'set-block', block: 'heading', level: 2 }),
  },
  Heading3: {
    shortcuts: 'Mod-Alt-3',
    command: (ctx) => callBlockCommand(ctx, { type: 'set-block', block: 'heading', level: 3 }),
  },
})

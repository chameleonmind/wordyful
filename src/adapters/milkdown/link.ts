import { Plugin, PluginKey } from '@milkdown/kit/prose/state'
import { Decoration, DecorationSet } from '@milkdown/kit/prose/view'
import { $prose, $useKeymap } from '@milkdown/kit/utils'

import { markState, withoutOuterSpaces } from './marks'

import type { Mark, MarkType } from '@milkdown/kit/prose/model'
import type { EditorState, Selection } from '@milkdown/kit/prose/state'
import type { EditorView } from '@milkdown/kit/prose/view'
import type { FormattingState } from '../../domain/contracts'

/** The text a link command changes. */
export interface LinkTarget {
  from: number
  to: number
  /** The link this text has now. When it has several, the first. */
  link?: Mark
}

/** The link that contains the whole selection. A caret right before or after a link counts too. */
function linkAround(selection: Selection, type: MarkType): LinkTarget | undefined {
  const { $from, $to, from, to } = selection
  if (!$from.sameParent($to)) return undefined
  // A link that is partly bold, for example, is several nodes with the same link mark.
  let current: LinkTarget | undefined
  let found: LinkTarget | undefined
  $from.parent.forEach((node, offset) => {
    const start = $from.start() + offset
    const end = start + node.nodeSize
    const link = type.isInSet(node.marks)
    if (!link) current = undefined
    else current = { from: current?.link?.eq(link) ? current.from : start, to: end, link }
    if (current && current.from <= from && to <= current.to) found = current
  })
  return found
}

/**
 * All of the link the selection is in, or else the selected text without the spaces around it.
 * Undefined where there is nothing to link, as at a caret in plain text or in a code block.
 */
export function linkTarget(state: EditorState): LinkTarget | undefined {
  const { doc, schema, selection } = state
  const type = schema.marks.link!
  const surrounding = linkAround(selection, type)
  if (surrounding || selection.empty) return surrounding

  const { from, to } = withoutOuterSpaces(selection)
  let linkable = false
  let link: Mark | undefined
  doc.nodesBetween(from, to, (node, _position, parent) => {
    if (!node.isText || !parent?.type.allowsMarkType(type)) return
    linkable = true
    link ??= type.isInSet(node.marks)
  })
  return linkable ? { from, to, link } : undefined
}

/** Which of the selected text is linked, or whether a link command would change the link at the caret. */
export function linkState(state: EditorState): FormattingState {
  if (!state.selection.empty) return markState(state, state.schema.marks.link!)
  return linkTarget(state) ? 'active' : 'inactive'
}

/** `requestLink` returns whether there is anything to link. */
export function createLinkKeymap(requestLink: () => boolean) {
  return $useKeymap('wordyfulLink', {
    Link: { shortcuts: 'Mod-k', command: () => requestLink },
  })
}

const highlightKey = new PluginKey<LinkTarget | null>('wordyful-link-highlight')

/** Marks the text while its destination is entered, because the selection is not drawn then. */
export function createLinkHighlightPlugin() {
  return $prose(
    () =>
      new Plugin<LinkTarget | null>({
        key: highlightKey,
        state: {
          init: () => null,
          apply(transaction, highlighted) {
            const next = transaction.getMeta(highlightKey) as LinkTarget | null | undefined
            if (next !== undefined) return next
            return transaction.docChanged ? null : highlighted
          },
        },
        props: {
          decorations(state) {
            const target = highlightKey.getState(state)
            if (!target) return null
            return DecorationSet.create(state.doc, [
              Decoration.inline(target.from, target.to, { class: 'link-target' }),
            ])
          },
        },
      }),
  )
}

export function highlightLink(view: EditorView, target: LinkTarget | null): void {
  view.dispatch(view.state.tr.setMeta(highlightKey, target))
}

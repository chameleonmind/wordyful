import { notApplicable } from './blocks'
import { asFormatting } from './selecting'

import type { Mark, MarkType, Node as ProseNode } from '@milkdown/kit/prose/model'
import type { EditorState, Selection } from '@milkdown/kit/prose/state'
import type { EditorView } from '@milkdown/kit/prose/view'
import type { MarkCommand, FormattingState } from '../../domain/contracts'

const notInCode = 'Text in a code block cannot be formatted.'

const markNames = {
  'toggle-strong': 'strong',
  'toggle-emphasis': 'emphasis',
  'toggle-inline-code': 'inlineCode',
} as const

const markTypeOf = (state: EditorState, command: MarkCommand): MarkType =>
  state.schema.marks[markNames[command.type]]!

/** The marks that text typed at the caret gets. */
const marksAtCaret = ({ storedMarks, selection }: EditorState): readonly Mark[] =>
  storedMarks ?? selection.$from.marks()

/**
 * The selected text that says whether a mark is on, and that a command has to change. Text in a
 * code block cannot have marks. Spaces only count if nothing else is selected, because the ones
 * around formatted text usually have no mark. Hard breaks never have one.
 */
function markableText({ doc, selection }: EditorState, type: MarkType): ProseNode[] {
  const { from, to } = selection
  const texts: ProseNode[] = []
  const spaces: ProseNode[] = []
  doc.nodesBetween(from, to, (node, position, parent) => {
    if (!node.isText || !parent?.type.allowsMarkType(type)) return
    const selected = node.text!.slice(Math.max(0, from - position), to - position)
    ;(selected.trim() ? texts : spaces).push(node)
  })
  return texts.length ? texts : spaces
}

/** Whether the selected text, or text typed at the caret, has a mark. */
export function markState(state: EditorState, type: MarkType): FormattingState {
  if (state.selection.empty) return type.isInSet(marksAtCaret(state)) ? 'active' : 'inactive'
  const texts = markableText(state, type)
  const marked = texts.filter((text) => type.isInSet(text.marks))
  if (!marked.length) return 'inactive'
  return marked.length === texts.length ? 'active' : 'mixed'
}

/** Which of the selected text has the format of a command. */
export const markCommandState = (state: EditorState, command: MarkCommand): FormattingState =>
  markState(state, markTypeOf(state, command))

/** The ends of a selection without the spaces around its text, unless it has only spaces. */
export function withoutOuterSpaces({ $from, $to, from, to }: Selection): {
  from: number
  to: number
} {
  const leading = /^\s*/.exec($from.nodeAfter?.text ?? '')![0].length
  const trailing = /\s*$/.exec($to.nodeBefore?.text ?? '')![0].length
  return from + leading < to - trailing ? { from: from + leading, to: to - trailing } : { from, to }
}

/** Why no selected text, or text typed at the caret, can have a mark. Undefined if some can. */
export function markRefusal(state: EditorState, type: MarkType): string | undefined {
  const { doc, selection } = state
  const { $from, from, to, empty } = selection
  const fits = empty ? $from.parent.type.allowsMarkType(type) : markableText(state, type).length > 0
  if (fits) return undefined
  let inCode = false
  doc.nodesBetween(from, to, (node) => {
    inCode ||= node.isTextblock && !node.type.allowsMarkType(type)
  })
  return inCode ? notInCode : notApplicable
}

export const markCommandRefusal = (state: EditorState, command: MarkCommand): string | undefined =>
  markRefusal(state, markTypeOf(state, command))

/** Returns whether the command fits the selection. */
export function runMarkCommand(view: EditorView, command: MarkCommand): boolean {
  const { state } = view
  if (markCommandRefusal(state, command) !== undefined) return false
  const { tr, schema, selection } = state
  const type = markTypeOf(state, command)
  const on = markState(state, type) === 'active'
  // Inline code is literal, so it has no other marks.
  const isCode = type === schema.marks.inlineCode

  if (selection.empty) {
    if (on) tr.removeStoredMark(type)
    else if (isCode) tr.setStoredMarks([type.create()])
    else tr.addStoredMark(type.create())
  } else if (on) {
    tr.removeMark(selection.from, selection.to, type)
  } else {
    const { from, to } = isCode ? selection : withoutOuterSpaces(selection)
    if (isCode) tr.removeMark(from, to)
    tr.addMark(from, to, type.create())
  }
  view.dispatch(asFormatting(tr).scrollIntoView())
  return true
}

import { closeHistory } from '@milkdown/kit/prose/history'
import { NodeRange } from '@milkdown/kit/prose/model'
import { liftListItem, wrapRangeInList } from '@milkdown/kit/prose/schema-list'
import { EditorState, Selection, TextSelection } from '@milkdown/kit/prose/state'
import { findWrapping, liftTarget } from '@milkdown/kit/prose/transform'

import { asFormatting } from './selecting'

import type { Node as ProseNode, NodeType, ResolvedPos } from '@milkdown/kit/prose/model'
import type { Transaction } from '@milkdown/kit/prose/state'
import type { EditorView } from '@milkdown/kit/prose/view'
import type { BlockCommand, FormattingState } from '../../domain/contracts'

export const notApplicable = 'The command is not valid for this selection.'
const notInList =
  'A list item cannot be a heading, a quote or a code block. Turn the list off first.'
const notInPlaceOfText = 'A horizontal rule cannot replace selected text. Click where it should go.'
const notFromCode = 'A code block cannot be a list item. Turn it into a paragraph first.'

/** What a command would do: change the document, or nothing for a reason. */
type BlockChange = { reason: string } | { reason?: undefined; change: (tr: Transaction) => void }

/** A paragraph, heading or code block with selected text. */
interface SelectedBlock {
  node: ProseNode
  /** Right before the block. Its parent is the innermost quote or list item, or the document. */
  $pos: ResolvedPos
}

/** A quote or a list. */
interface Container {
  node: ProseNode
  from: number
  to: number
}

/** The controls ask about every command for the same state, and thousands of blocks can be selected. */
const knownBlocks = new WeakMap<EditorState, readonly SelectedBlock[]>()

function selectedBlocks(state: EditorState): readonly SelectedBlock[] {
  const known = knownBlocks.get(state)
  if (known) return known
  const { doc, selection } = state
  const { from, to } = selection
  const blocks: SelectedBlock[] = []
  doc.nodesBetween(from, to, (node, position) => {
    if (!node.isTextblock) return true
    // A selection that ends right before the text of a block has none of it.
    if (!blocks.length || position + 1 < to) blocks.push({ node, $pos: doc.resolve(position) })
    return false
  })
  knownBlocks.set(state, blocks)
  return blocks
}

const isInList = ({ $pos }: SelectedBlock) => $pos.parent.type.name === 'list_item'
const isInQuote = ({ $pos }: SelectedBlock) => $pos.parent.type.name === 'blockquote'
const isParagraph = ({ node }: SelectedBlock) => node.type.name === 'paragraph'
const isCode = ({ node }: SelectedBlock) => node.type.name === 'code_block'

/** Positions in the first and in the last of these blocks. */
function extent(blocks: readonly SelectedBlock[]): { from: number; to: number } {
  const last = blocks[blocks.length - 1]!
  return { from: blocks[0]!.$pos.pos + 1, to: last.$pos.pos + last.node.nodeSize - 1 }
}

/** The innermost quote or list around a block. */
function containerOf(block: SelectedBlock): Container | undefined {
  const { $pos } = block
  if ($pos.depth === 0) return undefined
  const depth = isInList(block) ? $pos.depth - 1 : $pos.depth
  return { node: $pos.node(depth), from: $pos.before(depth), to: $pos.after(depth) }
}

/** Whether a block has the style that this command gives it, by the rules of `commandState`. */
function hasStyle(block: SelectedBlock, command: BlockCommand): boolean {
  const { node, $pos } = block
  if (command.type !== 'set-block') {
    const list = command.type === 'toggle-bullet-list' ? 'bullet_list' : 'ordered_list'
    return isInList(block) && containerOf(block)!.node.type.name === list
  }
  switch (command.block) {
    case 'paragraph':
      return isParagraph(block) && $pos.depth === 0
    case 'heading':
      return node.type.name === 'heading' && node.attrs.level === command.level
    case 'blockquote':
      return isInQuote(block)
    case 'code':
      return isCode(block)
  }
}

/** The innermost quotes and lists around these blocks, each one once, in document order. */
function containersOf(blocks: readonly SelectedBlock[]): Container[] {
  const containers = new Map<number, Container>()
  for (const container of blocks.map(containerOf))
    if (container) containers.set(container.from, container)
  return [...containers.values()].sort((left, right) => left.from - right.from)
}

/** Takes the list items from `from` to `to` one level out. */
function liftItems(tr: Transaction, from: number, to: number) {
  const { doc } = tr
  const { list_item, blockquote } = doc.type.schema.nodes
  const selection = TextSelection.create(doc, from, to)
  const lifted = liftListItem(list_item!)(EditorState.create({ doc, selection }), (lift) =>
    lift.steps.forEach((step) => tr.step(step)),
  )
  if (lifted) return

  // The items are in another item, where a block follows that an item cannot start with. They stay
  // in that item, as paragraphs.
  const items = selection.$from.blockRange(
    selection.$to,
    (node) => node.type !== blockquote && node.firstChild?.type === list_item,
  )!
  let end = items.end
  for (let index = items.endIndex - 1; index >= items.startIndex; index -= 1) {
    const start = end - items.parent.child(index).nodeSize
    const content = new NodeRange(
      tr.doc.resolve(start + 1),
      tr.doc.resolve(end - 1),
      items.depth + 1,
    )
    tr.lift(content, liftTarget(content)!)
    end = start
  }
}

/** Takes the blocks from `from` to `to` out of the quote around them. */
function liftFromQuote(tr: Transaction, from: number, to: number) {
  const { blockquote } = tr.doc.type.schema.nodes
  const range = tr.doc
    .resolve(from)
    .blockRange(tr.doc.resolve(to), (node) => node.type === blockquote)!
  tr.lift(range, liftTarget(range)!)
}

/** Takes blocks one level out of their innermost quotes and lists. */
function lift(tr: Transaction, blocks: readonly SelectedBlock[]) {
  const outermost: Container[] = []
  let end = 0
  for (const container of containersOf(blocks)) {
    // What is in a quote or list that is lifted moves along with it, so that is one level already.
    if (container.from < end) continue
    outermost.push(container)
    end = container.to
  }

  for (const container of outermost.reverse()) {
    const inside = blocks.filter(({ $pos }) => container.from < $pos.pos && $pos.pos < container.to)
    const { from, to } = extent(inside)
    if (container.node.type.name === 'blockquote') liftFromQuote(tr, from, to)
    else liftItems(tr, from, to)
  }
}

/**
 * Groups blocks that follow each other in the same parent. With `acrossRules`, there can be
 * thematic breaks between them.
 */
function runsOf(blocks: readonly SelectedBlock[], acrossRules: boolean): SelectedBlock[][] {
  const runs: SelectedBlock[][] = []
  let previous: SelectedBlock | undefined
  for (const block of blocks) {
    const { $pos } = block
    let adjacent = previous?.$pos.start() === $pos.start()
    for (
      let index = (previous?.$pos.index() ?? 0) + 1;
      adjacent && index < $pos.index();
      index += 1
    )
      adjacent = acrossRules && $pos.parent.child(index).type.name === 'hr'
    if (adjacent) runs[runs.length - 1]!.push(block)
    else runs.push([block])
    previous = block
  }
  return runs
}

/** Whether a list goes on with the numbers of the one before it, or starts with the same one. */
function continuesNumbering(list: ProseNode, next: ProseNode): boolean {
  const { order } = list.attrs
  return next.attrs.order === order || next.attrs.order === order + list.childCount
}

/**
 * Joins a new quote, or a new or switched list, to those of its kind right next to it. Taking a
 * block out of the middle of one splits it, and this makes it whole again.
 */
function joinNeighbors(tr: Transaction, position: number) {
  let start = position
  let node = tr.doc.nodeAt(start)!
  const previous = tr.doc.resolve(start).nodeBefore
  if (previous?.type === node.type) {
    tr.join(start)
    start -= previous.nodeSize
    node = tr.doc.nodeAt(start)!
  }
  const end = start + node.nodeSize
  const next = tr.doc.resolve(end).nodeAfter
  if (next?.type !== node.type) return
  // A list that starts with a number of its own keeps it.
  if (node.type.name === 'ordered_list' && !continuesNumbering(node, next)) return
  tr.join(end)
}

/**
 * Makes the items say which kind of list they are in. Milkdown turns a bullet list into an ordered
 * one if its first item says so.
 */
function labelItems(tr: Transaction, from: number, to: number) {
  tr.doc.nodesBetween(from, to, (list, position) => {
    const ordered = list.type.name === 'ordered_list'
    if (!ordered && list.type.name !== 'bullet_list') return
    const listType = ordered ? 'ordered' : 'bullet'
    list.forEach((item, offset, index) => {
      const label = ordered ? `${list.attrs.order + index}.` : '•'
      const itemPosition = position + 1 + offset
      if (item.attrs.listType !== listType) tr.setNodeAttribute(itemPosition, 'listType', listType)
      if (item.attrs.label !== label) tr.setNodeAttribute(itemPosition, 'label', label)
    })
  })
}

/**
 * Where the items around these blocks have an empty paragraph that only stands in front of another
 * block, because an item has to start with a paragraph. The last one comes first.
 */
function placeholdersOf(blocks: readonly SelectedBlock[]): number[] {
  const positions = new Set<number>()
  for (const { $pos } of blocks)
    for (let depth = $pos.depth; depth > 0; depth -= 1) {
      const node = $pos.node(depth)
      if (node.type.name !== 'list_item' || $pos.index(depth) === 0) continue
      const first = node.firstChild!
      if (first.type.name === 'paragraph' && !first.content.size)
        positions.add($pos.start(depth) + 1)
    }
  return [...positions].sort((left, right) => right - left)
}

/** Removes the placeholders that are out of their list, or in front of a paragraph, by now. */
function removePlaceholders(tr: Transaction, positions: number[]) {
  for (const position of positions) {
    const $inside = tr.doc.resolve(tr.mapping.map(position))
    const container = $inside.node(-1)
    const next = container.maybeChild($inside.index(-1) + 1)
    if (container.type.name !== 'list_item' || next?.type.name === 'paragraph')
      tr.delete($inside.before(), $inside.after())
  }
}

function makeList(tr: Transaction, blocks: readonly SelectedBlock[], type: NodeType) {
  const { paragraph } = type.schema.nodes
  const switches = containersOf(blocks.filter(isInList))
    .filter(({ node }) => node.type !== type)
    .map(({ node, from }) => ({
      position: from,
      change: () => tr.setNodeMarkup(from, type, { spread: node.attrs.spread }),
    }))
  const outside = blocks.filter((block) => !isInList(block))
  const wraps = runsOf(outside, false).map((run) => {
    const { from, to } = extent(run)
    const change = () => {
      tr.setBlockType(from, to, paragraph!)
      wrapRangeInList(tr, tr.doc.resolve(from).blockRange(tr.doc.resolve(to))!, type)
    }
    return { position: from - 1, change }
  })

  // From the last to the first, because each one moves what comes after it.
  const lists = [...switches, ...wraps].sort((left, right) => right.position - left.position)
  for (const { position, change } of lists) {
    change()
    joinNeighbors(tr, position)
  }
}

function makeQuote(tr: Transaction, blocks: readonly SelectedBlock[], type: NodeType) {
  const outside = blocks.filter((block) => !isInQuote(block))
  for (const run of runsOf(outside, true).reverse()) {
    const { from, to } = extent(run)
    const range = tr.doc.resolve(from).blockRange(tr.doc.resolve(to))!
    tr.wrap(range, findWrapping(range, type)!)
    joinNeighbors(tr, from - 1)
  }
}

function makeParagraphs(tr: Transaction, blocks: readonly SelectedBlock[]) {
  const { from, to } = extent(blocks)
  tr.setBlockType(from, to, tr.doc.type.schema.nodes.paragraph!)
  // A heading or code block has lost a style with that, so what is around it stays.
  const styled = new Set(
    blocks.filter((block) => !isParagraph(block)).map((block) => containerOf(block)?.from),
  )
  lift(
    tr,
    blocks.filter((block) => !styled.has(containerOf(block)?.from)),
  )
}

function planChange(state: EditorState, command: BlockCommand): BlockChange {
  const { nodes } = state.schema
  const blocks = selectedBlocks(state)
  if (!blocks.length) return { reason: notApplicable }

  if (command.type !== 'set-block') {
    if (blocks.every((block) => hasStyle(block, command)))
      return { change: (tr) => lift(tr, blocks) }
    if (blocks.some((block) => isCode(block) && !isInList(block))) return { reason: notFromCode }
    const type = nodes[command.type === 'toggle-bullet-list' ? 'bullet_list' : 'ordered_list']!
    return { change: (tr) => makeList(tr, blocks, type) }
  }

  if (command.block === 'paragraph') return { change: (tr) => makeParagraphs(tr, blocks) }
  if (blocks.every((block) => hasStyle(block, command)))
    return { change: (tr) => command.block === 'blockquote' && lift(tr, blocks) }
  if (blocks.some(isInList)) return { reason: notInList }
  if (command.block === 'blockquote')
    return { change: (tr) => makeQuote(tr, blocks, nodes.blockquote!) }

  const { from, to } = extent(blocks)
  if (command.block === 'code') {
    const type = nodes.code_block!
    // A block of code stays what it is, with its language.
    const attrs = (node: ProseNode) => (node.type === type ? node.attrs : {})
    return { change: (tr) => tr.setBlockType(from, to, type, attrs) }
  }
  const { level } = command
  if (!level || level < 1 || level > 3) return { reason: notApplicable }
  const type = nodes.heading!
  const attrs = (node: ProseNode) => ({ ...(node.type === type ? node.attrs : {}), level })
  return { change: (tr) => tr.setBlockType(from, to, type, attrs) }
}

/** Which of the selected text has the style of a command. */
export function blockCommandState(state: EditorState, command: BlockCommand): FormattingState {
  const blocks = selectedBlocks(state)
  const styled = blocks.filter((block) => hasStyle(block, command))
  if (!styled.length) return 'inactive'
  return styled.length === blocks.length ? 'active' : 'mixed'
}

/** Why a command does not fit the selected text. Undefined if it does. */
export function blockCommandRefusal(state: EditorState, command: BlockCommand): string | undefined {
  return planChange(state, command).reason
}

/**
 * Makes the change as one step to undo. Returns whether the command fits the selected text, which
 * it also does when the text already has the style and nothing changes.
 */
export function runBlockCommand(view: EditorView, command: BlockCommand): boolean {
  const { state } = view
  const plan = planChange(state, command)
  if (plan.reason !== undefined) return false
  const { tr } = state
  const blocks = selectedBlocks(state)
  const { from, to } = extent(blocks)
  plan.change(tr)
  removePlaceholders(tr, placeholdersOf(blocks))
  labelItems(tr, tr.mapping.map(from), tr.mapping.map(to))
  if (tr.docChanged) view.dispatch(asFormatting(closeHistory(tr)).scrollIntoView())
  return true
}

/** Why a horizontal rule cannot be inserted. Selected text would be lost. */
export function horizontalRuleRefusal(state: EditorState): string | undefined {
  if (state.selection.empty) return undefined
  return selectedBlocks(state).some(({ node }) => node.content.size) ? notInPlaceOfText : undefined
}

/**
 * Puts a thematic break where the caret is, and the caret in the text after it. At the end of what
 * it is in, it adds a paragraph to go on in.
 */
export function insertThematicBreak(view: EditorView) {
  const { tr, schema } = view.state
  const { hr, paragraph } = schema.nodes
  tr.replaceSelectionWith(hr!.create())
  const { maps } = tr.mapping
  let end = 0
  maps[maps.length - 1]!.forEach((_from, _to, _newFrom, newTo) => (end = newTo))
  const $end = tr.doc.resolve(end)
  let selection =
    $end.parent.isTextblock || $end.nodeAfter ? Selection.findFrom($end, 1, true) : null
  if (!selection) {
    tr.insert(end, paragraph!.create())
    selection = TextSelection.create(tr.doc, end + 1)
  }
  view.dispatch(closeHistory(tr.setSelection(selection)).scrollIntoView())
}

import { isPortableName } from './entry-names'
import { parseNormalizedAst } from './markdown'

import type { NormalizedMarkdownNode } from './markdown'

export interface AutomaticName {
  /** Without the extension. */
  name: string
  /** The opening is complete, so the name stays the same if the writer goes on typing after it. */
  complete: boolean
}

interface Line {
  text: string
  heading: boolean
}

interface Word {
  start: number
  /** Marks right after the word, such as a comma, belong to it. */
  end: number
}

const maxWords = 8
const maxCharacters = 60

/** Ends a sentence or a part of it. Full-width marks have no space after them. */
const stops = /[.!?;:…](?=\s|$)|[。！？]/gu

/** Scripts without spaces between words. */
const unspaced =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u

const segmenter = new Intl.Segmenter('en', { granularity: 'word' })

/** The temporary name of every new document, before it is numbered. */
export const temporaryName = 'Untitled'

/** The file name for the nth attempt: `Untitled.md`, `Untitled-01.md`, `Untitled-02.md`. */
export function numberedName(name: string, number: number): string {
  return number === 0 ? `${name}.md` : `${name}-${String(number).padStart(2, '0')}.md`
}

/**
 * The name that the opening words of the text give a document, or undefined if there are none.
 * `endsInEmptyBlock` comes from the editor, because Markdown does not show an empty last block.
 */
export function automaticName(
  markdown: string,
  endsInEmptyBlock: boolean,
): AutomaticName | undefined {
  const lines = linesOf(parseNormalizedAst(markdown))
  for (const [index, line] of lines.entries()) {
    const opening = line.heading ? { text: line.text, complete: false } : openingOf(line.text)
    const { name, shortened } = shorten(portable(opening.text))
    if (wordsOf(name).length === 0 || !isPortableName(name)) continue
    const ended = index < lines.length - 1 || endsInEmptyBlock
    return { name, complete: opening.complete || shortened || ended }
  }
  return undefined
}

/** Every block as a line of its own, except that a line break also ends one outside a heading. */
function linesOf(node: NormalizedMarkdownNode): Line[] {
  switch (node.type) {
    case 'heading':
      return [{ text: textOf(node), heading: true }]
    case 'paragraph':
    case 'code':
      return textOf(node)
        .split('\n')
        .map((text) => ({ text, heading: false }))
    case 'thematicBreak':
      return [{ text: '', heading: false }]
    default:
      return (node.children ?? []).flatMap(linesOf)
  }
}

function textOf(node: NormalizedMarkdownNode): string {
  if (node.type === 'break') return '\n'
  // In Markdown a new line without a line break is only a space.
  if (node.type === 'text') return (node.value ?? '').replace(/\n/gu, ' ')
  return node.value ?? (node.children ?? []).map(textOf).join('')
}

/** The text up to its first stop, or its first words. A stop after a single word does not count. */
function openingOf(text: string): { text: string; complete: boolean } {
  const words = wordsOf(text)
  for (const { index } of text.matchAll(stops)) {
    const count = words.filter(({ start }) => start < index).length
    if (count > maxWords) break
    if (count > 1) return { text: text.slice(0, index), complete: true }
  }
  // The last word may go on until something follows it.
  const end = words[maxWords - 1]?.end
  if (end === undefined || end === text.length) return { text, complete: false }
  return { text: cutAt(text, end), complete: true }
}

/** What is between spaces is one word, except in scripts that have none. */
function wordsOf(text: string): Word[] {
  const words: Word[] = []
  let goesOn = false
  for (const { segment, index } of segmenter.segment(text)) {
    const end = index + segment.length
    const isWord = /[\p{L}\p{N}]/u.test(segment)
    if (/\s/u.test(segment)) goesOn = false
    else if (goesOn && !unspaced.test(segment)) words[words.length - 1]!.end = end
    else if (isWord) {
      words.push({ start: index, end })
      goesOn = !unspaced.test(segment)
    }
  }
  return words
}

/** Replaces or drops what the name of a file cannot contain. */
function portable(text: string): string {
  return trimmed(
    text
      .normalize('NFC')
      .replace(/:(?=\s)/gu, ' - ')
      .replace(/[\\/]/gu, '-')
      .replace(/\s/gu, ' ')
      .replace(/[:*?"<>|\p{Cc}]/gu, '')
      .replace(/ +/gu, ' '),
  )
}

function trimmed(name: string): string {
  return name.replace(/^[. ]+|[. ]+$/gu, '')
}

function shorten(name: string): { name: string; shortened: boolean } {
  const characters = [...name]
  if (characters.length <= maxCharacters) return { name, shortened: false }
  const room = characters.slice(0, maxCharacters).join('').length
  const fitting = wordsOf(name).filter(({ end }) => end <= room)
  const end = fitting[fitting.length - 1]?.end ?? room
  return { name: trimmed(cutAt(name, end)), shortened: true }
}

/** Without the comma or dash that the left out words followed. */
function cutAt(text: string, end: number): string {
  return text.slice(0, end).replace(/[\s,–—-]+$/u, '')
}

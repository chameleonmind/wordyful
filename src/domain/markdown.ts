import remarkDirective from 'remark-directive'
import remarkGfm from 'remark-gfm'
import remarkMath from 'remark-math'
import remarkParse from 'remark-parse'
import { unified } from 'unified'

export type UnsupportedCategory =
  | 'invalid-utf8'
  | 'malformed-frontmatter'
  | 'mixed-line-endings'
  | 'heading-level'
  | 'images'
  | 'reference-links'
  | 'task-lists'
  | 'tables'
  | 'strikethrough'
  | 'footnotes'
  | 'raw-html'
  | 'indented-code'
  | 'definition-lists'
  | 'math'
  | 'directives'
  | 'custom-containers'
  | 'unknown-syntax'
  | 'editor-failure'

export interface SourcePosition {
  line: number
  column: number
  offset?: number
}

export interface MarkdownDiagnostic {
  category: UnsupportedCategory
  message: string
  position?: SourcePosition
}

type MarkdownNode = {
  type: string
  value?: string
  depth?: number
  ordered?: boolean
  start?: number | null
  checked?: boolean | null
  url?: string
  title?: string | null
  lang?: string | null
  meta?: string | null
  children?: MarkdownNode[]
  position?: {
    start: SourcePosition
    end: SourcePosition
  }
}

export type NormalizedMarkdownNode = {
  type: string
  value?: string
  depth?: number
  ordered?: boolean
  start?: number
  url?: string
  title?: string
  language?: string
  meta?: string
  children?: NormalizedMarkdownNode[]
}

export interface MarkdownEnvelope {
  prefix: Uint8Array
  lineEnding: '\n' | '\r\n'
  hasBom: boolean
  hasFrontmatter: boolean
}

export type PreparedDocument =
  | {
      mode: 'editable'
      source: string
      body: string
      normalizedAst: NormalizedMarkdownNode
      envelope: MarkdownEnvelope
      byteHash: string
    }
  | {
      mode: 'read-only-unsupported'
      source?: string
      diagnostics: MarkdownDiagnostic[]
      byteHash: string
    }

const utf8Decoder = new TextDecoder('utf-8', { fatal: true })
const utf8Encoder = new TextEncoder()
const strictProcessor = unified().use(remarkParse)
const extensionProcessor = unified()
  .use(remarkParse)
  .use(remarkGfm, { singleTilde: false })
  .use(remarkMath)
  .use(remarkDirective)

const allowedStrictNodes = new Set([
  'root',
  'paragraph',
  'text',
  'heading',
  'strong',
  'emphasis',
  'link',
  'blockquote',
  'list',
  'listItem',
  'inlineCode',
  'code',
  'thematicBreak',
  'break',
])

const messages: Record<UnsupportedCategory, string> = {
  'invalid-utf8': 'This file is not valid UTF-8.',
  'malformed-frontmatter': 'The YAML frontmatter has no closing delimiter.',
  'mixed-line-endings': 'Mixed line endings cannot be preserved safely.',
  'heading-level': 'Headings below level 3 are not editable yet.',
  images: 'Images are not editable yet.',
  'reference-links': 'Reference-style links are not editable yet.',
  'task-lists': 'Task lists are not editable yet.',
  tables: 'Tables are not editable yet.',
  strikethrough: 'Strikethrough is not editable yet.',
  footnotes: 'Footnotes are not editable yet.',
  'raw-html': 'Raw HTML is not editable.',
  'indented-code': 'Indented code blocks are not editable; use fenced code.',
  'definition-lists': 'Definition lists are not editable yet.',
  math: 'Math syntax is not editable yet.',
  directives: 'Markdown directives are not editable yet.',
  'custom-containers': 'Custom containers are not editable yet.',
  'unknown-syntax': 'This file contains syntax outside the supported Markdown model.',
  'editor-failure': 'The editor could not load this document, so it is shown as plain text.',
}

function diagnostic(category: UnsupportedCategory, position?: SourcePosition): MarkdownDiagnostic {
  return { category, message: messages[category], position }
}

function walk(node: MarkdownNode, visit: (node: MarkdownNode) => void) {
  visit(node)
  node.children?.forEach((child) => walk(child, visit))
}

function positionOf(node: MarkdownNode): SourcePosition | undefined {
  return node.position?.start
}

/** A fenced block starts at its fence, wherever it is nested. An indented one starts with whitespace. */
function isFencedCode(node: MarkdownNode, body: string): boolean {
  const start = node.position?.start.offset
  if (start === undefined) return false
  return body.startsWith('```', start) || body.startsWith('~~~', start)
}

function addUnique(
  target: Map<UnsupportedCategory, MarkdownDiagnostic>,
  category: UnsupportedCategory,
  position?: SourcePosition,
) {
  if (!target.has(category)) target.set(category, diagnostic(category, position))
}

function detectUnsupported(
  body: string,
  strictAst: MarkdownNode,
  extendedAst: MarkdownNode,
): MarkdownDiagnostic[] {
  const found = new Map<UnsupportedCategory, MarkdownDiagnostic>()

  walk(strictAst, (node) => {
    if (!allowedStrictNodes.has(node.type)) {
      const category =
        node.type === 'image' || node.type === 'imageReference'
          ? 'images'
          : node.type === 'definition' || node.type === 'linkReference'
            ? 'reference-links'
            : node.type === 'html'
              ? 'raw-html'
              : 'unknown-syntax'
      addUnique(found, category, positionOf(node))
    }

    if (node.type === 'heading' && (node.depth ?? 0) > 3)
      addUnique(found, 'heading-level', positionOf(node))

    if (node.type === 'code' && !isFencedCode(node, body))
      addUnique(found, 'indented-code', positionOf(node))
  })

  walk(extendedAst, (node) => {
    if (node.type === 'table') addUnique(found, 'tables', positionOf(node))
    if (node.type === 'delete') addUnique(found, 'strikethrough', positionOf(node))
    if (node.type === 'listItem' && typeof node.checked === 'boolean')
      addUnique(found, 'task-lists', positionOf(node))
    if (node.type.startsWith('footnote')) addUnique(found, 'footnotes', positionOf(node))
    if (node.type === 'math' || node.type === 'inlineMath')
      addUnique(found, 'math', positionOf(node))
    if (node.type.endsWith('Directive')) {
      addUnique(found, 'directives', positionOf(node))
      if (node.type === 'containerDirective')
        addUnique(found, 'custom-containers', positionOf(node))
    }
  })

  const definitionList = /^(?!\s)([^\n]+)\n[ \t]*:[ \t]+\S/gm.exec(maskCodeRanges(body, strictAst))
  if (definitionList) {
    const prefix = body.slice(0, definitionList.index)
    addUnique(found, 'definition-lists', {
      line: prefix.split('\n').length,
      column: 1,
      offset: definitionList.index,
    })
  }

  return [...found.values()]
}

function maskCodeRanges(source: string, tree: MarkdownNode): string {
  const chars = source.split('')
  walk(tree, (node) => {
    if (
      (node.type !== 'code' && node.type !== 'inlineCode') ||
      node.position?.start.offset === undefined ||
      node.position.end.offset === undefined
    )
      return
    for (let index = node.position.start.offset; index < node.position.end.offset; index++) {
      if (chars[index] !== '\n' && chars[index] !== '\r') chars[index] = ' '
    }
  })
  return chars.join('')
}

function normalize(node: MarkdownNode): NormalizedMarkdownNode {
  const result: NormalizedMarkdownNode = { type: node.type }
  if (node.value !== undefined) result.value = node.value
  if (node.depth !== undefined) result.depth = node.depth
  if (node.type === 'list') {
    result.ordered = Boolean(node.ordered)
    if (node.ordered) result.start = node.start ?? 1
  }
  if (node.type === 'link') {
    result.url = node.url ?? ''
    if (node.title) result.title = node.title
  }
  if (node.type === 'code') {
    result.language = node.lang ?? ''
    result.meta = node.meta ?? ''
  }
  if (node.children) result.children = node.children.map(normalize)
  return result
}

function detectLineEnding(
  body: string,
  prefixSource: string,
): { lineEnding: '\n' | '\r\n'; mixed: boolean } {
  const crlfCount = (body.match(/\r\n/g) ?? []).length
  const withoutCrlf = body.replace(/\r\n/g, '')
  const lfCount = (withoutCrlf.match(/\n/g) ?? []).length
  const bareCrCount = (withoutCrlf.match(/\r/g) ?? []).length
  const mixed = bareCrCount > 0 || (crlfCount > 0 && lfCount > 0)

  if (crlfCount > 0 && lfCount === 0 && bareCrCount === 0) return { lineEnding: '\r\n', mixed }
  if (crlfCount === 0 && lfCount === 0 && prefixSource.includes('\r\n'))
    return { lineEnding: '\r\n', mixed }
  return { lineEnding: '\n', mixed }
}

function splitEnvelope(bytes: Uint8Array):
  | {
      ok: true
      source: string
      body: string
      envelope: MarkdownEnvelope
      mixed: boolean
    }
  | { ok: false; category: 'invalid-utf8' | 'malformed-frontmatter' } {
  const hasBom = bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf
  const bomLength = hasBom ? 3 : 0
  let source: string
  try {
    source = utf8Decoder.decode(bytes.slice(bomLength))
  } catch {
    return { ok: false, category: 'invalid-utf8' }
  }

  let bodyStart = 0
  let hasFrontmatter = false
  const opening = /^---(?:\r\n|\n|$)/.exec(source)
  if (opening) {
    hasFrontmatter = true
    let cursor = opening[0].length
    let closed = false
    while (cursor <= source.length) {
      const nextNewline = source.indexOf('\n', cursor)
      const lineEnd = nextNewline === -1 ? source.length : nextNewline
      const rawLine = source.slice(cursor, lineEnd).replace(/\r$/, '')
      if (rawLine === '---' || rawLine === '...') {
        bodyStart = nextNewline === -1 ? lineEnd : nextNewline + 1
        closed = true
        break
      }
      if (nextNewline === -1) break
      cursor = nextNewline + 1
    }
    if (!closed) return { ok: false, category: 'malformed-frontmatter' }
  }

  const prefixLength = bomLength + utf8Encoder.encode(source.slice(0, bodyStart)).byteLength
  const bodySource = source.slice(bodyStart)
  const lineEnding = detectLineEnding(bodySource, source.slice(0, bodyStart))

  return {
    ok: true,
    source,
    body: bodySource.replace(/\r\n/g, '\n'),
    envelope: {
      prefix: bytes.slice(0, prefixLength),
      lineEnding: lineEnding.lineEnding,
      hasBom,
      hasFrontmatter,
    },
    mixed: lineEnding.mixed,
  }
}

export async function hashBytes(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes.slice().buffer)
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('')
}

export async function prepareDocument(bytes: Uint8Array): Promise<PreparedDocument> {
  const byteHash = await hashBytes(bytes)
  const split = splitEnvelope(bytes)
  if (!split.ok) {
    return {
      mode: 'read-only-unsupported',
      diagnostics: [diagnostic(split.category)],
      byteHash,
    }
  }

  if (split.mixed) {
    return {
      mode: 'read-only-unsupported',
      source: split.source,
      diagnostics: [diagnostic('mixed-line-endings')],
      byteHash,
    }
  }

  let strictAst: MarkdownNode
  let extendedAst: MarkdownNode
  try {
    strictAst = strictProcessor.parse(split.body) as MarkdownNode
    extendedAst = extensionProcessor.parse(split.body) as MarkdownNode
  } catch {
    return {
      mode: 'read-only-unsupported',
      source: split.source,
      diagnostics: [diagnostic('unknown-syntax')],
      byteHash,
    }
  }

  const diagnostics = detectUnsupported(split.body, strictAst, extendedAst)
  if (diagnostics.length > 0) {
    return {
      mode: 'read-only-unsupported',
      source: split.source,
      diagnostics,
      byteHash,
    }
  }

  return {
    mode: 'editable',
    source: split.source,
    body: split.body,
    normalizedAst: normalize(strictAst),
    envelope: split.envelope,
    byteHash,
  }
}

/** The read-only form of a document that is supported, but that the editor failed to load. */
export function protectAfterEditorFailure(
  prepared: Extract<PreparedDocument, { mode: 'editable' }>,
): PreparedDocument {
  return {
    mode: 'read-only-unsupported',
    source: prepared.source,
    diagnostics: [diagnostic('editor-failure')],
    byteHash: prepared.byteHash,
  }
}

export function reassembleDocument(bodyMarkdown: string, envelope: MarkdownEnvelope): Uint8Array {
  const lfBody = bodyMarkdown.replace(/\r\n?/g, '\n')
  const body = envelope.lineEnding === '\r\n' ? lfBody.replace(/\n/g, '\r\n') : lfBody
  const bodyBytes = utf8Encoder.encode(body)
  const result = new Uint8Array(envelope.prefix.length + bodyBytes.length)
  result.set(envelope.prefix)
  result.set(bodyBytes, envelope.prefix.length)
  return result
}

/** The text after the BOM and frontmatter, with the line endings the document has on disk. */
export function decodeBody(bytes: Uint8Array, envelope: MarkdownEnvelope): string {
  return utf8Decoder.decode(bytes.subarray(envelope.prefix.length))
}

export function parseNormalizedAst(markdown: string): NormalizedMarkdownNode {
  return normalize(strictProcessor.parse(markdown) as MarkdownNode)
}

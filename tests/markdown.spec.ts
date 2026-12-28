import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { describe, expect, it } from 'vitest'

import {
  hashBytes,
  parseNormalizedAst,
  prepareDocument,
  reassembleDocument,
} from '../src/domain/markdown'
import { sampleFixtures } from '../src/adapters/in-memory/fixtures'

const encode = (source: string) => new TextEncoder().encode(source)
const decode = (bytes: Uint8Array) => new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes)
const fixture = (name: string) =>
  new Uint8Array(readFileSync(resolve('tests/fixtures/markdown', name)))

describe('Markdown envelope', () => {
  it('preserves a BOM, CRLF frontmatter, and arbitrary YAML bytes', async () => {
    const source =
      '\ufeff---\r\n# YAML comment\r\naliases: &a [one, two]\r\ncopy: *a\r\n...\r\n# Heading\r\n\r\nBody.\r\n'
    const prepared = await prepareDocument(encode(source))

    expect(prepared.mode).toBe('editable')
    if (prepared.mode !== 'editable') return
    expect(prepared.envelope.hasBom).toBe(true)
    expect(prepared.envelope.hasFrontmatter).toBe(true)
    expect(prepared.envelope.lineEnding).toBe('\r\n')
    expect(prepared.body).toBe('# Heading\n\nBody.\n')

    const saved = reassembleDocument('# Changed\n', prepared.envelope)
    expect(decode(saved)).toBe(
      '\ufeff---\r\n# YAML comment\r\naliases: &a [one, two]\r\ncopy: *a\r\n...\r\n# Changed\r\n',
    )
  })

  it('rejects malformed frontmatter and invalid UTF-8', async () => {
    const malformed = await prepareDocument(fixture('malformed-frontmatter.md'))
    expect(malformed.mode).toBe('read-only-unsupported')
    if (malformed.mode === 'read-only-unsupported')
      expect(malformed.diagnostics[0]?.category).toBe('malformed-frontmatter')

    const delimiterOnly = await prepareDocument(encode('---'))
    expect(delimiterOnly.mode).toBe('read-only-unsupported')
    if (delimiterOnly.mode === 'read-only-unsupported')
      expect(delimiterOnly.diagnostics[0]?.category).toBe('malformed-frontmatter')

    const invalid = await prepareDocument(new Uint8Array([0xc3, 0x28]))
    expect(invalid.mode).toBe('read-only-unsupported')
    if (invalid.mode === 'read-only-unsupported') {
      expect(invalid.source).toBeUndefined()
      expect(invalid.diagnostics[0]?.category).toBe('invalid-utf8')
    }
  })

  it('rejects mixed line endings', async () => {
    const prepared = await prepareDocument(encode('# One\r\n\r\nTwo\n'))
    expect(prepared.mode).toBe('read-only-unsupported')
    if (prepared.mode === 'read-only-unsupported')
      expect(prepared.diagnostics.map(({ category }) => category)).toContain('mixed-line-endings')
  })
})

describe('supported Markdown semantics', () => {
  it('keeps the benchmark fixture above both size gates', () => {
    const bytes = sampleFixtures.find(({ id }) => id === 'large')!.bytes()
    const source = decode(bytes)
    expect(bytes.byteLength).toBeGreaterThanOrEqual(1024 * 1024)
    expect(source.trim().split(/\s+/).length).toBeGreaterThanOrEqual(100_000)
  })

  it('normalizes supported constructs into a position-free AST', async () => {
    const source =
      'Title\n=====\n\n5. **Bold** and *emphasis*  \n   next\n\n```ts meta value\ncode\n```\n'
    const prepared = await prepareDocument(encode(source))
    expect(prepared.mode).toBe('editable')
    if (prepared.mode !== 'editable') return

    expect(prepared.normalizedAst).toEqual(parseNormalizedAst(source))
    expect(JSON.stringify(prepared.normalizedAst)).not.toContain('position')
    expect(JSON.stringify(prepared.normalizedAst)).toContain('"start":5')
    expect(JSON.stringify(prepared.normalizedAst)).toContain('"language":"ts"')
    expect(JSON.stringify(prepared.normalizedAst)).toContain('"meta":"meta value"')
  })

  it.each(['supported.md', 'frontmatter.md', 'unicode.md', 'deep-lists.md'])(
    'accepts the versioned %s fixture',
    async (name) => {
      const prepared = await prepareDocument(fixture(name))
      expect(prepared.mode).toBe('editable')
    },
  )
})

describe('unsupported syntax protection', () => {
  const cases: Array<[string, string]> = [
    ['unsupported-heading.md', 'heading-level'],
    ['unsupported-image.md', 'images'],
    ['unsupported-reference.md', 'reference-links'],
    ['unsupported-task.md', 'task-lists'],
    ['unsupported-table.md', 'tables'],
    ['unsupported-strikethrough.md', 'strikethrough'],
    ['unsupported-footnote.md', 'footnotes'],
    ['unsupported-html.md', 'raw-html'],
    ['unsupported-indented-code.md', 'indented-code'],
    ['unsupported-definition-list.md', 'definition-lists'],
    ['unsupported-math.md', 'math'],
    ['unsupported-directive.md', 'directives'],
    ['unsupported-container.md', 'custom-containers'],
  ]

  it.each(cases)('diagnoses %s as %s', async (name, category) => {
    const bytes = fixture(name)
    const before = await hashBytes(bytes)
    const prepared = await prepareDocument(bytes)
    expect(prepared.mode).toBe('read-only-unsupported')
    expect(prepared.byteHash).toBe(before)
    if (prepared.mode === 'read-only-unsupported')
      expect(prepared.diagnostics.map((item) => item.category)).toContain(category)
  })

  it('finds the indented code block among fenced ones', async () => {
    const fenced = '```ts\ncode\n```\n\n~~~\ncode\n~~~\n\n'
    const source = `${fenced.repeat(3)}Text\n\n    indented\n\n${fenced}`
    const line = source.split('\n').indexOf('    indented') + 1

    for (const text of [source, source.replace(/\n/g, '\r\n')]) {
      const prepared = await prepareDocument(encode(text))
      expect(prepared.mode).toBe('read-only-unsupported')
      if (prepared.mode !== 'read-only-unsupported') return
      expect(prepared.diagnostics.map(({ category }) => category)).toEqual(['indented-code'])
      expect(prepared.diagnostics[0]?.position?.line).toBe(line)
    }
  })

  it.each([
    ['in a quote', '> ```\n> code\n> ```\n'],
    ['on the line of a list marker', '- ```\n  code\n  ```\n'],
    ['in a nested list', '- a\n  - b\n\n    ```\n    code\n    ```\n'],
    ['of tildes in a list in a quote', '> 1. ~~~\n>    code\n>    ~~~\n'],
    ['after a tab', '-\t```\n\tcode\n\t```\n'],
  ])('accepts fenced code %s', async (_, source) => {
    const prepared = await prepareDocument(encode(source))
    expect(prepared.mode).toBe('editable')
  })

  it.each([
    ['in a quote', '>     code\n'],
    ['on the line of a list marker', '-     code\n'],
    ['in a list', '- a\n\n      code\n'],
    ['that starts with backticks', '    ```\n'],
    ['that starts with backticks in a quote', '>     ```\n'],
    ['that starts with backticks after tabs', '-\t\t```\n'],
  ])('diagnoses indented code %s', async (_, source) => {
    const prepared = await prepareDocument(encode(source))
    expect(prepared.mode).toBe('read-only-unsupported')
    if (prepared.mode === 'read-only-unsupported')
      expect(prepared.diagnostics.map(({ category }) => category)).toEqual(['indented-code'])
  })

  it('does not mistake definition-like text inside code for a definition list', async () => {
    const prepared = await prepareDocument(encode('```text\nTerm\n: Definition\n```\n'))
    expect(prepared.mode).toBe('editable')
  })
})

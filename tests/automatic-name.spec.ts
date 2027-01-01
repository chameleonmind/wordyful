// @vitest-environment node
import { describe, expect, it } from 'vitest'

import { automaticName, numberedName } from '../src/domain/automatic-name'
import { validatedName } from '../src/domain/entry-names'

const nameOf = (markdown: string) => automaticName(markdown, false)?.name
const isComplete = (markdown: string, endsInEmptyBlock = false) =>
  automaticName(markdown, endsInEmptyBlock)?.complete

describe('automaticName', () => {
  it.each([
    ['# Chapter 1: The Storm\n', 'Chapter 1 - The Storm'],
    ['Mr. Smith arrived. It was late.\n', 'Mr. Smith arrived'],
    ['Well, it was late; the rain had stopped.\n', 'Well, it was late'],
  ])('names %j as the specification does', (markdown, name) => {
    expect(nameOf(markdown)).toBe(name)
  })

  it.each([
    ['a full stop', 'It rained. Again.\n', 'It rained'],
    ['an exclamation mark', 'It rained! Again.\n', 'It rained'],
    ['a question mark', 'Did it rain? Yes.\n', 'Did it rain'],
    ['a semicolon', 'It rained; it poured.\n', 'It rained'],
    ['a colon', 'Note to self: buy milk.\n', 'Note to self'],
    ['an ellipsis', 'It rained… again.\n', 'It rained'],
    ['three dots', 'It rained... again.\n', 'It rained'],
    ['several marks', 'Did it rain?! Yes.\n', 'Did it rain'],
    ['the end of the block', 'It rained.\n\nAgain.\n', 'It rained'],
  ])('stops other text at %s', (_, markdown, name) => {
    expect(nameOf(markdown)).toBe(name)
  })

  it.each([
    [
      'in the middle of a word',
      'Version 3.5 of example.com is out\n',
      'Version 3.5 of example.com is out',
    ],
    ['after one word', 'Hello! How are you?\n', 'Hello! How are you'],
    ['in a heading', '## Wait. What? No!\n', 'Wait. What No!'],
  ])('does not stop at a mark %s', (_, markdown, name) => {
    expect(nameOf(markdown)).toBe(name)
  })

  it.each([
    ['a horizontal rule', '---\n\nIt rained.\n', 'It rained'],
    ['marks without words', '???\n\nIt rained.\n', 'It rained'],
    ['an empty heading', '#\n\nIt rained.\n', 'It rained'],
    ['blank lines', '\n\n\n\nIt rained.\n', 'It rained'],
    ['a name that no file can have', '# CON\n\nIt rained.\n', 'It rained'],
  ])('skips %s', (_, markdown, name) => {
    expect(nameOf(markdown)).toBe(name)
  })

  it.each([
    ['nothing', ''],
    ['only a horizontal rule', '---\n'],
    ['only marks', '???\n\n…\n'],
    ['only a name that no file can have', 'Aux\n'],
  ])('has no name for %s', (_, markdown) => {
    expect(automaticName(markdown, true)).toBeUndefined()
  })

  it.each([
    ['a quote', '> It rained. Again.\n', 'It rained'],
    ['a list', '- Milk and eggs\n- Bread\n', 'Milk and eggs'],
    ['a heading in a quote', '> # The Storm\n>\n> It rained.\n', 'The Storm'],
    ['a code block', '```js\nlet x = 1\nlet y = 2\n```\n', 'let x = 1'],
  ])('looks inside %s', (_, markdown, name) => {
    expect(nameOf(markdown)).toBe(name)
  })

  it.each([
    ['formatting', 'The **very** *long* `night`\n', 'The very long night'],
    [
      'the address of a link',
      'See [the map](https://example.com/map) first\n',
      'See the map first',
    ],
    ['escapes', 'Snake\\_case \\[sic] & co&#x20;\n', 'Snake_case [sic] & co'],
  ])('leaves out %s', (_, markdown, name) => {
    expect(nameOf(markdown)).toBe(name)
  })

  it('ends the opening at a line break, but takes all of a heading', () => {
    expect(nameOf('Shopping list\\\nmilk\n')).toBe('Shopping list')
    expect(nameOf('Chapter 1\\\nThe Storm\n=========\n')).toBe('Chapter 1 The Storm')
  })

  it.each([
    [
      'eight words',
      'One two three four five six seven eight nine.\n',
      'One two three four five six seven eight',
    ],
    [
      'eight words without a comma',
      'One two three four five six seven eight, nine.\n',
      'One two three four five six seven eight',
    ],
    [
      'hyphens and apostrophes as one word',
      'I don’t know any well-known three-word names or others\n',
      'I don’t know any well-known three-word names or',
    ],
  ])('uses %s', (_, markdown, name) => {
    expect(nameOf(markdown)).toBe(name)
  })

  it('takes more than eight words from a heading', () => {
    expect(nameOf('# One two three four five six seven eight nine ten\n')).toBe(
      'One two three four five six seven eight nine ten',
    )
  })

  it('cuts at a whole word after 60 characters', () => {
    const words = 'Abcdefghi '.repeat(6).trim()
    expect(words).toHaveLength(59)
    expect(nameOf(`# ${words}\n`)).toBe(words)
    expect(nameOf(`# ${words} j\n`)).toBe('Abcdefghi '.repeat(6).trim())
    expect(nameOf(`# ${words}j\n`)).toBe(`${words}j`)
    expect(nameOf(`# ${words}jk\n`)).toBe('Abcdefghi '.repeat(5).trim())
    expect(nameOf(`# ${'Abcdefghi '.repeat(5)}Abcdefg - klm\n`)).toBe(
      `${'Abcdefghi '.repeat(5)}Abcdefg`,
    )
    expect(nameOf(`${'x'.repeat(70)}\n`)).toBe('x'.repeat(60))
    expect(nameOf(`# ${'😀'.repeat(59)}ab\n`)).toBe(`${'😀'.repeat(59)}a`)
  })

  it.each([
    ['Chinese', '今天天气很好。明天会下雨。\n', '今天天气很好'],
    ['Japanese', '# 吾輩は猫である\n', '吾輩は猫である'],
    ['Japanese with a question', '猫はどこですか？知りません。\n', '猫はどこですか'],
    ['Cyrillic', 'Било је касно. Киша је падала.\n', 'Било је касно'],
    ['Arabic', 'كان الوقت متأخرا. توقف المطر.\n', 'كان الوقت متأخرا'],
    ['decomposed letters', 'Cafe\u0301 noir\n', 'Caf\u00e9 noir'],
  ])('names text in %s', (_, markdown, name) => {
    expect(nameOf(markdown)).toBe(name)
  })

  it('counts words in text without spaces', () => {
    const name = nameOf('我们昨天在北京的图书馆里看了很多非常有意思的书\n')!
    expect('我们昨天在北京的图书馆里看了很多非常有意思的书'.startsWith(name)).toBe(true)
    expect(name.length).toBeGreaterThanOrEqual(8)
    expect(name.length).toBeLessThan(20)
  })

  it.each([
    ['slashes', '# Either/or \\\\ both\n', 'Either-or - both'],
    ['quotes, stars and brackets', '# "Who?" \\<he> \\*asked\\* | twice\n', 'Who he asked twice'],
    ['a colon without a space', '# Meet at 10:30\n', 'Meet at 1030'],
    ['a space before a colon', '# Chapitre 1 : La tempête\n', 'Chapitre 1 - La tempête'],
    ['a colon at the end', '# To do:\n', 'To do'],
    ['dots at the start and the end', '# ...and then...\n', 'and then'],
  ])('replaces or drops %s', (_, markdown, name) => {
    expect(nameOf(markdown)).toBe(name)
  })
})

describe('automaticName with a complete opening', () => {
  it.each([
    ['a stop', 'Mr. Smith arrived.\n'],
    ['a stop in text without spaces', '今天天气很好。\n'],
    ['another block', 'Shopping list\n\nMilk\n'],
    ['a horizontal rule', 'Shopping list\n\n---\n'],
    ['another item', '- Milk\n- Eggs\n'],
    ['a line break', 'Shopping list\\\nmilk\n'],
    ['a new line of code', '```\nlet x = 1\n\n```\n'],
    ['a space after the eighth word', 'One two three four five six seven eight&#x20;\n'],
    ['a ninth word', 'One two three four five six seven eight n\n'],
    ['more than 60 characters', `# ${'Abcdefghi '.repeat(6)}jk\n`],
  ])('is complete after %s', (_, markdown) => {
    expect(isComplete(markdown)).toBe(true)
  })

  it.each([
    ['the first words', 'Shopping list\n'],
    ['a stop after one word', 'Hello!\n'],
    ['a comma', 'Well, it was late,\n'],
    ['the eighth word, which may go on', 'One two three four five six seven eigh\n'],
    ['the eighth word and a comma', 'One two three four five six seven eight,\n'],
    ['a stop in a heading', '# Mr. Smith arrived.\n'],
    ['the eighth word of a heading', '# One two three four five six seven eight nine\n'],
    ['a heading of 60 characters, which may go on', `# ${'Abcdefghi '.repeat(6)}\n`],
  ])('is not complete after %s', (_, markdown) => {
    expect(isComplete(markdown)).toBe(false)
  })

  it('is complete after Enter, which the Markdown does not show', () => {
    expect(isComplete('Shopping list\n', true)).toBe(true)
    expect(isComplete('# Chapter 1\n', true)).toBe(true)
    expect(isComplete('Hello!\n', true)).toBe(true)
  })
})

describe('numberedName', () => {
  it('numbers a name that is taken', () => {
    expect([0, 1, 2, 10, 100].map((number) => numberedName('Untitled', number))).toEqual([
      'Untitled.md',
      'Untitled-01.md',
      'Untitled-02.md',
      'Untitled-10.md',
      'Untitled-100.md',
    ])
  })
})

describe('validatedName', () => {
  it.each([
    ['Chapter 1', 'Chapter 1.md'],
    [' Chapter 1.md ', 'Chapter 1.md'],
    ['Cafe\u0301', 'Caf\u00e9.md'],
  ])('makes %j the name of a document', (entered, name) => {
    expect(validatedName(entered, 'document')).toBe(name)
  })

  it.each(['', 'Chapter.txt', 'CON', 'con.md', 'a/b', 'a:b', 'Chapter\u0085', 'Chapter.'])(
    'refuses %j',
    (entered) => {
      expect(validatedName(entered, 'document')).toBeNull()
    },
  )

  it('leaves the name of a folder without an extension', () => {
    expect(validatedName('Part 1.5', 'directory')).toBe('Part 1.5')
  })
})

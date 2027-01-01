// @vitest-environment node
import { describe, expect, it } from 'vitest'

import {
  formattingBarItem,
  formattingItems,
  shortcutLabel,
  styleOf,
} from '../src/domain/formatting'

import type { FormattingId, FormattingState } from '../src/domain/contracts'

const itemsWith = (states: Partial<Record<FormattingId, FormattingState>>) =>
  Object.fromEntries(
    formattingItems.map(({ id }) => [id, { state: states[id] ?? 'inactive' }]),
  ) as Record<FormattingId, { state: FormattingState }>

describe('styleOf', () => {
  it.each<[string, Partial<Record<FormattingId, FormattingState>>, string | undefined]>([
    ['a paragraph', { paragraph: 'active' }, 'Paragraph'],
    ['a heading in a quote', { 'heading-2': 'active', quote: 'active' }, 'Heading 2'],
    ['a code block in a list', { 'code-block': 'active', 'bullet-list': 'active' }, 'Code Block'],
    [
      'that heading and a paragraph in the quote',
      { 'heading-2': 'mixed', quote: 'active' },
      'Quote',
    ],
    ['two levels of headings', { 'heading-2': 'mixed', 'heading-3': 'mixed' }, undefined],
    ['bold text in two styles', { bold: 'active', paragraph: 'mixed', quote: 'mixed' }, undefined],
  ])('is the innermost one that all of the text has: %s', (_, states, name) => {
    expect(styleOf(itemsWith(states))?.name).toBe(name)
  })
})

describe('shortcutLabel', () => {
  const shortcutOf = (name: string) => formattingItems.find((item) => item.name === name)!.shortcut!

  it('writes a shortcut as macOS does', () => {
    expect(shortcutLabel(shortcutOf('Bold'), true)).toBe('⌘B')
    expect(shortcutLabel(shortcutOf('Heading 1'), true)).toBe('⌥⌘1')
    expect(shortcutLabel(shortcutOf('Numbered List'), true)).toBe('⇧⌘7')
    expect(shortcutLabel(formattingBarItem.shortcut, true)).toBe('⌃⇧P')
  })

  it('writes it with words elsewhere', () => {
    expect(shortcutLabel(shortcutOf('Bold'), false)).toBe('Ctrl+B')
    expect(shortcutLabel(shortcutOf('Heading 1'), false)).toBe('Ctrl+Alt+1')
    expect(shortcutLabel(formattingBarItem.shortcut, false)).toBe('Ctrl+Shift+P')
  })
})

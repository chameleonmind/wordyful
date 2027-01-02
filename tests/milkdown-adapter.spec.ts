import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { MilkdownEditorAdapter } from '../src/adapters/milkdown/milkdown-adapter'
import { formattingItems } from '../src/domain/formatting'
import { parseNormalizedAst, prepareDocument } from '../src/domain/markdown'

import type { Node } from '@milkdown/kit/prose/model'
import type { EditorCommand } from '../src/domain/contracts'

/** Makes Milkdown's serializer throw on every paragraph until the returned function runs. */
function breakParagraphs(root: HTMLElement): () => void {
  const editor = root.querySelector('.ProseMirror') as HTMLElement & { pmViewDesc: { node: Node } }
  const { toMarkdown } = editor.pmViewDesc.node.type.schema.nodes.paragraph!.spec
  const match = toMarkdown.match
  toMarkdown.match = () => false
  return () => {
    toMarkdown.match = match
  }
}

const undo: EditorCommand = { type: 'undo' }

/** An adapter with helpers for tests that run commands. */
function createTestEditor() {
  const adapter = new MilkdownEditorAdapter()
  const root = document.createElement('div')

  /**
   * Loads text in which `|` stands for the caret, or for both ends of the selection. Returns how it
   * would be saved.
   */
  async function load(marked: string) {
    const markdown = marked.replace(/\|/g, '')
    await adapter.mount(root)
    await adapter.load({ mode: 'editable', documentId: 'Draft.md', markdown: marked })
    const editor = root.querySelector('.ProseMirror') as HTMLElement & {
      pmViewDesc: { node: Node }
    }
    const ends: number[] = []
    editor.pmViewDesc.node.descendants((node, position) => {
      if (!node.isText) return
      for (const { index } of node.text!.matchAll(/\|/g)) ends.push(position + index - ends.length)
    })
    const [anchor, head = anchor] = ends as [number, number?]
    const selection = { anchor, head }
    await adapter.load({ mode: 'editable', documentId: 'Draft.md', markdown, selection })
    return markdownNow()
  }

  function markdownNow() {
    const saved = adapter.serialize()
    if (!saved.ok) throw new Error(saved.reason)
    return saved.markdown
  }

  function press(
    key: string,
    modifiers: Pick<KeyboardEventInit, 'shiftKey' | 'altKey' | 'metaKey' | 'ctrlKey'> = {},
  ) {
    const mac = /Mac/.test(navigator.platform)
    const event = new KeyboardEvent('keydown', {
      key,
      metaKey: mac,
      ctrlKey: !mac,
      bubbles: true,
      cancelable: true,
      ...modifiers,
    })
    root.querySelector('.ProseMirror')!.dispatchEvent(event)
    return event
  }

  return { adapter, root, load, markdownNow, press }
}

describe('MilkdownEditorAdapter.endsInEmptyBlock', () => {
  const editor = createTestEditor()
  afterEach(() => editor.adapter.destroy())

  it.each([
    ['', true],
    ['Text\n', false],
    ['- Milk\n-\n', true],
    ['- Milk\n- Eggs\n', false],
    ['Text\n\n#\n', true],
    ['Text\n\n---\n', false],
  ])('says for %j that it is %s', async (markdown, ends) => {
    await editor.adapter.mount(editor.root)
    await editor.adapter.load({ mode: 'editable', documentId: 'Draft.md', markdown })
    expect(editor.adapter.endsInEmptyBlock()).toBe(ends)
  })

  it('notices a block that the Markdown does not show', async () => {
    await editor.load('Title|\n')
    editor.press('Enter', { metaKey: false, ctrlKey: false })
    expect(editor.markdownNow()).toBe('Title\n')
    expect(editor.adapter.endsInEmptyBlock()).toBe(true)
  })

  it('is false without an editable document', async () => {
    await editor.adapter.mount(editor.root)
    await editor.adapter.load({ mode: 'read-only-unsupported', source: '', diagnostics: [] })
    expect(editor.adapter.endsInEmptyBlock()).toBe(false)
  })
})

describe('MilkdownEditorAdapter.load', () => {
  const adapter = new MilkdownEditorAdapter()
  afterEach(() => adapter.destroy())

  // The schema has no image node, so Milkdown fails to create an editor for this text.
  const unloadable = '![Cover](cover.png)\n'

  it('is read-only and empty after the editor could not be created, and loads again', async () => {
    const root = document.createElement('div')
    await adapter.mount(root)
    await adapter.load({ mode: 'editable', documentId: 'Draft.md', markdown: 'Body\n' })

    await expect(
      adapter.load({ mode: 'editable', documentId: 'Other.md', markdown: unloadable }),
    ).rejects.toThrow('image')
    expect(adapter.serialize()).toEqual({ ok: false, reason: 'read-only' })
    expect(adapter.execute({ type: 'toggle-strong' })).toMatchObject({ applied: false })
    expect(root.childElementCount).toBe(0)

    await adapter.load({ mode: 'editable', documentId: 'Draft.md', markdown: 'Body\n' })
    expect(adapter.serialize()).toEqual({ ok: true, markdown: 'Body\n' })
  }, 10_000)

  it('keeps the editor of a later load when an earlier one fails', async () => {
    await adapter.mount(document.createElement('div'))
    const failing = adapter.load({ mode: 'editable', documentId: 'A.md', markdown: unloadable })
    const failure = expect(failing).rejects.toThrow('image')
    await adapter.load({ mode: 'editable', documentId: 'B.md', markdown: 'Body\n' })
    await failure
    expect(adapter.serialize()).toEqual({ ok: true, markdown: 'Body\n' })
  }, 10_000)

  it('is not editable while the editor is being created', async () => {
    await adapter.mount(document.createElement('div'))
    const loading = adapter.load({ mode: 'editable', documentId: 'Draft.md', markdown: 'Body\n' })
    expect(adapter).toHaveProperty('mode', 'read-only-unsupported')
    await loading
    expect(adapter).toHaveProperty('mode', 'editable')
  })

  it('removes an editor that was created but could not be set up', async () => {
    const root = document.createElement('div')
    await adapter.mount(root)
    const frame = vi.spyOn(window, 'requestAnimationFrame').mockImplementation(() => {
      throw new Error('No frame.')
    })
    const loading = adapter.load({ mode: 'editable', documentId: 'Draft.md', markdown: 'Body\n' })
    await expect(loading).rejects.toThrow('No frame.')
    frame.mockRestore()

    expect(adapter.serialize()).toEqual({ ok: false, reason: 'read-only' })
    expect(root.childElementCount).toBe(0)
  })
})

describe('MilkdownEditorAdapter.serialize', () => {
  const adapter = new MilkdownEditorAdapter()
  afterEach(() => adapter.destroy())

  it('returns a serializer failure instead of throwing, and recovers afterwards', async () => {
    const root = document.createElement('div')
    await adapter.mount(root)
    await adapter.load({ mode: 'editable', documentId: 'Draft.md', markdown: '# Title\n\nBody\n' })
    const restore = breakParagraphs(root)

    expect(adapter.serialize()).toMatchObject({ ok: false, reason: 'serializer-error' })

    restore()
    expect(adapter.serialize()).toEqual({ ok: true, markdown: '# Title\n\nBody\n' })
  })

  it('turns a quoted paragraph into a code block that can be opened again', async () => {
    await adapter.mount(document.createElement('div'))
    await adapter.load({ mode: 'editable', documentId: 'Draft.md', markdown: '> Quote\n' })
    expect(adapter.execute({ type: 'set-block', block: 'code' })).toEqual({ applied: true })

    const saved = adapter.serialize()
    expect(saved).toEqual({ ok: true, markdown: '> ```\n> Quote\n> ```\n' })
    if (!saved.ok) return
    const reopened = await prepareDocument(new TextEncoder().encode(saved.markdown))
    expect(reopened.mode).toBe('editable')
  })

  it.each([
    ['a quote', '> Text\n>\n> ```ts meta\n> one\n>\n>   two\n> ```\n'],
    ['a list item', '- ```\n  one\n\n    two\n  ```\n- next\n'],
    ['a nested list', '- a\n  - b\n\n    ```\n    one\n      two\n    ```\n'],
  ])('keeps fenced code in %s', async (_, markdown) => {
    await adapter.mount(document.createElement('div'))
    await adapter.load({ mode: 'editable', documentId: 'Draft.md', markdown })

    const saved = adapter.serialize()
    expect(saved.ok).toBe(true)
    if (saved.ok) expect(parseNormalizedAst(saved.markdown)).toEqual(parseNormalizedAst(markdown))
  })

  it.each([
    ['code', '- ```\n  code\n  ```\n\n  after\n'],
    ['a heading', '1. # Title\n\n   after\n'],
    ['a quote', '- > quote\n\n  after\n'],
    ['a list', '- - nested\n\n  after\n'],
    ['a thematic break', '- ***\n\n  after\n'],
  ])('keeps the content of a list item that starts with %s', async (_, markdown) => {
    await adapter.mount(document.createElement('div'))
    await adapter.load({ mode: 'editable', documentId: 'Draft.md', markdown })

    const saved = adapter.serialize()
    expect(saved.ok).toBe(true)
    if (saved.ok) expect(parseNormalizedAst(saved.markdown)).toEqual(parseNormalizedAst(markdown))
  })
})

describe('MilkdownEditorAdapter links', () => {
  const adapter = new MilkdownEditorAdapter()
  const root = document.createElement('div')
  afterEach(() => adapter.destroy())

  async function load(markdown: string, anchor: number, head: number) {
    await adapter.mount(root)
    const selection = { anchor, head }
    await adapter.load({ mode: 'editable', documentId: 'Draft.md', markdown, selection })
  }

  function pressLinkShortcut() {
    const mac = /Mac/.test(navigator.platform)
    root.querySelector('.ProseMirror')!.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'k',
        metaKey: mac,
        ctrlKey: !mac,
        bubbles: true,
        cancelable: true,
      }),
    )
  }

  it.each([
    ['links selected text without the spaces around it', 'a b c\n', [2, 5], 'a [b](new.md) c\n'],
    ['changes the link around the caret', '[one two](old.md)\n', [3, 3], '[one two](new.md)\n'],
    ['changes the link before the caret', '[one](old.md) two\n', [4, 4], '[one](new.md) two\n'],
    ['changes a whole link', '[one **two**](old.md)\n', [6, 7], '[one **two**](new.md)\n'],
    ['keeps the title', '[one](old.md "Title")\n', [2, 2], '[one](new.md "Title")\n'],
    ['extends a link', 'a [b](old.md) c\n', [1, 6], '[a b c](new.md)\n'],
  ])('%s', async (_, markdown, [anchor, head], expected) => {
    await load(markdown, anchor!, head!)
    expect(adapter.execute({ type: 'set-link', href: ' new.md ' })).toEqual({ applied: true })
    expect(adapter.serialize()).toEqual({ ok: true, markdown: expected })
  })

  it('removes the whole link when the destination is empty', async () => {
    await load('[one two](old.md) three\n', 3, 3)
    expect(adapter.execute({ type: 'set-link', href: ' ' })).toEqual({ applied: true })
    expect(adapter.serialize()).toEqual({ ok: true, markdown: 'one two three\n' })
  })

  it('refuses an unsafe destination with a reason, but leaves an existing one alone', async () => {
    const markdown = '[one](<my file.md>)\n'
    await load(markdown, 2, 2)
    const refused = adapter.execute({ type: 'set-link', href: 'javascript:alert(1)' })
    expect(refused).toMatchObject({ applied: false, reason: expect.stringContaining('Enter a') })
    expect(adapter.execute({ type: 'set-link', href: 'my file.md' })).toEqual({ applied: true })
    expect(adapter.serialize()).toEqual({ ok: true, markdown })
  })

  it.each([
    ['at a caret in plain text', 'one [two](old.md)\n', [2, 2]],
    ['in a code block', '```\ncode\n```\n', [1, 4]],
  ])('has nothing to link %s', async (_, markdown, [anchor, head]) => {
    await load(markdown, anchor!, head!)
    const requested = vi.fn()
    adapter.onLinkRequest(requested)
    pressLinkShortcut()
    expect(requested).not.toHaveBeenCalled()
    expect(adapter.execute({ type: 'set-link', href: 'new.md' })).toMatchObject({ applied: false })
  })

  it.each([
    ['a link is set', () => adapter.execute({ type: 'set-link', href: 'new.md' })],
    ['it is cancelled', () => adapter.cancelLinkRequest()],
    ['another version is loaded', () => load('Other\n', 1, 1)],
  ])('asks for a destination until %s', async (_, finish) => {
    await load('one [two](old.md)\n', 1, 4)
    const requested = vi.fn()
    adapter.onLinkRequest(requested)

    pressLinkShortcut()
    expect(requested.mock.calls).toEqual([[{ href: null }]])
    expect(root.querySelector('.link-target')?.textContent).toBe('one')

    await finish()
    expect(requested.mock.calls).toEqual([[{ href: null }], [null]])
    expect(root.querySelector('.link-target')).toBeNull()
    adapter.cancelLinkRequest()
    expect(requested).toHaveBeenCalledTimes(2)
  })

  it('asks with the destination of an existing link', async () => {
    await load('one [two](old.md)\n', 6, 6)
    const requested = vi.fn()
    adapter.onLinkRequest(requested)
    pressLinkShortcut()
    expect(requested).toHaveBeenCalledExactlyOnceWith({ href: 'old.md' })
  })
})

describe('MilkdownEditorAdapter mark commands', () => {
  const { adapter, load, markdownNow, press } = createTestEditor()
  afterEach(() => adapter.destroy())

  const bold: EditorCommand = { type: 'toggle-strong' }
  const italic: EditorCommand = { type: 'toggle-emphasis' }
  const code: EditorCommand = { type: 'toggle-inline-code' }
  const stateOf = (command: EditorCommand) => adapter.commandState(command)

  it.each<[string, string, EditorCommand, string]>([
    ['makes plain text bold', 'one |two| three\n', bold, 'one **two** three\n'],
    ['makes all of partly bold text bold', 'one |**two** thr|ee\n', bold, 'one **two thr**ee\n'],
    ['makes all of partly italic text italic', '|a *b* c|\n', italic, '*a b c*\n'],
    ['makes all of partly literal text code', '|a `b` c|\n', code, '`a b c`\n'],
    ['takes other formats and links out of code', '|a **b** [c](d.md)|\n', code, '`a b c`\n'],
    ['leaves out the spaces around the text', 'a| b |c\n', bold, 'a **b** c\n'],
    ['covers several paragraphs', '|a **b**\n\nc|\n', bold, '**a b**\n\n**c**\n'],
    [
      'leaves a code block between them alone',
      '|**a**\n\n```\nb\n```\n\nc|\n',
      bold,
      '**a**\n\n```\nb\n```\n\n**c**\n',
    ],
  ])('%s, in one step to undo', async (_, marked, command, expected) => {
    const before = await load(marked)
    expect(stateOf(command)).not.toBe('active')
    expect(adapter.execute(command)).toEqual({ applied: true })
    expect(markdownNow()).toBe(expected)
    expect(stateOf(command)).toBe('active')

    adapter.execute(undo)
    expect(markdownNow()).toBe(before)
    expect(adapter.unavailableReason(undo)).toBeDefined()
  })

  it.each<[string, string, EditorCommand, string]>([
    ['bold', '**a |b| c**\n', bold, '**a** b **c**\n'],
    ['italic', '*|a|*\n', italic, 'a\n'],
    ['inline code', '`|a|`\n', code, 'a\n'],
    ['bold with plain spaces around it', 'a| **b** |c\n', bold, 'a b c\n'],
    ['bold on two sides of a plain space', '|**a** **b**|\n', bold, 'a b\n'],
    ['bold in several paragraphs', '|**a**\n\n**b**|\n', bold, 'a\n\nb\n'],
    ['bold next to code', '|**a**\n\n```\nb|\n```\n', bold, 'a\n\n```\nb\n```\n'],
    ['bold on two lines of a paragraph', '|**a**\\\n**b**|\n', bold, 'a\\\nb\n'],
  ])('turns off %s', async (_, marked, command, expected) => {
    const before = await load(marked)
    expect(stateOf(command)).toBe('active')
    adapter.execute(command)
    expect(markdownNow()).toBe(expected)
    expect(stateOf(command)).toBe('inactive')
    adapter.execute(undo)
    expect(markdownNow()).toBe(before)
  })

  it.each([bold, italic, code])(
    'turns $type on and off for the text typed next',
    async (command) => {
      const before = await load('a|\n')
      for (const state of ['active', 'inactive']) {
        expect(adapter.execute(command)).toEqual({ applied: true })
        expect(stateOf(command)).toBe(state)
      }
      expect(markdownNow()).toBe(before)
    },
  )

  it.each([
    ['b', bold],
    ['i', italic],
    ['e', code],
  ])('does the same with the shortcut %s', async (key, command) => {
    for (const marked of ['|a **b** *c* `d`|\n', '|a|\n', '```\n|a|\n```\n']) {
      await load(marked)
      const { applied } = adapter.execute(command)
      const expected = markdownNow()
      await load(marked)
      expect(press(key).defaultPrevented).toBe(applied)
      expect(markdownNow()).toBe(expected)
    }
  })
})

describe('MilkdownEditorAdapter command states', () => {
  const { adapter, load } = createTestEditor()
  afterEach(() => adapter.destroy())

  /** The commands that are on or mixed, by the id of their control. */
  const states = () =>
    Object.fromEntries(
      formattingItems
        .map(({ id, command }) => [id, adapter.commandState(command)] as const)
        .filter(([, state]) => state !== 'inactive'),
    )

  it.each<[string, string, Record<string, string>]>([
    ['plain text', 'a|\n', { paragraph: 'active' }],
    ['a heading', '## a|\n', { 'heading-2': 'active' }],
    ['a code block', '```\na|\n```\n', { 'code-block': 'active' }],
    ['a quote', '> a|\n', { quote: 'active' }],
    ['a list item', '- a|\n', { 'bullet-list': 'active' }],
    // Nested styles
    ['a heading in a quote', '> ## a|\n', { 'heading-2': 'active', quote: 'active' }],
    [
      'a code block in a list',
      '- ```\n  a|\n  ```\n',
      { 'code-block': 'active', 'bullet-list': 'active' },
    ],
    ['a list in a quote', '> - a|\n', { 'bullet-list': 'active' }],
    ['a quote in a list', '- > a|\n', { quote: 'active' }],
    ['the inner of two lists', '- a\n  1. b|\n', { 'numbered-list': 'active' }],
    // Formats
    [
      'bold and italic text',
      '***a|***\n',
      { paragraph: 'active', bold: 'active', italic: 'active' },
    ],
    ['partly literal text', '|a `b`|\n', { paragraph: 'active', 'inline-code': 'mixed' }],
    ['a caret in a link', '[a|b](c.md)\n', { paragraph: 'active', link: 'active' }],
    ['a caret right before a link', 'a |[b](c.md)\n', { paragraph: 'active', link: 'active' }],
    ['partly linked text', '|a [b](c.md)|\n', { paragraph: 'active', link: 'mixed' }],
    // Mixed selections
    ['text and a heading', '|a\n\n# b|\n', { paragraph: 'mixed', 'heading-1': 'mixed' }],
    ['two levels of headings', '# |a\n\n### b|\n', { 'heading-1': 'mixed', 'heading-3': 'mixed' }],
    ['text and a quote', '|a\n\n> b|\n', { paragraph: 'mixed', quote: 'mixed' }],
    ['two kinds of lists', '- |a\n\n1. b|\n', { 'bullet-list': 'mixed', 'numbered-list': 'mixed' }],
    [
      'headings, one of them in a quote',
      '# |a\n\n> # b|\n',
      { 'heading-1': 'active', quote: 'mixed' },
    ],
  ])('shows %s', async (_, marked, expected) => {
    await load(marked)
    expect(states()).toEqual(expected)
  })
})

describe('MilkdownEditorAdapter commands from outside', () => {
  const { adapter, root, load, markdownNow } = createTestEditor()
  const field = document.createElement('input')
  beforeEach(() => document.body.append(root, field))
  afterEach(async () => {
    await adapter.destroy()
    document.body.replaceChildren()
  })
  const editor = () => root.querySelector('.ProseMirror')!

  it('accepts them while the text has the focus and is not composed', async () => {
    expect(adapter.acceptsCommands()).toBe(false)
    await load('a|\n')
    expect(adapter.acceptsCommands()).toBe(false)
    adapter.focus()
    expect(adapter.acceptsCommands()).toBe(true)

    editor().dispatchEvent(new CompositionEvent('compositionstart'))
    expect(adapter.acceptsCommands()).toBe(false)
    editor().dispatchEvent(new CompositionEvent('compositionend'))
    expect(adapter.acceptsCommands()).toBe(true)

    // Another window in front does not take the focus from the text in this one.
    editor().dispatchEvent(new FocusEvent('blur'))
    expect(adapter.acceptsCommands()).toBe(true)
    field.focus()
    expect(adapter.acceptsCommands()).toBe(false)

    adapter.focus()
    await adapter.load({ mode: 'read-only-unsupported', source: 'a', diagnostics: [] })
    expect(adapter.acceptsCommands()).toBe(false)
  })

  it('does not take the focus while something covers the text', async () => {
    await load('a|\n')
    root.toggleAttribute('inert', true)
    field.focus()
    adapter.focus()
    expect(document.activeElement).toBe(field)
    root.toggleAttribute('inert', false)
    adapter.focus()
    expect(document.activeElement).toBe(editor())
  })

  it('accepts them while the controls for the text have the focus', async () => {
    await load('a |b| c\n')
    field.focus()
    expect(adapter.acceptsCommands()).toBe(false)
    const highlighted = () => root.querySelector('.selection-highlight')?.textContent

    adapter.setControlsFocused(true)
    expect(adapter.acceptsCommands()).toBe(true)
    // The browser does not draw the selection then.
    expect(highlighted()).toBe('b')
    adapter.execute({ type: 'toggle-strong' })
    expect(highlighted()).toBe('b')
    expect(markdownNow()).toBe('a **b** c\n')
    editor().dispatchEvent(new CompositionEvent('compositionstart'))
    expect(adapter.acceptsCommands()).toBe(false)
    editor().dispatchEvent(new CompositionEvent('compositionend'))

    adapter.setControlsFocused(false)
    expect(adapter.acceptsCommands()).toBe(false)
    expect(highlighted()).toBeUndefined()

    adapter.setControlsFocused(true)
    await adapter.load({ mode: 'read-only-unsupported', source: 'a', diagnostics: [] })
    expect(adapter.acceptsCommands()).toBe(false)
  })

  it('runs the shortcuts for the text from the controls', async () => {
    await load('|a|\n')
    const mac = /Mac/.test(navigator.platform)
    const run = (key: string, init: KeyboardEventInit = {}) =>
      adapter.runShortcut(
        new KeyboardEvent('keydown', { key, metaKey: mac, ctrlKey: !mac, ...init }),
      )
    const requested = vi.fn()
    adapter.onLinkRequest(requested)

    expect(run('b')).toBe(true)
    expect(run('@', { altKey: true, keyCode: 50 })).toBe(true)
    expect(markdownNow()).toBe('## **a**\n')
    expect(run('z')).toBe(true)
    expect(markdownNow()).toBe('**a**\n')
    expect(run('Z', { shiftKey: true, keyCode: 90 })).toBe(true)
    expect(markdownNow()).toBe('## **a**\n')
    expect(run('k')).toBe(true)
    expect(requested).toHaveBeenLastCalledWith({ href: null })

    // Keys that would do something to the text are not for the controls.
    for (const key of ['Backspace', 'Enter', 'a', ']']) expect(run(key)).toBe(false)
    expect(markdownNow()).toBe('## **a**\n')
  })

  it('says when the writer goes on from the selection', async () => {
    await load('a |b| c\n')
    const done = vi.fn()
    adapter.onSelectionDone(done)
    adapter.execute({ type: 'toggle-strong' })
    adapter.execute({ type: 'set-block', block: 'blockquote' })
    adapter.execute({ type: 'undo' })
    adapter.execute({ type: 'redo' })
    expect(done).not.toHaveBeenCalled()

    await load('a caret|\n')
    done.mockClear()
    adapter.execute({ type: 'insert-thematic-break' })
    expect(done).toHaveBeenCalledTimes(1)
    done.mockClear()
    await load('another document|\n')
    expect(done).toHaveBeenCalled()
  })

  it('asks for the formatting bar with its shortcut, on any keyboard layout', async () => {
    const requested = vi.fn()
    adapter.onFormattingBarRequest(requested)
    const press = (key: string) => {
      const init = { key, keyCode: 80, ctrlKey: true, shiftKey: true }
      const event = new KeyboardEvent('keydown', { ...init, bubbles: true, cancelable: true })
      editor().dispatchEvent(event)
      return event.defaultPrevented
    }
    await load('a|\n')
    expect(press('P')).toBe(true)
    expect(press('З')).toBe(true)
    expect(requested).toHaveBeenCalledTimes(2)

    editor().dispatchEvent(new CompositionEvent('compositionstart'))
    expect(adapter.requestFormattingBar()).toBe(false)
    await adapter.load({ mode: 'read-only-unsupported', source: 'a', diagnostics: [] })
    expect(adapter.requestFormattingBar()).toBe(false)
    expect(requested).toHaveBeenCalledTimes(2)
  })

  it.each<[string, () => unknown, () => unknown]>([
    [
      'the caret moves into a style',
      () => adapter.commandState({ type: 'set-block', block: 'heading', level: 1 }),
      () => load('# a|\n'),
    ],
    [
      'bold is turned on for the text typed next',
      () => adapter.commandState({ type: 'toggle-strong' }),
      () => adapter.execute({ type: 'toggle-strong' }),
    ],
    ['the text gets the focus', () => adapter.acceptsCommands(), () => adapter.focus()],
    [
      'another field gets the focus',
      () => adapter.acceptsCommands(),
      () => (adapter.focus(), field.focus()),
    ],
    [
      'text is composed',
      () => adapter.unavailableReason({ type: 'toggle-strong' }),
      () => editor().dispatchEvent(new CompositionEvent('compositionstart')),
    ],
    [
      'a read-only document is loaded',
      () => adapter.unavailableReason({ type: 'toggle-strong' }),
      () => adapter.load({ mode: 'read-only-unsupported', source: 'a', diagnostics: [] }),
    ],
  ])('says when %s', async (_, read, change) => {
    await load('a|\n')
    await new Promise((resolve) => setTimeout(resolve))
    const seen: unknown[] = []
    adapter.onCommandStateChange(() => seen.push(read()))
    await change()
    const now = read()
    await vi.waitFor(() => expect(seen.at(-1)).toEqual(now))
  })

  it('asks for the destination of a link', async () => {
    await load('a|\n')
    const requested = vi.fn()
    adapter.onLinkRequest(requested)
    expect(adapter.requestLink()).toBe(false)
    await load('|a|\n')
    expect(adapter.requestLink()).toBe(true)
    expect(requested).toHaveBeenLastCalledWith({ href: null })
  })
})

describe('MilkdownEditorAdapter block commands', () => {
  const { adapter, load, markdownNow, press } = createTestEditor()
  afterEach(() => adapter.destroy())

  const bullet: EditorCommand = { type: 'toggle-bullet-list' }
  const ordered: EditorCommand = { type: 'toggle-ordered-list' }
  const paragraph: EditorCommand = { type: 'set-block', block: 'paragraph' }
  const heading: EditorCommand = { type: 'set-block', block: 'heading', level: 2 }
  const quote: EditorCommand = { type: 'set-block', block: 'blockquote' }
  const code: EditorCommand = { type: 'set-block', block: 'code' }
  const rule: EditorCommand = { type: 'insert-thematic-break' }
  const link: EditorCommand = { type: 'set-link', href: '' }

  it.each<[string, string, EditorCommand, string]>([
    // Lists
    ['makes a bullet list', 'a|\n', bullet, '- a\n'],
    ['makes an ordered list', 'a|\n', ordered, '1. a\n'],
    ['turns a bullet list off', '- a|\n', bullet, 'a\n'],
    ['turns an ordered list off', '3. a|\n', ordered, 'a\n'],
    ['turns off the item with the caret only', '- a\n- b|\n- c\n', bullet, '- a\n\nb\n\n- c\n'],
    ['turns off several items', '- |a\n- b|\n- c\n', bullet, 'a\n\nb\n\n- c\n'],
    ['turns off several lists', '- |a\n\nb\n\n1. c|\n', paragraph, 'a\n\nb\n\nc\n'],
    ['switches a list to ordered', '- a\n- b|\n- c\n', ordered, '1. a\n2. b\n3. c\n'],
    ['switches a list to bullets', '4. a|\n5. b\n', bullet, '- a\n- b\n'],
    ['switches the inner list only', '- a\n  - b|\n- c\n', ordered, '- a\n  1. b\n- c\n'],
    ['switches selected lists', '1. |a\n   1. b|\n', bullet, '- a\n  - b\n'],
    ['makes an item of each paragraph', '|a\n\nb|\n', bullet, '- a\n- b\n'],
    ['makes an item of a heading', '# a|\n', bullet, '- a\n'],
    ['adds a paragraph to a selected list', '|a\n\n1. b|\n', bullet, '- a\n- b\n'],
    [
      'makes a turned off item part of its list again',
      '- a\n\nb|\n\n- c\n',
      bullet,
      '- a\n- b\n- c\n',
    ],
    ['goes on with the numbers of a list', '3. a\n\nb|\n', ordered, '3. a\n4. b\n'],
    ['keeps the start of the next list', 'a|\n\n5. b\n', ordered, '1. a\n\n5) b\n'],
    [
      'joins a switched list to its neighbors',
      '1. a\n\n- b|\n\n3. c\n',
      ordered,
      '1. a\n2. b\n3. c\n',
    ],
    ['joins selected lists', '- |a\n\n1. b|\n', ordered, '1. a\n2. b\n'],
    [
      'keeps the start of the list after a switched one',
      '- a|\n\n5. b\n',
      ordered,
      '1. a\n\n5) b\n',
    ],
    ['makes a list in a quote', '> a|\n', bullet, '> - a\n'],
    ['turns off a list in a quote', '> - a|\n', bullet, '> a\n'],
    ['takes a nested item one level out', '- a\n  - b|\n', bullet, '- a\n- b\n'],
    // An item cannot start with the list that follows, so the text stays in the outer item.
    [
      'turns off a nested list before another',
      '- a\n  - b|\n\n  1. c\n',
      bullet,
      '- a\n\n  b\n\n  1. c\n',
    ],
    ['turns off a list that starts with a heading', '- # a|\n', bullet, '# a\n'],
    // Quotes
    ['makes a quote', 'a|\n', quote, '> a\n'],
    ['turns a quote off', '> a|\n', quote, 'a\n'],
    ['turns off the inner quote', '> > a|\n', quote, '> a\n'],
    ['takes one paragraph out of a quote', '> a\n>\n> b|\n', quote, '> a\n\nb\n'],
    ['makes one quote with a rule in it', '|a\n\n---\n\nb|\n', quote, '> a\n>\n> ---\n>\n> b\n'],
    ['adds text to a selected quote', '> |a\n\nb|\n', quote, '> a\n>\n> b\n'],
    ['turns off a quote in a list', '- > a|\n', quote, '- a\n'],
    // Paragraphs, headings and code
    ['turns a heading into a paragraph', '# a|\n', paragraph, 'a\n'],
    ['turns a list into paragraphs', '- |a\n- b|\n', paragraph, 'a\n\nb\n'],
    ['turns a quote into a paragraph', '> a|\n', paragraph, 'a\n'],
    ['takes a heading in a quote away first', '> # a|\n', paragraph, '> a\n'],
    ['takes a heading in a list away first', '- # a|\n', paragraph, '- a\n'],
    ['makes several headings', '|a\n\n# b|\n', heading, '## a\n\n## b\n'],
    ['makes a heading in a quote', '> a|\n', heading, '> ## a\n'],
    ['makes code of a paragraph', 'a|\n', code, '```\na\n```\n'],
    ['leaves out a block without selected text', '|a\n\n|b\n', heading, '## a\n\nb\n'],
    // Thematic breaks
    ['puts a rule before a paragraph', '|a\n', rule, '---\n\na\n'],
    ['puts a rule in a paragraph', 'a|b\n', rule, 'a\n\n---\n\nb\n'],
    ['puts a rule after a paragraph', 'a|\n\nb\n', rule, 'a\n\n---\n\nb\n'],
  ])('%s, in one step to undo', async (_, marked, command, expected) => {
    const before = await load(marked)
    expect(adapter.unavailableReason(command)).toBeUndefined()
    expect(adapter.execute(command)).toEqual({ applied: true })
    expect(markdownNow()).toBe(expected)

    adapter.execute(undo)
    expect(markdownNow()).toBe(before)
    expect(adapter.unavailableReason(undo)).toBeDefined()
  })

  it.each<[string, string, EditorCommand, string]>([
    ['a heading on a list item', '- a|\n', heading, 'Turn the list off first'],
    ['a quote on a list item', '- a|\n', quote, 'Turn the list off first'],
    ['a code block on a list item', '1. a|\n', code, 'Turn the list off first'],
    ['a heading on a paragraph and a list', '|a\n\n- b|\n', heading, 'Turn the list off first'],
    ['a quote on a list in a quote', '> - a|\n', quote, 'Turn the list off first'],
    ['a list of a paragraph and code', '|a\n\n```\nb|\n```\n', bullet, 'Turn it into a paragraph'],
    ['a rule in place of selected text', 'a |b| c\n', rule, 'cannot replace selected text'],
    ['a rule in place of a line break', 'a|\n\n|b\n', rule, 'cannot replace selected text'],
    ['bold in a code block', '```\n|a|\n```\n', { type: 'toggle-strong' }, 'code block cannot be'],
    ['code at a caret in code', '```\na|\n```\n', { type: 'toggle-inline-code' }, 'code block'],
    ['bold where no text is selected', 'a|\n\n|b\n', { type: 'toggle-strong' }, 'not valid'],
    ['a heading on a list with another', '- |a\n- ## b|\n', heading, 'Turn the list off first'],
    ['a link without selected text', 'a|\n', link, 'Select the text to link'],
    ['a link in a code block', '```\n|a|\n```\n', link, 'code block cannot be'],
  ])('refuses %s with a reason', async (_, marked, command, reason) => {
    const before = await load(marked)
    expect(adapter.unavailableReason(command)).toContain(reason)
    expect(adapter.execute(command)).toMatchObject({
      applied: false,
      reason: expect.stringContaining(reason),
    })
    expect(markdownNow()).toBe(before)
    expect(adapter.unavailableReason(undo)).toBeDefined()
  })

  it.each<[string, string, EditorCommand]>([
    ['a paragraph', 'a|\n', paragraph],
    ['a heading of the same level', '## a|\n', heading],
    ['code, which keeps its language', '```ts\na|\n```\n', code],
    ['a heading in a list', '- ## a|\n', heading],
    ['code in a list', '- ```\n  a|\n  ```\n', code],
  ])('accepts but does not change %s', async (_, marked, command) => {
    const before = await load(marked)
    const changed = vi.fn()
    adapter.onChange(changed)
    expect(adapter.execute(command)).toEqual({ applied: true })
    expect(markdownNow()).toBe(before)
    expect(changed).not.toHaveBeenCalled()
    expect(adapter.unavailableReason(undo)).toBeDefined()
  })

  it('knows that an empty document has no text, also when all of it is selected', async () => {
    await load('|\n')
    press('a')
    expect(adapter.unavailableReason({ type: 'toggle-strong' })).toContain('not valid')
    expect(adapter.unavailableReason(rule)).toBeUndefined()
    expect(adapter.execute(rule)).toEqual({ applied: true })
    expect(markdownNow()).toBe('---\n')
  })

  it('takes nested styles away one at a time', async () => {
    await load('> - a\n>   - ## b|\n')
    const steps = ['> - a\n>   - b\n', '> - a\n> - b\n', '> - a\n>\n> b\n', '> - a\n\nb\n']
    for (const step of steps) {
      adapter.execute(paragraph)
      expect(markdownNow()).toBe(step)
    }
  })

  it('brings back one list after the wrong kind was chosen for an item', async () => {
    const before = await load('1. a\n2. b|\n3. c\n')
    adapter.execute(ordered)
    adapter.execute(bullet)
    expect(markdownNow()).toBe('1. a\n\n- b\n\n1. c\n')
    adapter.execute(ordered)
    expect(markdownNow()).toBe(before)
  })

  it('undoes commands that follow each other quickly one by one', async () => {
    await load('4. a|\n')
    adapter.execute(bullet)
    adapter.execute(bullet)
    expect(markdownNow()).toBe('a\n')
    adapter.execute(undo)
    expect(markdownNow()).toBe('- a\n')
    adapter.execute(undo)
    expect(markdownNow()).toBe('4. a\n')
  })

  it('keeps the caret in the text, and moves it past a new rule', async () => {
    await load('a|b\n')
    adapter.execute(bullet)
    // The start of the list, of the item and of the paragraph come before the "a".
    expect(adapter.getSelection()).toEqual({ anchor: 4, head: 4 })
    await load('ab|\n')
    adapter.execute(rule)
    // There is a paragraph after the rule to go on in, which is not saved while it is empty.
    expect(adapter.getSelection()).toEqual({ anchor: 6, head: 6 })
    expect(markdownNow()).toBe('ab\n\n---\n')
  })

  it.each([
    ['7', { shiftKey: true }, ordered],
    ['8', { shiftKey: true }, bullet],
    ['0', { altKey: true }, paragraph],
    ['2', { altKey: true }, heading],
  ])('does the same with the shortcut %s %o', async (key, modifiers, command) => {
    for (const marked of ['a|\n', '# a|\n', '- a|\n', '1. a|\n', '> a|\n', '|a\n\n- b|\n']) {
      const before = await load(marked)
      const { applied } = adapter.execute(command)
      const expected = markdownNow()
      await load(marked)
      expect(press(key, modifiers).defaultPrevented).toBe(applied)
      expect(markdownNow()).toBe(expected)
      if (!applied) expect(expected).toBe(before)
    }
  })
})

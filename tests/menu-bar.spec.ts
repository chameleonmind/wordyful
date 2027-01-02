import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { InMemoryMenuBar } from '../src/adapters/in-memory/menu-bar'
import { InMemoryScheduler } from '../src/adapters/in-memory/scheduler'
import { MilkdownEditorAdapter } from '../src/adapters/milkdown/milkdown-adapter'
import { connectMenuBar } from '../src/application/menu-bar'
import { formattingItems, styleOf } from '../src/domain/formatting'

import type { FieldHistory, MenuItemId, MenuState, FormattingId } from '../src/domain/contracts'

// With the focus the editor scrolls to the selection and draws the caret. jsdom has no layout.
Object.assign(Range.prototype, {
  getClientRects: () => [],
  getBoundingClientRect: () => ({ left: 0, right: 0, top: 0, bottom: 0 }),
})
HTMLCanvasElement.prototype.getContext = () => null

describe('connectMenuBar', () => {
  const root = document.createElement('div')
  const field = document.createElement('input')
  const fieldHistory = {
    can: vi.fn<FieldHistory['can']>(),
    run: vi.fn<FieldHistory['run']>(),
    onChange: () => () => undefined,
  }
  const onShow = vi.fn<(state: MenuState) => void>()
  let readOnly = false
  let editor: MilkdownEditorAdapter
  let menu: InMemoryMenuBar
  let scheduler: InMemoryScheduler
  let connection: ReturnType<typeof connectMenuBar>

  beforeEach(async () => {
    document.body.append(root, field)
    readOnly = false
    fieldHistory.can.mockReset().mockReturnValue(false)
    fieldHistory.run.mockReset()
    editor = new MilkdownEditorAdapter()
    menu = new InMemoryMenuBar()
    scheduler = new InMemoryScheduler()
    connection = connectMenuBar({
      editor,
      fieldHistory,
      menu,
      scheduler,
      readOnly: () => readOnly,
      canCreateDocument: () => false,
      createDocument: () => {},
      onShow,
    })
    await editor.mount(root)
  })
  afterEach(async () => {
    connection.dispose()
    await editor.destroy()
    document.body.replaceChildren()
  })

  async function open(markdown: string, anchor: number, head = anchor) {
    const selection = { anchor, head }
    await editor.load({ mode: 'editable', documentId: 'Draft.md', markdown, selection })
    editor.focus()
    await settle()
  }

  /** Lets the editor report what an event changed, and then the frame pass. */
  async function settle() {
    await new Promise((resolve) => setTimeout(resolve))
    scheduler.runFrame()
  }

  const markdownNow = () => {
    const saved = editor.serialize()
    return saved.ok ? saved.markdown : saved.reason
  }
  const item = (id: MenuItemId) => menu.shown.at(-1)![id]
  const enabled = () =>
    Object.entries(menu.shown.at(-1)!)
      .filter(([, { enabled }]) => enabled)
      .map(([id]) => id)
  const tooltips = () => new Set(formattingItems.map(({ id }) => item(id).tooltip))

  it('shows what is on, and why something does not fit the selection', async () => {
    await open('- one **two**\n', 3, 10)
    expect(item('bullet-list')).toEqual({ enabled: true, state: 'active', tooltip: null })
    expect(item('bold')).toEqual({ enabled: true, state: 'mixed', tooltip: null })
    expect(item('heading-1')).toEqual({
      enabled: false,
      state: 'inactive',
      tooltip: expect.stringContaining('Turn the list off first'),
    })
    expect(item('horizontal-rule')).toMatchObject({ enabled: false })
    expect(item('link')).toMatchObject({ enabled: true })
  })

  it('dims everything while the text has no focus, without a reason', async () => {
    scheduler.runFrame()
    expect(enabled()).toEqual([])
    expect(tooltips()).toEqual(new Set([null]))

    await open('a\n', 1)
    expect(enabled()).toContain('bold')
    field.focus()
    await settle()
    expect(enabled()).toEqual([])
    expect(item('paragraph').state).toBe('inactive')
    expect(tooltips()).toEqual(new Set([null]))
  })

  it('says that a document is read-only', async () => {
    await open('a\n', 1)
    await editor.load({ mode: 'read-only-unsupported', source: 'a', diagnostics: [] })
    readOnly = true
    connection.update()
    await settle()
    expect(enabled()).toEqual([])
    expect(tooltips()).toEqual(new Set(['Document is read-only.']))
  })

  it.each<[FormattingId, string]>([
    ['paragraph', 'one two\n'],
    ['heading-1', '# one two\n'],
    ['heading-2', '## one two\n'],
    ['heading-3', '### one two\n'],
    ['quote', '> one two\n'],
    ['bullet-list', '- one two\n'],
    ['numbered-list', '1. one two\n'],
    ['code-block', '```\none two\n```\n'],
    ['bold', '**one** two\n'],
    ['italic', '*one* two\n'],
    ['inline-code', '`one` two\n'],
  ])('runs %s, which is on afterwards, and keeps the selection', async (id, expected) => {
    await open('one two\n', 1, 4)
    menu.choose(id)
    await settle()
    expect(markdownNow()).toBe(expected)
    expect(item(id)).toMatchObject({ enabled: true, state: 'active' })
    expect(window.getSelection()!.toString()).toBe('one')
    expect(editor.acceptsCommands()).toBe(true)
  })

  it('inserts a horizontal rule at the caret, but never in place of text', async () => {
    await open('one two\n', 1, 4)
    menu.choose('horizontal-rule')
    expect(markdownNow()).toBe('one two\n')
    await open('one\n\ntwo\n', 4)
    menu.choose('horizontal-rule')
    expect(markdownNow()).toBe('one\n\n---\n\ntwo\n')
  })

  it('asks where a link should point', async () => {
    await open('one two\n', 1, 4)
    const requested = vi.fn()
    editor.onLinkRequest(requested)
    menu.choose('link')
    expect(requested).toHaveBeenCalledExactlyOnceWith({ href: null })
    expect(markdownNow()).toBe('one two\n')
  })

  it('undoes and redoes a command, and dims both when there is nothing left', async () => {
    const available = { enabled: true, state: 'inactive', tooltip: null }
    const dimmed = { ...available, enabled: false }
    await open('one two\n', 1)
    expect([item('undo'), item('redo')]).toEqual([dimmed, dimmed])

    menu.choose('heading-1')
    await settle()
    expect([item('undo'), item('redo')]).toEqual([available, dimmed])
    menu.choose('undo')
    await settle()
    expect(markdownNow()).toBe('one two\n')
    expect([item('undo'), item('redo')]).toEqual([dimmed, available])
    menu.choose('redo')
    await settle()
    expect(markdownNow()).toBe('# one two\n')
    expect([item('undo'), item('redo')]).toEqual([available, dimmed])
    expect(fieldHistory.run).not.toHaveBeenCalled()
  })

  it('leaves undo and redo to another text field that has the focus', async () => {
    await open('one two\n', 1)
    menu.choose('heading-1')
    fieldHistory.can.mockImplementation((id) => id === 'redo')
    field.focus()
    await settle()
    expect(enabled()).toEqual(['redo'])

    menu.choose('undo')
    menu.choose('redo')
    expect(fieldHistory.run.mock.calls).toEqual([['undo'], ['redo']])
    expect(markdownNow()).toBe('# one two\n')
  })

  it('shows the formatting bar, unless there is no text to edit', async () => {
    const requested = vi.fn()
    editor.onFormattingBarRequest(requested)
    await open('one two\n', 1)
    expect(item('formatting-bar')).toEqual({ enabled: true, state: 'inactive', tooltip: null })
    menu.choose('formatting-bar')
    expect(requested).toHaveBeenCalledOnce()

    field.focus()
    await settle()
    expect(item('formatting-bar')).toMatchObject({ enabled: false, tooltip: null })
    menu.choose('formatting-bar')
    await editor.load({ mode: 'read-only-unsupported', source: 'a', diagnostics: [] })
    readOnly = true
    connection.update()
    await settle()
    expect(item('formatting-bar')).toMatchObject({
      enabled: false,
      tooltip: 'Document is read-only.',
    })
    expect(requested).toHaveBeenCalledOnce()
  })

  it('stays as it is while the controls for the text have the focus', async () => {
    await open('one **two**\n', 5, 8)
    const before = menu.shown.at(-1)
    editor.setControlsFocused(true)
    field.focus()
    await settle()
    expect(menu.shown.at(-1)).toEqual(before)
    menu.choose('bold')
    expect(markdownNow()).toBe('one two\n')
  })

  it('hands the same state to other controls, and runs what is chosen there', async () => {
    await open('> ## one\n', 3)
    expect(onShow).toHaveBeenLastCalledWith(menu.shown.at(-1))
    expect(styleOf(onShow.mock.lastCall![0])?.name).toBe('Heading 2')

    connection.choose('bullet-list')
    // Without waiting for the next frame.
    connection.refresh()
    expect(styleOf(onShow.mock.lastCall![0])?.name).toBe('Bullet List')
    expect(onShow).toHaveBeenLastCalledWith(menu.shown.at(-1))
  })

  it('ignores a choice that comes after the text lost the focus', async () => {
    await open('one two\n', 1, 4)
    field.focus()
    menu.choose('bold')
    menu.choose('link')
    expect(markdownNow()).toBe('one two\n')
    expect(document.activeElement).toBe(field)
  })

  it('is told once a frame at most, and only when something changes', async () => {
    await open('one two\n', 1)
    const before = menu.shown.length
    for (const anchor of [2, 3, 4]) await open('one two\n', anchor)
    expect(menu.shown).toHaveLength(before)

    editor.execute({ type: 'toggle-bullet-list' })
    editor.execute({ type: 'toggle-strong' })
    expect(menu.shown).toHaveLength(before)
    scheduler.runFrame()
    expect(menu.shown).toHaveLength(before + 1)

    editor.execute({ type: 'toggle-strong' })
    connection.dispose()
    await settle()
    expect(menu.shown).toHaveLength(before + 1)
  })
})

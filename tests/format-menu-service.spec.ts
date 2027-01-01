// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { InMemoryFormatMenu } from '../src/adapters/in-memory/format-menu'
import { InMemoryScheduler } from '../src/adapters/in-memory/scheduler'
import { connectFormatMenu } from '../src/application/format-menu'

import type { EditorPort, FieldHistory } from '../src/domain/contracts'

/** `format-menu.spec.ts` has the menu with the real editor. This one runs without a browser. */
describe('connectFormatMenu without a page', () => {
  const editor = {
    acceptsCommands: vi.fn(() => true),
    commandState: vi.fn<EditorPort['commandState']>(() => 'inactive'),
    unavailableReason: vi.fn<EditorPort['unavailableReason']>(() => undefined),
    onCommandStateChange: vi.fn<EditorPort['onCommandStateChange']>(() => () => undefined),
    execute: vi.fn<EditorPort['execute']>(() => ({ applied: true })),
    requestLink: vi.fn(() => true),
  }
  const fieldHistory = {
    can: vi.fn<FieldHistory['can']>(() => false),
    run: vi.fn<FieldHistory['run']>(),
    onChange: vi.fn<FieldHistory['onChange']>(() => () => undefined),
  }
  let menu: InMemoryFormatMenu
  let scheduler: InMemoryScheduler
  let connection: ReturnType<typeof connectFormatMenu>

  beforeEach(() => {
    vi.clearAllMocks()
    menu = new InMemoryFormatMenu()
    scheduler = new InMemoryScheduler()
    connection = connectFormatMenu({
      editor: editor as unknown as EditorPort,
      fieldHistory,
      menu,
      scheduler,
      readOnly: () => false,
      onShow: () => {},
    })
  })

  it('shows the state of the text in the next frame, and again only when it changes', () => {
    expect(menu.shown).toHaveLength(0)
    scheduler.runFrame()
    expect(menu.shown).toHaveLength(1)
    connection.update()
    scheduler.runFrame()
    expect(menu.shown).toHaveLength(1)

    editor.commandState.mockImplementation(({ type }) =>
      type === 'toggle-strong' ? 'mixed' : 'inactive',
    )
    connection.update()
    connection.update()
    scheduler.runFrame()
    expect(menu.shown).toHaveLength(2)
    expect(menu.shown[1]!.bold).toEqual({ enabled: true, state: 'mixed', tooltip: null })
  })

  it('runs what is chosen until it is disposed', () => {
    menu.choose('heading-2')
    expect(editor.execute).toHaveBeenCalledExactlyOnceWith({
      type: 'set-block',
      block: 'heading',
      level: 2,
    })
    menu.choose('link')
    expect(editor.requestLink).toHaveBeenCalledOnce()
    menu.choose('undo')
    expect(editor.execute).toHaveBeenLastCalledWith({ type: 'undo' })
    expect(fieldHistory.run).not.toHaveBeenCalled()

    connection.dispose()
    menu.choose('bold')
    scheduler.runFrame()
    expect(editor.execute).toHaveBeenCalledTimes(2)
    expect(menu.shown).toHaveLength(0)
  })

  it('follows what can be undone in a text field while the text has no focus', () => {
    editor.acceptsCommands.mockReturnValue(false)
    scheduler.runFrame()
    expect(menu.shown.at(-1)!.undo.enabled).toBe(false)

    fieldHistory.can.mockImplementation((id) => id === 'undo')
    const [changed] = fieldHistory.onChange.mock.calls.at(-1)!
    changed()
    scheduler.runFrame()
    expect(menu.shown.at(-1)!.undo).toEqual({ enabled: true, state: 'inactive', tooltip: null })
    expect(menu.shown.at(-1)!.redo.enabled).toBe(false)
    expect(menu.shown.at(-1)!.bold.enabled).toBe(false)
  })
})

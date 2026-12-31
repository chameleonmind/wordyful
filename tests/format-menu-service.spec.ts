// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { InMemoryFormatMenu } from '../src/adapters/in-memory/format-menu'
import { InMemoryScheduler } from '../src/adapters/in-memory/scheduler'
import { connectFormatMenu } from '../src/application/format-menu'

import type { EditorPort } from '../src/domain/contracts'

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
  let menu: InMemoryFormatMenu
  let scheduler: InMemoryScheduler
  let connection: ReturnType<typeof connectFormatMenu>

  beforeEach(() => {
    vi.clearAllMocks()
    menu = new InMemoryFormatMenu()
    scheduler = new InMemoryScheduler()
    connection = connectFormatMenu({
      editor: editor as unknown as EditorPort,
      menu,
      scheduler,
      readOnly: () => false,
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

    connection.dispose()
    menu.choose('bold')
    scheduler.runFrame()
    expect(editor.execute).toHaveBeenCalledOnce()
    expect(menu.shown).toHaveLength(0)
  })
})

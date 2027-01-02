import { clearMocks, mockIPC, mockWindows } from '@tauri-apps/api/mocks'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { TauriMenuBar } from '../src/adapters/tauri/menu-bar'

import type { Channel } from '@tauri-apps/api/core'
import type { MenuState, FormattingId } from '../src/domain/contracts'

beforeEach(() => mockWindows('main'))
afterEach(clearMocks)

it('hands the items to the menu', async () => {
  const command = vi.fn()
  mockIPC(command)
  const items = {
    bold: { enabled: true, state: 'mixed', tooltip: null },
  } as unknown as MenuState
  await new TauriMenuBar().show(items)
  expect(command.mock.calls[0]!.slice(0, 2)).toEqual(['set_menu_items', { items }])
})

it('hears of the chosen items until it stops', () => {
  let channel!: Channel<FormattingId>
  mockIPC((command, args) => {
    if (command === 'register_menu_handler')
      channel = (args as { onChoose: Channel<FormattingId> }).onChoose
  })
  const handler = vi.fn()
  const stop = new TauriMenuBar().onChoose(handler)

  channel.onmessage('quote')
  stop()
  channel.onmessage('bold')
  expect(handler.mock.calls).toEqual([['quote']])
})

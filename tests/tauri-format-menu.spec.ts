import { clearMocks, mockIPC, mockWindows } from '@tauri-apps/api/mocks'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { TauriFormatMenu } from '../src/adapters/tauri/format-menu'

import type { Channel } from '@tauri-apps/api/core'
import type { FormatMenuState, FormattingId } from '../src/domain/contracts'

beforeEach(() => mockWindows('main'))
afterEach(clearMocks)

it('hands the items to the menu', async () => {
  const command = vi.fn()
  mockIPC(command)
  const items = {
    bold: { enabled: true, state: 'mixed', tooltip: null },
  } as unknown as FormatMenuState
  await new TauriFormatMenu().show(items)
  expect(command.mock.calls[0]!.slice(0, 2)).toEqual(['set_format_menu_items', { items }])
})

it('hears of the chosen items until it stops', () => {
  let channel!: Channel<FormattingId>
  mockIPC((command, args) => {
    if (command === 'register_format_menu_handler')
      channel = (args as { onChoose: Channel<FormattingId> }).onChoose
  })
  const handler = vi.fn()
  const stop = new TauriFormatMenu().onChoose(handler)

  channel.onmessage('quote')
  stop()
  channel.onmessage('bold')
  expect(handler.mock.calls).toEqual([['quote']])
})

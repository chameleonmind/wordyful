import { expect } from '@playwright/test'

import { serveWith } from './support'

import type { Page } from '@playwright/test'
import type { InMemoryFormatMenu } from '../../src/adapters/in-memory/format-menu'
import type { FormatMenuItemId } from '../../src/domain/contracts'

type TestWindow = Window & { formatMenu: InMemoryFormatMenu }

/** Opens the app so that the tests can see the menu that the system would show. */
export async function openWithMenu(
  page: Page,
  change = (runtime: string) => runtime,
  options?: Parameters<Page['goto']>[1],
) {
  await serveWith(page, '/src/application/runtime.ts', (source) =>
    change(source).replace(/new InMemoryFormatMenu\(\)/, '(window.formatMenu = $&)'),
  )
  await page.goto('/', options)
}

export const menu = (page: Page) =>
  page.evaluate(() => (window as unknown as TestWindow).formatMenu.shown.at(-1)!)
export const choose = (page: Page, item: FormatMenuItemId) =>
  page.evaluate((id) => (window as unknown as TestWindow).formatMenu.choose(id), item)

/** Waits until Undo and Redo are dimmed or not. */
export const expectHistory = (page: Page, undo: boolean, redo: boolean) =>
  expect
    .poll(async () => {
      const items = await menu(page)
      return { undo: items.undo.enabled, redo: items.redo.enabled }
    })
    .toEqual({ undo, redo })

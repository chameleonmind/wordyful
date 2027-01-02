import { expect } from '@playwright/test'

import { serveWith } from './support'

import type { Page } from '@playwright/test'
import type { InMemoryMenuBar } from '../../src/adapters/in-memory/menu-bar'
import type { MenuItemId } from '../../src/domain/contracts'

type TestWindow = Window & { menuBar: InMemoryMenuBar }

/** Opens the app so that the tests can see the menu that the system would show. */
export async function openWithMenu(
  page: Page,
  change = (runtime: string) => runtime,
  options?: Parameters<Page['goto']>[1],
) {
  await serveWith(page, '/src/application/runtime.ts', (source) =>
    change(source).replace(/new InMemoryMenuBar\(\)/, '(window.menuBar = $&)'),
  )
  await page.goto('/', options)
}

export const menu = (page: Page) =>
  page.evaluate(() => (window as unknown as TestWindow).menuBar.shown.at(-1)!)
export const choose = (page: Page, item: MenuItemId) =>
  page.evaluate((id) => (window as unknown as TestWindow).menuBar.choose(id), item)

/** Waits until Undo and Redo are dimmed or not. */
export const expectHistory = (page: Page, undo: boolean, redo: boolean) =>
  expect
    .poll(async () => {
      const items = await menu(page)
      return { undo: items.undo.enabled, redo: items.redo.enabled }
    })
    .toEqual({ undo, redo })

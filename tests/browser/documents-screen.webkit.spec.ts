import { expect, test } from '@playwright/test'

import { documentsScreen, itemAt, openDocument } from './support'
import {
  expectNoJump,
  openLongDocument,
  paragraphsOf,
  recordLine,
  scrollTop,
  settle,
  turnModeOff,
  typeInLongDocument,
} from './typewriter-support'

import type { Page } from '@playwright/test'

test.describe.configure({ mode: 'parallel' })

const editorOf = (page: Page) => page.locator('.ProseMirror')
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })

async function goThere(page: Page) {
  await page.keyboard.press('Meta+Shift+o')
  await expect(itemAt(page, 'Drafts/Long-form notes.md')).toBeFocused()
}

async function goBack(page: Page) {
  await page.keyboard.press('Escape')
  await expect(documentsScreen(page)).toHaveCount(0)
  await expect(editorOf(page)).toBeFocused()
  await settle(page)
}

for (const mode of ['on', 'off'] as const) {
  test(`the text is where it was, with typewriter mode ${mode}`, async ({ page }) => {
    await page.setViewportSize({ width: 1200, height: 800 })
    await openLongDocument(page)
    if (mode === 'off') await turnModeOff(page)
    await paragraphsOf(page).nth(20).click()
    await page.keyboard.type('ONE')
    await settle(page)
    const before = await scrollTop(page)
    expect(before).toBeGreaterThan(300)

    await goThere(page)
    // It neither scrolls nor takes keys while it is behind the screen.
    await page.keyboard.press('ArrowUp')
    await page.mouse.move(600, 600)
    await page.mouse.wheel(0, 400)
    await settle(page)
    expect(await scrollTop(page)).toBe(before)

    await goBack(page)
    expect(await scrollTop(page)).toBe(before)
    await page.keyboard.type('TWO')
    await expect(paragraphsOf(page).nth(20)).toContainText('ONETWO')
    await page.keyboard.press('Meta+z')
    await expect(paragraphsOf(page).nth(20)).not.toContainText('TWO')
    await page.keyboard.press('Meta+z')
    await expect(paragraphsOf(page).nth(20)).not.toContainText('ONE')
  })

  test(`the scrolled place is kept away from the caret, with typewriter mode ${mode}`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1200, height: 800 })
    await openLongDocument(page)
    if (mode === 'off') await turnModeOff(page)
    await paragraphsOf(page).nth(3).click()
    // Until then, the line may still come out from under the title bar.
    await page.waitForTimeout(400)
    await settle(page)
    await page.mouse.move(600, 400)
    await page.mouse.wheel(0, 900)
    await settle(page)
    const before = await scrollTop(page)
    await goThere(page)
    await goBack(page)
    expect(await scrollTop(page)).toBe(before)
  })
}

test('the line stays in its place when the window is resized behind the screen', async ({
  page,
}) => {
  await typeInLongDocument(page)
  await goThere(page)
  await page.setViewportSize({ width: 800, height: 600 })
  await settle(page)
  await goBack(page)
  await recordLine(page)
  await expectNoJump(page, 'after returning', () => page.keyboard.type('x'))
})

test('a selection is still there after the screen', async ({ page }) => {
  await openLongDocument(page)
  await paragraphsOf(page).nth(2).click()
  await page.keyboard.press('Shift+ArrowRight')
  await page.keyboard.press('Shift+ArrowRight')
  const selected = await page.evaluate(() => getSelection()!.toString())
  expect(selected).toHaveLength(2)
  await goThere(page)
  await expect(page.getByRole('toolbar', { name: 'Formatting bar' })).toHaveCount(0)
  await goBack(page)
  expect(await page.evaluate(() => getSelection()!.toString())).toBe(selected)
})

test('the focus is on the item after each dialog', async ({ page }) => {
  await openLongDocument(page)
  await goThere(page)
  await button(page, 'New folder').click()
  await page.keyboard.type('Ideas')
  await page.keyboard.press('Enter')
  await expect(itemAt(page, 'Drafts/Ideas')).toBeFocused()

  await itemAt(page, 'Drafts/Long-form notes.md').click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Rename' }).click()
  await expect(page.getByRole('textbox', { name: 'Name' })).toBeFocused()
  await page.keyboard.type('Notes')
  await page.keyboard.press('Enter')
  await expect(itemAt(page, 'Drafts/Notes.md')).toBeFocused()

  await button(page, 'Actions for “Notes”').click()
  await page.getByRole('menuitem', { name: 'Move to Trash' }).click()
  await page.keyboard.press('Escape')
  await expect(itemAt(page, 'Drafts/Notes.md')).toBeFocused()
})

test('⌃-click opens the menu, and not the document', async ({ page }) => {
  await openLongDocument(page)
  await goThere(page)
  await itemAt(page, 'Drafts/A portable chapter.md').click({ modifiers: ['Control'] })
  await page.waitForTimeout(200)
  await expect(documentsScreen(page)).toBeVisible()
  await expect(page.getByRole('menu')).toBeVisible()
})

test('a document opens where it was left', async ({ page }) => {
  await typeInLongDocument(page)
  const before = await scrollTop(page)
  await openDocument(page, 'Drafts/A portable chapter.md')
  await openDocument(page, 'Drafts/Long-form notes.md')
  await settle(page)
  expect(Math.abs((await scrollTop(page)) - before)).toBeLessThan(3)
})

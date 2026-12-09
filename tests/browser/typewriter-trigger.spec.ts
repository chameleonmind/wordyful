import { expect, test } from '@playwright/test'

async function openLongDocument(page: import('@playwright/test').Page) {
  await page.goto('/')
  await page.getByRole('button', { name: 'Browse files' }).click()
  await page.getByRole('treeitem', { name: 'Long-form notes.md' }).click()
  const stage = page.locator('[data-typewriter-scroll-viewport]')
  const editor = page.locator('.ProseMirror')
  const paragraphs = editor.locator('p')
  await expect(stage).toHaveAttribute('data-typewriter-active', 'true')
  await expect(paragraphs).toHaveCount(38)
  return { stage, editor, paragraphs }
}

async function adjustmentCount(stage: import('@playwright/test').Locator): Promise<number> {
  return Number((await stage.getAttribute('data-typewriter-adjustments')) ?? '0')
}

test('editable prose uses stable wrapping instead of pretty or balanced wrapping', async ({
  page,
}) => {
  await page.goto('/')
  const editor = page.locator('.ProseMirror')
  await expect(editor).toHaveCSS('text-wrap', 'wrap')
  await expect(editor.locator('h1')).toHaveCSS('text-wrap', 'wrap')
})

test('caret placement and selection never trigger typewriter centering', async ({ page }) => {
  const { stage, editor, paragraphs } = await openLongDocument(page)
  await paragraphs.nth(20).click()
  const afterClick = await adjustmentCount(stage)
  const scrollAfterClick = await stage.evaluate((element) => element.scrollTop)
  await page.waitForTimeout(120)
  expect(await adjustmentCount(stage)).toBe(afterClick)
  expect(await stage.evaluate((element) => element.scrollTop)).toBe(scrollAfterClick)

  await page.keyboard.press('Shift+ArrowLeft')
  const afterSelection = await adjustmentCount(stage)
  const scrollAfterSelection = await stage.evaluate((element) => element.scrollTop)
  await page.waitForTimeout(120)
  expect(await adjustmentCount(stage)).toBe(afterSelection)
  expect(await stage.evaluate((element) => element.scrollTop)).toBe(scrollAfterSelection)

  await page.keyboard.press('ArrowLeft')
  await page.keyboard.press('ArrowDown')
  const afterNavigation = await adjustmentCount(stage)
  await page.waitForTimeout(120)
  expect(await adjustmentCount(stage)).toBe(afterNavigation)

  const scrollBeforeDelete = await stage.evaluate((element) => element.scrollTop)
  await page.keyboard.press('Backspace')
  await page.waitForTimeout(120)
  expect(await adjustmentCount(stage)).toBe(afterNavigation)
  expect(await stage.evaluate((element) => element.scrollTop)).toBe(scrollBeforeDelete)
  await expect(stage).toHaveAttribute('data-typewriter-status', 'suspended')
  await expect(editor).toBeFocused()
})

test('typing new text resumes and triggers typewriter centering', async ({ page }) => {
  const { stage, paragraphs } = await openLongDocument(page)
  await paragraphs.nth(20).click()
  await stage.evaluate((element) => {
    element.scrollTop = Math.max(0, element.scrollTop - 180)
  })
  await expect(stage).toHaveAttribute('data-typewriter-status', 'suspended')
  const beforeTyping = await adjustmentCount(stage)

  await page.keyboard.insertText('x')

  await expect.poll(() => adjustmentCount(stage)).toBeGreaterThan(beforeTyping)
  await expect(stage).toHaveAttribute('data-typewriter-status', 'positioned')
  await expect
    .poll(async () => Number((await stage.getAttribute('data-typewriter-error')) ?? 'Infinity'))
    .toBeLessThanOrEqual(2)
})

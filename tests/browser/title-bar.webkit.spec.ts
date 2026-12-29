import { expect, test } from '@playwright/test'

import type { Page } from '@playwright/test'

// Runs in the engine of the desktop app, which has its own way to scroll to a caret that moves.
test.describe.configure({ mode: 'parallel' })
test.use({ viewport: { width: 900, height: 640 } })

const editorOf = (page: Page) => page.locator('.ProseMirror')
const stageOf = (page: Page) => page.locator('[data-typewriter-scroll-viewport]')

/** Where the drawn caret starts and ends in the window. */
const caretBox = (page: Page) =>
  page.evaluate(() => {
    const caret = document.querySelector<HTMLElement>('.drawn-caret')!
    const top =
      caret.parentElement!.getBoundingClientRect().top +
      Number(caret.style.transform.match(/-?[\d.]+/g)![1])
    return { top, bottom: top + parseFloat(caret.style.height) }
  })

async function open(page: Page, typewriterMode: 'on' | 'off') {
  await page.goto('/')
  await expect(page).toHaveTitle('A portable chapter.md — Manuscript — Wordyful')
  if (typewriterMode === 'off') {
    await page.keyboard.press('Meta+,')
    await page.getByRole('switch', { name: 'Typewriter mode' }).click()
    await page.keyboard.press('Escape')
  }
  await page.getByRole('button', { name: 'Browse files' }).click()
  await page.getByRole('treeitem', { name: 'Long-form notes.md' }).click()
  await expect(editorOf(page).locator('h1')).toHaveText('Typewriter positioning')
}

for (const mode of ['on', 'off'] as const)
  test(`the caret stays below the title bar as it moves up, with typewriter mode ${mode}`, async ({
    page,
  }) => {
    await open(page, mode)
    await editorOf(page).locator('p').nth(12).click()
    for (const key of ['ArrowUp', 'Shift+ArrowUp', 'Alt+ArrowUp']) {
      await stageOf(page).evaluate((stage) => (stage.scrollTop += 180))
      for (let step = 0; step < 8; step += 1) {
        await page.keyboard.press(key)
        await page.evaluate(() => new Promise(requestAnimationFrame))
        expect((await caretBox(page)).top, `${key} ${step}`).toBeGreaterThanOrEqual(44)
      }
      await page.keyboard.press('ArrowRight')
    }
    await page.keyboard.press('Meta+ArrowUp')
    await expect.poll(async () => (await caretBox(page)).top).toBeGreaterThanOrEqual(44)
  })

/** Scrolls until only a few pixels of the second line of a paragraph are below the title bar. */
async function coverSecondLine(page: Page) {
  const paragraph = editorOf(page).locator('p').nth(8)
  await paragraph.click()
  await paragraph.evaluate((element) => {
    const stage = element.closest('[data-typewriter-scroll-viewport]')!
    const range = document.createRange()
    range.selectNodeContents(element)
    const bottoms = [...range.getClientRects()].map(({ bottom }) => bottom)
    stage.scrollTop += bottoms.find((bottom) => bottom > bottoms[0]! + 5)! - 50
  })
  return (await paragraph.boundingBox())!.x + 100
}

test('a click on a line partly behind the title bar brings it out', async ({ page }) => {
  await open(page, 'off')
  await page.mouse.click(await coverSecondLine(page), 47)
  await expect.poll(async () => (await caretBox(page)).top).toBeGreaterThanOrEqual(44)
})

test('a double-click there selects the word under the pointer', async ({ page }) => {
  await open(page, 'off')
  const x = await coverSecondLine(page)
  const pressed = await page.evaluate((left) => {
    return document.caretRangeFromPoint(left, 47)!.startOffset
  }, x)
  // About as fast as a person, so that the page can react to the first click.
  for (const clickCount of [1, 2]) {
    await page.mouse.move(x, 47)
    await page.mouse.down({ clickCount })
    await page.mouse.up({ clickCount })
    await page.waitForTimeout(150)
  }
  const [from, to] = await page.evaluate(() => {
    const { startOffset, endOffset } = getSelection()!.getRangeAt(0)
    return [startOffset, endOffset] as const
  })
  expect(to).toBeGreaterThan(from)
  expect(from).toBeLessThanOrEqual(pressed)
  expect(to).toBeGreaterThanOrEqual(pressed)
})

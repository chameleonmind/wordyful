import { expect, test } from '@playwright/test'

import type { Page } from '@playwright/test'

// Runs in the engine of the desktop app, which drops the fraction of a scroll position.
test.describe.configure({ mode: 'parallel' })

const stageOf = (page: Page) => page.locator('[data-typewriter-scroll-viewport]')
const paragraphsOf = (page: Page) => page.locator('.ProseMirror p')

/** Waits until layout, scrolling and the frames they schedule are done. */
async function settle(page: Page) {
  await page.evaluate(async () => {
    await document.fonts.ready
    for (let frame = 0; frame < 4; frame += 1)
      await new Promise((resolve) => requestAnimationFrame(resolve))
  })
}

async function createDocument(page: Page) {
  await page.getByRole('button', { name: 'Browse files' }).click()
  await page.getByRole('button', { name: 'New document' }).click()
  await page.getByLabel('New document').fill('Fresh scene')
  await page.getByRole('button', { name: 'Create' }).click()
  await expect(page.getByRole('button', { name: 'Browse files' })).toContainText('Fresh scene.md')
  await expect(page.locator('.ProseMirror')).toBeFocused()
  await expect(page.locator('.ProseMirror')).toHaveText('')
  await settle(page)
}

const scrollRange = (page: Page) =>
  stageOf(page).evaluate((element) => element.scrollHeight - element.clientHeight)

type Recorder = { errors: number[]; keys: number }

/**
 * Notes in every drawn frame how far the line with the caret is from its place, 42% down the
 * window. It measures the text itself: what the app reports is from before it scrolled.
 */
async function recordLine(page: Page) {
  await page.evaluate(() => {
    const recorder: Recorder = { errors: [], keys: 0 }
    Reflect.set(globalThis, '__line', recorder)
    const stage = document.querySelector('[data-typewriter-scroll-viewport]')!

    const lineTop = () => {
      const { focusNode, focusOffset } = getSelection()!
      // The caret is in the text, or behind it in the block.
      const inText = focusNode instanceof Text
      const text = inText ? focusNode : focusNode!.childNodes[focusOffset - 1]
      const end = inText ? focusOffset : (text?.textContent?.length ?? 0)
      if (text instanceof Text && end > 0 && text.data[end - 1] !== '\n') {
        const range = document.createRange()
        range.setStart(text, end - 1)
        range.setEnd(text, end)
        return [...range.getClientRects()].at(-1)!.top
      }
      // A line without text has only the line break that ProseMirror puts in it.
      const element = inText ? focusNode.parentElement! : (focusNode as Element)
      const lineBreak = element.closest('p, pre')!.querySelector('.ProseMirror-trailingBreak')!
      return lineBreak.getBoundingClientRect().top
    }

    window.addEventListener('keydown', () => (recorder.keys += 1), true)
    // A message arrives after the frame is drawn, and after the callbacks of the app in it.
    const drawn = new MessageChannel()
    drawn.port1.onmessage = ({ data }) => {
      // After another key, the layout is one that no frame has shown yet.
      if (data === recorder.keys) {
        const { top, height } = stage.getBoundingClientRect()
        recorder.errors.push(lineTop() - (top + height * 0.42))
      }
      requestAnimationFrame(frame)
    }
    const frame = () => drawn.port2.postMessage(recorder.keys)
    requestAnimationFrame(frame)
  })
}

/** Presses a key, and returns the largest distance from its place that the line then had. */
async function press(page: Page, key: string): Promise<number> {
  await page.evaluate(() => ((Reflect.get(globalThis, '__line') as Recorder).errors = []))
  await page.keyboard.press(key)
  await page.waitForFunction(
    () => (Reflect.get(globalThis, '__line') as Recorder).errors.length >= 3,
  )
  const errors = await page.evaluate(() => (Reflect.get(globalThis, '__line') as Recorder).errors)
  return errors.reduce((worst, error) => (Math.abs(error) > Math.abs(worst) ? error : worst))
}

async function pressAndExpectNoJump(page: Page, key: string, moment: string) {
  const error = await press(page, key)
  expect.soft(Math.abs(error), `${moment}: ${error.toFixed(2)} px off`).toBeLessThanOrEqual(2)
}

const linesInLastParagraph = (page: Page) =>
  paragraphsOf(page)
    .last()
    .evaluate((element) =>
      Math.round(element.clientHeight / parseFloat(getComputedStyle(element).lineHeight)),
    )

async function typeUntilWrapped(page: Page) {
  const words = 'some words that go on until they wrap to the next line '.repeat(3)
  for (const [index, character] of [...words].entries()) {
    await pressAndExpectNoJump(page, character, `character ${index + 1} of the paragraph`)
    // A few more, because the line used to be corrected only by a later key.
    if (index % 5 === 0 && (await linesInLastParagraph(page)) === 2) return
  }
  throw new Error('The text did not wrap.')
}

for (const height of [480, 568, 900])
  test.describe(`in a window ${height} px high`, () => {
    test.use({ viewport: { width: 800, height } })

    test('new paragraphs in a new document start in their place', async ({ page }) => {
      await page.goto('/')
      await createDocument(page)
      expect.soft(await scrollRange(page), 'the scroll range of an empty document').toBe(0)
      await recordLine(page)

      await pressAndExpectNoJump(page, 'a', 'the first character')
      await pressAndExpectNoJump(page, 'Enter', 'Enter')
      await pressAndExpectNoJump(page, 'b', 'the first character of the second paragraph')
      await pressAndExpectNoJump(page, 'Backspace', 'Backspace on the last character')
      await pressAndExpectNoJump(page, 'Backspace', 'Backspace on the empty paragraph')
      await expect(paragraphsOf(page)).toHaveCount(1)
      await pressAndExpectNoJump(page, 'Backspace', 'Backspace on the only character')
      expect.soft(await scrollRange(page), 'the scroll range of an emptied document').toBe(0)
    })

    for (const [place, start, newLine] of [
      ['after a line break', 'a', 'Shift+Enter'],
      ['in a code block', '```', 'Enter'],
    ] as const)
      test(`new lines ${place} start in their place`, async ({ page }) => {
        await page.goto('/')
        await createDocument(page)
        await page.keyboard.type(start)
        await page.keyboard.press(newLine)
        await page.keyboard.type('b')
        await settle(page)
        await recordLine(page)

        await pressAndExpectNoJump(page, newLine, 'a new line')
        await pressAndExpectNoJump(page, 'c', 'its first character')
        await pressAndExpectNoJump(page, 'Backspace', 'Backspace on its last character')
        await pressAndExpectNoJump(page, 'Backspace', 'Backspace on the empty line')
        await pressAndExpectNoJump(page, 'Backspace', 'Backspace on the character before it')
      })

    test('a line that wraps in a new document stays in its place', async ({ page }) => {
      await page.goto('/')
      await createDocument(page)
      await recordLine(page)

      await typeUntilWrapped(page)
      while ((await linesInLastParagraph(page)) === 2)
        await pressAndExpectNoJump(page, 'Backspace', 'Backspace until the text no longer wraps')
    })

    test('a new document starts at its top after a scrolled one', async ({ page }) => {
      await page.goto('/')
      await page.getByRole('button', { name: 'Browse files' }).click()
      await page.getByRole('treeitem', { name: 'Long-form notes.md' }).click()
      await expect(paragraphsOf(page)).toHaveCount(38)
      await settle(page)
      await stageOf(page).evaluate((element) => (element.scrollTop = 1500))
      await settle(page)

      await createDocument(page)
      expect.soft(await stageOf(page).evaluate((element) => element.scrollTop)).toBe(0)
      await recordLine(page)
      for (const character of 'One') await pressAndExpectNoJump(page, character, character)
    })
  })

test('with the mode off, Backspace at the end of a document leaves the text where it is', async ({
  page,
}) => {
  await page.setViewportSize({ width: 800, height: 568 })
  await page.goto('/')
  await createDocument(page)
  await page.keyboard.press('Meta+,')
  await expect(page.getByRole('switch', { name: 'Typewriter mode' })).toBeFocused()
  await page.keyboard.press('Space')
  await page.keyboard.press('Escape')
  await expect(page.locator('.ProseMirror')).toBeFocused()
  for (let line = 0; line < 15; line += 1) {
    await page.keyboard.type('a')
    await page.keyboard.press('Enter')
  }
  await page.keyboard.type('b')
  await settle(page)

  const scrollTop = () => stageOf(page).evaluate((element) => element.scrollTop)
  const before = await scrollTop()
  expect(before).toBeGreaterThan(0)
  await page.keyboard.press('Backspace')
  await settle(page)
  expect(await scrollTop()).toBe(before)
})

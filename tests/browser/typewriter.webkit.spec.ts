import { expect, test } from '@playwright/test'

import type { Page } from '@playwright/test'

// Runs in the engine of the desktop app, which drops the fraction of a scroll position.
test.describe.configure({ mode: 'parallel' })

const stageOf = (page: Page) => page.locator('[data-typewriter-scroll-viewport]')
const paragraphsOf = (page: Page) => page.locator('.ProseMirror p')

const drawFrames = (page: Page, count: number) =>
  page.evaluate(async (frames) => {
    for (let frame = 0; frame < frames; frame += 1)
      await new Promise((resolve) => requestAnimationFrame(resolve))
  }, count)

/** Waits until layout, scrolling and the frames they schedule are done. */
async function settle(page: Page) {
  await page.evaluate(() => document.fonts.ready.then(() => undefined))
  await drawFrames(page, 4)
}

async function createDocument(page: Page) {
  await page.getByRole('button', { name: 'Browse files' }).click()
  await page.getByRole('button', { name: 'New document' }).click()
  await page.getByLabel('New document').fill('Fresh scene')
  await page.getByRole('button', { name: 'Create' }).click()
  await expect(page.locator('.title-bar-name')).toHaveText('Fresh scene.md')
  await expect(page.locator('.ProseMirror')).toBeFocused()
  await expect(page.locator('.ProseMirror')).toHaveText('')
  await settle(page)
}

const scrollRange = (page: Page) =>
  stageOf(page).evaluate((element) => element.scrollHeight - element.clientHeight)

async function turnModeOff(page: Page) {
  await page.keyboard.press('Meta+,')
  await expect(page.getByRole('switch', { name: 'Typewriter mode' })).toBeFocused()
  await page.keyboard.press('Space')
  await page.keyboard.press('Escape')
  await expect(page.locator('.ProseMirror')).toBeFocused()
}

async function openLongDocument(page: Page) {
  await page.goto('/')
  await page.getByRole('button', { name: 'Browse files' }).click()
  await page.getByRole('treeitem', { name: 'Long-form notes.md' }).click()
  await expect(paragraphsOf(page)).toHaveCount(38)
  await settle(page)
}

/** Types in the middle of a long document. The text above the line wraps with the window. */
async function typeInLongDocument(page: Page) {
  await page.setViewportSize({ width: 1200, height: 800 })
  await openLongDocument(page)
  await paragraphsOf(page).nth(20).click()
  await settle(page)
  await page.keyboard.type('x')
  await settle(page)
}

const scrollTop = (page: Page) => stageOf(page).evaluate((element) => element.scrollTop)

const paste = (page: Page, html: string) =>
  page.locator('.ProseMirror').evaluate((element, data) => {
    const clipboardData = new DataTransfer()
    clipboardData.setData('text/html', data)
    element.dispatchEvent(
      new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData }),
    )
  }, html)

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
    // After another key or a resize, the layout is one that no frame has shown yet.
    const layout = () => `${recorder.keys} ${innerWidth} ${innerHeight}`
    drawn.port1.onmessage = ({ data }) => {
      if (data === layout()) {
        const { top, height } = stage.getBoundingClientRect()
        recorder.errors.push(lineTop() - (top + height * 0.42))
      }
      requestAnimationFrame(frame)
    }
    const frame = () => drawn.port2.postMessage(layout())
    requestAnimationFrame(frame)
  })
}

/** The largest distance from its place that the line has from the start of `action` on. */
async function worstError(page: Page, action: () => Promise<void>): Promise<number> {
  const errors = () =>
    page.evaluate(() => (Reflect.get(globalThis, '__line') as Recorder).errors.splice(0))
  await errors()
  await action()
  await page.waitForFunction(
    () => (Reflect.get(globalThis, '__line') as Recorder).errors.length >= 3,
  )
  return (await errors()).reduce((worst, error) =>
    Math.abs(error) > Math.abs(worst) ? error : worst,
  )
}

async function expectNoJump(page: Page, moment: string, action: () => Promise<void>) {
  const error = await worstError(page, action)
  expect.soft(Math.abs(error), `${moment}: ${error.toFixed(2)} px off`).toBeLessThanOrEqual(2)
}

const pressAndExpectNoJump = (page: Page, key: string, moment: string) =>
  expectNoJump(page, moment, () => page.keyboard.press(key))

type Size = { width: number; height: number }

/** Resizes the window in small steps, like someone who drags its corner. */
async function dragTo(page: Page, { width, height }: Size) {
  const from = page.viewportSize()!
  const steps = Math.ceil(
    Math.max(Math.abs(width - from.width), Math.abs(height - from.height)) / 20,
  )
  for (let step = 1; step <= steps; step += 1) {
    await page.setViewportSize({
      width: Math.round(from.width + ((width - from.width) * step) / steps),
      height: Math.round(from.height + ((height - from.height) * step) / steps),
    })
    // Otherwise the next step comes before this one is drawn.
    await drawFrames(page, 2)
  }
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
      await openLongDocument(page)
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
  await turnModeOff(page)
  for (let line = 0; line < 15; line += 1) {
    await page.keyboard.type('a')
    await page.keyboard.press('Enter')
  }
  await page.keyboard.type('b')
  await settle(page)

  const before = await scrollTop(page)
  expect(before).toBeGreaterThan(0)
  await page.keyboard.press('Backspace')
  await settle(page)
  expect(await scrollTop(page)).toBe(before)
})

test.describe('while the window is resized', () => {
  test('the line being typed stays in its place, in every direction', async ({ page }) => {
    await typeInLongDocument(page)
    await recordLine(page)

    for (const size of [
      { width: 900, height: 800 },
      // The text has another size below 700 px.
      { width: 640, height: 800 },
      { width: 640, height: 480 },
      { width: 1200, height: 1000 },
      { width: 1200, height: 600 },
      { width: 800, height: 900 },
    ])
      await expectNoJump(page, `on the way to ${size.width} × ${size.height}`, () =>
        dragTo(page, size),
      )
  })

  test('a paste that moves the caret away does not bring the text along', async ({ page }) => {
    await typeInLongDocument(page)
    const before = await scrollTop(page)
    await paste(page, '<p>One</p><p>Two</p><p>Three</p>')
    await expect(paragraphsOf(page)).toHaveCount(40)
    await settle(page)
    expect(await scrollTop(page)).toBe(before)
    await dragTo(page, { width: 700, height: 800 })
    expect(await scrollTop(page)).toBe(before)

    // Back on its line, the caret is where the mode put it.
    await dragTo(page, { width: 1200, height: 800 })
    await page.keyboard.press('Meta+z')
    await settle(page)
    await recordLine(page)
    await expectNoJump(page, 'after undoing the paste', () =>
      dragTo(page, { width: 700, height: 800 }),
    )
  })

  test('a paste right after typing does not bring the text along', async ({ page }) => {
    await typeInLongDocument(page)
    await stageOf(page).hover()
    await page.mouse.wheel(0, 200)
    await settle(page)
    // The mode checks the place of the line once more in the frame after it scrolled.
    const pasted = await page.locator('.ProseMirror').evaluate(async (element) => {
      document.execCommand('insertText', false, 'y')
      await new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve)))
      const clipboardData = new DataTransfer()
      clipboardData.setData('text/html', '<p>One</p><p>Two</p><p>Three</p>')
      element.dispatchEvent(
        new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData }),
      )
      return element.closest('[data-typewriter-scroll-viewport]')!.scrollTop
    })
    await expect(paragraphsOf(page)).toHaveCount(40)
    await settle(page)
    expect(await scrollTop(page)).toBe(pasted)
  })

  const openAnother = async (page: Page, name: string) => {
    // Typing hides the title bar until the pointer is near it.
    await page.mouse.move(600, 10)
    await page.getByRole('button', { name: 'Browse files' }).click()
    await page.getByRole('treeitem', { name }).click()
    await expect(page.locator('.title-bar-name')).toHaveText(name)
  }

  for (const [moment, letGo] of [
    [
      'after scrolling away',
      async (page: Page) => {
        await stageOf(page).hover()
        await page.mouse.wheel(0, -900)
      },
    ],
    ['after a click', (page: Page) => paragraphsOf(page).nth(21).click()],
    ['after an arrow key', (page: Page) => page.keyboard.press('ArrowDown')],
    [
      'in a document that was only opened',
      async (page: Page) => {
        await openAnother(page, 'A portable chapter.md')
        await openAnother(page, 'Long-form notes.md')
        await expect(paragraphsOf(page)).toHaveCount(38)
      },
    ],
    [
      'with the mode off',
      async (page: Page) => {
        await turnModeOff(page)
        await page.keyboard.type('y')
      },
    ],
  ] as const)
    test(`the text does not move to the caret ${moment}`, async ({ page }) => {
      await typeInLongDocument(page)
      await letGo(page)
      await settle(page)
      const before = await scrollTop(page)
      expect(before).toBeGreaterThan(0)
      await dragTo(page, { width: 700, height: 800 })
      expect(await scrollTop(page)).toBe(before)
    })

  test('the line stays in its place while a drawer has the focus', async ({ page }) => {
    await typeInLongDocument(page)
    await recordLine(page)
    await page.keyboard.press('Meta+,')
    const typewriter = page.getByRole('switch', { name: 'Typewriter mode' })
    await expect(typewriter).toBeFocused()
    await expectNoJump(page, 'after typing', () => dragTo(page, { width: 700, height: 800 }))

    await page.keyboard.press('Space')
    await expect(typewriter).not.toBeChecked()
    await dragTo(page, { width: 900, height: 800 })
    await page.keyboard.press('Space')
    await expect(typewriter).toBeChecked()
    await settle(page)
    await expectNoJump(page, 'after turning the mode on', () =>
      dragTo(page, { width: 700, height: 600 }),
    )
  })

  test('composing text keeps the text still, and the line is back in its place afterwards', async ({
    page,
  }) => {
    await typeInLongDocument(page)
    const compose = (type: string) =>
      page
        .locator('.ProseMirror')
        .evaluate(
          (element, name) => element.dispatchEvent(new CompositionEvent(name, { bubbles: true })),
          type,
        )
    const before = await scrollTop(page)
    await compose('compositionstart')
    await dragTo(page, { width: 700, height: 800 })
    expect(await scrollTop(page)).toBe(before)

    // Nothing was composed in the end, so there is no typed text that would bring the line back.
    await compose('compositionend')
    await settle(page)
    await recordLine(page)
    await expectNoJump(page, 'after composing', () => settle(page))
  })

  test('the link popover stays next to its text', async ({ page }) => {
    await typeInLongDocument(page)
    await paragraphsOf(page).nth(20).dblclick()
    await page.keyboard.press('Meta+k')
    await page.getByLabel('Link destination').fill('https://example.com')
    await page.keyboard.press('Enter')
    const link = page.locator('.ProseMirror a')
    await link.click()
    await settle(page)
    await page.keyboard.type('x')
    await settle(page)
    await page.keyboard.press('Meta+k')
    await expect(page.getByLabel('Link destination')).toBeFocused()

    for (const size of [
      { width: 700, height: 800 },
      { width: 1000, height: 600 },
    ]) {
      await dragTo(page, size)
      const text = (await link.boundingBox())!
      expect(Math.abs(text.y - size.height * 0.42)).toBeLessThanOrEqual(2)
      const popover = (await page.getByRole('dialog', { name: 'Link' }).boundingBox())!
      expect(Math.abs(popover.y - (text.y + text.height + 6))).toBeLessThanOrEqual(1)
      expect(Math.abs(popover.x - text.x)).toBeLessThanOrEqual(1)
    }
  })
})

test('the line being typed stays in its place when fonts finish loading', async ({ page }) => {
  let loadFonts = () => {}
  const requested = new Promise<void>((resolve) => (loadFonts = resolve))
  await page.route(/\.ttf/, async (route) => {
    await requested
    await route.continue()
  })
  await page.setViewportSize({ width: 1200, height: 800 })
  await page.goto('/', { waitUntil: 'commit' })
  await page.getByRole('button', { name: 'Browse files' }).click()
  await page.getByRole('treeitem', { name: 'Long-form notes.md' }).click()
  await expect(paragraphsOf(page)).toHaveCount(38)
  await drawFrames(page, 4)
  await paragraphsOf(page).nth(20).click()
  await drawFrames(page, 4)
  await page.keyboard.type('x')
  await drawFrames(page, 4)

  const before = await scrollTop(page)
  loadFonts()
  await settle(page)
  // The text above the line has another height now.
  expect(await scrollTop(page)).not.toBe(before)
  await recordLine(page)
  await expectNoJump(page, 'with the fonts', () => settle(page))
})

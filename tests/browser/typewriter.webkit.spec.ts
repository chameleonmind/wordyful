import { expect, test } from '@playwright/test'

import {
  createDocument,
  dragTo,
  drawFrames,
  expectNoJump,
  openAnother,
  openLongDocument,
  paragraphsOf,
  paste,
  pressAndExpectNoJump,
  recordLine,
  scrollRange,
  scrollTop,
  settle,
  stageOf,
  turnModeOff,
  typeInLongDocument,
} from './typewriter-support'

import type { Page } from '@playwright/test'

// Runs in the engine of the desktop app, which drops the fraction of a scroll position.
test.describe.configure({ mode: 'parallel' })
// Without a glide, the line is in its place in every drawn frame. The glide has its own tests in
// `typewriter-glide.webkit.spec.ts`.
test.use({ contextOptions: { reducedMotion: 'reduce' } })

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

/** Acts like an input method that starts to compose. Playwright has none for WebKit. */
const startComposition = (page: Page, composed: string) =>
  page.locator('.ProseMirror').evaluate((editor, text) => {
    editor.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }))
    document.execCommand('insertText', false, text)
  }, composed)

/** Replaces the composed text before the caret with `text`, or cancels it if that is empty. */
const endComposition = (page: Page, composed: string, text: string) =>
  page.locator('.ProseMirror').evaluate(
    (editor, { length, text }) => {
      const input = (inputType: string) =>
        editor.dispatchEvent(
          new InputEvent('beforeinput', { inputType, isComposing: true, bubbles: true }),
        )
      const { focusNode, focusOffset } = getSelection()!
      const node = focusNode as Text
      const start = focusOffset - length
      // As WebKit does it. In between, a line without other text is empty and has no height.
      input('deleteCompositionText')
      node.deleteData(start, length)
      void editor.clientHeight
      if (text) {
        input('insertFromComposition')
        node.insertData(start, text)
      }
      getSelection()!.collapse(node, start + text.length)
      editor.dispatchEvent(new CompositionEvent('compositionend', { data: text, bubbles: true }))
    },
    { length: composed.length, text },
  )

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

test('composing an accented letter in a new line leaves the line in its place', async ({
  page,
}) => {
  await page.goto('/')
  await createDocument(page)
  await page.keyboard.type('a')
  await page.keyboard.press('Enter')
  await settle(page)
  await recordLine(page)

  await expectNoJump(page, 'Option+E', async () => {
    await startComposition(page, '´')
    await settle(page)
    // The input method also moves the selection within the text it composes.
    for (const offset of [0, 1]) {
      await page.evaluate((to) => {
        const { focusNode } = getSelection()!
        getSelection()!.collapse(focusNode, to)
      }, offset)
      await drawFrames(page, 3)
    }
  })
  await expect(stageOf(page)).toHaveAttribute('data-typewriter-status', 'positioned')

  await expectNoJump(page, 'E', async () => {
    await endComposition(page, '´', 'é')
    await settle(page)
  })
  await expect(paragraphsOf(page).last()).toHaveText('é')
})

for (const [composed, text] of [
  ['にほん', '日本'],
  ['´', 'é'],
] as const)
  test(`composing ${text} brings the line back to its place after scrolling`, async ({ page }) => {
    await typeInLongDocument(page)
    await stageOf(page).hover()
    await page.mouse.wheel(0, 200)
    await settle(page)
    await expect(stageOf(page)).toHaveAttribute('data-typewriter-status', 'free')
    const scrolled = await scrollTop(page)

    await startComposition(page, composed)
    await settle(page)
    expect(await scrollTop(page)).toBe(scrolled)

    await endComposition(page, composed, text)
    await expect(paragraphsOf(page).nth(20)).toContainText(`x${text}`)
    await settle(page)
    await recordLine(page)
    await expectNoJump(page, 'after composing', () => settle(page))
  })

test('composing out of view takes the line to its place at once, and then not further', async ({
  page,
}) => {
  await openLongDocument(page)
  await paragraphsOf(page).last().click()
  await page.keyboard.press('End')
  await stageOf(page).hover()
  await page.mouse.wheel(0, -20_000)
  await expect.poll(() => scrollTop(page)).toBe(0)
  await settle(page)

  await startComposition(page, '´')
  await recordLine(page)
  await expectNoJump(page, 'Option+E', () => settle(page))
  await expectNoJump(page, 'E', async () => {
    await endComposition(page, '´', 'é')
    await settle(page)
  })
})

test('cancelling a composition leaves the text where it was scrolled to', async ({ page }) => {
  await typeInLongDocument(page)
  const before = await paragraphsOf(page).nth(20).textContent()
  await stageOf(page).hover()
  await page.mouse.wheel(0, 200)
  await settle(page)
  const scrolled = await scrollTop(page)

  await startComposition(page, 'にほん')
  await expect(paragraphsOf(page).nth(20)).toContainText('xにほん')
  await endComposition(page, 'にほん', '')
  await settle(page)
  expect(await paragraphsOf(page).nth(20).textContent()).toBe(before)
  expect(await scrollTop(page)).toBe(scrolled)
  await expect(stageOf(page)).toHaveAttribute('data-typewriter-status', 'free')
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

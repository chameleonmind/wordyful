import { expect, test } from '@playwright/test'

import { openDocument, serveWith } from './support'
import {
  createDocument,
  dragTo,
  drawFrames,
  expectNoJump,
  framesOf,
  openLongDocument,
  paragraphsOf,
  recordLine,
  scrollRange,
  scrollTop,
  settle,
  stageOf,
  turnModeOff,
  typeInLongDocument,
} from './typewriter-support'

import type { Page } from '@playwright/test'
import type { Frame } from './typewriter-support'

// How the text moves to its place in typewriter mode, in the engine of the desktop app. Where it
// comes to rest is tested in `typewriter.webkit.spec.ts`, without a glide.
test.describe.configure({ mode: 'parallel' })

const windowHeight = 568
/** How far down the window the line being typed belongs. */
const placeOfLine = windowHeight * 0.42
test.use({ viewport: { width: 800, height: windowHeight } })

/** What was drawn while `keys` were pressed, and until the text was still. */
const framesAfter = (page: Page, ...keys: string[]) =>
  framesOf(page, async () => {
    for (const key of keys) await page.keyboard.press(key)
    await settle(page)
  })

/** The text went `down` or up in several steps, and the line ended up in its place. */
function expectGlide(frames: Frame[], direction: 'up' | 'down', moment: string) {
  const steps = frames.slice(1).map(({ scrollTop }, index) => scrollTop - frames[index]!.scrollTop)
  const moves = steps.filter((step) => step !== 0)
  expect.soft(moves.length, `${moment}: frames in which the text moved`).toBeGreaterThan(3)
  for (const move of moves)
    expect.soft(direction === 'up' ? move : -move, `${moment}: a step`).toBeGreaterThan(0)
  expect.soft(Math.abs(frames.at(-1)!.error), `${moment}: the end`).toBeLessThanOrEqual(2)
}

/** The drawn caret did not move up or down in the window. */
function expectCaretStill(frames: Frame[], moment: string) {
  const heights = frames.map(({ caret }) => caret!)
  const spread = Math.max(...heights) - Math.min(...heights)
  expect.soft(spread, `${moment}: how far the caret moved`).toBeLessThanOrEqual(2)
}

/** The drawn caret stayed next to its line. */
function expectCaretInLine(frames: Frame[], moment: string) {
  const distances = frames.map(({ caret, error }) => caret! - error)
  const spread = Math.max(...distances) - Math.min(...distances)
  expect.soft(spread, `${moment}: how far the caret moved in its line`).toBeLessThanOrEqual(2)
}

async function startWriting(page: Page) {
  await page.goto('/')
  await createDocument(page)
  await page.keyboard.type('One')
  await settle(page)
  await recordLine(page)
}

for (const key of ['Enter', 'Shift+Enter'])
  test(`the text glides up under the caret on ${key}`, async ({ page }) => {
    await startWriting(page)
    const frames = await framesAfter(page, key)
    expectGlide(frames, 'up', key)
    expectCaretStill(frames, key)
  })

/** Clicks a paragraph of the long document, scrolled so that it is at a height in the window. */
async function clickParagraphAt(page: Page, height: number) {
  await openLongDocument(page)
  const paragraph = paragraphsOf(page).nth(20)
  await paragraph.evaluate((element, top) => {
    const stage = element.closest('[data-typewriter-scroll-viewport]')!
    stage.scrollTop += element.getBoundingClientRect().top - top
  }, height)
  await settle(page)
  // In its first line.
  await paragraph.click({ position: { x: 60, y: 10 } })
  await settle(page)
}

for (const [place, height, direction] of [
  ['above', 90, 'down'],
  ['below', 450, 'up'],
] as const)
  test(`typing in a line ${place} its place glides it there together with the caret`, async ({
    page,
  }) => {
    await clickParagraphAt(page, height)
    await recordLine(page)

    const frames = await framesAfter(page, 'x')
    expectGlide(frames, direction, 'typing')
    expectCaretInLine(frames, 'typing')
  })

test('typing in a line out of view shows it at once and glides the rest', async ({ page }) => {
  await clickParagraphAt(page, 200)
  await recordLine(page)
  for (const [direction, distance] of [
    ['up', -2000],
    ['down', 2000],
  ] as const) {
    await stageOf(page).evaluate((element, pixels) => (element.scrollTop += pixels), distance)
    await settle(page)
    const before = await scrollTop(page)

    const frames = await framesAfter(page, 'x')
    const typed = frames.slice(frames.findIndex((frame) => frame.scrollTop !== before))
    // The line is somewhere between the title bar and the bottom of the window.
    expect.soft(typed[0]!.error).toBeGreaterThan(-placeOfLine + 40)
    expect.soft(typed[0]!.error).toBeLessThan(windowHeight - placeOfLine - 40)
    expectGlide(typed, direction, 'typing')
    expectCaretInLine(typed, 'typing')
  }
})

test('Backspace at the end of a document glides back what Enter moved', async ({ page }) => {
  await startWriting(page)
  await page.keyboard.press('Enter')
  await settle(page)
  const range = await scrollRange(page)

  const frames = await framesAfter(page, 'Backspace')
  expectGlide(frames, 'down', 'Backspace')
  expectCaretStill(frames, 'Backspace')
  expect(await scrollRange(page)).toBeLessThan(range)
  expect(await scrollTop(page)).toBe(await scrollRange(page))

  await page.keyboard.press('Meta+Backspace')
  await settle(page)
  await expect(page.locator('.ProseMirror')).toHaveText('')
  expect(await scrollRange(page)).toBe(0)
})

test('a line that wraps glides, and typing on does not hold it up', async ({ page }) => {
  await startWriting(page)
  const lines = () =>
    paragraphsOf(page).evaluate((element) => Math.round(element.clientHeight / 45))
  while ((await lines()) === 1) {
    const frames = await framesAfter(page, 'w', 'o', 'r', 'd', 'Space')
    if ((await lines()) === 1) continue
    expectGlide(frames, 'up', 'a wrap')
    expectCaretStill(frames, 'a wrap')
  }
})

test('composed text that wraps glides once the composition ends', async ({ page }) => {
  await startWriting(page)
  const compose = (type: string) =>
    page
      .locator('.ProseMirror')
      .evaluate(
        (element, name) => element.dispatchEvent(new CompositionEvent(name, { bubbles: true })),
        type,
      )
  const before = await scrollTop(page)
  await compose('compositionstart')
  await page.keyboard.insertText(' composed words'.repeat(6))
  await settle(page)
  expect(await scrollTop(page)).toBe(before)

  const frames = await framesOf(page, async () => {
    await compose('compositionend')
    await settle(page)
  })
  expectGlide(frames, 'up', 'the end of the composition')
})

test('holding Enter neither queues up glides nor moves the caret', async ({ page }) => {
  await startWriting(page)
  let lag = 0
  const frames = await framesOf(page, async () => {
    await page.keyboard.down('Enter')
    for (let repeat = 0; repeat < 20; repeat += 1) {
      await drawFrames(page, 2)
      await page.keyboard.down('Enter')
    }
    const from = await scrollTop(page)
    await page.keyboard.up('Enter')
    await settle(page)
    lag = (await scrollTop(page)) - from
  })
  expectGlide(frames, 'up', 'holding Enter')
  expectCaretStill(frames, 'holding Enter')
  expect(lag, 'how far the text was behind').toBeLessThan(74 * 4)
})

test('holding Backspace at the end of a document glides down under the caret', async ({ page }) => {
  await startWriting(page)
  for (let line = 0; line < 12; line += 1) await page.keyboard.press('Enter')
  await settle(page)
  const frames = await framesOf(page, async () => {
    for (let repeat = 0; repeat < 12; repeat += 1) {
      await page.keyboard.down('Backspace')
      await drawFrames(page, 2)
    }
    await page.keyboard.up('Backspace')
    await settle(page)
  })
  expectGlide(frames, 'down', 'holding Backspace')
  expectCaretStill(frames, 'holding Backspace')
  await expect(paragraphsOf(page)).toHaveCount(1)
  expect(await scrollRange(page)).toBe(0)
})

for (const [action, key] of [
  ['typing over', 'x'],
  ['cutting', 'Meta+x'],
] as const)
  test(`${action} the last paragraphs glides the text down`, async ({ page }) => {
    await startWriting(page)
    for (let line = 0; line < 5; line += 1) {
      await page.keyboard.press('Enter')
      await page.keyboard.type('more')
    }
    for (let line = 0; line < 2; line += 1) await page.keyboard.press('Shift+ArrowUp')
    // WebKit may have scrolled to the other end of the selection.
    await stageOf(page).evaluate((element) => (element.scrollTop = element.scrollHeight))
    await settle(page)
    const frames = await framesAfter(page, key)
    await expect(paragraphsOf(page)).toHaveCount(4)
    expectGlide(frames, 'down', action)
  })

test.describe('during a glide', () => {
  // Long enough to do something in the middle of it.
  const duration = 4000

  test.beforeEach(async ({ page }) => {
    await serveWith(page, '/src/adapters/milkdown/glide.ts', (source) =>
      source.replace(/(SHORTEST|LONGEST)_MS = \d+/g, `$1_MS = ${duration}`),
    )
  })

  /** Typewriter mode has the caret for as long as the text glides. */
  const glideEnds = (page: Page) =>
    expect(page.locator('.drawn-caret[data-pinned]')).toHaveCount(0, { timeout: 2 * duration })

  /** Types in a line below its place, and returns while the text still glides up. */
  async function startGlide(page: Page) {
    await clickParagraphAt(page, 450)
    const before = await scrollTop(page)
    await page.keyboard.press('x')
    await expect.poll(() => scrollTop(page)).toBeGreaterThan(before + 20)
  }

  async function expectStopped(page: Page) {
    const stopped = await scrollTop(page)
    await drawFrames(page, 20)
    expect(await scrollTop(page)).toBe(stopped)
    // The line has not reached its place, and the caret is back in it.
    const [caret, line] = await Promise.all([
      page.locator('.drawn-caret').boundingBox(),
      page.evaluate(() => {
        const { focusNode, focusOffset } = getSelection()!
        const range = document.createRange()
        range.setStart(focusNode!, focusOffset - 1)
        range.setEnd(focusNode!, focusOffset)
        return range.getBoundingClientRect().toJSON() as DOMRect
      }),
    ])
    expect(Math.abs(line.y - placeOfLine)).toBeGreaterThan(5)
    expect(Math.abs(caret!.y + caret!.height / 2 - line.y - line.height / 2)).toBeLessThan(8)
    return stopped
  }

  for (const [moment, act] of [
    ['a click', async (page: Page) => paragraphsOf(page).nth(20).click()],
    ['an arrow key', async (page: Page) => page.keyboard.press('ArrowLeft')],
  ] as const)
    test(`${moment} stops the text where it is`, async ({ page }) => {
      await startGlide(page)
      await act(page)
      await expectStopped(page)
    })

  test('scrolling stops the text where it is', async ({ page }) => {
    await startGlide(page)
    await stageOf(page).hover()
    await page.mouse.wheel(0, -5)
    await drawFrames(page, 10)
    await expectStopped(page)
  })

  test('starting to compose text brings the line to its place at once', async ({ page }) => {
    await startGlide(page)
    await recordLine(page)
    const frames = await framesOf(page, async () => {
      await page
        .locator('.ProseMirror')
        .evaluate((element) =>
          element.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true })),
        )
      await drawFrames(page, 10)
    })
    const jump = frames.findIndex(({ error }) => Math.abs(error) <= 2)
    expect(jump).toBeGreaterThanOrEqual(0)
    for (const { scrollTop } of frames.slice(jump)) expect(scrollTop).toBe(frames[jump]!.scrollTop)
  })

  test('another new line redirects the text without a step back', async ({ page }) => {
    await startGlide(page)
    await recordLine(page)
    const frames = await framesOf(page, async () => {
      await page.keyboard.press('Enter')
      await glideEnds(page)
    })
    expectGlide(frames, 'up', 'Enter')
  })

  test('taking back the new line stops the text where it is', async ({ page }) => {
    await clickParagraphAt(page, 238)
    const before = await scrollTop(page)
    await page.keyboard.press('Shift+Enter')
    await expect.poll(() => scrollTop(page)).toBeGreaterThan(before + 5)
    await page.keyboard.press('Backspace')
    await expectStopped(page)
  })

  test('undoing a deletion at the end of a document stops the text', async ({ page }) => {
    await startWriting(page)
    await page.keyboard.press('Enter')
    await glideEnds(page)
    await paragraphsOf(page).last().click()
    const before = await scrollTop(page)
    await page.keyboard.press('Backspace')
    await expect.poll(() => scrollTop(page)).toBeLessThan(before - 5)
    await page.keyboard.press('Meta+z')
    await expect(paragraphsOf(page)).toHaveCount(2)
    const stopped = await scrollTop(page)
    await drawFrames(page, 20)
    expect(await scrollTop(page)).toBe(stopped)
  })

  test('deleting a letter does not stop the text', async ({ page }) => {
    await startGlide(page)
    await page.keyboard.press('Backspace')
    await glideEnds(page)
    await recordLine(page)
    await expectNoJump(page, 'after the glide', () => drawFrames(page, 5))
  })

  test('the room below a shorter document goes away', async ({ page }) => {
    await startWriting(page)
    await page.keyboard.press('Enter')
    await settle(page)
    const [before, range] = [await scrollTop(page), await scrollRange(page)]
    await page.keyboard.press('Backspace')
    await expect.poll(() => scrollTop(page)).toBeLessThan(before - 5)

    await paragraphsOf(page).click()
    const stopped = await expectStopped(page)
    expect(stopped).toBeGreaterThan(0)
    expect(await scrollRange(page)).toBeLessThan(range)
    // It cannot be scrolled back to.
    await stageOf(page).evaluate((element) => (element.scrollTop = 0))
    await settle(page)
    expect(await scrollRange(page)).toBe(0)
  })

  test('scrolling up right after a deletion leaves the end of a long document as it was', async ({
    page,
  }) => {
    await openLongDocument(page)
    const range = await scrollRange(page)
    await paragraphsOf(page).last().click()
    await page.keyboard.press('Meta+ArrowDown')
    await page.keyboard.press('Enter')
    await glideEnds(page)
    const before = await scrollTop(page)
    await page.keyboard.press('Backspace')
    await expect.poll(() => scrollTop(page)).toBeLessThan(before - 5)

    await stageOf(page).hover()
    // A single tick can get lost, when the glide moves the text in the same moment.
    for (let tick = 0; tick < 6; tick += 1) {
      await page.mouse.wheel(0, -120)
      await drawFrames(page, 2)
    }
    await settle(page)
    expect(await scrollTop(page)).toBeLessThan(before - 300)
    expect(await scrollRange(page)).toBe(range)
  })

  test('the position to come back to is the one the text was going to', async ({ page }) => {
    await startGlide(page)
    await openDocument(page, 'Drafts/A portable chapter.md')
    await openDocument(page, 'Drafts/Long-form notes.md')
    await expect(paragraphsOf(page)).toHaveCount(38)
    await settle(page)
    const { y } = (await paragraphsOf(page).nth(20).boundingBox())!
    expect(Math.abs(y - placeOfLine)).toBeLessThanOrEqual(6)
  })

  test('turning the mode off leaves the text where it is', async ({ page }) => {
    await startGlide(page)
    await page.keyboard.press('Meta+,')
    const typewriter = page.getByRole('switch', { name: 'Typewriter mode' })
    await expect(typewriter).toBeFocused()
    const top = () =>
      paragraphsOf(page)
        .nth(20)
        .evaluate((element) => element.getBoundingClientRect().top)
    // In the page, because the text goes on moving until then.
    const [before, after] = await typewriter.evaluate((element) => {
      const paragraph = document.querySelectorAll('.ProseMirror p')[20]!
      const place = () => paragraph.getBoundingClientRect().top
      const start = place()
      ;(element as HTMLInputElement).click()
      return [start, place()]
    })
    expect(Math.abs(after! - before!)).toBeLessThanOrEqual(2)
    await drawFrames(page, 20)
    expect(Math.abs((await top()) - after!)).toBeLessThanOrEqual(2)
  })

  test('resizing the window brings the line to its place at once', async ({ page }) => {
    await startGlide(page)
    await page.setViewportSize({ width: 700, height: windowHeight })
    await drawFrames(page, 3)
    await recordLine(page)
    await expectNoJump(page, 'after a resize', () => drawFrames(page, 10))
  })
})

for (const [place, distance] of [
  ['in view', 0],
  ['far out of view', -3000],
] as const)
  test(`turning the mode on glides a line ${place} to its place`, async ({ page }) => {
    await clickParagraphAt(page, 450)
    await turnModeOff(page)
    await stageOf(page).evaluate((element, pixels) => (element.scrollTop += pixels), distance)
    await settle(page)
    const before = await scrollTop(page)
    await page.keyboard.press('Meta+,')
    await expect(page.getByRole('switch', { name: 'Typewriter mode' })).toBeFocused()
    await recordLine(page)

    const frames = await framesAfter(page, 'Space')
    // The mode adds room above the text first, which does not move it in the window.
    const moved = frames.slice(frames.findIndex((frame) => frame.scrollTop !== before))
    expectGlide(moved, 'up', 'the switch')
    expect(Math.abs(moved[0]!.error)).toBeLessThan(windowHeight - placeOfLine)
  })

test('the line does not glide while the window is resized', async ({ page }) => {
  await typeInLongDocument(page)
  await recordLine(page)
  for (const size of [
    { width: 900, height: 700 },
    { width: 640, height: 480 },
  ])
    await expectNoJump(page, `on the way to ${size.width} px`, () => dragTo(page, size))
})

test('the text does not glide with reduced motion or with the mode off', async ({ page }) => {
  await clickParagraphAt(page, 450)
  await recordLine(page)
  const moves = async (key: string) => {
    const frames = await framesAfter(page, key)
    return new Set(frames.map(({ scrollTop }) => scrollTop)).size - 1
  }
  await page.emulateMedia({ reducedMotion: 'reduce' })
  expect(await moves('x')).toBeLessThanOrEqual(1)
  expect(await moves('Enter')).toBeLessThanOrEqual(1)

  await page.emulateMedia({ reducedMotion: 'no-preference' })
  await turnModeOff(page)
  await settle(page)
  for (let line = 0; line < 8; line += 1) expect(await moves('Enter')).toBeLessThanOrEqual(1)
})

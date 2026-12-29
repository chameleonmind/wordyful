import { expect, test } from '@playwright/test'

import type { Locator, Page } from '@playwright/test'

test.describe.configure({ mode: 'parallel' })

const stageOf = (page: Page) => page.locator('[data-typewriter-scroll-viewport]')
const paragraphsOf = (page: Page) => page.locator('.ProseMirror p')

async function openDocument(page: Page, name: string, paragraphs: number) {
  await page.getByRole('button', { name: 'Browse files' }).click()
  await page.getByRole('treeitem', { name }).click()
  await expect(paragraphsOf(page)).toHaveCount(paragraphs)
  await settle(page)
}

async function openLongDocument(page: Page) {
  await page.goto('/')
  await openDocument(page, 'Long-form notes.md', 38)
}

/** Waits until layout, scrolling and the frames they schedule are done. */
async function settle(page: Page) {
  await page.evaluate(async () => {
    await document.fonts.ready
    for (let frame = 0; frame < 4; frame += 1)
      await new Promise((resolve) => requestAnimationFrame(resolve))
  })
}

/** Clicks a block and waits for the editor to take over the browser's selection. */
async function click(page: Page, block: Locator) {
  await block.click()
  await settle(page)
}

/** Flips the switch in the settings drawer, and leaves the drawer open. */
async function toggle(page: Page) {
  const typewriter = page.getByRole('switch', { name: 'Typewriter mode' })
  if (!(await typewriter.isVisible())) await page.keyboard.press('Meta+,')
  await expect(typewriter).toBeFocused()
  const checked = await typewriter.isChecked()
  await page.keyboard.press('Space')
  await expect(typewriter).toBeChecked({ checked: !checked })
  await settle(page)
}

async function closeDrawer(page: Page) {
  await page.keyboard.press('Escape')
  await expect(page.locator('.ProseMirror')).toBeFocused()
}

/** Where every block of the document is in the window. */
const blockTops = (page: Page) =>
  page
    .locator('.ProseMirror > *')
    .evaluateAll((blocks) => blocks.map((block) => block.getBoundingClientRect().top))

function expectSamePlaces(actual: number[], expected: number[]) {
  expect(actual.length).toBe(expected.length)
  for (const [index, top] of actual.entries())
    expect(Math.abs(top - expected[index]!), `block ${index}`).toBeLessThanOrEqual(2)
}

/** Where the character before the caret is in the window. */
const typedCharacter = (page: Page) =>
  page.evaluate(() => {
    const { focusNode, focusOffset } = getSelection()!
    const range = document.createRange()
    range.setStart(focusNode!, focusOffset - 1)
    range.setEnd(focusNode!, focusOffset)
    const { top, bottom } = range.getBoundingClientRect()
    return { top, bottom, windowHeight: window.innerHeight }
  })

/** How far the top of the line being typed is from 42% of the window height. */
async function distanceFromTarget(page: Page) {
  const { top, windowHeight } = await typedCharacter(page)
  return Math.abs(top - windowHeight * 0.42)
}

const padding = (page: Page) =>
  page.locator('.ProseMirror').evaluate((element) => {
    const style = getComputedStyle(element)
    return { top: parseFloat(style.paddingTop), bottom: parseFloat(style.paddingBottom) }
  })

test('turning the mode off leaves the text where it is, and on moves the caret line to its place', async ({
  page,
}) => {
  await openLongDocument(page)
  await click(page, paragraphsOf(page).nth(20))
  await page.keyboard.type('x')
  await settle(page)
  expect(await distanceFromTarget(page)).toBeLessThanOrEqual(2)

  const before = await blockTops(page)
  await toggle(page)
  expect(await padding(page)).toEqual({ top: 0, bottom: 0 })
  expectSamePlaces(await blockTops(page), before)

  // The line is brought back from wherever the writer scrolled it, without a keystroke.
  await stageOf(page).evaluate((element) => (element.scrollTop -= 500))
  await toggle(page)
  await expect(page.getByRole('switch', { name: 'Typewriter mode' })).toBeFocused()
  expect(await distanceFromTarget(page)).toBeLessThanOrEqual(2)
  expect((await padding(page)).top).toBeGreaterThan(100)
})

test('turning the mode off and on ten times is the same as doing it once', async ({ page }) => {
  await openLongDocument(page)
  await click(page, paragraphsOf(page).nth(20))
  await page.keyboard.type('x')
  await settle(page)
  const toggleTwice = async () => {
    await toggle(page)
    await toggle(page)
    return { padding: await padding(page), tops: await blockTops(page) }
  }

  const once = await toggleTwice()
  for (let round = 1; round < 10; round += 1) {
    const again = await toggleTwice()
    expect(again.padding).toEqual(once.padding)
    expectSamePlaces(again.tops, once.tops)
  }
})

test('with text selected, turning the mode on leaves the text where it is', async ({ page }) => {
  await openLongDocument(page)
  await click(page, paragraphsOf(page).nth(20))
  await toggle(page)
  await closeDrawer(page)
  await page.keyboard.press('Shift+ArrowLeft')
  await settle(page)

  const before = await blockTops(page)
  await toggle(page)
  expect((await padding(page)).top).toBeGreaterThan(100)
  expectSamePlaces(await blockTops(page), before)
})

test('at the start of a document the text shifts only as far as it has to', async ({ page }) => {
  await openLongDocument(page)
  // Up here the mode makes room above the first line, which goes away with it.
  const withMode = await blockTops(page)
  await toggle(page)
  expect(await stageOf(page).evaluate((element) => element.scrollTop)).toBe(0)
  const withoutMode = await blockTops(page)
  expect(withoutMode[0]!).toBeLessThan(withMode[0]!)

  // Turning it on again needs no shift. The selection keeps a caret line from being moved.
  await closeDrawer(page)
  await click(page, page.locator('.ProseMirror h1'))
  await page.keyboard.press('Shift+ArrowLeft')
  await settle(page)
  await toggle(page)
  expectSamePlaces(await blockTops(page), withoutMode)
})

for (const { name, scrollTop } of [
  { name: 'the middle', scrollTop: 1500 },
  { name: 'near the start', scrollTop: 300 },
])
  test(`a document scrolled to ${name} reopens in the same place in either mode`, async ({
    page,
  }) => {
    await openLongDocument(page)
    await stageOf(page).evaluate((element, value) => (element.scrollTop = value), scrollTop)
    await settle(page)
    const before = await blockTops(page)
    const reopenAfterToggle = async () => {
      await openDocument(page, 'A portable chapter.md', 6)
      await toggle(page)
      await closeDrawer(page)
      await openDocument(page, 'Long-form notes.md', 38)
    }

    await reopenAfterToggle()
    expect((await padding(page)).top).toBe(0)
    expectSamePlaces(await blockTops(page), before)

    await reopenAfterToggle()
    expect((await padding(page)).top).toBeGreaterThan(100)
    expectSamePlaces(await blockTops(page), before)
  })

for (const mode of ['on', 'off'])
  test(`with the mode ${mode}, a document reopens in the same place in a shorter window`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1200, height: 1000 })
    await openLongDocument(page)
    if (mode === 'off') {
      await toggle(page)
      await closeDrawer(page)
    }
    for (const scrollTop of [0, 1500]) {
      await stageOf(page).evaluate((element, value) => (element.scrollTop = value), scrollTop)
      await settle(page)
      const before = await blockTops(page)
      await openDocument(page, 'A portable chapter.md', 6)
      await page.setViewportSize({ width: 1200, height: 600 })
      await openDocument(page, 'Long-form notes.md', 38)
      if (scrollTop) expectSamePlaces(await blockTops(page), before)
      else expect(await stageOf(page).evaluate((element) => element.scrollTop)).toBe(0)
      await page.setViewportSize({ width: 1200, height: 1000 })
    }
  })

/** The free space below the block with the caret, in lines of body text. */
const linesBelowCaret = (page: Page) =>
  page.evaluate(() => {
    const { focusNode } = getSelection()!
    const element = focusNode instanceof Element ? focusNode : focusNode!.parentElement!
    const block = element.closest('.ProseMirror > *')!
    const bodyLine = parseFloat(
      getComputedStyle(document.querySelector('.ProseMirror')!).lineHeight,
    )
    return (window.innerHeight - block.getBoundingClientRect().bottom) / bodyLine
  })

for (const size of [
  { width: 800, height: 600 },
  { width: 640, height: 480 },
])
  for (const place of ['middle', 'end'] as const)
    test(`with the mode off, three lines stay free below new lines at the ${place} in ${size.width} × ${size.height}`, async ({
      page,
    }) => {
      await page.setViewportSize(size)
      await openLongDocument(page)
      await toggle(page)
      await closeDrawer(page)
      await click(page, paragraphsOf(page).nth(20))
      await page.keyboard.press(place === 'middle' ? 'End' : 'Meta+ArrowDown')

      for (let line = 0; line < 25; line += 1) {
        await page.keyboard.press('Enter')
        await page.keyboard.type(`${line}`)
        await settle(page)
        expect(await linesBelowCaret(page), `line ${line}`).toBeGreaterThanOrEqual(3)
      }
    })

test('with the mode off, typing does not hide the scrollbar', async ({ page }) => {
  await openLongDocument(page)
  await click(page, paragraphsOf(page).nth(20))
  await page.keyboard.type('x')
  await expect(stageOf(page)).not.toHaveCSS('scrollbar-color', 'auto')

  await toggle(page)
  await expect(stageOf(page)).toHaveCSS('scrollbar-color', 'auto')
  await closeDrawer(page)
  await page.keyboard.type('y')
  await settle(page)
  await expect(stageOf(page)).toHaveCSS('scrollbar-color', 'auto')
})

test('with the mode off, typing scrolls only when the line gets close to the bottom', async ({
  page,
}) => {
  await openLongDocument(page)
  await toggle(page)
  await closeDrawer(page)
  await click(page, paragraphsOf(page).nth(20))
  // Puts the line in the upper half of the window.
  const scrollTop = () => stageOf(page).evaluate((element) => element.scrollTop)
  await paragraphsOf(page)
    .nth(20)
    .evaluate((element) => {
      const stage = element.closest('[data-typewriter-scroll-viewport]')!
      stage.scrollTop += element.getBoundingClientRect().top - 200
    })
  const before = await scrollTop()
  await page.keyboard.type('x')
  await settle(page)
  expect(await scrollTop()).toBe(before)

  // Close to the bottom, it is typing that makes the room, and nothing else.
  const { bottom, windowHeight } = await typedCharacter(page)
  await stageOf(page).evaluate(
    (element, distance) => {
      element.scrollTop -= distance
    },
    windowHeight - 20 - bottom,
  )
  const nearBottom = await scrollTop()
  await page.keyboard.press('Backspace')
  await page.keyboard.press('ArrowLeft')
  await settle(page)
  expect(await scrollTop()).toBe(nearBottom)
  await page.keyboard.type('y')
  await settle(page)
  expect(await scrollTop()).toBeGreaterThan(nearBottom)
})

for (const mode of ['on', 'off'])
  test(`with the mode ${mode}, typing over several selected paragraphs counts as typing`, async ({
    page,
  }) => {
    await openLongDocument(page)
    if (mode === 'off') {
      await toggle(page)
      await closeDrawer(page)
    }
    await click(page, paragraphsOf(page).nth(19))
    await paragraphsOf(page)
      .nth(20)
      .click({ modifiers: ['Shift'] })
    await settle(page)
    // Puts the start of the selection, where the text goes, just above the bottom edge.
    await stageOf(page).evaluate((element) => {
      const { top } = getSelection()!.getRangeAt(0).getClientRects()[0]!
      element.scrollTop -= window.innerHeight - 40 - top
    })
    await settle(page)

    await page.keyboard.type('x')
    await settle(page)
    await expect(paragraphsOf(page)).toHaveCount(37)
    if (mode === 'on') expect(await distanceFromTarget(page)).toBeLessThanOrEqual(2)
    else {
      const { bottom, windowHeight } = await typedCharacter(page)
      expect(windowHeight - bottom).toBeGreaterThanOrEqual(3 * 32)
    }
  })

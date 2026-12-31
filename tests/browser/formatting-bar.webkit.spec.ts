import { expect, test } from '@playwright/test'

import {
  barOf,
  boxOf,
  clickIn,
  controlOf,
  drag,
  editorOf,
  listOf,
  moveOn,
  openAtCaret,
  openDocument,
  selectedText,
  serveDocument,
  styleButton,
  waitForNothing,
} from './formatting-bar-support'
import { drawFrames, scrollTop, settle } from './typewriter-support'

import type { Page } from '@playwright/test'

test.describe.configure({ mode: 'parallel' })
test.use({ viewport: { width: 800, height: 600 } })

const GAP = 6
/** Where the title bar ends. */
const TITLE_BAR = 44

const placeOf = async (page: Page) => {
  await expect(barOf(page)).toBeVisible()
  await drawFrames(page, 3)
  // Not `boundingBox`, which also has the entrance in it.
  return barOf(page).evaluate((bar: HTMLElement) => ({
    left: bar.offsetLeft,
    right: bar.offsetLeft + bar.offsetWidth,
    top: bar.offsetTop,
    bottom: bar.offsetTop + bar.offsetHeight,
  }))
}

/** Compares places in the window. The bar is at whole pixels, and the text is not. */
const expectAt = (actual: number, expected: number, what: string) =>
  expect(Math.abs(actual - expected), `${what}: ${actual}, not ${expected}`).toBeLessThanOrEqual(
    1.5,
  )

const scrollBy = (page: Page, distance: number) =>
  page
    .locator('[data-typewriter-scroll-viewport]')
    .evaluate((stage, top) => stage.scrollBy({ top, behavior: 'instant' }), distance)

const lines = Array.from({ length: 30 }, (_, index) => `Line number ${index + 1}q here.`)

async function openLines(page: Page) {
  await serveDocument(page, `${lines.join('\n\n')}\n`)
  await expect(editorOf(page)).toBeFocused()
  await page.evaluate(() => document.fonts.ready)
}

test('is below the text, and above it after selecting upward over lines', async ({ page }) => {
  await openDocument(page)
  await drag(page, 'charlie')
  let [place, text] = [await placeOf(page), await boxOf(page, 'charlie')]
  expectAt(place.top, text.bottom + GAP, 'top')
  expectAt(place.left, text.left, 'left')

  // Backwards in one line.
  await moveOn(page)
  await drag(page, 'delta', 'bravo')
  place = await placeOf(page)
  expectAt(place.top, (await boxOf(page, 'bravo')).bottom + GAP, 'top')

  // Down to another line, where the selected text begins at its start.
  await moveOn(page)
  await drag(page, 'charlie', 'foxtrot')
  ;[place, text] = [await placeOf(page), await boxOf(page, 'foxtrot')]
  expectAt(place.top, text.bottom + GAP, 'top')
  expectAt(place.left, (await boxOf(page, 'Echo')).left, 'left')

  await moveOn(page)
  const [from, to] = [await boxOf(page, 'golf'), await boxOf(page, 'charlie')]
  await page.mouse.move(from.right, (from.top + from.bottom) / 2)
  await page.mouse.down()
  await page.mouse.move(to.left, (to.top + to.bottom) / 2, { steps: 5 })
  await page.mouse.up()
  place = await placeOf(page)
  expect(await selectedText(page)).toMatch(/^charlie[^]*golf$/)
  expectAt(place.bottom, to.top - GAP, 'bottom')
  expectAt(place.left, to.left, 'left')
})

test('goes to the other side without room, and never over the line it belongs to', async ({
  page,
}) => {
  await openLines(page)
  // There is no room below the last line that is in view.
  await scrollBy(page, (await boxOf(page, '12q')).bottom - 585)
  await drag(page, '12q')
  expectAt((await placeOf(page)).bottom, (await boxOf(page, '12q')).top - GAP, 'bottom')

  // Now there is none above the first line either, so it covers selected text.
  await moveOn(page)
  await page.setViewportSize({ width: 800, height: 380 })
  await settle(page)
  await scrollBy(page, (await boxOf(page, '8q')).top - 55)
  await drag(page, '8q', '12q')
  const [first, last] = [await boxOf(page, '8q'), await boxOf(page, '12q')]
  expect(first.top).toBeLessThan(TITLE_BAR + 40)
  expect(last.bottom).toBeGreaterThan(380 - 40)
  expect(last.bottom).toBeLessThan(380)
  expectAt((await placeOf(page)).bottom, last.top - GAP, 'bottom')
})

test('stays in the window and out of the title bar', async ({ page }) => {
  await openLines(page)
  await drag(page, '3q')
  await scrollBy(page, (await boxOf(page, '3q')).top - 60)
  let place = await placeOf(page)
  expect(place.top).toBeGreaterThanOrEqual(TITLE_BAR)

  // Near the right edge, it moves to the left as far as it has to.
  await moveOn(page)
  await page.setViewportSize({ width: 320, height: 600 })
  await settle(page)
  await drag(page, '5q')
  place = await placeOf(page)
  expect(place.right).toBeLessThanOrEqual(320 - 8)
  expect(place.left).toBeGreaterThanOrEqual(8)
})

test('follows its line, hides without it, and waits at the edge with the focus', async ({
  page,
}) => {
  await openLines(page)
  await drag(page, '3q')
  const before = await placeOf(page)
  await scrollBy(page, 40)
  await expect.poll(async () => (await placeOf(page)).top).toBe(before.top - 40)

  await scrollBy(page, 800)
  await expect(barOf(page)).toBeHidden()
  await scrollBy(page, -800)
  await expect(barOf(page)).toBeVisible()
  expect((await placeOf(page)).top).toBe(before.top - 40)

  // The window makes the text narrower or wider.
  await page.setViewportSize({ width: 700, height: 500 })
  await settle(page)
  await expect
    .poll(async () => Math.abs((await placeOf(page)).left - (await boxOf(page, '3q')).left))
    .toBeLessThan(1.5)

  await page.keyboard.press('Control+Shift+P')
  await expect(styleButton(page)).toBeFocused()
  await scrollBy(page, 800)
  await drawFrames(page, 3)
  await expect(barOf(page)).toBeVisible()
  expect((await placeOf(page)).top).toBe(TITLE_BAR)
  await expect(styleButton(page)).toBeFocused()
})

test('follows the text when its font arrives late', async ({ page }) => {
  let sendFonts = () => {}
  const fontsMayCome = new Promise<void>((resolve) => (sendFonts = resolve))
  await page.route(/\.ttf/, async (route) => {
    await fontsMayCome
    await route.continue()
  })
  // The page only counts as loaded with its fonts.
  await serveDocument(page, 'Alpha bravo charlie delta.\n', { waitUntil: 'commit' })
  await expect(editorOf(page)).toBeFocused()
  await drag(page, 'charlie')
  await expect(barOf(page)).toBeVisible()
  const before = await boxOf(page, 'charlie')

  sendFonts()
  await expect.poll(async () => (await boxOf(page, 'charlie')).bottom).not.toBe(before.bottom)
  const [place, text] = [await placeOf(page), await boxOf(page, 'charlie')]
  expectAt(place.left, text.left, 'left')
  expectAt(place.top, text.bottom + GAP, 'top')
})

test('is next to the caret, also at the end of a wrapped line', async ({ page }) => {
  await serveDocument(page, `${'Many words that wrap over several lines. '.repeat(6)}\n`)
  await expect(editorOf(page)).toBeFocused()
  await clickIn(page, 'words')
  await page.keyboard.press('Meta+ArrowRight')
  await drawFrames(page, 2)
  const caret = (await page.locator('.drawn-caret').boundingBox())!
  await page.keyboard.press('Control+Shift+P')
  const place = await placeOf(page)
  expect(place.top - (caret.y + caret.height)).toBeGreaterThanOrEqual(0)
  expect(place.top - (caret.y + caret.height)).toBeLessThan(20)
  // At the right, the window leaves no more room.
  expect(place.right).toBe(800 - 8)
})

test('the list opens on the side away from the selected text', async ({ page }) => {
  await page.setViewportSize({ width: 800, height: 700 })
  await openDocument(page)
  await drag(page, 'Title')
  await styleButton(page).click()
  const isAbove = async () =>
    (await listOf(page).boundingBox())!.y < (await barOf(page).boundingBox())!.y
  expect(await isAbove()).toBe(false)

  // Without room there, it opens over the text.
  await moveOn(page)
  await page.setViewportSize({ width: 800, height: 420 })
  await settle(page)
  await openAtCaret(page, 'Listed')
  await scrollBy(page, (await boxOf(page, 'Listed')).bottom - 340)
  await drawFrames(page, 3)
  await page.keyboard.press('Enter')
  await expect(listOf(page)).toBeVisible()
  expect(await isAbove()).toBe(true)
})

test('appears after dragging from the margin, but not after a click there', async ({ page }) => {
  await page.setViewportSize({ width: 1200, height: 700 })
  await openDocument(page)
  const margin = (await editorOf(page).boundingBox())!.x - 60
  const [start, end] = [await boxOf(page, 'Alpha'), await boxOf(page, 'charlie')]
  await page.mouse.move(margin, start.top + 10)
  await page.mouse.down()
  await page.mouse.move(end.right - 1, start.top + 10, { steps: 5 })
  await page.mouse.up()
  await expect(barOf(page)).toBeVisible()
  expect(await selectedText(page)).toMatch(/bravo charlie$/)

  await page.mouse.click(margin, start.top + 10)
  await waitForNothing(page)
  await expect(barOf(page)).toHaveCount(0)
})

test('a right-click or a click with Control does not show it', async ({ page }) => {
  await openDocument(page)
  // WebKit selects the word for the menu.
  await clickIn(page, 'bravo', { button: 'right' })
  await waitForNothing(page)
  await expect(barOf(page)).toHaveCount(0)
  await clickIn(page, 'golf', { modifiers: ['Control'] })
  await waitForNothing(page)
  await expect(barOf(page)).toHaveCount(0)
})

test('Tab goes around the controls and never leaves them', async ({ page }) => {
  await openDocument(page)
  await openAtCaret(page, 'bravo')
  const names = ['Bold', 'Italic', 'Inline Code', 'Link']
  for (const name of names) {
    await page.keyboard.press('Tab')
    await expect(controlOf(page, name)).toBeFocused()
  }
  await page.keyboard.press('Tab')
  await expect(styleButton(page)).toBeFocused()
  for (const name of ['Link', 'Inline Code', 'Italic', 'Bold']) {
    await page.keyboard.press('Shift+Tab')
    await expect(controlOf(page, name)).toBeFocused()
  }
  // The pointer leaves the focus where it is.
  await controlOf(page, 'Italic').click()
  await expect(controlOf(page, 'Bold')).toBeFocused()

  await page.keyboard.press('Alt+Shift+Tab')
  await expect(styleButton(page)).toBeFocused()
  await expect(styleButton(page)).toHaveCSS('outline-style', 'solid')
  await page.keyboard.press('Enter')
  await expect(listOf(page)).toBeVisible()
  await page.keyboard.press('Tab')
  await expect(listOf(page)).toHaveCount(0)
  await expect(controlOf(page, 'Bold')).toBeFocused()
})

test('keys do not change the text while the focus is in the bar', async ({ page }) => {
  await openDocument(page)
  const text = await editorOf(page).innerText()
  await drag(page, 'bravo')
  await page.keyboard.press('Control+Shift+P')
  await expect(styleButton(page)).toBeFocused()
  // WebKit edits where the selection is, although a button has the focus.
  for (const key of ['Backspace', 'Alt+Backspace', 'Meta+Backspace', 'Delete', 'Control+k', 'x']) {
    await page.keyboard.press(key)
    await drawFrames(page, 2)
    expect(await editorOf(page).innerText(), key).toBe(text)
    await expect(styleButton(page)).toBeFocused()
  }
  // It also sends these to the text. The keys would use the clipboard of the system.
  for (const type of ['cut', 'paste']) {
    await editorOf(page).evaluate((editor, name) => {
      const clipboardData = new DataTransfer()
      clipboardData.setData('text/plain', 'pasted')
      editor.dispatchEvent(
        new ClipboardEvent(name, { bubbles: true, cancelable: true, clipboardData }),
      )
    }, type)
    await drawFrames(page, 2)
    expect(await editorOf(page).innerText(), type).toBe(text)
    await expect(styleButton(page)).toBeFocused()
  }
})

test('its shortcut opens it at the edge while the line is out of view', async ({ page }) => {
  await openLines(page)
  await drag(page, '3q')
  await expect(barOf(page)).toBeVisible()
  await scrollBy(page, 900)
  await expect(barOf(page)).toBeHidden()
  await page.keyboard.press('Control+Shift+P')
  await expect(styleButton(page)).toBeFocused()
  expect((await placeOf(page)).top).toBe(TITLE_BAR)

  // Closing it leaves the text where the writer scrolled it.
  const before = await scrollTop(page)
  await page.keyboard.press('Escape')
  await expect(barOf(page)).toHaveCount(0)
  await expect(editorOf(page)).toBeFocused()
  await settle(page)
  expect(await scrollTop(page)).toBe(before)
  expect(await selectedText(page)).toBe('3q')
})

test('a click beside the text closes it, and gives the focus back to the text', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1200, height: 700 })
  await openDocument(page)
  await drag(page, 'bravo')
  await page.keyboard.press('Control+Shift+P')
  await expect(styleButton(page)).toBeFocused()
  await page.mouse.click((await editorOf(page).boundingBox())!.x - 60, 300)
  await expect(barOf(page)).toHaveCount(0)
  await expect(editorOf(page)).toBeFocused()
  expect(await selectedText(page)).toBe('bravo')
})

test('a control that is on looks so under the pointer too', async ({ page }) => {
  await openDocument(page)
  await drag(page, 'bravo')
  const bold = controlOf(page, 'Bold')
  const background = () => bold.evaluate((control) => getComputedStyle(control).backgroundColor)
  await bold.hover()
  const off = await background()
  await bold.click()
  await expect(bold).toHaveAttribute('aria-pressed', 'true')
  const on = await background()
  expect(on).not.toBe(off)
  await page.mouse.move(700, 550)
  expect(await background()).toBe(on)
})

test('its shortcut does nothing while the focus is outside the text', async ({ page }) => {
  await openDocument(page)
  await drag(page, 'bravo')
  await page.keyboard.press('Meta+,')
  const setting = page.getByRole('switch', { name: 'Typewriter mode' })
  await expect(setting).toBeFocused()
  // For WebKit, these keys select up to the line above, in the text behind the settings.
  await page.keyboard.press('Control+Shift+P')
  await waitForNothing(page)
  await expect(setting).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(editorOf(page)).toBeFocused()
  expect(await selectedText(page)).toBe('bravo')
})

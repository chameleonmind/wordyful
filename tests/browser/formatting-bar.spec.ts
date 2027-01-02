import { expect, test } from '@playwright/test'

import { choose, menu } from './menu-bar-support'
import {
  barOf,
  boxOf,
  clickIn,
  moveOn,
  controlOf,
  drag,
  editorOf,
  listOf,
  openAtCaret,
  openDocument,
  reveal,
  selectedText,
  serveDocument,
  startDrag,
  styleButton,
  styleItem,
  waitForNothing,
} from './formatting-bar-support'
import { conflictOnNextSave, openDocument as openAnother } from './support'
import { drawFrames, paste, scrollTop, settle, typeInLongDocument } from './typewriter-support'

import type { Locator, Page } from '@playwright/test'

test.describe.configure({ mode: 'parallel' })

test('appears below dragged-over text once the button is released, and formats it', async ({
  page,
}) => {
  await openDocument(page)
  await startDrag(page, 'bravo', 'charlie')
  await waitForNothing(page)
  await expect(barOf(page)).toHaveCount(0)
  await page.mouse.up()
  await expect(styleButton(page)).toHaveText('Paragraph')
  await expect(controlOf(page, 'Bold')).toHaveAttribute('aria-pressed', 'false')
  expect((await barOf(page).boundingBox())!.y).toBeGreaterThanOrEqual(
    (await boxOf(page, 'charlie')).bottom,
  )

  await styleButton(page).click()
  await styleItem(page, 'Heading 2').click()
  await expect(styleButton(page)).toHaveText('Heading 2')
  await controlOf(page, 'Italic').click()
  await expect(controlOf(page, 'Italic')).toHaveAttribute('aria-pressed', 'true')
  await expect(editorOf(page).locator('h2 em')).toHaveText('bravo charlie')
  expect(await selectedText(page)).toBe('bravo charlie')
  await expect(editorOf(page)).toBeFocused()

  await page.keyboard.type('x')
  await expect(barOf(page)).toHaveCount(0)
  await expect(editorOf(page).locator('h2').first()).toHaveText('Alpha x delta.')
})

test('waits after a double-click, so that a triple-click does not make it jump', async ({
  page,
}) => {
  await openDocument(page)
  await page.evaluate(() => {
    const seen: { text: string; wait: number }[] = []
    let released = 0
    Reflect.set(globalThis, 'seen', seen)
    window.addEventListener('mouseup', () => (released = performance.now()), true)
    new MutationObserver(() => {
      const bar = document.querySelector<HTMLElement>('.formatting-bar')
      if (!bar) return
      seen.push({ text: getSelection()!.toString(), wait: performance.now() - released })
    }).observe(document.body, { childList: true })
  })
  const seen = () =>
    page.evaluate(() => Reflect.get(globalThis, 'seen') as { text: string; wait: number }[])

  await clickIn(page, 'bravo', { clickCount: 2 })
  expect(await selectedText(page)).toBe('bravo')
  await expect(barOf(page)).toBeVisible()
  const [first] = await seen()
  expect(first!.text).toBe('bravo')
  expect(first!.wait).toBeGreaterThanOrEqual(150)
  await moveOn(page)

  await clickIn(page, 'golf', { clickCount: 3 })
  await expect(barOf(page)).toBeVisible()
  await waitForNothing(page)
  const texts = (await seen()).map(({ text }) => text)
  expect(texts).toEqual(['bravo', 'Echo foxtrot golf hotel.'])
})

test('appears after a click with Shift, and when the button is released outside the window', async ({
  page,
}) => {
  await openDocument(page)
  await clickIn(page, 'bravo')
  await page.keyboard.down('Shift')
  await clickIn(page, 'golf')
  await page.keyboard.up('Shift')
  await expect(barOf(page)).toBeVisible()
  await moveOn(page)

  await startDrag(page, 'bravo')
  await expect(barOf(page)).toHaveCount(0)
  await page.mouse.move(-20, (await boxOf(page, 'bravo')).top)
  await page.mouse.up()
  await expect(barOf(page)).toBeVisible()
})

test('does not appear unless it is asked for', async ({ page }) => {
  await openDocument(page)
  const actions: [string, () => Promise<unknown>][] = [
    ['a click', () => clickIn(page, 'bravo')],
    ['typing', () => page.keyboard.type('xy')],
    ['an arrow key', () => page.keyboard.press('ArrowLeft')],
    ['selecting with the keyboard', () => page.keyboard.press('Shift+Alt+ArrowRight')],
    ['selecting everything', () => page.keyboard.press('Meta+a')],
    ['a right-click', () => clickIn(page, 'golf', { button: 'right' })],
    [
      'dropping dragged text',
      async () => {
        await clickIn(page, 'golf', { clickCount: 2 })
        // Any sooner, the next press would be a third click.
        await page.waitForTimeout(600)
        const [word, target] = [await boxOf(page, 'golf'), await boxOf(page, 'hotel')]
        await page.mouse.move(word.left + 5, word.top + 5)
        await page.mouse.down()
        // On macOS, selected text is only dragged after a moment.
        await page.waitForTimeout(300)
        await page.mouse.move(target.right - 1, target.top + 5, { steps: 5 })
        await page.mouse.up()
      },
    ],
  ]
  for (const [name, action] of actions) {
    await action()
    await waitForNothing(page)
    await expect(barOf(page), name).toHaveCount(0)
  }
  await expect(editorOf(page).locator('p').nth(1)).toHaveText(/hotel.*golf/)
})

test('does not appear on a read-only document', async ({ page }) => {
  await serveDocument(page, 'Alpha bravo\n\n![Cover](cover.png)\n')
  const source = page.locator('.unsupported-source')
  await source.dblclick({ position: { x: 10, y: 10 } })
  await page.keyboard.press('Control+Shift+P')
  await waitForNothing(page)
  await expect(barOf(page)).toHaveCount(0)
})

test.describe('goes when the writer', () => {
  const actions: [string, (page: Page) => Promise<unknown>][] = [
    ['types', (page) => page.keyboard.type('x')],
    ['deletes', (page) => page.keyboard.press('Backspace')],
    ['presses Escape', (page) => page.keyboard.press('Escape')],
    ['clicks in the text', (page) => clickIn(page, 'hotel')],
    ['right-clicks in the text', (page) => clickIn(page, 'bravo', { button: 'right' })],
    ['extends the selection with the keyboard', (page) => page.keyboard.press('Shift+ArrowRight')],
    ['moves the caret', (page) => page.keyboard.press('ArrowRight')],
    ['selects everything', (page) => page.keyboard.press('Meta+a')],
    ['cuts', (page) => page.keyboard.press('Meta+x')],
    ['pastes', (page) => paste(page, '<p>pasted</p>')],
    ['opens the documents screen', (page) => page.keyboard.press('Meta+Shift+o')],
    ['opens the sidebar', (page) => page.keyboard.press('Meta+Control+s')],
    ['opens the settings', (page) => page.keyboard.press('Meta+,')],
  ]
  for (const [name, action] of actions)
    test(name, async ({ page }) => {
      await openDocument(page)
      await drag(page, 'bravo')
      await expect(barOf(page)).toBeVisible()
      await action(page)
      await expect(barOf(page)).toHaveCount(0)
    })
})

test('goes when another document or version is loaded, or a dialog opens', async ({ page }) => {
  await openDocument(page)
  await conflictOnNextSave(page)
  await page.keyboard.type('Local ')
  await drag(page, 'bravo')
  await expect(barOf(page)).toBeVisible()
  const dialog = page.getByRole('dialog', { name: 'This document changed on disk' })
  await expect(dialog).toBeVisible({ timeout: 3_000 })
  await expect(barOf(page)).toHaveCount(0)

  await dialog.getByRole('button', { name: /Reload/ }).click()
  await page
    .getByRole('button', { name: /Reload/ })
    .last()
    .click()
  await expect(editorOf(page)).toHaveText('Text from disk')
  await openAtCaret(page, 'disk')
  await openAnother(page, 'Archive/Early fragment.md')
  await expect(barOf(page)).toHaveCount(0)
})

test('stays while the selection does', async ({ page }) => {
  await openDocument(page)
  await drag(page, 'bravo')
  await controlOf(page, 'Bold').click()
  await expect(controlOf(page, 'Bold')).toHaveAttribute('aria-pressed', 'true')
  const actions: [string, () => Promise<unknown>][] = [
    ['undo', () => page.keyboard.press('Meta+z')],
    ['redo', () => page.keyboard.press('Meta+Shift+z')],
    ['a command from the menu', () => choose(page, 'quote')],
    ['a shortcut', () => page.keyboard.press('Meta+i')],
    ['copying', () => page.keyboard.press('Meta+c')],
    ['scrolling', () => page.mouse.wheel(0, 20)],
    ['a click on the title bar', () => page.mouse.click(400, 20)],
    ['another app', () => page.evaluate(() => window.dispatchEvent(new Event('blur')))],
  ]
  for (const [name, action] of actions) {
    await action()
    await waitForNothing(page)
    await expect(barOf(page), name).toBeVisible()
  }
  await expect(editorOf(page).locator('blockquote strong')).toHaveText('bravo')
  await expect(editorOf(page).locator('blockquote em')).toHaveText('bravo')
  expect(await selectedText(page)).toBe('bravo')
})

test('goes when undo or redo leaves no selected text', async ({ page }) => {
  await openDocument(page)
  await clickIn(page, 'hotel')
  await page.keyboard.type('x')
  await settle(page)
  await drag(page, 'bravo')
  await expect(barOf(page)).toBeVisible()
  // Takes back the typing, and the caret goes there.
  await page.keyboard.press('Meta+z')
  await expect(barOf(page)).toHaveCount(0)

  await settle(page)
  await drag(page, 'bravo')
  await page.keyboard.press('Control+Shift+P')
  await expect(styleButton(page)).toBeFocused()
  await page.keyboard.press('Meta+Shift+z')
  await expect(barOf(page)).toHaveCount(0)
  await expect(editorOf(page)).toBeFocused()

  // At a caret there is no selected text to lose.
  await openAtCaret(page, 'bravo')
  await page.keyboard.press('Meta+Alt+2')
  await expect(styleButton(page)).toHaveText('Heading 2')
  await page.keyboard.press('Meta+z')
  await expect(styleButton(page)).toHaveText('Paragraph')
  await expect(styleButton(page)).toBeFocused()
})

test('shows the innermost style, and marks every one that applies', async ({ page }) => {
  await openDocument(page)
  const marks = () =>
    listOf(page)
      .getByRole('menuitemcheckbox')
      .evaluateAll((items) =>
        Object.fromEntries(
          items
            .map((item) => [item.textContent!.trim(), item.getAttribute('aria-checked')])
            .filter(([, checked]) => checked !== 'false'),
        ),
      )
  await drag(page, 'Quoted heading')
  await expect(styleButton(page)).toHaveText('Heading 2')
  await styleButton(page).click()
  expect(await marks()).toEqual({ 'Heading 2': 'true', Quote: 'true' })
  await moveOn(page)

  await drag(page, 'Quoted heading', 'Quoted text')
  await expect(styleButton(page)).toHaveText('Quote')
  await styleButton(page).click()
  expect(await marks()).toEqual({ 'Heading 2': 'mixed', Quote: 'true' })
  await moveOn(page)

  await drag(page, 'Title', 'Alpha')
  await expect(styleButton(page)).toHaveText('Mixed')
  await expect(styleButton(page)).toHaveAccessibleName('Style: Mixed')
  await moveOn(page)

  await drag(page, 'Echo', 'golf')
  await expect(controlOf(page, 'Bold')).toHaveAttribute('aria-pressed', 'mixed')
  await moveOn(page)
  await reveal(page, 'linked words')
  await drag(page, 'linked words')
  await expect(controlOf(page, 'Link')).toHaveAttribute('aria-pressed', 'true')
})

test('only offers styles in a code block, and says why', async ({ page }) => {
  await openDocument(page)
  await reveal(page, 'code')
  await drag(page, 'code')
  await expect(styleButton(page)).toHaveText('Code Block')
  for (const name of ['Bold', 'Italic', 'Inline Code', 'Link']) {
    await expect(controlOf(page, name)).toHaveAttribute('aria-disabled', 'true')
    await expect(controlOf(page, name)).toHaveAccessibleDescription(
      'Text in a code block cannot be formatted.',
    )
    // Playwright would wait until it is enabled.
    await controlOf(page, name).click({ force: true })
  }
  await expect(editorOf(page).locator('pre')).toHaveText('code here')
  await styleButton(page).click()
  await styleItem(page, 'Paragraph').click()
  await expect(editorOf(page).locator('p', { hasText: 'code here' })).toHaveCount(1)
  await expect(controlOf(page, 'Bold')).toHaveAttribute('title', 'Bold (⌘B)')
})

test('offers a horizontal rule only at a caret, and closes after it', async ({ page }) => {
  await openDocument(page)
  await drag(page, 'bravo')
  await styleButton(page).click()
  await expect(styleItem(page, 'Code Block')).toBeVisible()
  await expect(styleItem(page, 'Horizontal Rule')).toHaveCount(0)
  await moveOn(page)

  await openAtCaret(page, 'bravo')
  await styleButton(page).click()
  await styleItem(page, 'Horizontal Rule').click()
  await expect(barOf(page)).toHaveCount(0)
  await expect(editorOf(page).locator('hr')).toHaveCount(1)
  await expect(editorOf(page)).toBeFocused()
})

test('the link popover takes its place', async ({ page }) => {
  await openDocument(page)
  await drag(page, 'bravo')
  await controlOf(page, 'Link').click()
  const field = page.getByLabel('Link destination')
  await expect(field).toBeFocused()
  await expect(barOf(page)).toHaveCount(0)
  await field.fill('#top')
  await page.keyboard.press('Enter')
  await expect(editorOf(page).locator('a', { hasText: 'bravo' })).toHaveAttribute('href', '#top')
  await expect(editorOf(page)).toBeFocused()
  await waitForNothing(page)
  await expect(barOf(page)).toHaveCount(0)
  expect(await selectedText(page)).toBe('bravo')
})

test('everything works from the keyboard', async ({ page }) => {
  await openDocument(page)
  await clickIn(page, 'Alpha')
  await page.keyboard.press('Meta+ArrowLeft')
  await page.keyboard.press('Shift+Alt+ArrowRight')
  // The browser reports the selection a moment later, but sooner than anyone presses a key.
  await drawFrames(page, 2)
  await page.keyboard.press('Control+Shift+P')
  await expect(styleButton(page)).toBeFocused()
  await expect(editorOf(page).locator('.selection-highlight')).toHaveText('Alpha')

  // The list opens on the style that applies, and goes around at its ends.
  await page.keyboard.press('ArrowDown')
  await expect(styleItem(page, 'Paragraph')).toBeFocused()
  await page.keyboard.press('ArrowUp')
  await expect(styleItem(page, 'Code Block')).toBeFocused()
  await page.keyboard.press('ArrowDown')
  for (const name of ['Heading 1', 'Heading 2']) {
    await page.keyboard.press('ArrowDown')
    await expect(styleItem(page, name)).toBeFocused()
  }
  await page.keyboard.press('Enter')
  await expect(listOf(page)).toHaveCount(0)
  await expect(styleButton(page)).toBeFocused()
  await expect(styleButton(page)).toHaveText('Heading 2')
  await page.keyboard.press('Meta+z')
  await expect(styleButton(page)).toHaveText('Paragraph')
  await expect(editorOf(page).locator('h2')).toHaveCount(1)

  // The controls go around as well, also from the list.
  await page.keyboard.press('Space')
  await expect(styleItem(page, 'Paragraph')).toBeFocused()
  await page.keyboard.press('ArrowRight')
  await expect(listOf(page)).toHaveCount(0)
  await expect(controlOf(page, 'Bold')).toBeFocused()
  await page.keyboard.press('Space')
  await expect(controlOf(page, 'Bold')).toHaveAttribute('aria-pressed', 'true')
  await expect(controlOf(page, 'Bold')).toBeFocused()
  for (const name of ['Italic', 'Inline Code', 'Link']) {
    await page.keyboard.press('ArrowRight')
    await expect(controlOf(page, name)).toBeFocused()
  }
  await page.keyboard.press('ArrowRight')
  await expect(styleButton(page)).toBeFocused()
  await page.keyboard.press('ArrowLeft')
  await expect(controlOf(page, 'Link')).toBeFocused()

  // Escape closes the list first.
  await page.keyboard.press('ArrowRight')
  await page.keyboard.press('Enter')
  await expect(styleItem(page, 'Paragraph')).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(listOf(page)).toHaveCount(0)
  await expect(styleButton(page)).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(barOf(page)).toHaveCount(0)
  await expect(editorOf(page)).toBeFocused()
  await expect(editorOf(page).locator('.selection-highlight')).toHaveCount(0)
  expect(await selectedText(page)).toBe('Alpha')
  await page.keyboard.type('Omega')
  await expect(editorOf(page).locator('p').first()).toHaveText('Omega bravo charlie delta.')
})

test('its shortcut takes the focus there, and closes it from there', async ({ page }) => {
  await openDocument(page)
  await drag(page, 'bravo')
  await expect(barOf(page)).toBeVisible()
  await page.keyboard.press('Control+Shift+P')
  await expect(styleButton(page)).toBeFocused()
  await page.keyboard.press('ArrowRight')
  await page.keyboard.press('Control+Shift+P')
  await expect(barOf(page)).toHaveCount(0)
  await expect(editorOf(page)).toBeFocused()
  expect(await selectedText(page)).toBe('bravo')

  await choose(page, 'formatting-bar')
  await expect(styleButton(page)).toBeFocused()
  await choose(page, 'formatting-bar')
  await expect(barOf(page)).toHaveCount(0)

  // What opens over the text takes the focus. The shortcut does nothing there.
  await page.keyboard.press('Control+Shift+P')
  await expect(styleButton(page)).toBeFocused()
  await page.keyboard.press('Meta+,')
  await expect(page.getByRole('switch', { name: 'Typewriter mode' })).toBeFocused()
  await expect(barOf(page)).toHaveCount(0)
  await page.keyboard.press('Control+Shift+P')
  await waitForNothing(page)
  await expect(barOf(page)).toHaveCount(0)
  await page.keyboard.press('Escape')
  await expect(editorOf(page)).toBeFocused()
  expect(await selectedText(page)).toBe('bravo')
})

test('shortcuts, Undo and the menu act on the text while it has the focus', async ({ page }) => {
  await openDocument(page)
  await drag(page, 'bravo')
  await page.keyboard.press('Control+Shift+P')
  await expect(styleButton(page)).toBeFocused()
  const strong = editorOf(page).locator('strong', { hasText: 'bravo' })

  await page.keyboard.press('Meta+b')
  await expect(strong).toHaveCount(1)
  await page.keyboard.press('Meta+Alt+1')
  await expect(editorOf(page).locator('h1 strong')).toHaveText('bravo')
  await page.keyboard.press('Meta+z')
  await expect(editorOf(page).locator('h1 strong')).toHaveCount(0)
  await expect(strong).toHaveCount(1)
  await page.keyboard.press('Meta+Shift+z')
  await expect(editorOf(page).locator('h1 strong')).toHaveText('bravo')

  expect((await menu(page)).bold).toEqual({ enabled: true, state: 'active', tooltip: null })
  await choose(page, 'italic')
  await expect(editorOf(page).locator('em')).toHaveText('bravo')
  await choose(page, 'undo')
  await expect(editorOf(page).locator('em')).toHaveCount(0)
  await expect(styleButton(page)).toBeFocused()

  // A key that only means something in the text leaves it alone.
  await page.keyboard.press('Backspace')
  await expect(editorOf(page).locator('h1').last()).toHaveText('Alpha bravo charlie delta.')

  await page.keyboard.press('Meta+k')
  await expect(page.getByLabel('Link destination')).toBeFocused()
  await expect(barOf(page)).toHaveCount(0)
  await page.keyboard.press('Escape')
  await expect(editorOf(page)).toBeFocused()
  expect(await selectedText(page)).toBe('bravo')
})

test('neither moves the text nor brings back the title bar', async ({ page }) => {
  await typeInLongDocument(page)
  await page.mouse.move(600, 700)
  await page.keyboard.type('y')
  await settle(page)
  await expect(page.locator('.title-bar')).toHaveCSS('opacity', '0')
  const before = await scrollTop(page)

  await page.keyboard.press('Control+Shift+P')
  await expect(styleButton(page)).toBeFocused()
  await page.keyboard.press('Meta+Alt+1')
  await expect(styleButton(page)).toHaveText('Heading 1')
  await page.keyboard.press('Meta+z')
  await expect(styleButton(page)).toHaveText('Paragraph')
  await page.keyboard.press('Escape')
  await settle(page)
  expect(await scrollTop(page)).toBe(before)
  await expect(page.locator('.title-bar')).toHaveCSS('opacity', '0')
})

test('has all of its controls in the smallest window at 200% zoom', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 240 })
  await openDocument(page)
  const isInside = async (locator: Locator) => {
    const { x, y, width, height } = (await locator.boundingBox())!
    return x >= 0 && y >= 44 && x + width <= 320 && y + height <= 240
  }
  for (const text of ['Title', 'delta', 'Quoted heading', 'here', 'end']) {
    await openAtCaret(page, text)
    await expect.poll(() => isInside(barOf(page)), text).toBe(true)
    for (const name of ['Bold', 'Italic', 'Inline Code', 'Link'])
      expect(await isInside(controlOf(page, name)), `${name} at ${text}`).toBe(true)
    await page.keyboard.press('Enter')
    await expect.poll(() => isInside(listOf(page)), `list at ${text}`).toBe(true)
    // Every style can be reached, although not all of them fit.
    for (let index = 0; index < 9; index += 1) {
      await page.keyboard.press('ArrowDown')
      expect(await isInside(page.locator(':focus')), `item ${index} at ${text}`).toBe(true)
    }
    await page.keyboard.press('Escape')
    await page.keyboard.press('Escape')
  }
})

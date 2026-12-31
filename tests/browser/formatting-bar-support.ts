import { expect } from '@playwright/test'

import { openWithMenu } from './format-menu-support'
import { drawFrames } from './typewriter-support'

import type { Page } from '@playwright/test'

const documentText = `# Title

Alpha bravo charlie delta.

Echo **foxtrot** golf hotel.

> ## Quoted heading
>
> Quoted text.

- Listed item

\`\`\`
code here
\`\`\`

Last [linked words](https://example.com) end.
`

export const editorOf = (page: Page) => page.locator('.ProseMirror')
export const barOf = (page: Page) => page.getByRole('toolbar', { name: 'Formatting bar' })
export const styleButton = (page: Page) => barOf(page).getByRole('button', { name: /^Style/ })
export const listOf = (page: Page) => barOf(page).getByRole('menu')
export const controlOf = (page: Page, name: string) =>
  barOf(page).getByRole('button', { name, exact: true })
export const styleItem = (page: Page, name: string) =>
  listOf(page).locator('button', { hasText: name })
export const selectedText = (page: Page) => page.evaluate(() => window.getSelection()!.toString())

/** Longer than the bar waits for a third click, for when nothing should happen. */
export const waitForNothing = (page: Page) => page.waitForTimeout(450)

export const serveDocument = (
  page: Page,
  text: string,
  options?: Parameters<typeof openWithMenu>[2],
) =>
  openWithMenu(
    page,
    (runtime) =>
      runtime.replace(
        /fixtureBytes\(["']supported["']\)/,
        `new TextEncoder().encode(${JSON.stringify(text)})`,
      ),
    options,
  )

/** Opens a text to be edited, and waits until it no longer moves for its font. */
export async function openDocument(page: Page, text = documentText) {
  await serveDocument(page, text)
  await expect(editorOf(page)).toBeFocused()
  // In WebKit, `document.fonts.ready` can come before the font of the text.
  await editorOf(page).evaluate((editor) =>
    document.fonts.load(`1em ${getComputedStyle(editor).fontFamily}`),
  )
  await drawFrames(page, 2)
}

type Box = { left: number; right: number; top: number; bottom: number }

/** Where a piece of text is in the window. */
export const boxOf = (page: Page, text: string): Promise<Box> =>
  editorOf(page).evaluate((editor, needle) => {
    const texts = document.createTreeWalker(editor, NodeFilter.SHOW_TEXT)
    while (texts.nextNode()) {
      const start = texts.currentNode.textContent!.indexOf(needle)
      if (start < 0) continue
      const range = document.createRange()
      range.setStart(texts.currentNode, start)
      range.setEnd(texts.currentNode, start + needle.length)
      const { left, right, top, bottom } = range.getBoundingClientRect()
      return { left, right, top, bottom }
    }
    throw new Error(`“${needle}” is not in the text`)
  }, text)

const middleOf = ({ top, bottom }: Box) => (top + bottom) / 2

/** Presses at the start of one text and moves to the end of another, without releasing. */
export async function startDrag(page: Page, from: string, to = from) {
  const [start, end] = [await boxOf(page, from), await boxOf(page, to)]
  await page.mouse.move(start.left + 1, middleOf(start))
  await page.mouse.down()
  await page.mouse.move(end.right - 1, middleOf(end), { steps: 5 })
}

/** Selects from the start of one text to the end of another with the pointer. */
export async function drag(page: Page, from: string, to = from) {
  await startDrag(page, from, to)
  await page.mouse.up()
}

export async function clickIn(page: Page, text: string, options = {}) {
  const box = await boxOf(page, text)
  await page.mouse.click((box.left + box.right) / 2, middleOf(box), options)
  // The browser reports the selection a moment later, but sooner than anyone presses a key.
  await drawFrames(page, 2)
}

/**
 * Closes the bar, which can cover the text that is needed next, and leaves a caret: pressing
 * selected text would drag it.
 */
export async function moveOn(page: Page) {
  if (await listOf(page).count()) await page.keyboard.press('Escape')
  await page.keyboard.press('Escape')
  await expect(barOf(page)).toHaveCount(0)
  await page.keyboard.press('ArrowRight')
  await drawFrames(page, 2)
}

/** Scrolls so that a text is in the middle of the window. */
export const reveal = (page: Page, text: string) =>
  editorOf(page)
    .locator('p, pre, h1, h2, h3', { hasText: text })
    .last()
    .evaluate((block) => block.scrollIntoView({ block: 'center' }))

/** Puts the caret in a text and opens the bar with its shortcut, which takes the focus there. */
export async function openAtCaret(page: Page, text: string) {
  await reveal(page, text)
  await clickIn(page, text)
  await page.keyboard.press('Control+Shift+P')
  await expect(styleButton(page)).toBeFocused()
}

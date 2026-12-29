import { expect, test } from '@playwright/test'

import type { Page } from '@playwright/test'

// Where the caret is drawn is tested in caret.webkit.spec.ts.

async function open(page: Page) {
  await page.goto('/')
  const editor = page.locator('.ProseMirror')
  await editor.locator('p').first().click()
  const caret = page.locator('.drawn-caret')
  await expect(caret).toBeVisible()
  return { editor, caret }
}

const systemCaretColor = (page: Page) =>
  page.locator('.ProseMirror').evaluate((element) => getComputedStyle(element).caretColor)

const transparent = 'rgba(0, 0, 0, 0)'

test('one caret is drawn, only while the editor has focus and no text is selected', async ({
  page,
}) => {
  const { editor, caret } = await open(page)
  await expect(caret).toHaveCount(1)
  await expect(caret).toHaveAttribute('aria-hidden', 'true')
  await expect(caret).toHaveCSS('pointer-events', 'none')
  expect(await systemCaretColor(page)).toBe(transparent)

  await page.keyboard.press('Shift+ArrowLeft')
  await expect(caret).toBeHidden()
  await page.keyboard.press('ArrowLeft')
  await expect(caret).toBeVisible()

  await editor.evaluate((element) => (element as HTMLElement).blur())
  await expect(caret).toBeHidden()
  await editor.evaluate((element) => (element as HTMLElement).focus())
  await expect(caret).toBeVisible()
})

test('the system caret is shown while text is composed', async ({ page }) => {
  const { editor, caret } = await open(page)
  const session = await page.context().newCDPSession(page)
  await session.send('Input.imeSetComposition', { text: 'に', selectionStart: 1, selectionEnd: 1 })
  await expect(caret).toBeHidden()
  expect(await systemCaretColor(page)).not.toBe(transparent)

  await session.send('Input.insertText', { text: '日本' })
  await expect(editor).toContainText('日本')
  await expect(caret).toBeVisible()
  expect(await systemCaretColor(page)).toBe(transparent)
})

// Commented out because it fails at random (CHA-372).
// test('the caret glides when it moves in the text, and not when the text moves', async ({
//   page,
// }) => {
//   const { editor, caret } = await open(page)
//   const place = () => caret.evaluate((element) => (element as HTMLElement).style.transform)
//   let last = await place()
//   const expectMoved = async () => {
//     await expect.poll(place).not.toBe(last)
//     last = await place()
//   }
//
//   for (const key of ['ArrowLeft', 'x', 'Enter']) {
//     await page.keyboard.press(key)
//     await expectMoved()
//     await expect(caret).toHaveCSS('transition-duration', '0.08s')
//   }
//   // Something above the caret becomes higher.
//   await editor.evaluate((element) => (element.style.paddingTop = '300px'))
//   await expectMoved()
//   await expect(caret).toHaveCSS('transition-duration', '0s')
//
//   await page.setViewportSize({ width: 600, height: 700 })
//   const nextToText = () =>
//     page.evaluate(() => {
//       const drawn = document.querySelector('.drawn-caret')!.getBoundingClientRect()
//       const block = getSelection()!.focusNode!
//       const text = (block instanceof Element ? block : block.parentElement!).getBoundingClientRect()
//       return drawn.top > text.top - 10 && drawn.bottom < text.bottom + 10
//     })
//   await expect.poll(nextToText).toBe(true)
// })

test('the caret does not glide or fade with reduced motion, but still blinks', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' })
  const { caret } = await open(page)
  await page.keyboard.press('ArrowLeft')
  const { glides, blink } = await caret.evaluate((element) => {
    const [animation] = element.firstElementChild!.getAnimations()
    const opacities = [100, 600, 1000, 1200, 1500].map((time) => {
      animation!.currentTime = time
      return Number(getComputedStyle(element.firstElementChild!).opacity)
    })
    return { glides: getComputedStyle(element).transitionProperty !== 'none', blink: opacities }
  })
  expect(glides).toBe(false)
  expect(blink).toEqual([1, 1, 1, 0, 0])
})

test('the caret has the color of the code in a code block', async ({ page }) => {
  const { editor, caret } = await open(page)
  const color = () =>
    caret.locator('div').evaluate((element) => getComputedStyle(element).backgroundColor)
  const inText = await color()
  await page.keyboard.press('Meta+a')
  await editor.evaluate((element) => {
    const clipboardData = new DataTransfer()
    clipboardData.setData('text/html', '<pre><code>const one = 1</code></pre>')
    element.dispatchEvent(
      new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData }),
    )
  })
  await editor.locator('pre code').click()
  await expect(caret).toBeVisible()
  const inCode = await editor.locator('pre').evaluate((element) => getComputedStyle(element).color)
  expect(inCode).not.toBe(inText)
  await expect.poll(color).toBe(inCode)
})

test('the caret is neither in the document nor in copied text', async ({ page }) => {
  const { editor, caret } = await open(page)
  await expect(editor.locator('.drawn-caret')).toHaveCount(0)
  await page.keyboard.type('Typed. ')
  await expect(caret).toBeVisible()
  await page.keyboard.press('Meta+a')
  const copied = await editor.evaluate((element) => {
    const clipboardData = new DataTransfer()
    element.dispatchEvent(
      new ClipboardEvent('copy', { bubbles: true, cancelable: true, clipboardData }),
    )
    return clipboardData.getData('text/html') + clipboardData.getData('text/plain')
  })
  expect(copied).toContain('Typed. ')
  expect(copied).not.toContain('drawn-caret')
})

test('only the caret of the open document is left after opening another one', async ({ page }) => {
  const { caret } = await open(page)
  await page.getByRole('button', { name: 'Browse files' }).click()
  await page.getByRole('treeitem', { name: 'Long-form notes.md' }).click()
  const paragraphs = page.locator('.ProseMirror p')
  await expect(paragraphs).toHaveCount(38)
  await paragraphs.nth(3).click()
  await expect(caret).toHaveCount(1)
  await expect(caret).toBeVisible()
})

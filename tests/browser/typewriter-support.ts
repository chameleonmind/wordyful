import { expect } from '@playwright/test'

import type { Page } from '@playwright/test'

export const stageOf = (page: Page) => page.locator('[data-typewriter-scroll-viewport]')
export const paragraphsOf = (page: Page) => page.locator('.ProseMirror p')

export const drawFrames = (page: Page, count: number) =>
  page.evaluate(async (frames) => {
    for (let frame = 0; frame < frames; frame += 1)
      await new Promise((resolve) => requestAnimationFrame(resolve))
  }, count)

/** Waits until layout, scrolling and the frames they schedule are done, and the text is still. */
export const settle = (page: Page) =>
  stageOf(page).evaluate(async (stage) => {
    await document.fonts.ready
    // At the end of a glide, a frame may move the text by less than a pixel.
    for (let still = 0, last = NaN; still < 6; last = stage.scrollTop) {
      await new Promise((resolve) => requestAnimationFrame(resolve))
      still = stage.scrollTop === last ? still + 1 : 0
    }
  })

export async function createDocument(page: Page) {
  await page.getByRole('button', { name: 'Browse files' }).click()
  await page.getByRole('button', { name: 'New document' }).click()
  await page.getByLabel('New document').fill('Fresh scene')
  await page.getByRole('button', { name: 'Create' }).click()
  await expect(page.locator('.title-bar-name')).toHaveText('Fresh scene.md')
  await expect(page.locator('.ProseMirror')).toBeFocused()
  await expect(page.locator('.ProseMirror')).toHaveText('')
  await settle(page)
}

export const scrollRange = (page: Page) =>
  stageOf(page).evaluate((element) => element.scrollHeight - element.clientHeight)

export async function turnModeOff(page: Page) {
  await page.keyboard.press('Meta+,')
  await expect(page.getByRole('switch', { name: 'Typewriter mode' })).toBeFocused()
  await page.keyboard.press('Space')
  await page.keyboard.press('Escape')
  await expect(page.locator('.ProseMirror')).toBeFocused()
}

export async function openLongDocument(page: Page) {
  await page.goto('/')
  await page.getByRole('button', { name: 'Browse files' }).click()
  await page.getByRole('treeitem', { name: 'Long-form notes.md' }).click()
  await expect(paragraphsOf(page)).toHaveCount(38)
  await settle(page)
}

/** Types in the middle of a long document. The text above the line wraps with the window. */
export async function typeInLongDocument(page: Page) {
  await page.setViewportSize({ width: 1200, height: 800 })
  await openLongDocument(page)
  await paragraphsOf(page).nth(20).click()
  await settle(page)
  await page.keyboard.type('x')
  await settle(page)
}

export const scrollTop = (page: Page) => stageOf(page).evaluate((element) => element.scrollTop)

export const paste = (page: Page, html: string) =>
  page.locator('.ProseMirror').evaluate((element, data) => {
    const clipboardData = new DataTransfer()
    clipboardData.setData('text/html', data)
    element.dispatchEvent(
      new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData }),
    )
  }, html)

/** What one drawn frame showed. */
export type Frame = {
  /** How far the line with the caret is below its place, 42% down the window. */
  error: number
  /** Where the drawn caret is in the window, or nothing while it is hidden. */
  caret: number | null
  scrollTop: number
}

type Recorder = { frames: Frame[]; keys: number }

/**
 * Notes where the line with the caret is in every drawn frame. It measures the text itself: what
 * the app reports is from before it scrolled.
 */
export async function recordLine(page: Page) {
  await page.evaluate(() => {
    const recorder: Recorder = { frames: [], keys: 0 }
    Reflect.set(globalThis, '__line', recorder)
    const stage = document.querySelector('[data-typewriter-scroll-viewport]')!

    const lineTop = () => {
      const { focusNode, focusOffset } = getSelection()!
      // The caret is in the text, or behind it in the block.
      const inText = focusNode instanceof Text
      const text = inText ? focusNode : focusNode!.childNodes[focusOffset - 1]
      const end = inText ? focusOffset : (text?.textContent?.length ?? 0)
      const topOf = (node: Text, character: number) => {
        const range = document.createRange()
        range.setStart(node, character)
        range.setEnd(node, character + 1)
        return [...range.getClientRects()].at(-1)!.top
      }
      if (text instanceof Text && end > 0 && text.data[end - 1] !== '\n')
        return topOf(text, end - 1)
      // At the start of text, after Enter in the middle of it.
      const next = inText ? focusNode : focusNode!.childNodes[focusOffset]
      const start = inText ? focusOffset : 0
      if (next instanceof Text && next.data[start]?.trim()) return topOf(next, start)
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
        const caret = document.querySelector<HTMLElement>('.drawn-caret')
        recorder.frames.push({
          error: lineTop() - (top + height * 0.42),
          caret: caret && caret.style.display !== 'none' ? caret.getBoundingClientRect().top : null,
          scrollTop: stage.scrollTop,
        })
      }
      requestAnimationFrame(frame)
    }
    const frame = () => drawn.port2.postMessage(layout())
    requestAnimationFrame(frame)
  })
}

/** What was drawn from the start of `action` until it was done, and in at least three frames. */
export async function framesOf(page: Page, action: () => Promise<void>): Promise<Frame[]> {
  const take = () =>
    page.evaluate(() => (Reflect.get(globalThis, '__line') as Recorder).frames.splice(0))
  await take()
  await action()
  await page.waitForFunction(
    () => (Reflect.get(globalThis, '__line') as Recorder).frames.length >= 3,
  )
  return take()
}

/** The largest distance from its place that the line has from the start of `action` on. */
async function worstError(page: Page, action: () => Promise<void>): Promise<number> {
  return (await framesOf(page, action)).reduce(
    (worst, { error }) => (Math.abs(error) > Math.abs(worst) ? error : worst),
    0,
  )
}

export async function expectNoJump(page: Page, moment: string, action: () => Promise<void>) {
  const error = await worstError(page, action)
  expect.soft(Math.abs(error), `${moment}: ${error.toFixed(2)} px off`).toBeLessThanOrEqual(2)
}

export const pressAndExpectNoJump = (page: Page, key: string, moment: string) =>
  expectNoJump(page, moment, () => page.keyboard.press(key))

type Size = { width: number; height: number }

/** Resizes the window in small steps, like someone who drags its corner. */
export async function dragTo(page: Page, { width, height }: Size) {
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

export async function openAnother(page: Page, name: string) {
  // Typing hides the title bar until the pointer is near it.
  await page.mouse.move(600, 10)
  await page.getByRole('button', { name: 'Browse files' }).click()
  await page.getByRole('treeitem', { name }).click()
  await expect(page.locator('.title-bar-name')).toHaveText(name)
}

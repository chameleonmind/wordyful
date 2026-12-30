import { expect, test } from '@playwright/test'

import type { Locator, Page } from '@playwright/test'

// Runs in the engine of the desktop app: Chromium draws its caret differently.
test.describe.configure({ mode: 'parallel' })
test.use({ viewport: { width: 700, height: 1100 }, deviceScaleFactor: 2 })

const wrappedText =
  'A paragraph with a hyphen-ated word, and enough other words after it to wrap to a second line of text.'

/** Opens the app with a document that has only `html` in it. */
async function open(page: Page, html: string): Promise<Locator> {
  await page.goto('/')
  const editor = page.locator('.ProseMirror')
  await editor.click()
  await page.keyboard.press('Meta+a')
  await editor.evaluate((element, data) => {
    const clipboardData = new DataTransfer()
    clipboardData.setData('text/html', data)
    element.dispatchEvent(
      new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData }),
    )
  }, html)
  await expect(editor.locator('h1')).toHaveCount(0)
  await page.evaluate(() => document.fonts.ready)
  return editor
}

/** As `open`, with both carets: the system one in red, and the drawn one only for its place. */
async function openToCompare(page: Page, html: string): Promise<Locator> {
  const editor = await open(page, html)
  await page.addStyleTag({
    content: `.ProseMirror { caret-color: #f00 !important }
      .drawn-caret { opacity: 0 !important }
      .title-bar, .save-status { visibility: hidden }`,
  })
  return editor
}

/** The middle of the drawn caret where it comes to rest, or nothing if it is not shown. */
function drawnCaret(page: Page) {
  return page.evaluate(() => {
    const caret = document.querySelector<HTMLElement>('.drawn-caret')
    if (!caret || caret.style.display === 'none') return null
    const shift = (element: Element) =>
      Number(/-?[\d.]+/.exec((element as HTMLElement).style.transform)![0])
    const [x, y] = [shift(caret.firstElementChild!), shift(caret)]
    const host = caret.parentElement!.getBoundingClientRect()
    return {
      x: host.left + x + parseFloat(caret.style.width) / 2,
      y: host.top + y + parseFloat(caret.style.height) / 2,
    }
  })
}

/** The middle of the red pixels in the window. */
async function systemCaret(page: Page) {
  const image = (await page.screenshot({ caret: 'initial' })).toString('base64')
  return page.evaluate(async (data) => {
    const picture = new Image()
    picture.src = `data:image/png;base64,${data}`
    await picture.decode()
    const canvas = document.createElement('canvas')
    canvas.width = picture.width
    canvas.height = picture.height
    const context = canvas.getContext('2d')!
    context.drawImage(picture, 0, 0)
    const pixels = context.getImageData(0, 0, canvas.width, canvas.height).data
    let [left, right, top, bottom] = [Infinity, -1, Infinity, -1]
    for (let index = 0; index < pixels.length; index += 4) {
      if (pixels[index]! < 200 || pixels[index + 1]! > 60 || pixels[index + 2]! > 60) continue
      const x = (index / 4) % canvas.width
      const y = Math.floor(index / 4 / canvas.width)
      left = Math.min(left, x)
      right = Math.max(right, x + 1)
      top = Math.min(top, y)
      bottom = Math.max(bottom, y + 1)
    }
    const scale = (canvas.width / innerWidth) * 2
    return right < 0 ? null : { x: (left + right) / scale, y: (top + bottom) / scale }
  }, image)
}

/** The height of the line with the caret. That of code in it is lower. */
const caretLine = (page: Page) =>
  page.evaluate(() => {
    const { focusNode } = getSelection()!
    const element = focusNode instanceof Element ? focusNode : focusNode!.parentElement!
    return parseFloat(getComputedStyle(element.closest('h2, p, pre')!).lineHeight)
  })

/** Describes the difference between the two carets, or is empty if there is none. */
async function difference(page: Page): Promise<string> {
  let result = ''
  // The middles differ on purpose, because the drawn caret is not as high as the line.
  const tolerance = (await caretLine(page)) / 4
  // The system caret may be blinking, or not have moved yet.
  for (const wait of [15, 120, 250, 400]) {
    await page.waitForTimeout(wait)
    const [drawn, system] = [await drawnCaret(page), await systemCaret(page)]
    if (
      drawn &&
      system &&
      Math.abs(drawn.x - system.x) < 1.6 &&
      Math.abs(drawn.y - system.y) < tolerance
    )
      return ''
    const near = await page.evaluate(() => {
      const { focusNode, focusOffset } = getSelection()!
      const text = focusNode?.nodeValue ?? ''
      return `${text.slice(Math.max(0, focusOffset - 8), focusOffset)}|${text.slice(focusOffset, focusOffset + 8)}`
    })
    result = `at "${near}" the drawn caret is at ${JSON.stringify(drawn)}, the system caret at ${JSON.stringify(system)}`
  }
  return result
}

/** Puts the caret in front of the character at `offset`. */
async function placeCaret(element: Locator, offset: number) {
  await element.evaluate((node, target) => {
    const texts = document.createTreeWalker(node, NodeFilter.SHOW_TEXT)
    let rest = target
    while (texts.nextNode()) {
      const { length } = texts.currentNode as Text
      if (rest <= length) return getSelection()!.collapse(texts.currentNode, rest)
      rest -= length
    }
  }, offset)
}

for (const [name, html] of [
  ['wrapped text', `<p>${wrappedText}</p>`],
  [
    'a wrapped heading',
    '<h2>A heading with <em>slanted words</em> that wraps to a second line</h2>',
  ],
  ['a wrapped list item', `<ul><li>${wrappedText.slice(17)}</li></ul>`],
  [
    'a code block',
    `<pre><code>const first = 1\n\nconst wrapped = '${'words '.repeat(12)}'</code></pre>`,
  ],
  [
    'Hebrew',
    '<p>זהו משפט בעברית שנכתב מימין לשמאל, והוא ארוך מספיק כדי לעבור לשורה השנייה בחלון</p>',
  ],
  [
    'mixed directions',
    '<p>English with עברית in the middle, and then العربية, with enough words after them to wrap</p>',
  ],
] as const)
  test(`the caret is where the system caret would be in ${name}`, async ({ page }) => {
    const editor = await openToCompare(page, html)
    const block = editor.locator('h2, p, pre').first()
    const length = await block.evaluate((node) => node.textContent!.length)
    for (let offset = 0; offset <= length; offset += 1) {
      await placeCaret(block, offset)
      expect.soft(await difference(page), `offset ${offset}`).toBe('')
    }
  })

test('clicks and keys move the caret to the same line as the system caret', async ({ page }) => {
  const editor = await openToCompare(page, `<p>${wrappedText} ${wrappedText}</p><p>Last</p>`)
  const { x, y, width } = (await editor.locator('p').first().boundingBox())!
  const line = await editor.evaluate((node) => parseFloat(getComputedStyle(node).lineHeight))
  const click = (lineNumber: number, left: number) =>
    page.mouse.click(x + left, y + (lineNumber + 0.5) * line)

  await click(0, 60)
  const keys = `Meta+ArrowRight ArrowRight ArrowLeft Meta+ArrowRight ArrowDown ArrowDown ArrowUp
    ArrowUp Meta+ArrowLeft ArrowDown Meta+ArrowRight Meta+ArrowLeft ArrowUp Control+e Control+n
    Control+p Control+a ArrowDown ArrowLeft ArrowDown Meta+ArrowRight x Space Backspace Backspace`
  for (const key of keys.split(/\s+/)) {
    await page.keyboard.press(key)
    expect.soft(await difference(page), `after ${key}`).toBe('')
  }
  // Past the end of a line, and at the start of the next one, which is the same position.
  for (const [lineNumber, left] of [
    [0, width - 1],
    [1, 0],
    [0, width - 1],
    [1, width - 1],
    [2, 0],
  ] as const) {
    await click(lineNumber, left)
    expect.soft(await difference(page), `after a click in line ${lineNumber}`).toBe('')
  }
})

test('the caret is solid again whenever it moves', async ({ page }) => {
  const editor = await open(page, `<p>${wrappedText}</p>`)
  await placeCaret(editor.locator('p').first(), 10)
  /** How long ago the blink started, after it was set to a moment at which the caret is faded. */
  const blinkAfter = async (key: string) => {
    const blink = (time?: number) =>
      page.locator('.drawn-caret > div').evaluate((bar, set) => {
        const animation = bar
          .getAnimations()
          .find((each) => (each as CSSAnimation).animationName === 'caret-blink')!
        if (set) animation.currentTime = set
        return Number(animation.currentTime)
      }, time)
    // Until it no longer moves from before.
    await page.waitForTimeout(150)
    await blink(1300)
    await page.keyboard.press(key)
    return blink()
  }
  // It starts to fade after half a second.
  for (const key of ['ArrowRight', 'ArrowDown', 'ArrowLeft'])
    expect.soft(await blinkAfter(key), key).toBeLessThan(500)
})

test('a typed letter appears at the caret wherever the formatting changes', async ({ page }) => {
  const editor = await open(
    page,
    `<p><code>code</code> first, <strong>strong</strong> and <em>slanted</em>, <code>more</code>,
      a <a href="#a">link</a> and <code>code</code></p>`,
  )
  const block = editor.locator('p').first()
  const edges = await block.evaluate((node) => {
    const texts = document.createTreeWalker(node, NodeFilter.SHOW_TEXT)
    const found = [0]
    while (texts.nextNode()) found.push(found.at(-1)! + (texts.currentNode as Text).length)
    return found
  })
  expect(edges.length).toBeGreaterThan(10)
  for (const edge of edges) {
    await placeCaret(block, 0)
    for (let step = 0; step < edge; step += 1) await page.keyboard.press('ArrowRight')
    await page.waitForTimeout(50)
    const caret = await drawnCaret(page)
    await page.keyboard.type('Z')
    const letter = await block.evaluate((node) => {
      const texts = document.createTreeWalker(node, NodeFilter.SHOW_TEXT)
      while (texts.nextNode()) {
        const index = (texts.currentNode as Text).data.indexOf('Z')
        if (index < 0) continue
        const range = document.createRange()
        range.setStart(texts.currentNode, index)
        range.setEnd(texts.currentNode, index + 1)
        return range.getBoundingClientRect().left
      }
      return NaN
    })
    expect.soft(Math.abs(caret!.x - letter), `offset ${edge}`).toBeLessThan(1.6)
    await page.keyboard.press('Backspace')
  }
})

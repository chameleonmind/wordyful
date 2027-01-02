import { expect, test } from '@playwright/test'

import { settle } from './typewriter-support'

import type { Locator, Page } from '@playwright/test'

const stageSelector = '[data-typewriter-scroll-viewport]'
const observedAlignmentErrors: number[] = []

test.afterAll(() => {
  const sorted = [...observedAlignmentErrors].sort((left, right) => left - right)
  console.log(
    `TYPEWRITER_EVIDENCE ${JSON.stringify({ samples: sorted.length, medianAlignmentErrorPx: sorted[Math.floor(sorted.length / 2)] ?? null, maximumAlignmentErrorPx: sorted.at(-1) ?? null })}`,
  )
})

async function openTypewriterDocument(page: Page) {
  await page.goto('/')
  await page.getByRole('button', { name: 'Browse files' }).click()
  await page.getByRole('treeitem', { name: 'Long-form notes.md' }).click()
  const stage = page.locator(stageSelector)
  const editor = page.locator('.ProseMirror')
  const paragraphs = editor.locator('p')
  await expect(editor).toBeVisible()
  await expect(paragraphs).toHaveCount(38)
  await expect(stage).toHaveAttribute('data-typewriter-active', 'true')
  return { stage, editor, paragraphs }
}

async function expectAligned(stage: Locator) {
  await settle(stage.page())
  await expect
    .poll(async () => Number((await stage.getAttribute('data-typewriter-error')) ?? 'Infinity'))
    .toBeLessThanOrEqual(2)
  await expect(stage).toHaveAttribute('data-typewriter-status', 'positioned')
  observedAlignmentErrors.push(Number(await stage.getAttribute('data-typewriter-error')))
}

test('typed text and line insertion align, and navigation lets go of the line', async ({
  page,
}) => {
  const { stage, paragraphs } = await openTypewriterDocument(page)
  await paragraphs.nth(14).click()
  await page.keyboard.insertText('x'.repeat(120))
  await expectAligned(stage)
  await page.keyboard.press('Enter')
  await page.keyboard.insertText('A newly created visual line.')
  await expectAligned(stage)
  await page.keyboard.press('ArrowDown')
  await expect(stage).toHaveAttribute('data-typewriter-status', 'free')
  await page.keyboard.insertText('r')
  await expectAligned(stage)
})

test('Enter and Shift+Enter bring each new line to its place', async ({ page }) => {
  const { stage, editor, paragraphs } = await openTypewriterDocument(page)
  await paragraphs.nth(14).click()
  await page.keyboard.insertText('x')
  await expectAligned(stage)

  const paragraphCount = await paragraphs.count()
  const beforeEnter = Number(await stage.getAttribute('data-typewriter-adjustments'))
  await page.keyboard.press('Enter')
  await expect(paragraphs).toHaveCount(paragraphCount + 1)
  await expect
    .poll(() => stage.getAttribute('data-typewriter-adjustments').then(Number))
    .toBeGreaterThan(beforeEnter)
  await expectAligned(stage)

  const hardbreakCount = await editor.locator('br').count()
  const beforeHardbreak = Number(await stage.getAttribute('data-typewriter-adjustments'))
  await page.keyboard.press('Shift+Enter')
  await expect(editor.locator('br')).toHaveCount(hardbreakCount + 1)
  await expect
    .poll(() => stage.getAttribute('data-typewriter-adjustments').then(Number))
    .toBeGreaterThan(beforeHardbreak)
  await expectAligned(stage)
})

test('first and last lines reach the target after intentional typing', async ({ page }) => {
  const { stage, editor } = await openTypewriterDocument(page)
  await editor.locator('h1').click({ position: { x: 2, y: 8 } })
  await page.keyboard.press('Meta+ArrowUp')
  await page.keyboard.insertText('x')
  await expectAligned(stage)
  expect(Number(await stage.getAttribute('data-typewriter-top-padding'))).toBeGreaterThan(0)
  await editor.locator('p').last().click()
  await page.keyboard.press('Meta+ArrowDown')
  await page.keyboard.insertText('x')
  await expectAligned(stage)
  expect(Number(await stage.getAttribute('data-typewriter-bottom-padding'))).toBeGreaterThan(0)
})

test('composition waits for commit before repositioning', async ({ page }) => {
  const { stage, editor, paragraphs } = await openTypewriterDocument(page)
  await paragraphs.nth(22).click()
  await page.keyboard.insertText('x')
  await expectAligned(stage)
  const adjustments = Number(await stage.getAttribute('data-typewriter-adjustments'))
  await editor.dispatchEvent('compositionstart', { data: '' })
  await stage.evaluate((element) => {
    element.scrollTop = Math.max(0, element.scrollTop - 180)
  })
  // `dispatchEvent` of Playwright would send a plain event, without the input type.
  await editor.evaluate((element) =>
    element.dispatchEvent(
      new InputEvent('beforeinput', {
        bubbles: true,
        cancelable: true,
        inputType: 'insertCompositionText',
        data: '文',
        isComposing: true,
      }),
    ),
  )
  await page.waitForTimeout(50)
  expect(Number(await stage.getAttribute('data-typewriter-adjustments'))).toBe(adjustments)
  await editor.dispatchEvent('compositionend', { data: '文' })
  await page.keyboard.insertText('文')
  await expectAligned(stage)
})

test('manual scrolling remains stable until new text is inserted', async ({ page }) => {
  const { stage, paragraphs } = await openTypewriterDocument(page)
  await paragraphs.nth(20).click()
  await page.keyboard.insertText('x')
  await expectAligned(stage)
  await stage.hover()
  await page.mouse.wheel(0, 240)
  await expect(stage).toHaveAttribute('data-typewriter-status', 'free')
  const position = await stage.evaluate((element) => element.scrollTop)
  await page.keyboard.press('ArrowDown')
  await page.waitForTimeout(100)
  expect(await stage.evaluate((element) => element.scrollTop)).toBe(position)
  await page.keyboard.insertText('r')
  await expectAligned(stage)
})

test('reduced motion stays immediate and never dims surrounding prose', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' })
  const { stage, editor, paragraphs } = await openTypewriterDocument(page)
  await paragraphs.nth(16).click()
  await page.keyboard.insertText('x')
  await expectAligned(stage)
  await expect(stage).toHaveCSS('scroll-behavior', 'auto')
  const after = await editor.evaluate((element) => ({
    color: getComputedStyle(element).color,
    opacity: getComputedStyle(element).opacity,
  }))
  expect(after.opacity).toBe('1')
  expect(after.color).not.toBe('rgba(0, 0, 0, 0)')
})

// Commented out because it fails when macOS uses overlay scrollbars (CHA-394).
// const hiddenScrollbar = 'rgba(0, 0, 0, 0) rgba(0, 0, 0, 0)'
//
// test('the scrollbar is hidden from typing until scrolling, and the text keeps its width', async ({
//   page,
// }) => {
//   // Narrow enough that the text is not at its maximum width.
//   await page.setViewportSize({ width: 800, height: 600 })
//   const { stage, paragraphs } = await openTypewriterDocument(page)
//   const widths = () =>
//     stage.evaluate((element) => ({
//       scrollbar: (element as HTMLElement).offsetWidth - element.clientWidth,
//       text: element.querySelector('.ProseMirror')!.clientWidth,
//     }))
//   const before = await widths()
//   // Otherwise the text would keep its width in any case.
//   expect(before.scrollbar).toBeGreaterThan(0)
//   await expect(stage).toHaveCSS('scrollbar-color', 'auto')
//
//   await paragraphs.nth(14).click()
//   await page.keyboard.insertText('x')
//   await expect(stage).toHaveCSS('scrollbar-color', hiddenScrollbar)
//   expect(await widths()).toEqual(before)
//
//   await page.mouse.wheel(0, 120)
//   await expect(stage).toHaveCSS('scrollbar-color', 'auto')
//   expect(await widths()).toEqual(before)
//
//   await page.keyboard.press('Enter')
//   await expect(stage).toHaveCSS('scrollbar-color', hiddenScrollbar)
//   await page.keyboard.press('PageUp')
//   await expect(stage).toHaveCSS('scrollbar-color', 'auto')
// })

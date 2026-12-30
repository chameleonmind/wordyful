import { expect, test } from '@playwright/test'

import {
  drawFrames,
  openLongDocument,
  paragraphsOf,
  recordLine,
  scrollTop,
  settle,
  stageOf,
  turnModeOff,
} from './typewriter-support'

import type { Page } from '@playwright/test'

// After a fling, a trackpad goes on sending wheel events, also when the text is at its top.
test.describe.configure({ mode: 'parallel' })
test.use({ viewport: { width: 1000, height: 700 } })

async function clickAtEnd(page: Page) {
  await paragraphsOf(page).last().click()
  await page.keyboard.press('End')
  await settle(page)
  await stageOf(page).hover()
}

/** Scrolls up without a pause from before `act` until a while after it. */
async function whileFlinging(page: Page, distance: number, act: () => Promise<void>) {
  let isGoingOn = true
  const start = await scrollTop(page)
  const fling = (async () => {
    while (isGoingOn) await page.mouse.wheel(0, -distance)
  })()
  await expect.poll(() => scrollTop(page)).toBeLessThan(Math.max(1, start - 1200))
  await act()
  await drawFrames(page, 40)
  isGoingOn = false
  await fling
}

const lineOffset = async (page: Page) => {
  await recordLine(page)
  await drawFrames(page, 4)
  return page.evaluate(
    () => (Reflect.get(globalThis, '__line') as { frames: { error: number }[] }).frames[0]!.error,
  )
}

for (const [moment, distance] of [
  ['at the top', 3000],
  ['on the way', 40],
] as const)
  for (const key of ['y', 'Enter'])
    test(`${key} during a fling ${moment} takes the line to its place`, async ({ page }) => {
      await openLongDocument(page)
      await clickAtEnd(page)
      await whileFlinging(page, distance, () => page.keyboard.press(key))
      await settle(page)
      expect(Math.abs(await lineOffset(page))).toBeLessThanOrEqual(2)
      await expect(stageOf(page)).toHaveAttribute('data-typewriter-status', 'positioned')

      // Once the fling is over, the writer can scroll away again.
      const before = await scrollTop(page)
      await page.waitForTimeout(200)
      await page.mouse.wheel(0, -100)
      await settle(page)
      expect(await scrollTop(page)).toBe(before - 100)
      await expect(stageOf(page)).toHaveAttribute('data-typewriter-status', 'free')
    })

test('with the mode off, typing during a fling keeps the line in view', async ({ page }) => {
  await openLongDocument(page)
  await turnModeOff(page)
  await clickAtEnd(page)
  await whileFlinging(page, 40, () => page.keyboard.press('y'))
  await settle(page)
  const line = (await paragraphsOf(page).last().boundingBox())!
  expect(line.y + line.height).toBeLessThanOrEqual(700)
})

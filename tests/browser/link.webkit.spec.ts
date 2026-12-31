import { expect, test } from '@playwright/test'

import type { Page } from '@playwright/test'

// Runs in the engine of the desktop app. In it, `Tab` alone skips the buttons, and `Option+Tab`
// does not. A setting of the Mac swaps the two.
test.describe.configure({ mode: 'parallel' })

const editorOf = (page: Page) => page.locator('.ProseMirror')
const popoverOf = (page: Page) => page.getByRole('dialog', { name: 'Link' })
const fieldOf = (page: Page) => page.getByLabel('Link destination')
const buttonOf = (page: Page, name: string) => popoverOf(page).getByRole('button', { name })

/** Opens the popover for a link, so that it has all of its controls. */
async function openPopover(page: Page) {
  await page.goto('/')
  await editorOf(page).locator('blockquote a').dblclick()
  await page.keyboard.press('Meta+k')
  await expect(fieldOf(page)).toBeFocused()
}

async function expectClosed(page: Page) {
  await expect(popoverOf(page)).toHaveCount(0)
  await expect(editorOf(page)).toBeFocused()
  expect(await page.evaluate(() => window.getSelection()!.toString())).toBe('link')
}

for (const [forward, back] of [
  ['Tab', 'Shift+Tab'],
  ['Alt+Tab', 'Alt+Shift+Tab'],
] as const) {
  test(`${forward} goes around the link popover`, async ({ page }) => {
    await openPopover(page)
    const controls = [fieldOf(page), buttonOf(page, 'Remove Link'), buttonOf(page, 'Apply')]

    for (const control of [...controls.slice(1), controls[0]!]) {
      await page.keyboard.press(forward)
      await expect(control).toBeFocused()
      expect(await control.evaluate((element) => element.matches(':focus-visible'))).toBe(true)
    }
    for (const control of [...controls].reverse()) {
      await page.keyboard.press(back)
      await expect(control).toBeFocused()
    }

    // As always when `Tab` reaches a field, typing replaces what is in it.
    await page.keyboard.type('#top')
    await expect(fieldOf(page)).toHaveValue('#top')
    await page.keyboard.press(forward)
    await page.keyboard.press('Escape')
    await expectClosed(page)
  })
}

test('the keyboard still reaches the link popover when nothing has the focus', async ({ page }) => {
  await openPopover(page)
  const blur = () => fieldOf(page).evaluate((input) => input.blur())

  // To the page, this is the same as going to another app to copy an address.
  await blur()
  await expect(page.locator('body')).toBeFocused()
  await expect(popoverOf(page)).toBeVisible()
  await page.keyboard.press('Tab')
  await expect(fieldOf(page)).toBeFocused()

  await blur()
  await page.keyboard.press('Escape')
  await expectClosed(page)
})

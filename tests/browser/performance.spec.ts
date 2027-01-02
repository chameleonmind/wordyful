import { expect, test } from '@playwright/test'

import { goToFolder, itemAt, openDocumentsScreen } from './support'

test('large document opens, edits, and autosaves within the MVP interaction budget', async ({
  page,
}) => {
  test.setTimeout(30_000)
  await page.goto('/')
  await openDocumentsScreen(page)
  await goToFolder(page, 'Archive')
  const started = Date.now()
  await itemAt(page, 'Archive/Full manuscript.md').click()
  const editor = page.locator('.ProseMirror')
  await expect(editor).toContainText('Large document benchmark', { timeout: 10_000 })
  const loadMs = Date.now() - started
  await editor.locator('p').last().click()
  await page.evaluate(() => {
    const editor = document.querySelector<HTMLElement>('.ProseMirror')!
    Reflect.set(globalThis, '__savePaint', null)
    editor.addEventListener(
      'beforeinput',
      () => {
        const before = performance.now()
        requestAnimationFrame(() =>
          Reflect.set(globalThis, '__savePaint', performance.now() - before),
        )
      },
      { once: true },
    )
  })
  await page.keyboard.insertText('Ɇ')
  await expect
    .poll(() => page.evaluate(() => Reflect.get(globalThis, '__savePaint') as number | null))
    .not.toBeNull()
  const paintMs = await page.evaluate(() => Reflect.get(globalThis, '__savePaint') as number)
  await expect(page.getByText('Saved', { exact: true })).toBeVisible({ timeout: 3_000 })
  console.log(`PERFORMANCE_EVIDENCE ${JSON.stringify({ loadMs, inputToPaintMs: paintMs })}`)
  // The budgets are set in QUAL-008.
  expect(loadMs).toBeLessThanOrEqual(3_000)
  expect(paintMs).toBeLessThanOrEqual(50)
})

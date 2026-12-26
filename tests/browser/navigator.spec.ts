import { expect, test } from '@playwright/test'

test('the navigator says when a new window cannot be opened', async ({ page }) => {
  await page.goto('/')
  await expect(page).toHaveTitle('Manuscript — Wordyful')
  await page.evaluate(async (module) => {
    const { BrowserWindowAdapter } = await import(module)
    const { prototype } = BrowserWindowAdapter
    const { openWorkspaceWindow } = prototype
    prototype.openWorkspaceWindow = async () => {
      prototype.openWorkspaceWindow = openWorkspaceWindow
      throw { code: 'PLATFORM_UNAVAILABLE', message: 'A new window could not be opened.' }
    }
  }, '/src/adapters/browser-window.ts')
  const browse = page.getByRole('button', { name: 'Browse files' })
  await browse.click()
  const newWindow = page.getByRole('button', { name: 'Open Workspace in New Window' })
  const error = page.getByRole('alert')

  await newWindow.click()
  await expect(error).toHaveText('A new window could not be opened.')

  // The next attempt succeeds, so the message goes away.
  await newWindow.click()
  await expect(error).toHaveCount(0)
})

test('choosing the open document keeps its undo history and cursor', async ({ page }) => {
  await page.goto('/')
  const editor = page.locator('.ProseMirror')
  const paragraph = editor.locator('p').first()
  await paragraph.click()
  await page.keyboard.type('FIRST')
  await expect(page.getByText('Saved', { exact: true })).toBeVisible({ timeout: 3_000 })

  await page.getByRole('button', { name: 'Browse files' }).click()
  await page.getByRole('treeitem', { name: 'A portable chapter.md' }).click()
  await expect(page.locator('#workspace-navigator')).toHaveCount(0)
  await expect(editor).toBeFocused()

  await page.keyboard.type('SECOND')
  await expect(paragraph).toContainText('FIRSTSECOND')
  await page.keyboard.press('ControlOrMeta+z')
  await expect(paragraph).not.toContainText('SECOND')
  await page.keyboard.press('ControlOrMeta+z')
  await expect(paragraph).not.toContainText('FIRST')
})

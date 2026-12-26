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

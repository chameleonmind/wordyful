import { expect, test } from '@playwright/test'

import { openNavigator } from './support'

test('the navigator says when a new window cannot be opened', async ({ page }) => {
  await page.goto('/')
  await expect(page).toHaveTitle('A portable chapter.md — Manuscript — Wordyful')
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

  await openNavigator(page)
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

test('the navigator names a folder that could not be read', async ({ page }) => {
  await page.goto('/')
  await expect(page).toHaveTitle('A portable chapter.md — Manuscript — Wordyful')
  await page.evaluate(async (module) => {
    const { InMemoryWorkspaceFilesystem } = await import(module)
    const { prototype } = InMemoryWorkspaceFilesystem
    const { scan } = prototype
    prototype.scan = function (workspaceId: string) {
      this.unreadableDirectories.add('Research')
      return scan.call(this, workspaceId)
    }
  }, '/src/adapters/in-memory/workspace.ts')
  await page.getByRole('button', { name: 'Browse files' }).click()
  const skipped = page.getByRole('list', { name: /could not read these items/ })
  await expect(skipped).toHaveCount(0)

  // Any change to the tree scans it again.
  await page.getByRole('button', { name: 'New folder' }).click()
  await page.getByRole('textbox', { name: 'New folder' }).fill('Ideas')
  await page.getByRole('button', { name: 'Create', exact: true }).click()

  await expect(skipped.getByRole('listitem')).toHaveText(['Research'])
  await expect(page.getByRole('treeitem', { name: 'Research' })).toBeVisible()
  await expect(page.getByRole('treeitem', { name: 'Long-form notes.md' })).toBeVisible()
})

test('a folder that gets another name stays a folder', async ({ page }) => {
  await page.goto('/')
  await page.getByRole('button', { name: 'Browse files' }).click()
  await page.getByRole('treeitem', { name: 'Research' }).click()
  await page.getByRole('button', { name: 'File management options' }).click()
  await page.getByRole('menuitem', { name: 'Rename' }).click()
  await page.getByRole('textbox', { name: 'Rename' }).fill('Notes')
  await page.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(page.getByRole('textbox', { name: 'Rename' })).toHaveCount(0)
  await expect(page.getByRole('treeitem', { name: 'Notes', exact: true })).toBeVisible()
})

test('a long folder name and path stay inside the navigator', async ({ page }) => {
  const name = 'a-very-long-workspace-folder-name-without-any-spaces-in-it'
  const path = `/private/tmp/some-long-folder-name/another-folder/${name}`
  // The sample workspace opens on load, so its name and path are replaced as it is served.
  await page.route('**/src/adapters/in-memory/workspace.ts', async (route) => {
    const response = await route.fetch()
    const body = (await response.text())
      .replace('~/Documents/Manuscript', path)
      .replace(/(["'])Manuscript\1/, JSON.stringify(name))
    await route.fulfill({ response, body })
  })
  await page.setViewportSize({ width: 800, height: 600 })
  await page.goto('/')
  await page.getByRole('button', { name: 'Browse files' }).click()

  const navigator = page.locator('#workspace-navigator')
  const close = navigator.getByRole('button', { name: 'Close file browser' })
  const labels = [
    navigator.getByText(name, { exact: true }),
    navigator.getByText(path, { exact: true }),
  ]
  const panelBox = (await navigator.boundingBox())!
  const closeBox = (await close.boundingBox())!
  expect(closeBox.x + closeBox.width).toBeLessThanOrEqual(panelBox.x + panelBox.width)

  for (const label of labels) {
    const labelBox = (await label.boundingBox())!
    expect(labelBox.x + labelBox.width).toBeLessThanOrEqual(closeBox.x)
    await expect(label).toHaveCSS('text-overflow', 'ellipsis')
  }
  // The cut-off text can still be read in full.
  await expect(labels[0]!).toHaveAttribute('title', name)
  await expect(labels[1]!).toHaveAttribute('title', path)
})

test('the navigator is visible with reduced motion', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await page.goto('/')
  await page.getByRole('button', { name: 'Browse files' }).click()
  // Playwright counts a fully transparent element as visible.
  await expect(page.locator('#workspace-navigator')).toHaveCSS('opacity', '1')
})

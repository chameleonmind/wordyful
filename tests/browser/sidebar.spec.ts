import { expect, test } from '@playwright/test'

import { documentsScreen, itemAt, openDocumentsScreen } from './support'

import type { Page } from '@playwright/test'

const sidebarOf = (page: Page) => page.locator('#workspace-sidebar')
const editorOf = (page: Page) => page.locator('.ProseMirror')
const sidebarButton = (page: Page) => page.getByRole('button', { name: 'Sidebar', exact: true })
const allDocuments = (page: Page) => page.getByRole('button', { name: 'All documents' })

/** Dispatches ⌃⌘S as WebKit does, which has no letter in `key` for it. Returns if it was taken. */
const pressShortcut = (page: Page) =>
  page.evaluate(() => {
    const init = { key: '\x13', keyCode: 83, metaKey: true, ctrlKey: true }
    const event = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init })
    return !(document.activeElement ?? document.body).dispatchEvent(event)
  })

test('the sidebar opens and closes with its button and its shortcut', async ({ page }) => {
  await page.goto('/')
  await expect(editorOf(page)).toBeFocused()
  await sidebarButton(page).click()
  await expect(sidebarOf(page)).toBeVisible()
  await expect(sidebarOf(page).getByRole('button', { name: /^A portable chapter/ })).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(sidebarOf(page)).toHaveCount(0)
  await expect(sidebarButton(page)).toBeFocused()

  await page.keyboard.press('Meta+Control+s')
  await expect(sidebarOf(page)).toBeVisible()
  expect(await pressShortcut(page)).toBe(true)
  await expect(sidebarOf(page)).toHaveCount(0)
})

test('the shortcut of the sidebar does not save, and that of a save does not open it', async ({
  page,
}) => {
  await page.goto('/')
  await expect(editorOf(page)).toBeFocused()
  await page.keyboard.type('x')
  await expect(page.getByText('Unsaved', { exact: true })).toBeAttached()
  await page.keyboard.press('Meta+Control+s')
  await expect(page.getByText('Unsaved', { exact: true })).toBeAttached()
  await page.keyboard.press('Meta+Control+s')
  await expect(sidebarOf(page)).toHaveCount(0)
  await page.keyboard.press('Meta+s')
  await expect(page.getByText('Saved', { exact: true })).toBeAttached()
  await expect(sidebarOf(page)).toHaveCount(0)
})

test('All documents goes to the documents screen', async ({ page }) => {
  await page.goto('/')
  await sidebarButton(page).click()
  await allDocuments(page).click()
  await expect(sidebarOf(page)).toHaveCount(0)
  await expect(itemAt(page, 'Drafts/A portable chapter.md')).toBeFocused()
})

test('the sidebar opens over the documents screen', async ({ page }) => {
  await page.goto('/')
  await openDocumentsScreen(page)
  await sidebarButton(page).click()
  // Escape and the arrow keys belong to the sidebar now.
  await page.keyboard.press('Meta+ArrowUp')
  await expect(documentsScreen(page).getByRole('heading')).toHaveText('Drafts')
  await page.keyboard.press('Escape')
  await expect(sidebarOf(page)).toHaveCount(0)
  await expect(documentsScreen(page)).toBeVisible()

  await sidebarButton(page).click()
  await allDocuments(page).click()
  await expect(sidebarOf(page)).toHaveCount(0)
  await expect(itemAt(page, 'Drafts/A portable chapter.md')).toBeFocused()

  await sidebarButton(page).click()
  await sidebarOf(page)
    .getByRole('button', { name: /^A portable chapter/ })
    .click()
  await expect(sidebarOf(page)).toHaveCount(0)
  await expect(documentsScreen(page)).toHaveCount(0)
  await expect(editorOf(page)).toBeFocused()
})

test('the sidebar says when a new window cannot be opened', async ({ page }) => {
  await page.goto('/')
  await expect(page).toHaveTitle('A portable chapter — Manuscript — Wordyful')
  await page.evaluate(async (module) => {
    const { BrowserWindowAdapter } = await import(module)
    const { prototype } = BrowserWindowAdapter
    const { openWorkspaceWindow } = prototype
    prototype.openWorkspaceWindow = async () => {
      prototype.openWorkspaceWindow = openWorkspaceWindow
      throw { code: 'PLATFORM_UNAVAILABLE', message: 'A new window could not be opened.' }
    }
  }, '/src/adapters/browser-window.ts')
  await sidebarButton(page).click()
  const newWindow = page.getByRole('button', { name: 'Open Workspace in New Window' })
  const error = page.getByRole('alert')

  await newWindow.click()
  await expect(error).toHaveText('A new window could not be opened.')

  // The next attempt succeeds, so the message goes away.
  await newWindow.click()
  await expect(error).toHaveCount(0)
})

test('a long workspace name and path stay inside the sidebar', async ({ page }) => {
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
  await sidebarButton(page).click()

  const sidebar = sidebarOf(page)
  const close = sidebar.getByRole('button', { name: 'Close sidebar' })
  const labels = [
    sidebar.getByText(name, { exact: true }),
    sidebar.getByText(path, { exact: true }),
  ]
  const panelBox = (await sidebar.boundingBox())!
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

test('the sidebar is visible with reduced motion', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await page.goto('/')
  await sidebarButton(page).click()
  // Playwright counts a fully transparent element as visible.
  await expect(sidebarOf(page)).toHaveCSS('opacity', '1')
})

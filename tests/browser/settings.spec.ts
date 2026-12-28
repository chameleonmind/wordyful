import { expect, test } from '@playwright/test'

import type { Page } from '@playwright/test'

const editorOf = (page: Page) => page.locator('.ProseMirror')
const stageOf = (page: Page) => page.locator('[data-typewriter-scroll-viewport]')
const drawer = (page: Page) => page.getByRole('complementary', { name: 'Workspace settings' })
const navigator = (page: Page) => page.getByRole('complementary', { name: 'Files and folders' })
const settingsButton = (page: Page) =>
  page.getByRole('button', { name: 'Workspace settings', exact: true })
const browseButton = (page: Page) => page.getByRole('button', { name: 'Browse files' })
const typewriterSwitch = (page: Page) => page.getByRole('switch', { name: 'Typewriter mode' })

async function openDocument(page: Page, name: string) {
  await page.goto('/')
  await browseButton(page).click()
  // The one folder that is not expanded on launch.
  await page.getByRole('treeitem', { name: 'Research' }).click()
  await page.getByRole('treeitem', { name }).click()
  await expect(navigator(page)).toHaveCount(0)
}

/** Starts on the welcome screen, with a workspace to open that has folders but no documents. */
async function startWithoutDocuments(page: Page) {
  // The dev server adds a query to a module that changed while it runs.
  await page.route(/\/src\/application\/runtime\.ts/, async (route) => {
    const response = await route.fetch()
    const body = (await response.text())
      .replace(/documents: \{[^}]*\}/, 'documents: {}')
      .replace('autoOpen: true', 'autoOpen: false')
    await route.fulfill({ response, body })
  })
  await page.goto('/')
}

test('a writer turns typewriter mode off from the keyboard and goes on writing', async ({
  page,
}) => {
  await openDocument(page, 'Long-form notes.md')
  const paragraph = editorOf(page).locator('p').nth(20)
  await paragraph.click()
  await page.keyboard.type('BEFORE')
  const scrollTop = () => stageOf(page).evaluate((element) => element.scrollTop)
  await expect(stageOf(page)).toHaveAttribute('data-typewriter-status', 'positioned')
  const before = await scrollTop()

  await page.keyboard.press('Meta+,')
  await expect(drawer(page).getByRole('heading', { name: 'Workspace settings' })).toBeVisible()
  await expect(typewriterSwitch(page)).toBeFocused()
  await expect(typewriterSwitch(page)).toBeChecked()
  expect(await scrollTop()).toBe(before)

  await page.keyboard.press('Space')
  await expect(typewriterSwitch(page)).not.toBeChecked()
  await expect(stageOf(page)).not.toHaveAttribute('data-typewriter-active')
  await expect(drawer(page)).toBeVisible()

  const beforeClosing = await scrollTop()
  await page.keyboard.press('Escape')
  await expect(drawer(page)).toHaveCount(0)
  await expect(editorOf(page)).toBeFocused()
  expect(await scrollTop()).toBe(beforeClosing)
  await page.keyboard.type('AFTER')
  await expect(paragraph).toContainText('BEFOREAFTER')

  // The shortcut also closes the drawer, which shows the setting as it was left.
  await page.keyboard.press('Meta+,')
  await expect(typewriterSwitch(page)).not.toBeChecked()
  await page.keyboard.press('Meta+,')
  await expect(drawer(page)).toHaveCount(0)
  await expect(editorOf(page)).toBeFocused()
})

test('the settings button shows only in the corner, on focus, or while the drawer is open', async ({
  page,
}) => {
  await page.goto('/')
  await expect(page).toHaveTitle('A portable chapter.md — Manuscript — Wordyful')
  const button = settingsButton(page)
  await page.mouse.move(600, 400)
  await expect(button).toHaveCSS('opacity', '0')
  const browse = (await browseButton(page).boundingBox())!

  // The very corner, the navigator button, and the place of the button itself.
  const place = (await button.boundingBox())!
  expect(place.x).toBeGreaterThanOrEqual(browse.x + browse.width)
  expect(place.x - (browse.x + browse.width)).toBeLessThan(16)
  for (const [x, y] of [
    [1, 1],
    [browse.x + 20, browse.y + 10],
    [place.x + place.width / 2, place.y + place.height / 2],
  ] as const) {
    await page.mouse.move(x, y)
    await expect(button).toHaveCSS('opacity', '1')
    expect(await browseButton(page).boundingBox()).toEqual(browse)
    await page.mouse.move(600, 400)
    await expect(button).toHaveCSS('opacity', '0')
  }

  await browseButton(page).focus()
  await page.keyboard.press('Tab')
  await expect(button).toBeFocused()
  await expect(button).toHaveCSS('opacity', '1')

  await page.keyboard.press('Enter')
  await expect(drawer(page)).toBeVisible()
  await expect(typewriterSwitch(page)).toBeFocused()
  await expect(button).toHaveCSS('opacity', '1')
})

test('the drawer closes like the navigator, and only one of them is open', async ({ page }) => {
  await page.goto('/')
  await editorOf(page).click()
  await browseButton(page).hover()
  await settingsButton(page).click()
  await expect(drawer(page)).toBeVisible()
  const width = (await drawer(page).boundingBox())!.width

  await drawer(page).getByRole('button', { name: 'Close workspace settings' }).click()
  await expect(drawer(page)).toHaveCount(0)
  await expect(editorOf(page)).toBeFocused()

  await page.keyboard.press('Meta+,')
  await page.mouse.click(1000, 400)
  await expect(drawer(page)).toHaveCount(0)
  await expect(editorOf(page)).toBeFocused()

  await page.keyboard.press('Meta+,')
  await page.keyboard.press('Meta+Shift+o')
  await expect(drawer(page)).toHaveCount(0)
  await expect(navigator(page)).toBeVisible()
  expect((await navigator(page).boundingBox())!.width).toBe(width)
  await expect(page.getByRole('treeitem', { name: 'A portable chapter.md' })).toBeFocused()

  await page.keyboard.press('Meta+,')
  await expect(navigator(page)).toHaveCount(0)
  await expect(typewriterSwitch(page)).toBeFocused()
})

test('the settings are there for a read-only document', async ({ page }) => {
  await openDocument(page, 'Imported document.md')
  await expect(page.getByText('This document is protected')).toBeVisible()
  await page.keyboard.press('Meta+,')
  await page.keyboard.press('Space')
  await expect(typewriterSwitch(page)).not.toBeChecked()

  // Without a text to return to, focus goes to the button.
  await page.keyboard.press('Escape')
  await expect(settingsButton(page)).toBeFocused()
  await expect(settingsButton(page)).toHaveCSS('opacity', '1')
})

test('the settings are there in an empty workspace, but not on the welcome screen', async ({
  page,
}) => {
  await startWithoutDocuments(page)
  const openWorkspace = page.getByRole('button', { name: 'Open Workspace', exact: true })
  await expect(openWorkspace).toBeVisible()
  await expect(settingsButton(page)).toHaveCount(0)
  await page.keyboard.press('Meta+,')

  await openWorkspace.click()
  await expect(page.getByRole('heading', { name: 'This workspace is ready.' })).toBeVisible()
  await expect(drawer(page)).toHaveCount(0)
  await page.keyboard.press('Meta+,')
  await expect(typewriterSwitch(page)).toBeChecked()
  await page.keyboard.press('Escape')
  await expect(settingsButton(page)).toBeFocused()
})

test('a change that cannot be stored still works, and the status says so', async ({ page }) => {
  await page.goto('/')
  await expect(page).toHaveTitle('A portable chapter.md — Manuscript — Wordyful')
  await page.evaluate(async (module) => {
    const { InMemoryMetadataRepository } = await import(module)
    InMemoryMetadataRepository.prototype.setWorkspaceState = () =>
      Promise.reject(new Error('disk is full'))
  }, '/src/adapters/in-memory/metadata.ts')
  await page.keyboard.press('Meta+,')
  await typewriterSwitch(page).click()
  await expect(page.getByText('Metadata unavailable')).toBeVisible()
  await expect(typewriterSwitch(page)).not.toBeChecked()
  await expect(stageOf(page)).not.toHaveAttribute('data-typewriter-active')
})

test('after the open document was moved to Trash, closing the drawer does not focus its text', async ({
  page,
}) => {
  await page.goto('/')
  await browseButton(page).click()
  await page.getByRole('button', { name: 'File management options' }).click()
  await page.getByRole('menuitem', { name: 'Move to Trash' }).click()
  await page.getByRole('button', { name: 'Move to Trash' }).click()
  await expect(page.getByRole('heading', { name: 'This workspace is ready.' })).toBeVisible()

  await page.keyboard.press('Meta+,')
  await page.keyboard.press('Escape')
  await expect(settingsButton(page)).toBeFocused()
})

test('a document that finishes loading leaves focus in the drawer', async ({ page }) => {
  await page.goto('/')
  await expect(page).toHaveTitle('A portable chapter.md — Manuscript — Wordyful')
  await page.evaluate(async (module) => {
    const { InMemoryWorkspaceFilesystem } = await import(module)
    const { prototype } = InMemoryWorkspaceFilesystem
    const { readDocument } = prototype
    prototype.readDocument = async function (...args: unknown[]) {
      await new Promise((resolve) => Object.assign(window, { finishReading: resolve }))
      return readDocument.apply(this, args)
    }
  }, '/src/adapters/in-memory/workspace.ts')
  await browseButton(page).click()
  await page.getByRole('treeitem', { name: 'Long-form notes.md' }).click()
  await expect(page.getByText('Opening…')).toBeVisible()
  await page.keyboard.press('Meta+,')
  await expect(typewriterSwitch(page)).toBeFocused()

  await page.evaluate(() => (window as Window & { finishReading?: () => void }).finishReading!())
  await expect(editorOf(page).locator('h1')).toHaveText('Typewriter positioning')
  await expect(page.getByText('Saved', { exact: true })).toBeVisible()
  await page.keyboard.press('Space')
  await expect(typewriterSwitch(page)).not.toBeChecked()

  await page.keyboard.press('Escape')
  await expect(editorOf(page)).toBeFocused()
})

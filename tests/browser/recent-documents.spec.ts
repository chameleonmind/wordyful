import { expect, test } from '@playwright/test'

import type { Page } from '@playwright/test'

const sidebarOf = (page: Page) => page.locator('#workspace-navigator')
const recentOf = (page: Page) => page.getByRole('region', { name: 'Recent documents' })
const recentButton = (page: Page, name: string) => recentOf(page).getByRole('button', { name })
const nameOf = (page: Page) => page.locator('.title-bar-name')

const openSidebar = (page: Page) => page.keyboard.press('ControlOrMeta+Shift+O')

/** From now on the stored list is `paths`, as if another window had used those documents. */
const useElsewhere = (page: Page, paths: string[]) =>
  page.evaluate(
    async ({ module, recent }) => {
      const { InMemoryMetadataRepository } = await import(module)
      InMemoryMetadataRepository.prototype.listRecentDocuments = async () => recent
    },
    { module: '/src/adapters/in-memory/metadata.ts', recent: paths },
  )

/** Starts with “A portable chapter.md” open, and opens “Long-form notes.md” after it. */
async function useTwoDocuments(page: Page) {
  await page.goto('/')
  await expect(nameOf(page)).toHaveText('A portable chapter.md')
  await openSidebar(page)
  await page.getByRole('treeitem', { name: 'Long-form notes.md' }).click()
  await expect(nameOf(page)).toHaveText('Long-form notes.md')
  await expect(page.locator('.ProseMirror')).toBeFocused()
}

test('lists the recent documents with their folder, and marks the open one', async ({ page }) => {
  await useTwoDocuments(page)
  await openSidebar(page)

  await expect(recentOf(page).getByRole('listitem')).toHaveText([
    /^\s*Long-form notes\.md\s*Drafts\s*$/,
    /^\s*A portable chapter\.md\s*Drafts\s*$/,
  ])
  await expect(recentOf(page).locator('[aria-current="true"]')).toContainText('Long-form notes.md')

  await recentButton(page, 'A portable chapter.md').click()
  await expect(sidebarOf(page)).toHaveCount(0)
  await expect(nameOf(page)).toHaveText('A portable chapter.md')
  await expect(page.locator('.ProseMirror')).toBeFocused()
})

test('opens a recent document with the keyboard', async ({ page }) => {
  await useTwoDocuments(page)
  await openSidebar(page)
  const first = recentButton(page, 'Long-form notes.md')
  // The focus starts in the tree below.
  await expect(page.getByRole('treeitem', { name: 'Long-form notes.md' })).toBeFocused()
  for (let presses = 0; presses < 20; presses += 1) {
    await page.keyboard.press('Shift+Tab')
    if (await first.evaluate((button) => button === document.activeElement)) break
  }
  await page.keyboard.press('Tab')
  await expect(recentButton(page, 'A portable chapter.md')).toBeFocused()

  await page.keyboard.press('Enter')
  await expect(sidebarOf(page)).toHaveCount(0)
  await expect(nameOf(page)).toHaveText('A portable chapter.md')
  await expect(page.locator('.ProseMirror')).toBeFocused()
})

test('choosing the open document only closes the sidebar', async ({ page }) => {
  await page.goto('/')
  const paragraph = page.locator('.ProseMirror p').first()
  await paragraph.click()
  await page.keyboard.type('FIRST')
  await openSidebar(page)
  await recentButton(page, 'A portable chapter.md').click()
  await expect(sidebarOf(page)).toHaveCount(0)

  // The caret is where it was.
  await page.keyboard.type('SECOND')
  await expect(paragraph).toContainText('FIRSTSECOND')
})

test('a document at the top of the workspace shows the name of the workspace', async ({ page }) => {
  await page.goto('/')
  await expect(nameOf(page)).toHaveText('A portable chapter.md')
  await openSidebar(page)
  await page.getByRole('button', { name: 'File management options' }).click()
  await page.getByRole('menuitem', { name: 'Move…' }).click()
  await page.getByLabel(/^Move “A portable chapter\.md” to$/).selectOption('root')
  await page.getByRole('button', { name: 'Move', exact: true }).click()

  await expect(recentOf(page).getByRole('listitem')).toHaveText([
    /^\s*A portable chapter\.md\s*Manuscript\s*$/,
  ])
})

test('a trashed document is not listed any more', async ({ page }) => {
  await page.goto('/')
  await expect(nameOf(page)).toHaveText('A portable chapter.md')
  await openSidebar(page)
  await page.getByRole('button', { name: 'File management options' }).click()
  await page.getByRole('menuitem', { name: 'Move to Trash' }).click()
  await page.getByRole('button', { name: 'Move to Trash' }).click()

  await expect(recentOf(page).getByRole('listitem')).toHaveCount(0)
  await expect(recentOf(page)).toContainText('Documents you open will be listed here.')
})

test('a failed save keeps the sidebar open, and the document in the window', async ({ page }) => {
  await useTwoDocuments(page)
  await page.evaluate(async (module) => {
    const { InMemoryWorkspaceFilesystem } = await import(module)
    InMemoryWorkspaceFilesystem.prototype.atomicWrite = () => Promise.reject(new Error('disk full'))
  }, '/src/adapters/in-memory/workspace.ts')
  await page.keyboard.type('UNSAVED')
  await openSidebar(page)
  await recentButton(page, 'A portable chapter.md').click()

  await expect(page.getByRole('alertdialog')).toBeVisible()
  await expect(sidebarOf(page)).toBeVisible()
  await expect(nameOf(page)).toHaveText('Long-form notes.md')
  await expect(page.locator('.ProseMirror')).toContainText('UNSAVED')
})

test('shows what another window used when the sidebar opens', async ({ page }) => {
  await page.goto('/')
  await expect(nameOf(page)).toHaveText('A portable chapter.md')
  await useElsewhere(page, ['Research/Project notes.md', 'Drafts/A portable chapter.md'])
  await openSidebar(page)
  await expect(recentOf(page).getByRole('listitem')).toHaveText([
    /Project notes\.md/,
    /A portable chapter\.md/,
  ])
})

test('an open form fits in the smallest window, below a full list', async ({ page }) => {
  await page.setViewportSize({ width: 640, height: 480 })
  await page.goto('/')
  await expect(nameOf(page)).toHaveText('A portable chapter.md')
  await useElsewhere(page, [
    'Drafts/A portable chapter.md',
    'Drafts/Long-form notes.md',
    'Research/Project notes.md',
    'Research/Imported document.md',
    'Archive/Early fragment.md',
    'Archive/Recovered notes.md',
  ])
  await openSidebar(page)
  await expect(recentOf(page).getByRole('listitem')).toHaveCount(6)
  await page.getByRole('button', { name: 'New folder' }).click()

  for (const name of ['Create', 'Open Workspace in New Window'])
    await expect(page.getByRole('button', { name, exact: true })).toBeInViewport({ ratio: 1 })
  await expect(recentButton(page, 'A portable chapter.md')).toBeInViewport()
  await expect(page.getByRole('tree')).toBeInViewport()
})

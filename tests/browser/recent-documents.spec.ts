import { expect, test } from '@playwright/test'

import { itemAt, openDocument, openDocumentsScreen } from './support'

import type { Page } from '@playwright/test'

const sidebarOf = (page: Page) => page.locator('#workspace-sidebar')
const recentOf = (page: Page) => page.getByRole('region', { name: 'Recent documents' })
const recentButton = (page: Page, name: string) => recentOf(page).getByRole('button', { name })
const nameOf = (page: Page) => page.locator('.title-bar-name')

const openSidebar = (page: Page) => page.keyboard.press('Meta+Control+s')

/** From now on the stored list is `paths`, as if another window had used those documents. */
const useElsewhere = (page: Page, paths: string[]) =>
  page.evaluate(
    async ({ module, recent }) => {
      const { InMemoryMetadataRepository } = await import(module)
      InMemoryMetadataRepository.prototype.listRecentDocuments = async () => recent
    },
    { module: '/src/adapters/in-memory/metadata.ts', recent: paths },
  )

/** Starts with “A portable chapter” open, and opens “Long-form notes” after it. */
async function useTwoDocuments(page: Page) {
  await page.goto('/')
  await expect(nameOf(page)).toHaveText('A portable chapter')
  await openDocument(page, 'Drafts/Long-form notes.md')
  await expect(page.locator('.ProseMirror')).toBeFocused()
}

test('lists the recent documents with their folder, and marks the open one', async ({ page }) => {
  await useTwoDocuments(page)
  await openSidebar(page)

  await expect(recentOf(page).getByRole('listitem')).toHaveText([
    /^\s*Long-form notes\s*Drafts\s*$/,
    /^\s*A portable chapter\s*Drafts\s*$/,
  ])
  await expect(recentOf(page).locator('[aria-current="true"]')).toContainText('Long-form notes')

  await recentButton(page, 'A portable chapter').click()
  await expect(sidebarOf(page)).toHaveCount(0)
  await expect(nameOf(page)).toHaveText('A portable chapter')
  await expect(page.locator('.ProseMirror')).toBeFocused()
})

test('opens a recent document with the keyboard', async ({ page }) => {
  await useTwoDocuments(page)
  await openSidebar(page)
  // The focus starts on the open document.
  await expect(recentButton(page, 'Long-form notes')).toBeFocused()
  await page.keyboard.press('Tab')
  await expect(recentButton(page, 'A portable chapter')).toBeFocused()

  await page.keyboard.press('Enter')
  await expect(sidebarOf(page)).toHaveCount(0)
  await expect(nameOf(page)).toHaveText('A portable chapter')
  await expect(page.locator('.ProseMirror')).toBeFocused()
})

test('choosing the open document only closes the sidebar', async ({ page }) => {
  await page.goto('/')
  const paragraph = page.locator('.ProseMirror p').first()
  await paragraph.click()
  await page.keyboard.type('FIRST')
  await openSidebar(page)
  await recentButton(page, 'A portable chapter').click()
  await expect(sidebarOf(page)).toHaveCount(0)

  // The caret is where it was.
  await page.keyboard.type('SECOND')
  await expect(paragraph).toContainText('FIRSTSECOND')
})

test('follows a document that is moved, and then goes to the Trash', async ({ page }) => {
  await page.goto('/')
  await openDocumentsScreen(page)
  const ask = async (name: string) => {
    await page.getByRole('button', { name: 'Actions for “A portable chapter”' }).click()
    await page.getByRole('menuitem', { name }).click()
  }
  await ask('Move…')
  await page.getByRole('combobox', { name: 'Folder' }).selectOption({ label: 'Manuscript' })
  await page.getByRole('button', { name: 'Move', exact: true }).click()
  await expect(itemAt(page, 'Drafts/A portable chapter.md')).toHaveCount(0)
  await openSidebar(page)
  // A document at the top of the workspace shows the name of the workspace.
  await expect(recentOf(page).getByRole('listitem')).toHaveText([
    /^\s*A portable chapter\s*Manuscript\s*$/,
  ])
  await page.keyboard.press('Escape')

  await page.getByRole('navigation').getByRole('button', { name: 'Manuscript' }).click()
  await ask('Move to Trash')
  await page.getByRole('button', { name: 'Move to Trash' }).click()
  await expect(itemAt(page, 'A portable chapter.md')).toHaveCount(0)
  await openSidebar(page)
  await expect(recentOf(page).getByRole('listitem')).toHaveCount(0)
  await expect(recentOf(page)).toContainText('Documents you open will be listed here.')
  await expect(page.getByRole('button', { name: 'All documents' })).toBeFocused()
})

test('a failed save keeps the sidebar open, and the document in the window', async ({ page }) => {
  await useTwoDocuments(page)
  await page.evaluate(async (module) => {
    const { InMemoryWorkspaceFilesystem } = await import(module)
    InMemoryWorkspaceFilesystem.prototype.atomicWrite = () => Promise.reject(new Error('disk full'))
  }, '/src/adapters/in-memory/workspace.ts')
  await page.keyboard.type('UNSAVED')
  await openSidebar(page)
  await recentButton(page, 'A portable chapter').click()

  await expect(page.getByRole('alertdialog')).toBeVisible()
  await expect(sidebarOf(page)).toBeVisible()
  await expect(nameOf(page)).toHaveText('Long-form notes')
  await expect(page.locator('.ProseMirror')).toContainText('UNSAVED')
})

test('shows what another window used when the sidebar opens', async ({ page }) => {
  await page.goto('/')
  await expect(nameOf(page)).toHaveText('A portable chapter')
  await useElsewhere(page, ['Research/Project notes.md', 'Drafts/A portable chapter.md'])
  await openSidebar(page)
  await expect(recentOf(page).getByRole('listitem')).toHaveText([
    /Project notes/,
    /A portable chapter/,
  ])
})

test('everything fits in the smallest window, below a full list', async ({ page }) => {
  await page.setViewportSize({ width: 640, height: 480 })
  await page.goto('/')
  await expect(nameOf(page)).toHaveText('A portable chapter')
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
  await expect(recentButton(page, 'A portable chapter')).toBeInViewport()
  for (const name of ['All documents', 'Open Workspace in New Window'])
    await expect(page.getByRole('button', { name })).toBeInViewport({ ratio: 1 })
})

import { expect, test } from '@playwright/test'

import { openNavigator, serveWith } from './support'

import type { Page } from '@playwright/test'

test.describe.configure({ mode: 'parallel' })

const editorOf = (page: Page) => page.locator('.ProseMirror')
const nameOf = (page: Page) => page.locator('.title-bar-name')
const navigator = (page: Page) => page.locator('#workspace-navigator')
const entry = (page: Page, path: string) => page.locator(`[data-entry-path="${path}"]`)
const selected = (page: Page) => page.locator('.tree-entry.is-selected')

async function startDocument(page: Page) {
  await page.goto('/')
  await expect(page).toHaveTitle('A portable chapter.md — Manuscript — Wordyful')
  await openNavigator(page)
  await page.getByRole('button', { name: 'New document' }).click()
  await expect(nameOf(page)).toHaveText('Untitled.md')
}

test('a new document opens without asking for a name, in the selected folder', async ({ page }) => {
  await startDocument(page)
  await expect(navigator(page)).toHaveCount(0)
  await expect(editorOf(page)).toBeFocused()
  await expect(editorOf(page)).toHaveText('')

  await openNavigator(page)
  await expect(selected(page)).toHaveAttribute('data-entry-path', 'Drafts/Untitled.md')
  await entry(page, 'Research').click()
  // The open one is still empty, so it only gets the caret back.
  await page.getByRole('button', { name: 'New document' }).click()
  await expect(navigator(page)).toHaveCount(0)
  await expect(editorOf(page)).toBeFocused()
  await page.keyboard.type('Ideas')

  await openNavigator(page)
  await entry(page, 'Research').click()
  await page.getByRole('button', { name: 'New document' }).click()
  await expect(editorOf(page)).toHaveText('')
  await openNavigator(page)
  await expect(selected(page)).toHaveAttribute('data-entry-path', 'Research/Untitled.md')
  await expect(entry(page, 'Drafts/Ideas.md')).toBeVisible()
})

test('a new document is named while the writer goes on typing', async ({ page }) => {
  await startDocument(page)
  const titleBar = page.locator('.title-bar')
  await page.keyboard.type('# Chapter 1: The Storm')
  await expect(titleBar).toHaveCSS('opacity', '0')
  await page.keyboard.press('Enter')
  await page.keyboard.type('It rain')
  await expect(nameOf(page)).toHaveText('Chapter 1 - The Storm.md')
  await expect(page).toHaveTitle('Chapter 1 - The Storm.md — Manuscript — Wordyful')
  await expect(titleBar).toHaveCSS('opacity', '0')

  await page.keyboard.type('ed.')
  await expect(editorOf(page).locator('p')).toHaveText('It rained.')
  for (let step = 0; step < 5 && (await editorOf(page).innerText()).trim(); step++)
    await page.keyboard.press('ControlOrMeta+z')
  await expect(editorOf(page)).toHaveText('')
  // It stays what it was named.
  await expect(page.getByText('Saved', { exact: true })).toBeAttached({ timeout: 3_000 })
  await expect(nameOf(page)).toHaveText('Chapter 1 - The Storm.md')
})

test('the navigator follows a document that is named while it is open', async ({ page }) => {
  await startDocument(page)
  await page.keyboard.type('Shopping list')
  await page.keyboard.press('Enter')
  await page.keyboard.press('Meta+Shift+o')
  await expect(entry(page, 'Drafts/Untitled.md')).toBeFocused()
  await expect(entry(page, 'Drafts/Shopping list.md')).toHaveAttribute('aria-selected', 'true')
  await expect(entry(page, 'Drafts/Shopping list.md')).toBeFocused()
  await page.keyboard.press('ArrowUp')
  await expect(entry(page, 'Drafts/Long-form notes.md')).toBeFocused()
})

test('a new document that stays empty goes when another one opens', async ({ page }) => {
  await startDocument(page)
  await openNavigator(page)
  await entry(page, 'Drafts/Long-form notes.md').click()
  await expect(nameOf(page)).toHaveText('Long-form notes.md')
  await openNavigator(page)
  await expect(entry(page, 'Drafts/Untitled.md')).toHaveCount(0)
})

test.describe('without an open document', () => {
  test.beforeEach(({ page }) =>
    serveWith(page, '/src/application/runtime.ts', (source) =>
      source.replace(/lastDocumentPath: "[^"]*"/, 'lastDocumentPath: "Drafts/Gone.md"'),
    ),
  )
  const create = (page: Page) => page.getByRole('button', { name: 'New Document', exact: true })

  test('the empty workspace creates one at the top, ready to type', async ({ page }) => {
    await page.goto('/')
    await create(page).click()
    await expect(nameOf(page)).toHaveText('Untitled.md')
    await expect(navigator(page)).toHaveCount(0)
    await expect(editorOf(page)).toBeFocused()
    await openNavigator(page)
    await expect(entry(page, 'Untitled.md')).toHaveAttribute('aria-selected', 'true')
  })

  test('both places say why one could not be created', async ({ page }) => {
    const message = 'Wordyful no longer has permission to access this item.'
    await serveWith(page, '/src/adapters/in-memory/workspace.ts', (source) =>
      source.replace(
        /async createDocument\(workspaceId, path\) \{/,
        (found) =>
          `${found} if (!window.allowed) throw { code: 'PERMISSION_DENIED', message: '${message}' };`,
      ),
    )
    await page.goto('/')
    await create(page).click()
    await expect(page.getByRole('alert')).toHaveText(message)
    await expect(create(page)).toBeFocused()

    await openNavigator(page)
    await page.getByRole('button', { name: 'New document', exact: true }).click()
    await expect(navigator(page).getByRole('alert')).toHaveText(message)

    await page.evaluate(() => Object.assign(window, { allowed: true }))
    await page.getByRole('button', { name: 'New document', exact: true }).click()
    await expect(editorOf(page)).toBeFocused()
    await expect(page.getByRole('alert')).toHaveCount(0)
  })
})

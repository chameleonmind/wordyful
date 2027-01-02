import { expect, test } from '@playwright/test'

import { documentsScreen, itemAt, serveWith } from './support'

import type { Page } from '@playwright/test'

const editorOf = (page: Page) => page.locator('.ProseMirror')
const welcome = (page: Page) => page.getByRole('heading', { name: 'Your words, in your folder.' })
const unavailable = (page: Page) => page.getByRole('alert')

/** Replaces the body of a method of the in-memory filesystem, up to its first line. */
const filesystemMethod = (page: Page, signature: RegExp, statement: string) =>
  serveWith(page, '/src/adapters/in-memory/workspace.ts', (source) =>
    source.replace(signature, (found) => `${found} ${statement};`),
  )

const lastUsedDocument = (page: Page, path: string) =>
  serveWith(page, '/src/application/runtime.ts', (source) =>
    source.replace(/lastDocumentPath: "[^"]*"/, `lastDocumentPath: ${JSON.stringify(path)}`),
  )

test('the app starts in the last used document, ready to type', async ({ page }) => {
  await page.goto('/')
  await expect(editorOf(page)).toBeFocused()
  await expect(page).toHaveTitle('A portable chapter — Manuscript — Wordyful')
  await page.keyboard.type('TYPED')
  await expect(editorOf(page)).toContainText('TYPED')
})

test('the window is blank until the workspace is there', async ({ page }) => {
  await filesystemMethod(
    page,
    /async scan\(workspaceId\) \{/,
    'await new Promise((resolve) => (window.finishScan = resolve))',
  )
  await page.goto('/')
  await page.waitForFunction(() => 'finishScan' in window)
  await expect(page.locator('main.editor-shell')).toHaveCount(1)
  expect(await page.locator('main.editor-shell').innerText()).toBe('')

  await page.evaluate(() => (window as unknown as { finishScan: () => void }).finishScan())
  await expect(editorOf(page)).toBeFocused()
})

test('without its last used document, the workspace starts on the documents screen', async ({
  page,
}) => {
  await lastUsedDocument(page, 'Drafts/Gone.md')
  await page.goto('/')
  await expect(documentsScreen(page).getByRole('heading')).toHaveText('Manuscript')
  await expect(page.getByRole('alert')).toHaveCount(0)
  await expect(itemAt(page, 'Archive')).toBeFocused()
  await expect(page).toHaveTitle('Manuscript — Wordyful')

  // There is no text to go back to.
  await page.keyboard.press('Escape')
  await page.keyboard.press('Meta+Shift+o')
  await expect(itemAt(page, 'Archive')).toBeFocused()

  await itemAt(page, 'Drafts').click()
  await itemAt(page, 'Drafts/Long-form notes.md').click()
  await expect(editorOf(page)).toBeFocused()
})

test('a last used document that cannot be read is named', async ({ page }) => {
  await filesystemMethod(
    page,
    /async readDocument\(workspaceId, path\) \{/,
    "throw { code: 'PERMISSION_DENIED', message: 'Wordyful no longer has permission to access this item.' }",
  )
  await page.goto('/')
  await expect(itemAt(page, 'Drafts')).toBeVisible()
  await expect(page.getByRole('alert')).toHaveText(
    '“Drafts/A portable chapter” could not be opened. Wordyful no longer has permission to access this item.',
  )
})

test('a workspace that cannot be opened is named on the welcome screen', async ({ page }) => {
  await filesystemMethod(
    page,
    /async reopenWorkspace\(\) \{/,
    "if (!window.connected) throw { code: 'NOT_FOUND', message: 'Its drive is not connected.' }",
  )
  await page.goto('/')
  await expect(welcome(page)).toBeVisible()
  await expect(page.getByRole('alert')).toHaveText(
    '“Manuscript” could not be opened. Its drive is not connected.',
  )

  await page.evaluate(() => Object.assign(window, { connected: true }))
  await page.getByRole('button', { name: /^Manuscript/ }).click()
  await expect(editorOf(page)).toBeFocused()
  await expect(page.getByRole('alert')).toHaveCount(0)
})

test('a workspace that disappears is reported once, with the open text', async ({ page }) => {
  await filesystemMethod(
    page,
    /watch\(workspaceId, listener, onStatus\) \{/,
    "window.disappear = () => listener({ type: 'root-unavailable', reason: 'missing' })",
  )
  await page.goto('/')
  await expect(editorOf(page)).toBeFocused()
  await page.evaluate(() => (window as unknown as { disappear: () => void }).disappear())
  await expect(unavailable(page).getByRole('heading')).toHaveText('The workspace is unavailable')
  await expect(unavailable(page).getByRole('paragraph')).toHaveText(
    'The workspace was moved, renamed or deleted, or its drive is not connected. Your open text remains in this window.',
  )
})

test('a workspace that disappears is reported over the documents screen', async ({ page }) => {
  await filesystemMethod(
    page,
    /watch\(workspaceId, listener, onStatus\) \{/,
    "window.disappear = () => listener({ type: 'root-unavailable', reason: 'missing' })",
  )
  await page.goto('/')
  await expect(editorOf(page)).toBeFocused()
  await page.keyboard.press('Meta+Shift+o')
  await page.evaluate(() => (window as unknown as { disappear: () => void }).disappear())
  await expect(unavailable(page).getByRole('heading')).toHaveText('The workspace is unavailable')
  await expect(unavailable(page)).toBeInViewport({ ratio: 1 })
  // It is not said to be empty.
  await expect(page.getByText(/is empty/)).toHaveCount(0)

  await page.getByRole('button', { name: 'Retry' }).click()
  await expect(unavailable(page)).toHaveCount(0)
  await expect(itemAt(page, 'Drafts/A portable chapter.md')).toBeFocused()
})

test('a workspace that is unavailable at the start shows the screen and its error', async ({
  page,
}) => {
  await filesystemMethod(
    page,
    /async scan\(workspaceId\) \{/,
    "if (!window.connected) throw { code: 'NOT_FOUND', message: 'It was moved.' }",
  )
  await page.goto('/')
  await expect(unavailable(page)).toContainText('It was moved.')
  await expect(documentsScreen(page).getByRole('heading')).toHaveText('Manuscript')
  await expect(page.getByText(/is empty/)).toHaveCount(0)
  // There is no text to go to.
  await page.keyboard.press('Meta+Shift+o')
  await page.keyboard.press('Escape')
  await expect(documentsScreen(page)).toBeVisible()
})

test('Retry opens the last used document once the workspace can be read', async ({ page }) => {
  await filesystemMethod(
    page,
    /async scan\(workspaceId\) \{/,
    "if (!window.connected) throw { code: 'NOT_FOUND', message: 'It was moved.' }",
  )
  await page.goto('/')
  await expect(unavailable(page)).toContainText('The workspace is unavailable')
  await expect(unavailable(page)).toContainText('It was moved.')
  // No document was opened, so there is no text to reassure anyone about.
  await expect(unavailable(page)).not.toContainText('open text')

  await page.evaluate(() => Object.assign(window, { connected: true }))
  await page.getByRole('button', { name: 'Retry' }).click()
  await expect(editorOf(page)).toBeFocused()
  await expect(unavailable(page)).toHaveCount(0)
})

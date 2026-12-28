import { expect, test } from '@playwright/test'

import type { Page } from '@playwright/test'

const editorOf = (page: Page) => page.locator('.ProseMirror')
const welcome = (page: Page) => page.getByRole('heading', { name: 'Your words, in your folder.' })
const ready = (page: Page) => page.getByRole('heading', { name: 'This workspace is ready.' })
const unavailable = (page: Page) => page.getByRole('alert')

/** Changes the source of a module before the page loads it. */
async function serveWith(page: Page, path: string, change: (source: string) => string) {
  // The dev server adds a query to a module that changed while it runs.
  await page.route(new RegExp(`${path.replace(/\./g, '\\.')}(\\?|$)`), async (route) => {
    const response = await route.fetch()
    const source = await response.text()
    const body = change(source)
    expect(body, `${path} was not changed`).not.toBe(source)
    await route.fulfill({ response, body })
  })
}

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
  await expect(page).toHaveTitle('A portable chapter.md — Manuscript — Wordyful')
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

test('without its last used document, the workspace offers the others', async ({ page }) => {
  await lastUsedDocument(page, 'Drafts/Gone.md')
  await page.goto('/')
  await expect(ready(page)).toBeVisible()
  await expect(page.getByRole('alert')).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'New Document', exact: true })).toBeVisible()

  await page.getByRole('button', { name: 'Browse Documents' }).focus()
  await page.keyboard.press('Enter')
  await expect(page.getByRole('treeitem', { name: 'Archive' })).toBeFocused()
  await page.getByRole('treeitem', { name: 'Long-form notes.md' }).click()
  await expect(editorOf(page)).toBeFocused()
})

// Escape first cancels the new document, then closes the navigator.
for (const [name, escapes] of [
  ['New Document', 2],
  ['Browse Documents', 1],
] as const)
  test(`closing the navigator returns focus to ${name}`, async ({ page }) => {
    await lastUsedDocument(page, 'Drafts/Gone.md')
    await page.goto('/')
    const button = page.locator('.empty-workspace').getByRole('button', { name })
    await button.click()
    await expect(page.locator('#workspace-navigator :focus')).toHaveCount(1)
    for (let press = 0; press < escapes; press++) await page.keyboard.press('Escape')
    await expect(page.locator('#workspace-navigator')).toHaveCount(0)
    await expect(button).toBeFocused()
  })

test('a last used document that cannot be read is named', async ({ page }) => {
  await filesystemMethod(
    page,
    /async readDocument\(workspaceId, path\) \{/,
    "throw { code: 'PERMISSION_DENIED', message: 'Wordyful no longer has permission to access this item.' }",
  )
  await page.goto('/')
  await expect(ready(page)).toBeVisible()
  await expect(page.getByRole('alert')).toHaveText(
    '“Drafts/A portable chapter.md” could not be opened. Wordyful no longer has permission to access this item.',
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

import { expect, test } from '@playwright/test'

import {
  conflictOnNextSave,
  documentsScreen,
  goToFolder,
  itemAt,
  openDocument,
  openDocumentsScreen,
  serveWith,
} from './support'

import type { Page } from '@playwright/test'

test.describe.configure({ mode: 'parallel' })

const editorOf = (page: Page) => page.locator('.ProseMirror')
const nameOf = (page: Page) => page.locator('.title-bar-name')
const newDocument = (page: Page) => page.getByRole('button', { name: 'New document' })

async function startDocument(page: Page) {
  await page.goto('/')
  await expect(page).toHaveTitle('A portable chapter — Manuscript — Wordyful')
  await openDocumentsScreen(page)
  await newDocument(page).click()
  await expect(nameOf(page)).toHaveText('Untitled')
}

const refusal = 'Wordyful no longer has permission to access this item.'
/** No document can be created until the page has `window.allowed`. */
const refuseDocuments = (page: Page) =>
  serveWith(page, '/src/adapters/in-memory/workspace.ts', (source) =>
    source.replace(
      /async createDocument\(workspaceId, path\) \{/,
      (found) =>
        `${found} if (!window.allowed) throw { code: 'PERMISSION_DENIED', message: '${refusal}' };`,
    ),
  )

test('a new document opens without asking for a name, in the folder that is shown', async ({
  page,
}) => {
  await startDocument(page)
  await expect(documentsScreen(page)).toHaveCount(0)
  await expect(editorOf(page)).toBeFocused()
  await expect(editorOf(page)).toHaveText('')

  await openDocumentsScreen(page)
  await expect(itemAt(page, 'Drafts/Untitled.md')).toBeFocused()
  // It is still empty, so it only gets the caret back.
  await newDocument(page).click()
  await expect(documentsScreen(page)).toHaveCount(0)
  await expect(editorOf(page)).toBeFocused()
  await page.keyboard.type('Ideas')

  await openDocumentsScreen(page)
  await expect(page.locator('[data-entry-path*="Untitled"]')).toHaveCount(1)
  await goToFolder(page, 'Research')
  await newDocument(page).click()
  await expect(editorOf(page)).toHaveText('')
  await openDocumentsScreen(page)
  await expect(itemAt(page, 'Research/Untitled.md')).toHaveAttribute('aria-current', 'true')
  await goToFolder(page, 'Drafts')
  await expect(itemAt(page, 'Drafts/Ideas.md')).toBeVisible()
})

test('an untouched new document goes when another one is created in another folder', async ({
  page,
}) => {
  await startDocument(page)
  await openDocumentsScreen(page)
  await goToFolder(page, 'Research')
  await newDocument(page).click()
  await expect(editorOf(page)).toBeFocused()
  await openDocumentsScreen(page)
  await expect(itemAt(page, 'Research/Untitled.md')).toBeFocused()
  await goToFolder(page, 'Drafts')
  await expect(itemAt(page, 'Drafts/A portable chapter.md')).toBeVisible()
  await expect(itemAt(page, 'Drafts/Untitled.md')).toHaveCount(0)
})

test('a new document is named while the writer goes on typing', async ({ page }) => {
  await startDocument(page)
  const titleBar = page.locator('.title-bar')
  await page.keyboard.type('# Chapter 1: The Storm')
  await expect(titleBar).toHaveCSS('opacity', '0')
  await page.keyboard.press('Enter')
  await page.keyboard.type('It rain')
  await expect(nameOf(page)).toHaveText('Chapter 1 - The Storm')
  await expect(page).toHaveTitle('Chapter 1 - The Storm — Manuscript — Wordyful')
  await expect(titleBar).toHaveCSS('opacity', '0')

  await page.keyboard.type('ed.')
  await expect(editorOf(page).locator('p')).toHaveText('It rained.')
  for (let step = 0; step < 5 && (await editorOf(page).innerText()).trim(); step++)
    await page.keyboard.press('ControlOrMeta+z')
  await expect(editorOf(page)).toHaveText('')
  // It stays what it was named.
  await expect(page.getByText('Saved', { exact: true })).toBeAttached({ timeout: 3_000 })
  await expect(nameOf(page)).toHaveText('Chapter 1 - The Storm')
})

test('the documents screen does not name a document whose opening is not complete', async ({
  page,
}) => {
  await startDocument(page)
  await page.keyboard.type('Shopp')
  await page.keyboard.press('Meta+Shift+o')
  await expect(itemAt(page, 'Drafts/Untitled.md')).toBeFocused()
  // Longer than it takes to save, and to name what was left.
  await page.waitForTimeout(1_200)
  await expect(itemAt(page, 'Drafts/Untitled.md')).toBeFocused()

  await page.keyboard.press('Escape')
  await page.keyboard.type('ing list')
  await page.keyboard.press('Enter')
  await expect(nameOf(page)).toHaveText('Shopping list')
})

test('the focus follows a document that gets its name on the documents screen', async ({
  page,
}) => {
  await startDocument(page)
  await page.keyboard.type('Shopping list')
  await page.keyboard.press('Enter')
  await page.keyboard.press('Meta+Shift+o')
  const named = itemAt(page, 'Drafts/Shopping list.md')
  await expect(named).toHaveAttribute('aria-current', 'true')
  await expect(named).toBeFocused()
  await page.keyboard.press('ArrowUp')
  await expect(itemAt(page, 'Drafts/Long-form notes.md')).toBeFocused()
})

test('a new document that stays empty goes when another one opens', async ({ page }) => {
  await startDocument(page)
  await openDocument(page, 'Drafts/Long-form notes.md')
  await openDocumentsScreen(page)
  await expect(itemAt(page, 'Drafts/Long-form notes.md')).toBeFocused()
  await expect(itemAt(page, 'Drafts/Untitled.md')).toHaveCount(0)
})

test.describe('the shortcut', () => {
  async function start(page: Page) {
    await page.goto('/')
    await expect(editorOf(page)).toBeFocused()
  }

  test('creates a document next to the open one, once', async ({ page }) => {
    await start(page)
    await page.keyboard.press('Meta+n')
    await expect(nameOf(page)).toHaveText('Untitled')
    await expect(editorOf(page)).toBeFocused()
    await expect(editorOf(page)).toHaveText('')
    // This one is still empty, so it only keeps the caret.
    await page.keyboard.press('Meta+n')
    await page.keyboard.type('Ideas')
    await expect(editorOf(page)).toHaveText('Ideas')
    await openDocumentsScreen(page)
    await expect(itemAt(page, 'Drafts/Untitled.md')).toBeVisible()
    await expect(page.locator('[data-entry-path*="Untitled"]')).toHaveCount(1)
  })

  test('uses the folder that the documents screen shows', async ({ page }) => {
    await start(page)
    await openDocumentsScreen(page)
    await goToFolder(page, 'Research')
    await page.keyboard.press('Meta+n')
    await expect(documentsScreen(page)).toHaveCount(0)
    await expect(nameOf(page)).toHaveText('Untitled')
    await expect(editorOf(page)).toBeFocused()
    await openDocumentsScreen(page)
    await expect(itemAt(page, 'Research/Untitled.md')).toBeFocused()
  })

  test('goes from the workspace settings to the new document', async ({ page }) => {
    await start(page)
    const settings = page.getByRole('complementary', { name: 'Workspace settings' })
    await page.keyboard.press('Meta+,')
    await expect(settings).toBeVisible()
    await page.keyboard.press('Meta+n')
    await expect(nameOf(page)).toHaveText('Untitled')
    await expect(settings).toHaveCount(0)
    await expect(editorOf(page)).toBeFocused()
  })

  test('goes from the link popover to the new document', async ({ page }) => {
    await start(page)
    const word = editorOf(page).locator('p').first()
    await word.dblclick({ position: { x: 5, y: 10 } })
    await expect(page.getByRole('toolbar', { name: 'Formatting bar' })).toBeVisible()
    await page.keyboard.press('Meta+k')
    await expect(page.getByLabel('Link destination')).toBeFocused()
    await page.keyboard.press('Meta+n')
    await expect(nameOf(page)).toHaveText('Untitled')
    await expect(page.getByRole('dialog', { name: 'Link' })).toHaveCount(0)
    await expect(editorOf(page)).toBeFocused()
  })

  test('works in a read-only document', async ({ page }) => {
    await serveWith(page, '/src/application/runtime.ts', (source) =>
      source.replace(
        /lastDocumentPath: "[^"]*"/,
        'lastDocumentPath: "Research/Imported document.md"',
      ),
    )
    await page.goto('/')
    await expect(page.getByRole('heading', { name: 'This document is protected' })).toBeVisible()
    await page.keyboard.press('Meta+n')
    await expect(nameOf(page)).toHaveText('Untitled')
    await expect(editorOf(page)).toBeFocused()
    await openDocumentsScreen(page)
    await expect(itemAt(page, 'Research/Untitled.md')).toBeVisible()
  })

  test('says on the documents screen why it could not create one', async ({ page }) => {
    await refuseDocuments(page)
    await start(page)
    await page.keyboard.press('Meta+n')
    await expect(documentsScreen(page).getByRole('alert')).toHaveText(refusal)
    await page.keyboard.press('Escape')
    await expect(nameOf(page)).toHaveText('A portable chapter')
    await openDocumentsScreen(page)
    await expect(page.getByRole('alert')).toHaveCount(0)
  })

  test('takes the key of each system, on every keyboard layout', async ({ page }) => {
    await start(page)
    type Keys = Record<string, string | number | boolean>
    /** Whether the page took the key. */
    const press = (keys: Keys) =>
      editorOf(page).evaluate((editor, init: Keys) => {
        const event = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init })
        return !editor.dispatchEvent(event)
      }, keys)
    // On a Mac, this moves the caret down a line.
    expect(await press({ key: 'n', keyCode: 78, ctrlKey: true })).toBe(false)
    expect(await press({ key: 'n', keyCode: 78, metaKey: true, shiftKey: true })).toBe(false)
    expect(await press({ key: 'n', keyCode: 78, metaKey: true, altKey: true })).toBe(false)
    await expect(nameOf(page)).toHaveText('A portable chapter')
    expect(await press({ key: 'т', keyCode: 78, metaKey: true })).toBe(true)
    await expect(nameOf(page)).toHaveText('Untitled')

    await page.addInitScript(() =>
      Object.defineProperty(navigator, 'platform', { get: () => 'Win32' }),
    )
    await start(page)
    expect(await press({ key: 'n', keyCode: 78, metaKey: true })).toBe(false)
    await expect(nameOf(page)).toHaveText('A portable chapter')
    expect(await press({ key: 'n', keyCode: 78, ctrlKey: true })).toBe(true)
    await expect(nameOf(page)).toHaveText('Untitled')
  })

  test('does nothing on the welcome screen', async ({ page }) => {
    await serveWith(page, '/src/application/runtime.ts', (source) =>
      source.replace(/autoOpen: true/, 'autoOpen: false'),
    )
    const errors: Error[] = []
    page.on('pageerror', (error) => errors.push(error))
    await page.goto('/')
    const heading = page.getByRole('heading', { name: 'Your words, in your folder.' })
    await expect(heading).toBeVisible()
    await page.keyboard.press('Meta+n')
    await page.waitForTimeout(200)
    await expect(heading).toBeVisible()
    await expect(editorOf(page)).toHaveCount(0)
    expect(errors).toEqual([])
  })

  test('does nothing while a dialog is open', async ({ page }) => {
    await serveWith(page, '/src/adapters/in-memory/metadata.ts', (source) =>
      source.replace(
        /async getRecoveryDraft\(_?workspaceId, path\) \{/,
        (found) =>
          `${found} if (path.startsWith('Drafts/A')) return { path, baseHash: '', markdownBytes: new TextEncoder().encode('Recovered'), createdAt: '', updatedAt: '' };`,
      ),
    )
    await page.goto('/')
    const dialog = page.getByRole('dialog')
    await expect(dialog).toBeVisible()
    await page.keyboard.press('Meta+n')
    await page.waitForTimeout(200)
    await expect(dialog).toBeVisible()
    await expect(nameOf(page)).toHaveText('A portable chapter')
  })

  test('leaves the dialog of a document that was still loading to the writer', async ({ page }) => {
    await serveWith(page, '/src/adapters/in-memory/metadata.ts', (source) =>
      source.replace(
        /async getRecoveryDraft\(_?workspaceId, path\) \{/,
        (found) =>
          `${found} if (path.startsWith('Drafts/A')) { await new Promise((resolve) => (window.goOn = resolve)); return { path, baseHash: '', markdownBytes: new TextEncoder().encode('Recovered'), createdAt: '', updatedAt: '' }; }`,
      ),
    )
    await page.goto('/')
    await page.waitForFunction(() => 'goOn' in window)
    await page.keyboard.press('Meta+n')
    await page.evaluate(() => (window as unknown as { goOn: () => void }).goOn())
    const dialog = page.getByRole('dialog')
    await expect(dialog).toBeVisible()
    await page.waitForTimeout(200)
    await expect(dialog).toBeVisible()
    await expect(nameOf(page)).toHaveText('A portable chapter')
    await expect(documentsScreen(page)).toHaveCount(0)
  })

  test('keeps what is typed while the new document is created', async ({ page }) => {
    await serveWith(page, '/src/adapters/in-memory/workspace.ts', (source) =>
      source.replace(
        /async createDocument\(workspaceId, path\) \{/,
        (found) => `${found} await new Promise((resolve) => (window.goOn = resolve));`,
      ),
    )
    await start(page)
    await page.keyboard.press('Meta+n')
    await page.waitForFunction(() => 'goOn' in window)
    await page.keyboard.type('TYPED_ON ')
    await page.evaluate(() => (window as unknown as { goOn: () => void }).goOn())
    await expect(nameOf(page)).toHaveText('Untitled')
    await openDocument(page, 'Drafts/A portable chapter.md')
    await expect(editorOf(page)).toContainText('TYPED_ON')
  })

  test('asks about an unresolved conflict again', async ({ page }) => {
    await start(page)
    await conflictOnNextSave(page)
    await page.keyboard.type('LOCAL_WORDS ')
    const dialog = page.getByRole('dialog', { name: 'This document changed on disk' })
    await expect(dialog).toBeVisible({ timeout: 3_000 })
    await page.keyboard.press('Escape')
    await expect(dialog).toHaveCount(0)

    await page.keyboard.press('Meta+n')
    await expect(dialog).toBeVisible()
    await expect(documentsScreen(page)).toHaveCount(0)
    await expect(editorOf(page)).toContainText('LOCAL_WORDS')
  })
})

test.describe('without an open document', () => {
  test.beforeEach(({ page }) =>
    serveWith(page, '/src/application/runtime.ts', (source) =>
      source.replace(/lastDocumentPath: "[^"]*"/, 'lastDocumentPath: "Drafts/Gone.md"'),
    ),
  )

  for (const [how, create] of [
    ['the button', (page: Page) => newDocument(page).click()],
    ['the shortcut', (page: Page) => page.keyboard.press('Meta+n')],
  ] as const)
    test(`${how} creates one at the top, ready to type`, async ({ page }) => {
      await page.goto('/')
      await expect(documentsScreen(page)).toBeVisible()
      await create(page)
      await expect(nameOf(page)).toHaveText('Untitled')
      await expect(documentsScreen(page)).toHaveCount(0)
      await expect(editorOf(page)).toBeFocused()
      await openDocumentsScreen(page)
      await expect(itemAt(page, 'Untitled.md')).toBeFocused()
    })

  test('the screen says why one could not be created', async ({ page }) => {
    await refuseDocuments(page)
    await page.goto('/')
    await newDocument(page).click()
    await expect(page.getByRole('alert')).toHaveText(refusal)
    await expect(newDocument(page)).toBeFocused()

    await page.evaluate(() => Object.assign(window, { allowed: true }))
    await newDocument(page).click()
    await expect(editorOf(page)).toBeFocused()
    await expect(page.getByRole('alert')).toHaveCount(0)
  })
})

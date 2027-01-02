import { expect } from '@playwright/test'

import type { Page } from '@playwright/test'

export const documentsScreen = (page: Page) => page.locator('.documents-screen')
/** A document or folder on the documents screen. */
export const itemAt = (page: Page, path: string) => page.locator(`[data-entry-path="${path}"]`)

export async function openDocumentsScreen(page: Page) {
  // Typing hid the title bar with this button. The pointer brings it back on its way there.
  await page.mouse.move(600, 60, { steps: 2 })
  await page.getByRole('button', { name: 'Documents', exact: true }).click()
  await expect(documentsScreen(page)).toBeVisible()
}

/** Shows a folder on the documents screen, which is open. The top of the workspace is `''`. */
export async function goToFolder(page: Page, folder: string) {
  const top = page.getByRole('navigation', { name: 'Folders above' }).getByRole('button').first()
  if (await top.count()) await top.click()
  const names = folder.split('/').filter(Boolean)
  for (const index of names.keys()) await itemAt(page, names.slice(0, index + 1).join('/')).click()
}

/** Opens a document on the documents screen, which covers the text until then. */
export async function openDocument(page: Page, path: string) {
  await openDocumentsScreen(page)
  await goToFolder(page, path.split('/').slice(0, -1).join('/'))
  await itemAt(page, path).click()
  await expect(documentsScreen(page)).toHaveCount(0)
  await expect(page.locator('.title-bar-name')).toHaveText(path.split('/').at(-1)!.slice(0, -3))
}

/** Creates a document in the folder of the open one, with the caret in it. */
export async function createDocument(page: Page) {
  await openDocumentsScreen(page)
  await page.getByRole('button', { name: 'New document' }).click()
  await expect(page.locator('.title-bar-name')).toHaveText('Untitled')
  await expect(page.locator('.ProseMirror')).toBeFocused()
}

/** Changes the source of a module before the page loads it. */
export async function serveWith(page: Page, path: string, change: (source: string) => string) {
  // The dev server adds a query to a module that changed while it runs.
  await page.route(
    (url) => url.pathname === path,
    async (route) => {
      const response = await route.fetch()
      const source = await response.text()
      const body = change(source)
      expect(body, `${path} was not changed`).not.toBe(source)
      await route.fulfill({ response, body })
    },
  )
}

/** Changes the file on disk just before the next save reaches it, so that save conflicts. */
export async function conflictOnNextSave(page: Page) {
  await page.evaluate(async (module) => {
    const { InMemoryWorkspaceFilesystem } = await import(module)
    const { atomicWrite } = InMemoryWorkspaceFilesystem.prototype
    InMemoryWorkspaceFilesystem.prototype.atomicWrite = async function (request: { path: string }) {
      InMemoryWorkspaceFilesystem.prototype.atomicWrite = atomicWrite
      await this.replaceExternally(request.path, new TextEncoder().encode('Text from disk\n'))
      return atomicWrite.call(this, request)
    }
  }, '/src/adapters/in-memory/workspace.ts')
}

import { expect } from '@playwright/test'

import type { Page } from '@playwright/test'

export async function openNavigator(page: Page) {
  // Typing hid the title bar with this button. The pointer brings it back on its way there.
  await page.mouse.move(600, 60, { steps: 2 })
  await page.getByRole('button', { name: 'Browse files' }).click()
}

/** Creates a document in the folder that is selected in the navigator, with the caret in it. */
export async function createDocument(page: Page) {
  await page.getByRole('button', { name: 'Browse files' }).click()
  await page.getByRole('button', { name: 'New document' }).click()
  await expect(page.locator('.title-bar-name')).toHaveText('Untitled.md')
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

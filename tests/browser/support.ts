import { expect } from '@playwright/test'

import type { Page } from '@playwright/test'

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

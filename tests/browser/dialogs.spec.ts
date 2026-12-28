import { expect, test } from '@playwright/test'

import type { Locator, Page } from '@playwright/test'

const editorOf = (page: Page) => page.locator('.ProseMirror')
const conflictDialog = (page: Page) =>
  page.getByRole('dialog', { name: 'This document changed on disk' })
const reloadDialog = (page: Page) => page.getByRole('dialog', { name: 'Discard local changes?' })
const recoveryDialog = (page: Page) =>
  page.getByRole('dialog', { name: 'Unsaved writing was found' })

/** Changes the file on disk just before the next save reaches it, so that save conflicts. */
async function conflictOnNextSave(page: Page) {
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

async function openConflict(page: Page) {
  await page.goto('/')
  await editorOf(page).click()
  await conflictOnNextSave(page)
  await page.keyboard.type('LOCAL_WORDS ')
  await expect(conflictDialog(page)).toBeVisible({ timeout: 3_000 })
}

/** Opens a document that has a recovery draft, and counts the document-state writes that follow. */
async function openRecovery(page: Page) {
  await page.goto('/')
  // The last step of startup. Any sooner and the first document could pick up the draft.
  await expect(page).toHaveTitle('A portable chapter.md — Manuscript — Wordyful')
  await page.evaluate(async (module) => {
    const { InMemoryMetadataRepository } = await import(module)
    const { prototype } = InMemoryMetadataRepository
    const { upsertDocumentState } = prototype
    prototype.getRecoveryDraft = async (_workspace: string, path: string) => ({
      path,
      baseHash: 'base',
      markdownBytes: new TextEncoder().encode('Recovered words\n'),
      createdAt: '2026-12-01T10:00:00.000Z',
      updatedAt: '2026-12-01T10:00:00.000Z',
    })
    prototype.upsertDocumentState = function (...args: unknown[]) {
      const root = document.documentElement
      root.dataset.stateWrites = String(Number(root.dataset.stateWrites ?? 0) + 1)
      return upsertDocumentState.apply(this, args)
    }
  }, '/src/adapters/in-memory/metadata.ts')
  await page.getByRole('button', { name: 'Browse files' }).click()
  await page.getByRole('treeitem', { name: 'Long-form notes.md' }).click()
  await expect(recoveryDialog(page)).toBeVisible()
  await page.evaluate(() => delete document.documentElement.dataset.stateWrites)
}

const stateWrites = (page: Page) =>
  page.evaluate(() => Number(document.documentElement.dataset.stateWrites ?? 0))

test('the conflict dialog takes focus and puts everything behind it out of reach', async ({
  page,
}) => {
  await openConflict(page)
  const dialog = conflictDialog(page)
  await expect(dialog.getByRole('button', { name: 'Keep Editing' })).toBeFocused()
  expect(await dialog.evaluate((element) => element.matches(':modal'))).toBe(true)

  // Neither a script nor Tab can move focus to the editor.
  await editorOf(page).evaluate((element: HTMLElement) => element.focus())
  await expect(editorOf(page)).not.toBeFocused()
  for (const key of ['Tab', 'Tab', 'Tab', 'Tab', 'Tab', 'Shift+Tab', 'Shift+Tab']) {
    await page.keyboard.press(key)
    const outside = await page.evaluate(() => {
      const active = document.activeElement
      return active !== document.body && !active?.closest('dialog')
    })
    expect(outside).toBe(false)
  }

  await page.keyboard.type('BEHIND')
  await expect(editorOf(page)).not.toContainText('BEHIND')
})

test('app shortcuts do nothing while a dialog is open', async ({ page }) => {
  await openRecovery(page)

  await page.keyboard.press('Meta+s')
  await page.keyboard.press('Meta+Shift+o')
  await page.keyboard.press('Meta+,')
  await page.waitForTimeout(100)

  // Even with nothing to save, ⌘S would store the document's state.
  expect(await stateWrites(page)).toBe(0)
  await expect(page.locator('#workspace-navigator')).toHaveCount(0)
  await expect(page.locator('#workspace-settings')).toHaveCount(0)
  await expect(recoveryDialog(page)).toBeVisible()

  await recoveryDialog(page).getByRole('button', { name: 'Discard Recovery' }).click()
  await expect(recoveryDialog(page)).toHaveCount(0)
  await page.keyboard.press('Meta+s')
  await expect.poll(() => stateWrites(page)).toBe(1)
  await page.keyboard.press('Meta+Shift+o')
  await expect(page.locator('#workspace-navigator')).toBeVisible()
})

test('Escape keeps editing, with the conflict still unresolved', async ({ page }) => {
  await openConflict(page)
  await page.keyboard.press('Escape')

  await expect(conflictDialog(page)).toHaveCount(0)
  await expect(page.getByText('Conflict', { exact: true })).toBeVisible()
  await expect(editorOf(page)).toBeFocused()
  await page.keyboard.type('STILL_WRITING ')
  await expect(editorOf(page)).toContainText('STILL_WRITING')

  await page.getByRole('button', { name: 'Resolve' }).click()
  await conflictDialog(page).getByRole('button', { name: 'Keep Editing' }).click()
  await expect(editorOf(page)).toBeFocused()
})

test('Escape in the reload confirmation returns to the conflict dialog', async ({ page }) => {
  await openConflict(page)
  const reload = conflictDialog(page).getByRole('button', { name: 'Reload from Disk' })
  // From the keyboard, because WebKit does not focus a button that is clicked.
  await reload.press('Enter')
  await expect(reloadDialog(page).getByRole('button', { name: 'Cancel' })).toBeFocused()

  await page.keyboard.press('Escape')
  await expect(reloadDialog(page)).toHaveCount(0)
  await expect(conflictDialog(page)).toBeVisible()
  await expect(reload).toBeFocused()

  await reload.click()
  await reloadDialog(page).getByRole('button', { name: 'Discard and Reload' }).click()
  await expect(page.locator('dialog')).toHaveCount(0)
  await expect(editorOf(page)).toHaveText('Text from disk')
  await expect(editorOf(page)).toBeFocused()
})

test('Escape closes a dialog before the navigator behind it', async ({ page }) => {
  await page.goto('/')
  await editorOf(page).click()
  await conflictOnNextSave(page)
  await page.keyboard.type('LOCAL_WORDS ')
  await page.getByRole('button', { name: 'Browse files' }).click()
  await page.getByRole('treeitem', { name: 'Long-form notes.md' }).press('Enter')
  await expect(conflictDialog(page)).toBeVisible({ timeout: 3_000 })

  await page.keyboard.press('Escape')
  await expect(conflictDialog(page)).toHaveCount(0)
  await expect(page.locator('#workspace-navigator')).toBeVisible()
  await expect(page.getByRole('treeitem', { name: 'Long-form notes.md' })).toBeFocused()

  await page.keyboard.press('Escape')
  await expect(page.locator('#workspace-navigator')).toHaveCount(0)
})

test('Escape closes a dialog before the settings behind it', async ({ page }) => {
  await page.goto('/')
  await editorOf(page).click()
  await conflictOnNextSave(page)
  await page.keyboard.type('LOCAL_WORDS ')
  await page.keyboard.press('Meta+,')
  await expect(conflictDialog(page)).toBeVisible({ timeout: 3_000 })

  await page.keyboard.press('Escape')
  await expect(conflictDialog(page)).toHaveCount(0)
  await expect(page.getByRole('switch', { name: 'Typewriter mode' })).toBeFocused()

  await page.keyboard.press('Escape')
  await expect(page.locator('#workspace-settings')).toHaveCount(0)
  await expect(editorOf(page)).toBeFocused()
})

test('the recovery dialog waits for a choice and never defaults to discarding', async ({
  page,
}) => {
  await openRecovery(page)
  const dialog = recoveryDialog(page)
  await expect(dialog.getByRole('button', { name: 'Restore as Local Copy…' })).toBeFocused()

  // Browsers let a repeated Escape close a dialog even when the first one was refused.
  for (let press = 0; press < 3; press += 1) await page.keyboard.press('Escape')
  await page.waitForTimeout(100)
  await expect(dialog).toBeVisible()
  expect(await dialog.evaluate((element) => element.matches(':modal'))).toBe(true)

  await dialog.getByRole('button', { name: 'Discard Recovery' }).click()
  await expect(dialog).toHaveCount(0)
  await expect(editorOf(page)).toBeFocused()
})

test('a dialog fits a small window and scrolls inside it', async ({ page }) => {
  await page.setViewportSize({ width: 640, height: 480 })
  await openConflict(page)
  await page.addStyleTag({ content: 'html { font-size: 64px }' })
  const box = (await conflictDialog(page).boundingBox())!
  expect(box.x).toBeGreaterThanOrEqual(0)
  expect(box.y).toBeGreaterThanOrEqual(0)
  expect(box.x + box.width).toBeLessThanOrEqual(640)
  expect(box.y + box.height).toBeLessThanOrEqual(480)
  await conflictDialog(page).getByRole('button', { name: 'Reload from Disk' }).click()
  await expect(reloadDialog(page)).toBeVisible()
})

test('colored buttons stay dark behind their white text on hover', async ({ page }) => {
  const expectDarkOnHover = async (button: Locator) => {
    const colors = () =>
      button.evaluate((element) => {
        const { color, backgroundColor } = getComputedStyle(element)
        const lightness = (value: string) => Number(/^oklch\(([\d.]+)/.exec(value)?.[1])
        return { text: lightness(color), background: lightness(backgroundColor) }
      })
    await page.mouse.move(0, 0)
    const normal = await colors()
    await button.hover()
    const hovered = await colors()
    expect(hovered.text).toBe(1)
    expect(hovered.background).toBeLessThan(0.5)
    expect(hovered.background).not.toBe(normal.background)
  }

  await openConflict(page)
  await conflictDialog(page).getByRole('button', { name: 'Reload from Disk' }).click()
  await expectDarkOnHover(reloadDialog(page).getByRole('button', { name: 'Discard and Reload' }))

  await openRecovery(page)
  await expectDarkOnHover(
    recoveryDialog(page).getByRole('button', { name: 'Restore as Local Copy…' }),
  )

  await page.goto('/')
  await editorOf(page).click()
  await page.evaluate(async (module) => {
    const { InMemoryWorkspaceFilesystem } = await import(module)
    InMemoryWorkspaceFilesystem.prototype.atomicWrite = async () => {
      throw new Error('The disk is full.')
    }
  }, '/src/adapters/in-memory/workspace.ts')
  await page.keyboard.type('LOCAL_WORDS ')
  await expectDarkOnHover(page.getByRole('alertdialog').getByRole('button', { name: 'Retry' }))
})

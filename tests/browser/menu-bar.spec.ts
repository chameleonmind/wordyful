import { expect, test } from '@playwright/test'

import { choose, expectHistory, menu, openWithMenu } from './menu-bar-support'
import { conflictOnNextSave } from './support'

import type { Page } from '@playwright/test'
import type { MenuItemId } from '../../src/domain/contracts'

test.describe.configure({ mode: 'parallel' })

const editorOf = (page: Page) => page.locator('.ProseMirror')
const popoverOf = (page: Page) => page.getByRole('dialog', { name: 'Link' })
const selectedText = (page: Page) => page.evaluate(() => window.getSelection()!.toString())

const enabledItems = async (page: Page) =>
  Object.entries(await menu(page))
    .filter(([, { enabled }]) => enabled)
    .map(([id]) => id)
const tooltips = async (page: Page) => {
  // These never give a reason.
  const { undo, redo, 'new-document': newDocument, ...formatting } = await menu(page)
  expect([undo.tooltip, redo.tooltip, newDocument.tooltip]).toEqual([null, null, null])
  return [...new Set(Object.values(formatting).map(({ tooltip }) => tooltip))]
}
/** Waits until everything is dimmed, apart from what is listed. */
const expectDimmed = async (
  page: Page,
  { except = [], tooltip = null }: { except?: MenuItemId[]; tooltip?: string | null } = {},
) => {
  await expect.poll(() => enabledItems(page)).toEqual(except)
  await expect.poll(() => tooltips(page)).toEqual([tooltip])
}
const expectAvailable = (page: Page) => expect.poll(() => enabledItems(page)).toContain('paragraph')

async function start(page: Page) {
  await openWithMenu(page)
  await expect(editorOf(page)).toBeFocused()
  await expectAvailable(page)
}

/** Selects the first word of the first paragraph, which is "This". */
async function selectWord(page: Page) {
  await editorOf(page)
    .locator('p')
    .first()
    .dblclick({ position: { x: 5, y: 10 } })
  await expect.poll(async () => (await selectedText(page)).trim()).toBe('This')
}

test('is dimmed on the welcome screen', async ({ page }) => {
  await openWithMenu(page, (runtime) => runtime.replace(/autoOpen: true/, 'autoOpen: false'))
  await expect(page.getByRole('heading', { name: 'Your words, in your folder.' })).toBeVisible()
  await expectDimmed(page)
})

test('says that a document is read-only', async ({ page }) => {
  await openWithMenu(page, (runtime) =>
    runtime.replace(
      /lastDocumentPath: "[^"]*"/,
      'lastDocumentPath: "Research/Imported document.md"',
    ),
  )
  await expect(page.getByRole('heading', { name: 'This document is protected' })).toBeVisible()
  await expectDimmed(page, { except: ['new-document'], tooltip: 'Document is read-only.' })
})

test('is dimmed while a dialog, a drawer or the documents screen is open', async ({ page }) => {
  await start(page)
  await page.keyboard.press('Meta+Shift+o')
  await expectDimmed(page, { except: ['new-document'] })
  await page.keyboard.press('Escape')
  await expectAvailable(page)

  await page.keyboard.press('Meta+,')
  await expectDimmed(page, { except: ['new-document'] })
  await page.keyboard.press('Escape')
  await expectAvailable(page)

  await conflictOnNextSave(page)
  await page.keyboard.type('LOCAL_WORDS ')
  const dialog = page.getByRole('dialog', { name: 'This document changed on disk' })
  await expect(dialog).toBeVisible({ timeout: 3_000 })
  await expectDimmed(page)
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)
  await expectAvailable(page)
})

test('Link… opens the link popover, and the menu is dimmed until it closes', async ({ page }) => {
  await start(page)
  expect((await menu(page)).link).toEqual({
    enabled: false,
    state: 'inactive',
    tooltip: 'Select the text to link first.',
  })

  await selectWord(page)
  await expect.poll(async () => (await menu(page)).link.enabled).toBe(true)
  await choose(page, 'link')
  await expect(page.getByLabel('Link destination')).toBeFocused()
  await expectDimmed(page, { except: ['new-document'] })
  // The shortcuts reach the menu from there, but it is dimmed and the page ignores them.
  await choose(page, 'bold')

  await page.keyboard.type('https://example.com/new')
  await page.keyboard.press('Enter')
  await expect(popoverOf(page)).toHaveCount(0)
  const link = editorOf(page).locator('a', { hasText: 'This' })
  await expect(link).toHaveAttribute('href', 'https://example.com/new')
  await expect(editorOf(page).locator('strong', { hasText: 'This' })).toHaveCount(0)
  await expect.poll(async () => (await menu(page)).link.state).toBe('active')
})

test('a command keeps the selection and the focus, and shows in the menu', async ({ page }) => {
  await start(page)
  await selectWord(page)
  const selected = await selectedText(page)
  await expect.poll(async () => (await menu(page))['horizontal-rule'].enabled).toBe(false)

  await choose(page, 'quote')
  await choose(page, 'heading-2')
  await choose(page, 'heading-2')
  await expect(editorOf(page).locator('blockquote h2').first()).toContainText('This')
  await expect.poll(async () => (await menu(page)).quote.state).toBe('active')
  await expect
    .poll(async () => (await menu(page))['heading-2'])
    .toEqual({ enabled: true, state: 'active', tooltip: null })
  expect(await selectedText(page)).toBe(selected)
  await expect(editorOf(page)).toBeFocused()
})

test('New Document does the same as its shortcut', async ({ page }) => {
  await start(page)
  await page.keyboard.press('Meta+,')
  await expectDimmed(page, { except: ['new-document'] })
  await choose(page, 'new-document')
  await expect(page.locator('.title-bar-name')).toHaveText('Untitled')
  await expect(editorOf(page)).toBeFocused()
  await expectAvailable(page)
})

test('Undo and Redo go through typing and commands one step at a time', async ({ page }) => {
  await start(page)
  await expectHistory(page, false, false)
  const first = editorOf(page).locator('p').first()
  await first.click({ position: { x: 5, y: 10 } })
  await page.keyboard.press('Meta+ArrowLeft')
  await page.keyboard.type('Typed ')
  await expect(first).toContainText('Typed This')
  await choose(page, 'quote')
  const quoted = editorOf(page).locator('blockquote', { hasText: 'Typed This' })
  await expect(quoted).toHaveCount(1)
  await expectHistory(page, true, false)

  await choose(page, 'undo')
  await expect(quoted).toHaveCount(0)
  await expect(first).toContainText('Typed This')
  await expectHistory(page, true, true)
  await choose(page, 'undo')
  await expect(first).not.toContainText('Typed')
  await expectHistory(page, false, true)

  await choose(page, 'redo')
  await expect(first).toContainText('Typed This')
  await choose(page, 'redo')
  await expect(quoted).toHaveCount(1)
  await expectHistory(page, true, false)
  await expect(editorOf(page)).toBeFocused()
})

test('Undo and Redo stay in another text field that has the focus', async ({ page }) => {
  await start(page)
  await selectWord(page)
  await expect.poll(async () => (await menu(page)).link.enabled).toBe(true)
  await choose(page, 'heading-2')
  const heading = editorOf(page).locator('h2', { hasText: 'This' })
  await expect(heading).toHaveCount(1)
  await choose(page, 'link')
  const field = page.getByLabel('Link destination')
  await expect(field).toBeFocused()
  await expectHistory(page, false, false)

  await page.keyboard.type('abc')
  await expectHistory(page, true, false)
  await choose(page, 'undo')
  await expect(field).toHaveValue('')
  await expectHistory(page, false, true)
  await choose(page, 'redo')
  await expect(field).toHaveValue('abc')
  await expect(field).toBeFocused()
  await expect(heading).toHaveCount(1)

  // A button has nothing to undo, although the field next to it does.
  await page.getByRole('button', { name: 'Apply' }).focus()
  await expectHistory(page, false, false)
  await choose(page, 'undo')
  await expect(field).toHaveValue('abc')
})

test('in a text field, what an input method writes is one step', async ({ page }) => {
  await start(page)
  await selectWord(page)
  await expect.poll(async () => (await menu(page)).link.enabled).toBe(true)
  await choose(page, 'link')
  const field = page.getByLabel('Link destination')
  await expect(field).toBeFocused()
  await field.pressSequentially('#')
  await field.press('ArrowLeft')
  await expectHistory(page, true, false)

  const session = await page.context().newCDPSession(page)
  const compose = (text: string) =>
    session.send('Input.imeSetComposition', { text, selectionStart: 1, selectionEnd: 1 })
  await compose('n')
  await compose('に')
  await expect(field).toHaveValue('に#')
  await expectHistory(page, false, false)
  await choose(page, 'undo')
  await expect(field).toHaveValue('に#')

  await session.send('Input.insertText', { text: '二' })
  await expect(field).toHaveValue('二#')
  await expectHistory(page, true, false)
  await choose(page, 'undo')
  await expect(field).toHaveValue('#')
  await choose(page, 'undo')
  await expect(field).toHaveValue('')
  await expectHistory(page, false, true)
})

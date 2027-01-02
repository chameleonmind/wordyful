import { expect, test } from '@playwright/test'

import { itemAt } from './support'

import type { Page } from '@playwright/test'

const editorOf = (page: Page) => page.locator('.ProseMirror')
const popoverOf = (page: Page) => page.getByRole('dialog', { name: 'Link' })
const inputOf = (page: Page) => page.getByLabel('Link destination')
const selectedText = (page: Page) => page.evaluate(() => window.getSelection()!.toString())

/** Selects `text`, or puts the caret inside it, and gives the editor time to notice. */
async function select(page: Page, text: string, caret = false) {
  await page.evaluate(
    ([needle, collapse]) => {
      const editor = document.querySelector<HTMLElement>('.ProseMirror')!
      editor.focus()
      const walker = document.createTreeWalker(editor, NodeFilter.SHOW_TEXT)
      while (walker.nextNode()) if (walker.currentNode.textContent!.includes(needle)) break
      const start = walker.currentNode.textContent!.indexOf(needle)
      const range = document.createRange()
      range.setStart(walker.currentNode, collapse ? start + 1 : start)
      range.setEnd(walker.currentNode, collapse ? start + 1 : start + needle.length)
      const selection = window.getSelection()!
      selection.removeAllRanges()
      selection.addRange(range)
    },
    [text, caret] as const,
  )
  await page.waitForTimeout(50)
}

test.beforeEach(async ({ page }) => {
  await page.goto('/')
  await expect(editorOf(page)).toBeVisible()
})

test('the link shortcut links the selected text without leaving the keyboard', async ({ page }) => {
  await select(page, 'editor')
  await page.keyboard.press('Meta+k')
  await expect(inputOf(page)).toBeFocused()
  await page.keyboard.type('https://example.com/new')
  await page.keyboard.press('Enter')

  await expect(popoverOf(page)).toHaveCount(0)
  await expect(editorOf(page)).toBeFocused()
  const link = editorOf(page).locator('a', { hasText: 'editor' })
  await expect(link).toHaveAttribute('href', 'https://example.com/new')
  expect(await selectedText(page)).toBe('editor')
  await expect(page.getByText('Saved', { exact: true })).toBeVisible({ timeout: 3_000 })

  await page.keyboard.press('Meta+z')
  await expect(link).toHaveCount(0)
})

test('Escape closes the popover and changes nothing', async ({ page }) => {
  await select(page, 'editor')
  await page.keyboard.press('Meta+k')
  await page.keyboard.type('https://example.com/new')
  await page.keyboard.press('Escape')

  await expect(popoverOf(page)).toHaveCount(0)
  await expect(editorOf(page)).toBeFocused()
  await expect(editorOf(page).locator('a', { hasText: 'editor' })).toHaveCount(0)
  expect(await selectedText(page)).toBe('editor')
  await expect(page.getByText('Saved', { exact: true })).toBeVisible()
})

test('a refused destination is explained and can be corrected', async ({ page }) => {
  await select(page, 'editor')
  await page.keyboard.press('Meta+k')
  await page.keyboard.type('javascript:alert(1)')
  await page.keyboard.press('Enter')
  await expect(popoverOf(page).getByRole('alert')).toContainText('Enter a web address')
  await expect(inputOf(page)).toBeFocused()

  await inputOf(page).fill('notes/next.md')
  await popoverOf(page).getByRole('button', { name: 'Apply' }).click()
  await expect(editorOf(page).locator('a', { hasText: 'editor' })).toHaveAttribute(
    'href',
    'notes/next.md',
  )
})

test('an existing link can be changed and removed from a caret inside it', async ({ page }) => {
  const link = editorOf(page).locator('blockquote a')
  await select(page, 'link', true)
  await page.keyboard.press('Meta+k')
  await expect(inputOf(page)).toHaveValue('https://example.com')
  // The old destination is selected, so typing replaces it.
  await page.keyboard.type('#top')
  await page.keyboard.press('Enter')
  await expect(link).toHaveAttribute('href', '#top')
  await expect(link).toHaveAttribute('title', 'Example')

  await page.keyboard.press('Meta+k')
  await popoverOf(page).getByRole('button', { name: 'Remove Link' }).click()
  await expect(link).toHaveCount(0)
  await expect(editorOf(page).locator('blockquote')).toContainText('can contain a link and')
  await expect(editorOf(page)).toBeFocused()
})

test('the popover stays next to the text and inside the window', async ({ page }) => {
  await page.setViewportSize({ width: 640, height: 480 })
  await select(page, 'deliberate hard break')
  await page.keyboard.press('Meta+k')
  const text = editorOf(page).locator('.link-target')
  /** The side of the text the popover is on, if it is close to it and inside the window. */
  const side = async () => {
    const [target, popover] = [(await text.boundingBox())!, (await popoverOf(page).boundingBox())!]
    if (popover.y < 0 || popover.y + popover.height > page.viewportSize()!.height) return 'outside'
    const below = popover.y - target.y - target.height
    const above = target.y - popover.y - popover.height
    if (below >= 0 && below < 15) return 'below'
    return above >= 0 && above < 15 ? 'above' : 'apart'
  }
  const scrollTextTo = (top: number) =>
    text.evaluate((element, y) => {
      const viewport = element.closest('[data-typewriter-scroll-viewport]')!
      viewport.scrollTop += element.getBoundingClientRect().top - y
    }, top)

  await scrollTextTo(100)
  await expect.poll(side).toBe('below')
  await scrollTextTo(400)
  await expect.poll(side).toBe('above')

  // The text wraps differently and typewriter mode moves it.
  await page.setViewportSize({ width: 900, height: 700 })
  await expect.poll(side).toBe('below')
})

test('the popover closes when the writer goes on somewhere else', async ({ page }) => {
  const openPopover = async () => {
    await select(page, 'editor')
    await page.keyboard.press('Meta+k')
    await expect(inputOf(page)).toBeFocused()
  }

  await openPopover()
  await editorOf(page).locator('h1').click()
  await expect(popoverOf(page)).toHaveCount(0)
  await expect(editorOf(page)).toBeFocused()
  await page.keyboard.type('HERE')
  await expect(editorOf(page).locator('h1')).toContainText('HERE')
  await expect(page.getByText('Saved', { exact: true })).toBeVisible({ timeout: 3_000 })

  await openPopover()
  await page.keyboard.press('Meta+Shift+o')
  await expect(popoverOf(page)).toHaveCount(0)
  await expect(itemAt(page, 'Drafts/A portable chapter.md')).toBeFocused()
  await page.keyboard.press('Escape')

  // A version changed by another app is loaded, and with the old one goes the text to link.
  await page.evaluate(async (module) => {
    const { prototype } = (await import(module)).InMemoryWorkspaceFilesystem
    const { readDocument } = prototype
    prototype.readDocument = function (workspaceId: string, path: string) {
      prototype.readDocument = readDocument
      const change = () => this.replaceExternally(path, new TextEncoder().encode('From disk\n'))
      document.addEventListener('change-on-disk', change, { once: true })
      return readDocument.call(this, workspaceId, path)
    }
  }, '/src/adapters/in-memory/workspace.ts')
  await page.keyboard.press('Meta+s')
  await openPopover()
  await page.evaluate(() => document.dispatchEvent(new Event('change-on-disk')))
  await expect(editorOf(page)).toHaveText('From disk')
  await expect(popoverOf(page)).toHaveCount(0)
})

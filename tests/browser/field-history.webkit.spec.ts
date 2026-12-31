import { expect, test } from '@playwright/test'

import { choose, expectHistory, openWithMenu } from './format-menu-support'

import type { Page } from '@playwright/test'

// Runs in the engine of the desktop app, which has one undo history for the whole page.
test.describe.configure({ mode: 'parallel' })

const firstParagraph = (page: Page) => page.locator('.ProseMirror p').first()
const linkField = (page: Page) => page.getByLabel('Link destination')

const byShortcut = {
  undo: (page: Page) => page.keyboard.press('Meta+z'),
  redo: (page: Page) => page.keyboard.press('Meta+Shift+z'),
}
const byMenu = {
  undo: (page: Page) => choose(page, 'undo'),
  redo: (page: Page) => choose(page, 'redo'),
}

/** Types a word in the document, which leaves a step in the history of the browser. */
async function start(page: Page) {
  await openWithMenu(page)
  await expect(page.locator('.ProseMirror')).toBeFocused()
  await firstParagraph(page).click({ position: { x: 5, y: 10 } })
  await page.keyboard.press('Meta+ArrowLeft')
  await page.keyboard.type('Typed ')
  await expect(firstParagraph(page)).toContainText('Typed This')
  await expectHistory(page, true, false)
}

async function openLinkPopover(page: Page) {
  await firstParagraph(page).dblclick({ position: { x: 5, y: 10 } })
  await page.keyboard.press('Meta+k')
  await expect(linkField(page)).toBeFocused()
}

for (const [how, history] of Object.entries({ byShortcut, byMenu })) {
  test(`undo in an untouched link field leaves the document alone, ${how}`, async ({ page }) => {
    await start(page)
    await openLinkPopover(page)
    await expectHistory(page, false, false)
    await history.undo(page)
    await history.redo(page)
    await expectHistory(page, false, false)
    await expect(firstParagraph(page)).toContainText('Typed This')

    // Back in the text, its own history is as it was.
    await page.keyboard.press('Escape')
    await expect(page.locator('.ProseMirror')).toBeFocused()
    await expectHistory(page, true, false)
    await history.undo(page)
    await expect(firstParagraph(page)).not.toContainText('Typed')
  })

  // One press used to undo both.
  test(`undo in the link field after one in the document, ${how}`, async ({ page }) => {
    await start(page)
    await page.keyboard.press('Meta+z')
    await expect(firstParagraph(page)).not.toContainText('Typed')
    await page.keyboard.type('Again ')
    await expect(firstParagraph(page)).toContainText('Again This')
    await openLinkPopover(page)
    await page.keyboard.type('abc')
    await expectHistory(page, true, false)

    await history.undo(page)
    await expect(linkField(page)).toHaveValue('')
    await expectHistory(page, false, true)
    await history.undo(page)
    await history.redo(page)
    await expect(linkField(page)).toHaveValue('abc')
    await expectHistory(page, true, false)
    await history.redo(page)
    await expect(linkField(page)).toHaveValue('abc')
    await expect(firstParagraph(page)).toContainText('Again This')
  })
}

test('undo with the focus on a button leaves the text alone', async ({ page }) => {
  await start(page)
  await openLinkPopover(page)
  await page.keyboard.type('abc')
  await page.getByRole('button', { name: 'Apply' }).focus()
  await page.keyboard.press('Meta+z')
  await page.keyboard.press('Meta+Shift+z')
  await expect(linkField(page)).toHaveValue('abc')
  await expect(firstParagraph(page)).toContainText('Typed This')
})

test('undo in a text field goes back one step at a time', async ({ page }) => {
  await start(page)
  await openLinkPopover(page)
  const field = linkField(page)
  const selection = () =>
    field.evaluate((input: HTMLInputElement) => [input.selectionStart, input.selectionEnd])
  await page.keyboard.type('one two')
  await page.keyboard.press('Backspace')
  await page.keyboard.press('Backspace')
  await page.keyboard.press('Meta+ArrowLeft')
  await page.keyboard.type('zero ')
  await page.keyboard.press('Meta+a')
  await page.keyboard.type('new')
  await expect(field).toHaveValue('new')

  await byShortcut.undo(page)
  await expect(field).toHaveValue('zero one t')
  expect(await selection()).toEqual([0, 10])
  await byShortcut.undo(page)
  await expect(field).toHaveValue('one t')
  expect(await selection()).toEqual([0, 0])
  await byShortcut.undo(page)
  await expect(field).toHaveValue('one two')
  await byShortcut.redo(page)
  await expect(field).toHaveValue('one t')

  // A new change is the end of what could be redone.
  await page.keyboard.type('!')
  await expect(field).toHaveValue('one t!')
  await expectHistory(page, true, false)
  await byShortcut.undo(page)
  await byShortcut.undo(page)
  await byShortcut.undo(page)
  await expect(field).toHaveValue('')
  await expectHistory(page, false, true)
})

test('undo and redo show their place in a long destination', async ({ page }) => {
  await start(page)
  await openLinkPopover(page)
  const field = linkField(page)
  const hidden = () =>
    field.evaluate(({ scrollLeft, scrollWidth, clientWidth }) => ({
      left: Math.round(scrollLeft),
      right: Math.round(scrollWidth - clientWidth - scrollLeft),
    }))
  const address = `https://example.com/${'long-path/'.repeat(12)}`
  await page.keyboard.type(address)
  await page.keyboard.press('Meta+ArrowLeft')
  await page.keyboard.type('x')
  await page.keyboard.press('Meta+ArrowRight')
  await expect.poll(async () => (await hidden()).left).toBeGreaterThan(100)

  await byShortcut.undo(page)
  await expect(field).toHaveValue(address)
  expect((await hidden()).left).toBe(0)
  await byShortcut.undo(page)
  await byShortcut.redo(page)
  await expect(field).toHaveValue(address)
  expect((await hidden()).right).toBeLessThan(2)
})

test('the link gets the destination that undo brought back', async ({ page }) => {
  await start(page)
  await openLinkPopover(page)
  await page.keyboard.type('https://example.com/one')
  await page.keyboard.press('Meta+a')
  await page.keyboard.type('two')
  await byShortcut.undo(page)
  await expect(linkField(page)).toHaveValue('https://example.com/one')
  await page.keyboard.press('Enter')
  await expect(page.locator('.ProseMirror a', { hasText: 'Typed' })).toHaveAttribute(
    'href',
    'https://example.com/one',
  )
})

test('each use of the name field in the navigator starts a history of its own', async ({
  page,
}) => {
  await start(page)
  await page.keyboard.press('Meta+Shift+o')
  await page.getByRole('button', { name: 'New document' }).click()
  const documentName = page.getByRole('textbox', { name: 'New document' })
  await expect(documentName).toBeFocused()
  await expectHistory(page, false, false)
  await page.keyboard.type('Chapter')
  await expectHistory(page, true, false)
  await byShortcut.undo(page)
  await expect(documentName).toHaveValue('')
  await byShortcut.redo(page)
  await expect(documentName).toHaveValue('Chapter')

  await page.getByRole('button', { name: 'New folder' }).click()
  const folderName = page.getByRole('textbox', { name: 'New folder' })
  await expect(folderName).toBeFocused()
  await expect(folderName).toHaveValue('')
  await expectHistory(page, false, false)
  await byShortcut.undo(page)
  await expect(folderName).toHaveValue('')
  await expect(firstParagraph(page)).toContainText('Typed This')
})

test('redo does not bring a name from another use of the name field', async ({ page }) => {
  await start(page)
  await page.keyboard.press('Meta+Shift+o')
  await page.getByRole('button', { name: 'New document' }).click()
  const documentName = page.getByRole('textbox', { name: 'New document' })
  await expect(documentName).toBeFocused()
  await page.keyboard.type('Chapter')
  await byShortcut.undo(page)
  await expect(documentName).toHaveValue('')
  await expectHistory(page, false, true)

  await page.getByRole('button', { name: 'New folder' }).click()
  const folderName = page.getByRole('textbox', { name: 'New folder' })
  await expect(folderName).toBeFocused()
  await expectHistory(page, false, false)
  await byShortcut.redo(page)
  await expect(folderName).toHaveValue('')
})

for (const undoneBefore of [false, true]) {
  const when = undoneBefore ? ', after an undo in the document' : ''
  // A context menu can ask for this, for example.
  test(`undo that the browser asks for stays in the field${when}`, async ({ page }) => {
    await start(page)
    if (undoneBefore) {
      await page.keyboard.press('Meta+z')
      await page.keyboard.type('Typed ')
    }
    await openLinkPopover(page)
    const field = linkField(page)
    const ask = (id: 'undo' | 'redo') =>
      page.evaluate((command) => document.execCommand(command), id)
    await page.keyboard.type('abc')
    await page.keyboard.press('ArrowLeft')
    await page.keyboard.type('x')
    await expect(field).toHaveValue('abxc')

    // WebKit asks for all of its steps at once here, but the writer only asked for one.
    await ask('undo')
    await expect(field).toHaveValue('abc')
    await expectHistory(page, true, true)
    await ask('redo')
    await expect(field).toHaveValue('abxc')
    await expectHistory(page, true, false)
    await expect(firstParagraph(page)).toContainText('Typed This')
  })
}

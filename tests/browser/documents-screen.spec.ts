import { expect, test } from '@playwright/test'

import {
  conflictOnNextSave,
  documentsScreen,
  goToFolder,
  itemAt,
  openDocumentsScreen,
  serveWith,
} from './support'

import type { Page } from '@playwright/test'

test.describe.configure({ mode: 'parallel' })

const editorOf = (page: Page) => page.locator('.ProseMirror')
const nameOf = (page: Page) => page.locator('.title-bar-name')
const heading = (page: Page) => documentsScreen(page).getByRole('heading', { level: 1 })
const names = (page: Page) => documentsScreen(page).locator('.document-row-name')
const actionsOf = (page: Page, name: string) =>
  page.getByRole('button', { name: `Actions for “${name}”` })
const dialog = (page: Page) => page.getByRole('dialog')
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })

const open = 'Drafts/A portable chapter.md'
const notes = 'Drafts/Long-form notes.md'

async function start(page: Page) {
  await page.goto('/')
  await expect(editorOf(page)).toBeFocused()
}

/** Starts on the documents screen, in the folder of the open document. */
async function startOnScreen(page: Page) {
  await start(page)
  await page.keyboard.press('Meta+Shift+o')
  await expect(itemAt(page, open)).toBeFocused()
}

/** Changes what is in the workspace before the page loads. */
const withDocuments = (page: Page, documents: Record<string, string>, folders: string[] = []) =>
  serveWith(page, '/src/application/runtime.ts', (source) =>
    source
      .replace(
        /documents: \{[^}]*\}/,
        `documents: Object.fromEntries(Object.entries(${JSON.stringify(documents)}).map(([path, text]) => [path, new TextEncoder().encode(text)]))`,
      )
      .replace(/directories: \[[^\]]*\]/, `directories: ${JSON.stringify(folders)}`),
  )

/** Lets `changeOutside` reach the files of the workspace. Call it before the page loads. */
const withOutsideAccess = (page: Page) =>
  serveWith(page, '/src/adapters/in-memory/workspace.ts', (source) =>
    source.replace(
      /watch\(workspaceId, listener, onStatus\) \{/,
      (found) => `${found} window.files = this;`,
    ),
  )

/** Changes the workspace as another app would. The code has its `files` and their workspace `id`. */
const changeOutside = (page: Page, code: string) =>
  page.evaluate(
    (body) =>
      new Function('files', 'id', body)(Reflect.get(window, 'files'), 'memory-workspace') as void,
    code,
  )

test.describe('ways in and out', () => {
  for (const [name, press] of [
    ['its button', (page: Page) => button(page, 'Documents').click()],
    ['its shortcut', (page: Page) => page.keyboard.press('Meta+Shift+o')],
  ] as const)
    test(`${name} opens and closes it`, async ({ page }) => {
      await start(page)
      await expect(button(page, 'Documents')).toHaveAttribute('aria-pressed', 'false')
      await press(page)
      await expect(documentsScreen(page)).toBeVisible()
      await expect(button(page, 'Documents')).toHaveAttribute('aria-pressed', 'true')
      await expect(editorOf(page)).toBeHidden()
      await expect(heading(page)).toHaveText('Drafts')
      await expect(itemAt(page, open)).toBeFocused()
      await expect(itemAt(page, open)).toHaveAttribute('aria-current', 'true')
      await expect(nameOf(page)).toHaveText('Manuscript')

      await press(page)
      await expect(documentsScreen(page)).toHaveCount(0)
      await expect(nameOf(page)).toHaveText('A portable chapter')
      await expect(editorOf(page)).toBeFocused()
    })

  test('Escape returns to the text from any folder', async ({ page }) => {
    await startOnScreen(page)
    await goToFolder(page, 'Archive')
    await page.keyboard.press('Escape')
    await expect(documentsScreen(page)).toHaveCount(0)
    await expect(editorOf(page)).toBeFocused()
    // The next time, it starts with the open document again.
    await openDocumentsScreen(page)
    await expect(itemAt(page, open)).toBeFocused()
  })

  test('it saves the open document at once, and keys do not reach the text', async ({ page }) => {
    await start(page)
    await page.keyboard.type('TYPED ')
    await page.keyboard.press('Meta+Shift+o')
    await expect(page.locator('.save-status')).toBeHidden()
    await expect
      .poll(() => page.locator('.save-status').textContent(), { timeout: 500 })
      .toContain('Saved')
    await page.keyboard.type('BEHIND')
    await page.keyboard.press('Meta+b')
    await page.keyboard.press('Meta+z')
    await page.keyboard.press('Escape')
    await expect(editorOf(page)).toContainText('TYPED')
    await expect(editorOf(page)).not.toContainText('BEHIND')
  })

  test('the title bar stays while the screen is open', async ({ page }) => {
    await start(page)
    await page.keyboard.type('x')
    await expect(page.locator('.title-bar')).toHaveCSS('opacity', '0')
    await page.keyboard.press('Meta+Shift+o')
    await expect(page.locator('.title-bar')).toHaveCSS('opacity', '1')
    await page.keyboard.press('ArrowDown')
    await page.waitForTimeout(500)
    await expect(page.locator('.title-bar')).toHaveCSS('opacity', '1')
  })

  test('a read-only document returns too, with the focus on the button', async ({ page }) => {
    await startOnScreen(page)
    await goToFolder(page, 'Research')
    await itemAt(page, 'Research/Imported document.md').click()
    await expect(page.getByRole('heading', { name: 'This document is protected' })).toBeVisible()
    await expect(button(page, 'Documents')).toBeFocused()
    await page.keyboard.press('Enter')
    await expect(itemAt(page, 'Research/Imported document.md')).toBeFocused()
    await page.keyboard.press('Escape')
    await expect(page.getByRole('heading', { name: 'This document is protected' })).toBeVisible()
  })

  test('the open document opens with its caret and undo history', async ({ page }) => {
    await start(page)
    const paragraph = editorOf(page).locator('p').first()
    await paragraph.click()
    await page.keyboard.type('FIRST')
    await openDocumentsScreen(page)
    await itemAt(page, open).click()
    await expect(editorOf(page)).toBeFocused()
    await page.keyboard.type('SECOND')
    await expect(paragraph).toContainText('FIRSTSECOND')
    await page.keyboard.press('Meta+z')
    await expect(paragraph).not.toContainText('SECOND')
    await page.keyboard.press('Meta+z')
    await expect(paragraph).not.toContainText('FIRST')
  })
})

test.describe('what it shows', () => {
  test('folders with their number of items, and documents with their date', async ({ page }) => {
    await page.clock.setFixedTime(new Date(2026, 11, 12, 14, 5))
    await startOnScreen(page)
    await expect(documentsScreen(page).getByText('2 items')).toBeVisible()
    await expect(itemAt(page, notes)).toHaveText(/Long-form notes\s*Today 14:05/)
    await page.keyboard.press('Meta+ArrowUp')
    await expect(heading(page)).toHaveText('Manuscript')
    await expect(names(page)).toHaveText(['Archive', 'Drafts', 'Research'])
    await expect(itemAt(page, 'Archive')).toHaveText(/Archive\s*3 items/)
    await expect(page.getByRole('navigation', { name: 'Folders above' })).toHaveText('')
  })

  test('the path leads to every folder above', async ({ page }) => {
    await withDocuments(page, { 'One/Two/Three/Deep.md': 'Deep\n', 'One/Other.md': 'Other\n' }, [
      'One',
      'One/Two',
      'One/Two/Three',
    ])
    await page.goto('/')
    await goToFolder(page, 'One/Two/Three')
    const path = page.getByRole('navigation', { name: 'Folders above' })
    await expect(path.getByRole('button')).toHaveText(['Manuscript', 'One', 'Two'])
    await path.getByRole('button', { name: 'One' }).click()
    await expect(heading(page)).toHaveText('One')
    await expect(itemAt(page, 'One/Two')).toBeFocused()
    await path.getByRole('button', { name: 'Manuscript' }).click()
    await expect(itemAt(page, 'One')).toBeFocused()
  })

  test('the columns sort the documents, and the workspace keeps the choice', async ({ page }) => {
    await withDocuments(
      page,
      {
        'Chapter 10.md': 'a\n',
        'Chapter 2.md': 'b\n',
        'Appendix.md': 'c\n',
        'Zoo/In it.md': 'd\n',
      },
      ['Zoo'],
    )
    await page.goto('/')
    await expect(names(page)).toHaveText(['Zoo', 'Appendix', 'Chapter 2', 'Chapter 10'])
    await expect(page.getByRole('button', { name: 'Name' })).toHaveAttribute('aria-pressed', 'true')

    // The one that was written last comes first.
    await itemAt(page, 'Chapter 10.md').click()
    await expect(editorOf(page)).toBeFocused()
    await page.keyboard.type('More ')
    await openDocumentsScreen(page)
    await page.getByRole('button', { name: 'Last changed' }).click()
    await expect(names(page).first()).toHaveText('Zoo')
    await expect(names(page).nth(1)).toHaveText('Chapter 10')
    await expect(page.getByRole('button', { name: 'Last changed' })).toBeFocused()

    await page.keyboard.press('Escape')
    await page.keyboard.press('Meta+Shift+o')
    await expect(names(page).nth(1)).toHaveText('Chapter 10')
    await expect(page.getByRole('button', { name: 'Last changed' })).toHaveAttribute(
      'aria-pressed',
      'true',
    )
  })

  test('an empty workspace, and then an empty folder, offer what to do', async ({ page }) => {
    await withDocuments(page, {})
    await page.goto('/')
    await expect(page.getByRole('heading', { name: 'This workspace is empty' })).toBeVisible()
    await expect(button(page, 'New document')).toBeFocused()

    await button(page, 'New folder').click()
    await page.keyboard.type('Ideas')
    await page.keyboard.press('Enter')
    await expect(itemAt(page, 'Ideas')).toBeFocused()
    await page.keyboard.press('Enter')
    await expect(page.getByRole('heading', { name: 'This folder is empty' })).toBeVisible()
    await expect(button(page, 'New document')).toBeFocused()
    await page.keyboard.press('Enter')
    await expect(editorOf(page)).toBeFocused()
    await openDocumentsScreen(page)
    await expect(itemAt(page, 'Ideas/Untitled.md')).toBeFocused()
  })

  test('a folder that could not be read is named, and not called empty', async ({ page }) => {
    await withOutsideAccess(page)
    await start(page)
    await changeOutside(
      page,
      "files.unreadableDirectories.add('Research'); files.changed({ type: 'rescan-required' })",
    )
    await openDocumentsScreen(page)
    await expect(
      page.getByRole('list', { name: /could not read these items/ }).getByRole('listitem'),
    ).toHaveText(['Research'])
    await goToFolder(page, '')
    await expect(itemAt(page, 'Research')).toHaveText(/Research\s*Could not be read/)
    await itemAt(page, 'Research').click()
    await expect(page.getByRole('heading', { name: 'This folder could not be read' })).toBeVisible()
  })

  test('it says when outside changes are not tracked, once', async ({ page }) => {
    await serveWith(page, '/src/adapters/in-memory/workspace.ts', (source) =>
      source.replace(
        /watch\(workspaceId, listener, onStatus\) \{/,
        (found) => `${found} setTimeout(() => onStatus?.('unavailable'));`,
      ),
    )
    await start(page)
    await expect(page.getByText('Outside changes not tracked')).toBeVisible()
    await openDocumentsScreen(page)
    await expect(
      page.getByText('Changes made outside Wordyful will not appear here until you refresh.'),
    ).toBeVisible()
    await expect(page.getByText('Outside changes not tracked')).toHaveCount(0)
    await expect(button(page, 'Refresh')).toHaveCount(1)
  })
})

test.describe('changes made outside', () => {
  test('show up, and the focus stays', async ({ page }) => {
    await withOutsideAccess(page)
    await startOnScreen(page)
    await itemAt(page, notes).focus()
    await changeOutside(page, "files.createDocument(id, 'Drafts/Before it.md')")
    await expect(names(page)).toHaveText(['A portable chapter', 'Before it', 'Long-form notes'])
    await expect(itemAt(page, notes)).toBeFocused()
  })

  test('a shown folder that is gone leads to the nearest one above', async ({ page }) => {
    await withDocuments(page, { 'One/Two/Deep.md': 'Deep\n', 'One/Other.md': 'Other\n' }, [
      'One',
      'One/Two',
    ])
    await withOutsideAccess(page)
    await page.goto('/')
    await goToFolder(page, 'One/Two')
    await changeOutside(page, "files.renameEntry(id, 'One/Two', 'One/Elsewhere')")
    await expect(heading(page)).toHaveText('One')
    await expect(itemAt(page, 'One/Elsewhere')).toBeFocused()
  })
})

test.describe('with the keyboard', () => {
  test('arrows move, Enter opens, and ⌘↑ goes up', async ({ page }) => {
    await startOnScreen(page)
    await page.keyboard.press('ArrowUp')
    await expect(itemAt(page, open)).toBeFocused()
    await page.keyboard.press('ArrowDown')
    await expect(itemAt(page, notes)).toBeFocused()
    await page.keyboard.press('ArrowDown')
    await expect(itemAt(page, notes)).toBeFocused()

    await page.keyboard.press('Meta+ArrowUp')
    await expect(itemAt(page, 'Drafts')).toBeFocused()
    await page.keyboard.press('Meta+ArrowUp')
    await expect(itemAt(page, 'Drafts')).toBeFocused()
    await page.keyboard.press('ArrowUp')
    await page.keyboard.press('Enter')
    await expect(heading(page)).toHaveText('Archive')
    await expect(itemAt(page, 'Archive/Early fragment.md')).toBeFocused()
    await page.keyboard.press('ArrowDown')
    await page.keyboard.press('Enter')
    await expect(documentsScreen(page)).toHaveCount(0)
    await expect(nameOf(page)).toHaveText('Full manuscript')
    await expect(editorOf(page)).toBeFocused()
  })

  test('Tab reaches the actions of the current item, and then leaves the list', async ({
    page,
  }) => {
    await startOnScreen(page)
    await page.keyboard.press('ArrowDown')
    await page.keyboard.press('Tab')
    await expect(actionsOf(page, 'Long-form notes')).toBeFocused()
    await expect(actionsOf(page, 'Long-form notes')).toHaveCSS('opacity', '1')
    await page.keyboard.press('Shift+Tab')
    await page.keyboard.press('Shift+Tab')
    await expect(page.getByRole('button', { name: 'Last changed' })).toBeFocused()
  })
})

test.describe('organizing', () => {
  /** Opens the menu of an item, with the focus in it. */
  const ways = [
    [
      'with the pointer',
      async (page: Page, name: string) => {
        await names(page).filter({ hasText: name }).click({ button: 'right' })
      },
    ],
    [
      'with the keyboard',
      async (page: Page, name: string) => {
        await actionsOf(page, name).focus()
        await page.keyboard.press('Enter')
      },
    ],
  ] as const

  for (const [how, openMenu] of ways) {
    test(`renames a document ${how}`, async ({ page }) => {
      await startOnScreen(page)
      await openMenu(page, 'Long-form notes')
      await expect(page.getByRole('menuitem')).toHaveText(['Rename…', 'Move…', 'Move to Trash…'])
      await expect(page.getByRole('menuitem', { name: 'Rename' })).toBeFocused()
      await page.keyboard.press('Enter')
      await expect(dialog(page).getByRole('heading')).toHaveText('Rename “Long-form notes”')
      const field = page.getByRole('textbox', { name: 'Name' })
      await expect(field).toBeFocused()
      await expect(field).toHaveValue('Long-form notes')
      // The name is selected, so typing replaces it.
      await page.keyboard.type('Version 1.2')
      await page.keyboard.press('Enter')
      await expect(dialog(page)).toHaveCount(0)
      await expect(itemAt(page, 'Drafts/Version 1.2.md')).toBeFocused()
      await expect(names(page)).toHaveText(['A portable chapter', 'Version 1.2'])
    })

    test(`moves a document ${how}`, async ({ page }) => {
      await startOnScreen(page)
      await openMenu(page, 'A portable chapter')
      await page.keyboard.press('ArrowDown')
      await page.keyboard.press('Enter')
      const folder = page.getByRole('combobox', { name: 'Folder' })
      await expect(folder).toBeFocused()
      await expect(folder.getByRole('option')).toHaveText([
        'Manuscript',
        'Archive',
        'Drafts',
        'Research',
      ])
      await expect(folder.getByRole('option', { selected: true })).toHaveText('Drafts')
      await folder.selectOption({ label: 'Research' })
      await button(page, 'Move').press('Enter')
      await expect(dialog(page)).toHaveCount(0)
      // The folder stays, and the focus goes to the next item.
      await expect(heading(page)).toHaveText('Drafts')
      await expect(itemAt(page, notes)).toBeFocused()
      await page.keyboard.press('Escape')
      await expect(nameOf(page)).toHaveText('A portable chapter')
      await openDocumentsScreen(page)
      await expect(itemAt(page, 'Research/A portable chapter.md')).toBeFocused()
    })

    test(`moves a document to the Trash ${how}`, async ({ page }) => {
      await startOnScreen(page)
      await openMenu(page, 'Long-form notes')
      await page.keyboard.press('ArrowUp')
      await page.keyboard.press('Enter')
      await expect(dialog(page)).toContainText('Move “Long-form notes” to Trash?')
      await expect(dialog(page)).toContainText('You can recover it from the system Trash.')
      await expect(button(page, 'Cancel')).toBeFocused()
      await page.keyboard.press('Tab')
      await page.keyboard.press('Enter')
      await expect(dialog(page)).toHaveCount(0)
      await expect(names(page)).toHaveText(['A portable chapter'])
      await expect(itemAt(page, open)).toBeFocused()
    })
  }

  test('a folder takes the open document with it', async ({ page }) => {
    await startOnScreen(page)
    await page.keyboard.press('Meta+ArrowUp')
    await actionsOf(page, 'Drafts').click()
    await page.getByRole('menuitem', { name: 'Rename' }).click()
    await page.keyboard.type('Book.v2')
    await page.keyboard.press('Enter')
    await expect(itemAt(page, 'Book.v2')).toBeFocused()
    await page.keyboard.press('Escape')
    await expect(editorOf(page)).toBeFocused()
    await openDocumentsScreen(page)
    await expect(itemAt(page, 'Book.v2/A portable chapter.md')).toBeFocused()

    await page.keyboard.press('Meta+ArrowUp')
    await actionsOf(page, 'Book.v2').click()
    await page.getByRole('menuitem', { name: 'Move…' }).click()
    // It cannot go into itself.
    await expect(page.getByRole('option')).toHaveText(['Manuscript', 'Archive', 'Research'])
    await page.keyboard.press('Escape')
    await expect(itemAt(page, 'Book.v2')).toBeFocused()
  })

  test('nothing leads back to the text of a document in the Trash', async ({ page }) => {
    await startOnScreen(page)
    await actionsOf(page, 'A portable chapter').click()
    await page.getByRole('menuitem', { name: 'Move to Trash' }).click()
    await button(page, 'Move to Trash').click()
    await expect(itemAt(page, notes)).toBeFocused()
    await expect(page).toHaveTitle('Manuscript — Wordyful')
    await page.keyboard.press('Escape')
    await page.keyboard.press('Meta+Shift+o')
    await button(page, 'Documents').click()
    await expect(documentsScreen(page)).toBeVisible()
    await expect(editorOf(page)).toBeHidden()

    await itemAt(page, notes).click()
    await expect(editorOf(page)).toBeFocused()
    await expect(nameOf(page)).toHaveText('Long-form notes')
  })

  test('a dialog says what is wrong with a name, and stays', async ({ page }) => {
    await startOnScreen(page)
    await button(page, 'New folder').click()
    await expect(dialog(page).getByRole('heading')).toHaveText('New folder in “Drafts”')
    const field = page.getByRole('textbox', { name: 'Folder name' })
    await page.keyboard.press('Enter')
    await expect(dialog(page).getByRole('alert')).toHaveText('Enter a name.')
    await field.fill(' .ideas')
    await page.keyboard.press('Enter')
    await expect(dialog(page).getByRole('alert')).toContainText('Names cannot start with a dot')
    await field.fill('Ideas')
    await page.keyboard.press('Enter')
    await expect(itemAt(page, 'Drafts/Ideas')).toBeFocused()

    await button(page, 'New folder').click()
    await page.keyboard.type('ideas')
    await page.keyboard.press('Enter')
    await expect(dialog(page).getByRole('alert')).toContainText('already exists')
    await page.keyboard.press('Escape')
    await expect(dialog(page)).toHaveCount(0)
    await expect(itemAt(page, 'Drafts/Ideas')).toBeFocused()
  })

  test('a name that stays the same only closes the dialog', async ({ page }) => {
    await startOnScreen(page)
    await actionsOf(page, 'Long-form notes').click()
    await page.getByRole('menuitem', { name: 'Rename' }).click()
    await page.keyboard.press('Enter')
    await expect(dialog(page)).toHaveCount(0)
    await expect(itemAt(page, notes)).toBeFocused()
  })

  test('the click that closes the menu opens nothing', async ({ page }) => {
    await startOnScreen(page)
    await actionsOf(page, 'A portable chapter').click()
    await expect(page.getByRole('menu')).toBeVisible()
    const row = (await itemAt(page, notes).boundingBox())!
    await page.mouse.click(row.x + 20, row.y + row.height / 2)
    await expect(page.getByRole('menu')).toHaveCount(0)
    await expect(documentsScreen(page)).toBeVisible()
    await expect(actionsOf(page, 'A portable chapter')).toBeFocused()

    await page.keyboard.press('Enter')
    await expect(page.getByRole('menu')).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(page.getByRole('menu')).toHaveCount(0)
    await expect(documentsScreen(page)).toBeVisible()
  })
})

test.describe('when a save does not work', () => {
  test('a failed save shows, and only other documents are out of reach', async ({ page }) => {
    await start(page)
    await page.evaluate(async (module) => {
      const { InMemoryWorkspaceFilesystem } = await import(module)
      InMemoryWorkspaceFilesystem.prototype.atomicWrite = () =>
        Promise.reject({ code: 'DISK_FULL', message: 'The disk is full.' })
    }, '/src/adapters/in-memory/workspace.ts')
    await page.keyboard.type('UNSAVED ')
    await openDocumentsScreen(page)
    await expect(page.getByText('Save failed', { exact: true })).toBeVisible()
    await goToFolder(page, 'Archive')
    await itemAt(page, 'Archive/Early fragment.md').click()
    await expect(page.getByRole('alertdialog')).toContainText('The disk is full.')
    await expect(heading(page)).toHaveText('Archive')

    // The document has to be saved before it gets another name.
    await goToFolder(page, 'Drafts')
    await actionsOf(page, 'A portable chapter').click()
    await page.getByRole('menuitem', { name: 'Rename' }).click()
    await page.keyboard.type('Other')
    await page.keyboard.press('Enter')
    await expect(dialog(page).getByRole('alert')).toHaveText('The disk is full.')
    await page.keyboard.press('Escape')

    await page.keyboard.press('Escape')
    await expect(editorOf(page)).toContainText('UNSAVED')
    await expect(editorOf(page)).toBeFocused()
  })

  test('a conflict shows, and asks again when another document is chosen', async ({ page }) => {
    await start(page)
    await conflictOnNextSave(page)
    await page.keyboard.type('LOCAL_WORDS ')
    const conflict = page.getByRole('dialog', { name: 'This document changed on disk' })
    await expect(conflict).toBeVisible({ timeout: 3_000 })
    await page.keyboard.press('Escape')

    await openDocumentsScreen(page)
    await expect(page.getByText('Conflict', { exact: true })).toBeVisible()
    await itemAt(page, notes).click()
    await expect(conflict).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(itemAt(page, notes)).toBeFocused()

    await page.getByRole('button', { name: 'New document' }).click()
    await expect(conflict).toBeVisible()
    await page.keyboard.press('Escape')
    await page.keyboard.press('Escape')
    await expect(editorOf(page)).toContainText('LOCAL_WORDS')
  })

  test('a document that cannot be read leaves the open one as it was', async ({ page }) => {
    await start(page)
    await page.keyboard.type('TYPED ')
    await openDocumentsScreen(page)
    await page.evaluate(async (module) => {
      const { InMemoryWorkspaceFilesystem } = await import(module)
      InMemoryWorkspaceFilesystem.prototype.readDocument = () =>
        Promise.reject({ code: 'PERMISSION_DENIED', message: 'It may not be read.' })
    }, '/src/adapters/in-memory/workspace.ts')
    await itemAt(page, notes).click()
    await expect(page.getByRole('alert')).toContainText('It may not be read.')
    await expect(itemAt(page, open)).toHaveAttribute('aria-current', 'true')
    await button(page, 'Retry').click()
    await expect(page.getByRole('alert')).toHaveCount(0)
    await expect(itemAt(page, notes)).toBeFocused()
    await expect(itemAt(page, open)).toHaveAttribute('aria-current', 'true')
    await page.keyboard.press('Escape')
    await expect(nameOf(page)).toHaveText('A portable chapter')
    await expect(editorOf(page)).toContainText('TYPED')
  })
})

test.describe('while something takes a moment', () => {
  type Waiting = Window & { goOn: () => void }
  /** Holds back a method of the in-memory filesystem from now on, until `goOn`. */
  const holdBack = (page: Page, method: 'readDocument' | 'atomicWrite') =>
    page.evaluate(
      async ({ module, name }) => {
        const { prototype } = (await import(module)).InMemoryWorkspaceFilesystem
        const original = prototype[name]
        prototype[name] = async function (...args: unknown[]) {
          await new Promise<void>((resolve) => Object.assign(window, { goOn: resolve }))
          return original.apply(this, args)
        }
      },
      { module: '/src/adapters/in-memory/workspace.ts', name: method },
    )
  const goOn = async (page: Page) => {
    await page.waitForFunction(() => 'goOn' in window)
    await page.evaluate(() => (window as unknown as Waiting).goOn())
  }

  test('a document that finishes loading leaves an open dialog alone', async ({ page }) => {
    await startOnScreen(page)
    await holdBack(page, 'readDocument')
    await itemAt(page, notes).click()
    await button(page, 'New folder').click()
    await page.keyboard.type('Ideas')
    await goOn(page)
    await expect(itemAt(page, notes)).toHaveAttribute('aria-current', 'true')
    await expect(page.getByRole('textbox', { name: 'Folder name' })).toHaveValue('Ideas')
    await page.keyboard.press('Enter')
    await expect(itemAt(page, 'Drafts/Ideas')).toBeFocused()
  })

  test('a recent document that finishes loading leaves the screen open', async ({ page }) => {
    await start(page)
    await openDocumentsScreen(page)
    await itemAt(page, notes).click()
    await expect(editorOf(page)).toBeFocused()
    await holdBack(page, 'readDocument')
    await page.keyboard.press('Meta+Control+s')
    await page
      .getByRole('region', { name: 'Recent documents' })
      .getByRole('button', { name: 'A portable chapter' })
      .click()
    await page.keyboard.press('Meta+Shift+o')
    await goOn(page)
    await expect(itemAt(page, open)).toHaveAttribute('aria-current', 'true')
    await expect(documentsScreen(page)).toBeVisible()
  })

  for (const asked of ['the menu', 'the dialog'])
    test(`${asked} follows a document that gets its name while it is open`, async ({ page }) => {
      await startOnScreen(page)
      await button(page, 'New document').click()
      await expect(editorOf(page)).toBeFocused()
      await holdBack(page, 'atomicWrite')
      await page.keyboard.type('Shopping list')
      await page.keyboard.press('Enter')
      await page.keyboard.press('Meta+Shift+o')
      await actionsOf(page, 'Untitled').click()
      if (asked === 'the dialog') await page.getByRole('menuitem', { name: 'Rename' }).click()
      await goOn(page)
      await expect(itemAt(page, 'Drafts/Shopping list.md')).toBeVisible()
      if (asked === 'the menu') await page.getByRole('menuitem', { name: 'Rename' }).click()
      await expect(dialog(page).getByRole('heading')).toHaveText('Rename “Shopping list”')
      await expect(page.getByRole('textbox', { name: 'Name' })).toHaveValue('Shopping list')
      await page.keyboard.press('Enter')
      await expect(dialog(page)).toHaveCount(0)
      await expect(itemAt(page, 'Drafts/Shopping list.md')).toBeFocused()
    })
})

test('the panel of a failed save covers no item for good', async ({ page }) => {
  await page.setViewportSize({ width: 640, height: 480 })
  await withDocuments(
    page,
    Object.fromEntries(
      Array.from({ length: 30 }, (_, index) => [`Chapter ${index + 1}.md`, 'Text\n']),
    ),
  )
  await page.goto('/')
  await itemAt(page, 'Chapter 1.md').click()
  await expect(editorOf(page)).toBeFocused()
  await page.evaluate(async (module) => {
    const { InMemoryWorkspaceFilesystem } = await import(module)
    InMemoryWorkspaceFilesystem.prototype.atomicWrite = () =>
      Promise.reject({ code: 'DISK_FULL', message: 'The disk is full.' })
  }, '/src/adapters/in-memory/workspace.ts')
  await page.keyboard.type('UNSAVED ')
  await page.keyboard.press('Meta+Shift+o')
  const panel = (await page.getByRole('alertdialog').boundingBox())!
  for (let step = 0; step < 30; step += 1) await page.keyboard.press('ArrowDown')
  await expect(itemAt(page, 'Chapter 30.md')).toBeFocused()
  const last = (await itemAt(page, 'Chapter 30.md').boundingBox())!
  expect(last.y + last.height).toBeLessThanOrEqual(panel.y)
})

test('everything is within reach in the smallest window', async ({ page }) => {
  await page.setViewportSize({ width: 640, height: 480 })
  const long = 'A very long name of a document that does not fit in a window of this size at all'
  const documents = Object.fromEntries(
    Array.from({ length: 40 }, (_, index) => [`Chapter ${index + 1}.md`, 'Text\n']),
  )
  await withDocuments(page, { ...documents, [`${long}.md`]: 'Text\n' })
  await page.goto('/')
  await expect(itemAt(page, `${long}.md`)).toBeFocused()
  for (const name of ['New folder', 'New document'])
    await expect(button(page, name)).toBeInViewport({ ratio: 1 })
  await expect(actionsOf(page, long)).toBeInViewport({ ratio: 1 })
  await expect(itemAt(page, `${long}.md`).getByText(/^Today/)).toBeInViewport({ ratio: 1 })
  expect(
    await documentsScreen(page).evaluate((screen) => screen.scrollWidth - screen.clientWidth),
  ).toBe(0)

  // The menu of an item at the bottom opens above it, and the title bar covers none of them.
  for (let step = 0; step < 40; step += 1) await page.keyboard.press('ArrowDown')
  await expect(itemAt(page, 'Chapter 40.md')).toBeInViewport({ ratio: 1 })
  await actionsOf(page, 'Chapter 40').click()
  await expect(page.getByRole('menu')).toBeInViewport({ ratio: 1 })
  await page.keyboard.press('Escape')
  for (let step = 0; step < 40; step += 1) await page.keyboard.press('ArrowUp')
  const first = (await itemAt(page, `${long}.md`).boundingBox())!
  expect(first.y).toBeGreaterThanOrEqual(44)
})

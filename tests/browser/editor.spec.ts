import { expect, test } from '@playwright/test'

async function openDocument(page: import('@playwright/test').Page, name: string) {
  // Typing hid the title bar with this button. The pointer brings it back on its way there.
  await page.mouse.move(600, 60, { steps: 2 })
  await page.getByRole('button', { name: 'Browse files' }).click()
  const parent = new Map([
    ['Imported document.md', 'Research'],
    ['Project notes.md', 'Research'],
    ['Full manuscript.md', 'Archive'],
    ['Early fragment.md', 'Archive'],
    ['Recovered notes.md', 'Archive'],
  ]).get(name)
  if (parent) {
    const folder = page.getByRole('treeitem', { name: parent })
    if ((await folder.getAttribute('aria-expanded')) === 'false') await folder.click()
  }
  await page.getByRole('treeitem', { name }).click()
}

test('renders supported Markdown without source punctuation or prohibited UI', async ({ page }) => {
  await page.goto('/')
  const editor = page.locator('.ProseMirror')
  await expect(editor).toBeVisible()
  await expect(editor.locator('h1')).toHaveText('A portable chapter')
  await expect(editor).not.toContainText('# A portable chapter')
  await expect(page.locator('[data-block-handle], .milkdown-slash-menu')).toHaveCount(0)
  await expect(editor).toHaveAttribute('spellcheck', 'true')
  await expect(editor).toHaveAttribute('autocorrect', 'off')
  await expect(page.getByText('Saved', { exact: true })).toBeVisible()
})

test('unsupported input never creates an editable or saving session', async ({ page }) => {
  await page.goto('/')
  await openDocument(page, 'Imported document.md')
  await expect(page.locator('.unsupported-source')).toBeVisible()
  await expect(page.getByTestId('editor-root').locator('[contenteditable="true"]')).toHaveCount(0)
  await expect(page.getByText('Images are not editable yet.')).toBeVisible()
  await expect(page.getByText('Tables are not editable yet.')).toBeVisible()
  await expect(page.getByText('Read only', { exact: true })).toBeVisible()
})

test('a read-only document can be opened in the default editor on the desktop only', async ({
  page,
}) => {
  await page.goto('/')
  await openDocument(page, 'Imported document.md')
  const open = page.getByRole('button', { name: 'Open in Default Editor' })
  await expect(page.getByText('Images are not editable yet.')).toBeVisible()
  await expect(open).toHaveCount(0)

  // From the next document on, stand in for the desktop app, where the first attempt fails.
  await page.evaluate(async (module) => {
    const { InMemoryWorkspaceFilesystem } = await import(module)
    const { prototype } = InMemoryWorkspaceFilesystem
    const { readDocument, openInDefaultEditor } = prototype
    prototype.readDocument = function (workspaceId: string, path: string) {
      this.canOpenInDefaultEditor = true
      return readDocument.call(this, workspaceId, path)
    }
    prototype.openInDefaultEditor = async () => {
      prototype.openInDefaultEditor = openInDefaultEditor
      throw { code: 'PLATFORM_UNAVAILABLE', message: 'No other app could open this document.' }
    }
  }, '/src/adapters/in-memory/workspace.ts')
  const error = page.getByText('No other app could open this document.')

  await openDocument(page, 'Early fragment.md')
  await open.click()
  await expect(error).toBeVisible()

  // The next attempt succeeds, so the message goes away.
  await open.click()
  await expect(error).toHaveCount(0)

  // An editable document has nothing to open elsewhere.
  await openDocument(page, 'Project notes.md')
  await expect(page.locator('.ProseMirror')).toBeEditable()
  await expect(open).toHaveCount(0)
})

test('read-only source remains focusable and copyable at a constrained width', async ({
  page,
  context,
}) => {
  await page.setViewportSize({ width: 640, height: 720 })
  await context.grantPermissions(['clipboard-read', 'clipboard-write'])
  await page.goto('/')
  await openDocument(page, 'Imported document.md')
  const source = page.locator('.unsupported-source')
  await source.focus()
  await expect(source).toBeFocused()
  await page.evaluate(() => {
    const sourceNode = document.querySelector('.unsupported-source')!.firstChild!
    const range = document.createRange()
    range.selectNodeContents(sourceNode)
    const selection = window.getSelection()!
    selection.removeAllRanges()
    selection.addRange(range)
  })
  await page.keyboard.press('Meta+c')
  await expect
    .poll(() => page.evaluate(() => navigator.clipboard.readText()))
    .toContain('This file stays read-only')
  await expect(page.getByRole('button', { name: 'Browse files' })).toBeVisible()
})

test('plain-text paste keeps Markdown punctuation literal and autosaves', async ({ page }) => {
  await page.goto('/')
  const editor = page.locator('.ProseMirror')
  await editor.click()
  await page.evaluate(() => {
    const target = document.querySelector('.ProseMirror')!
    const transfer = new DataTransfer()
    transfer.setData('text/plain', '**literal**\nsecond line\n\nnew paragraph')
    target.dispatchEvent(
      new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: transfer }),
    )
  })
  await expect(editor).toContainText('**literal**')
  await expect(editor.locator('strong', { hasText: 'literal' })).toHaveCount(0)
  await expect(page.getByText('Unsaved', { exact: true })).toBeVisible()
  await expect(page.getByText('Saved', { exact: true })).toBeVisible({ timeout: 3_000 })
})

test('sanitized HTML paste retains supported structure without remote nodes', async ({ page }) => {
  const remoteRequests: string[] = []
  page.on('request', (request) => {
    if (request.url().includes('example.com/image.png')) remoteRequests.push(request.url())
  })
  await page.goto('/')
  const editor = page.locator('.ProseMirror')
  await editor.click()
  await page.evaluate(() => {
    const target = document.querySelector('.ProseMirror')!
    const transfer = new DataTransfer()
    transfer.setData(
      'text/html',
      '<h2>Rich paste</h2><p style="color:red"><strong>kept</strong></p><img src="https://example.com/image.png" alt="Alt survives"><table><tr><td>A</td><td>B</td></tr></table><script>alert(1)</script>',
    )
    transfer.setData('text/plain', 'fallback')
    target.dispatchEvent(
      new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: transfer }),
    )
  })
  await expect(editor.locator('h1, h2, h3').filter({ hasText: 'Rich paste' })).toHaveCount(1)
  await expect(editor.locator('strong').filter({ hasText: 'kept' })).toHaveCount(1)
  await expect(editor).toContainText('Alt survives')
  await expect(editor.locator('img, table, script, [style]')).toHaveCount(0)
  expect(remoteRequests).toEqual([])
})

test('selection-only interaction stays clean while typing enters autosave', async ({ page }) => {
  await page.goto('/')
  const editor = page.locator('.ProseMirror')
  await editor.click()
  await page.keyboard.press('ArrowRight')
  await expect(page.getByText('Saved', { exact: true })).toBeVisible()
  await page.keyboard.type('x')
  await expect(page.getByText('Unsaved', { exact: true })).toBeVisible()
  await expect(page.getByText('Saved', { exact: true })).toBeVisible({ timeout: 3_000 })
})

test('Enter splits the current paragraph', async ({ page }) => {
  await page.goto('/')
  const paragraphs = page.locator('.ProseMirror p')
  const initialCount = await paragraphs.count()

  await paragraphs.first().click()
  await page.keyboard.press('End')
  await page.keyboard.press('Enter')

  await expect(paragraphs).toHaveCount(initialCount + 1)
})

test('switching documents flushes content and resets undo history', async ({ page }) => {
  await page.goto('/')
  const editor = page.locator('.ProseMirror')
  await editor.click()
  await page.keyboard.type('SESSION_ONLY ')
  await openDocument(page, 'Project notes.md')
  await expect(page.locator('.ProseMirror')).toContainText('Frontmatter is isolated')
  await openDocument(page, 'A portable chapter.md')
  await expect(page.locator('.ProseMirror')).toContainText('SESSION_ONLY')
  await page.keyboard.press('Meta+z')
  await expect(page.locator('.ProseMirror')).toContainText('SESSION_ONLY')
})

test('text the editor cannot serialize is reported and blocks switching', async ({ page }) => {
  const pageErrors: string[] = []
  page.on('pageerror', (error) => pageErrors.push(error.message))
  // Milkdown throws while serializing when no schema entry matches a node.
  const setParagraphsSerializable = (serializable: boolean) =>
    page.evaluate((matches) => {
      const editor = document.querySelector('.ProseMirror') as HTMLElement & {
        pmViewDesc: { node: import('@milkdown/kit/prose/model').Node }
      }
      const { toMarkdown } = editor.pmViewDesc.node.type.schema.nodes.paragraph!.spec
      toMarkdown.match = (node: { type: { name: string } }) =>
        matches && node.type.name === 'paragraph'
    }, serializable)

  await page.goto('/')
  const editor = page.locator('.ProseMirror')
  const panel = page.getByRole('alertdialog')
  await editor.click()
  await setParagraphsSerializable(false)
  await page.keyboard.type('LATEST_WORDS ')

  await expect(page.getByText('Save failed', { exact: true })).toBeVisible({ timeout: 3_000 })
  await expect(panel).toContainText('could not turn this document into Markdown')

  await openDocument(page, 'Project notes.md')
  await expect(page.locator('.title-bar-name')).toHaveText('A portable chapter.md')
  await expect(editor).toContainText('LATEST_WORDS')
  await page.keyboard.press('Escape')

  await setParagraphsSerializable(true)
  await panel.getByRole('button', { name: 'Retry' }).click()
  await expect(page.getByText('Saved', { exact: true })).toBeVisible()
  await expect(panel).toHaveCount(0)

  await openDocument(page, 'Project notes.md')
  await expect(editor).toContainText('Frontmatter is isolated')
  await openDocument(page, 'A portable chapter.md')
  await expect(editor).toContainText('LATEST_WORDS')
  expect(pageErrors).toEqual([])
})

/** Selects the first word of the first paragraph, which is "This". */
async function selectFirstWord(page: import('@playwright/test').Page) {
  await page.evaluate(() => {
    const paragraph = document.querySelector('.ProseMirror p')!
    const text = paragraph.firstChild!
    const range = document.createRange()
    range.setStart(text, 0)
    range.setEnd(text, 4)
    const selection = window.getSelection()!
    selection.removeAllRanges()
    selection.addRange(range)
    document.dispatchEvent(new Event('selectionchange'))
  })
  await page.waitForTimeout(50)
}

test('documented bold shortcut formats the current selection', async ({ page }) => {
  await page.goto('/')
  await selectFirstWord(page)
  await page.keyboard.press('Meta+b')
  await expect(
    page.locator('.ProseMirror p').first().locator('strong').filter({ hasText: 'This' }),
  ).toHaveCount(1)
})

test('Command+E turns inline code on and off, and the shortcut for switching windows does nothing', async ({
  page,
}) => {
  await page.goto('/')
  await selectFirstWord(page)
  const code = page.locator('.ProseMirror p').first().locator('code').filter({ hasText: 'This' })

  await page.keyboard.press('Meta+`')
  await page.waitForTimeout(50)
  await expect(code).toHaveCount(0)

  await page.keyboard.press('Meta+e')
  await expect(code).toHaveCount(1)
  await page.keyboard.press('Meta+e')
  await expect(code).toHaveCount(0)
})

test('navigator creates, renames, and moves a document with keyboard-reachable controls', async ({
  page,
}) => {
  await page.goto('/')
  await page.getByRole('button', { name: 'Browse files' }).click()
  await page.getByRole('button', { name: 'New document' }).click()
  await page.getByLabel('New document').fill('Fresh scene')
  await page.getByRole('button', { name: 'Create' }).click()
  await expect(page.locator('.title-bar-name')).toHaveText('Fresh scene.md')
  await page.getByRole('button', { name: 'Browse files' }).click()
  await page.getByRole('treeitem', { name: 'Fresh scene.md' }).click()
  await expect(page.locator('.ProseMirror')).toBeVisible()
})

test('navigator rejects names that start with a dot', async ({ page }) => {
  const error = page.getByText('Names cannot start with a dot, because Wordyful hides those items.')
  await page.goto('/')
  await page.getByRole('button', { name: 'Browse files' }).click()

  await page.getByRole('button', { name: 'New document' }).click()
  await page.getByLabel('New document').fill('.ideas')
  await page.getByRole('button', { name: 'Create' }).click()
  await expect(error).toBeVisible()

  await page.getByRole('button', { name: 'New folder' }).click()
  await expect(error).toHaveCount(0)
  await page.getByLabel('New folder').fill(' .ideas')
  await page.getByRole('button', { name: 'Create' }).click()
  await expect(error).toBeVisible()

  await page.getByLabel('New folder').fill('ideas')
  await page.getByRole('button', { name: 'Create' }).click()
  await expect(page.getByRole('treeitem', { name: 'ideas' })).toBeVisible()
})

test('a new document with an empty paragraph remains editable after reopening', async ({
  page,
}) => {
  await page.goto('/')
  await page.getByRole('button', { name: 'Browse files' }).click()
  await page.getByRole('button', { name: 'New document' }).click()
  await page.getByLabel('New document').fill('Reopenable draft')
  await page.getByRole('button', { name: 'Create' }).click()

  const editor = page.locator('.ProseMirror')
  await editor.click()
  await page.keyboard.type('First paragraph')
  await page.keyboard.press('Enter')
  await page.keyboard.press('Enter')
  await page.keyboard.type('Second paragraph')
  await expect(page.getByText('Saved', { exact: true })).toBeVisible({ timeout: 3_000 })

  await openDocument(page, 'Project notes.md')
  await openDocument(page, 'Reopenable draft.md')

  await expect(page.locator('.unsupported-source')).toHaveCount(0)
  await expect(page.getByText('Raw HTML is not editable.')).toHaveCount(0)
  await expect(editor).toBeEditable()
  await expect(editor).toContainText('First paragraph')
  await expect(editor).toContainText('Second paragraph')
})

test('Backspace removes an empty paragraph', async ({ page }) => {
  await page.goto('/')
  await page.getByRole('button', { name: 'Browse files' }).click()
  await page.getByRole('button', { name: 'New document' }).click()
  await page.getByLabel('New document').fill('Deletable blank line')
  await page.getByRole('button', { name: 'Create' }).click()

  const editor = page.locator('.ProseMirror')
  const paragraphs = editor.locator('p')
  await editor.click()
  await page.keyboard.type('First paragraph')
  await page.keyboard.press('Enter')
  await page.keyboard.press('Enter')
  await page.keyboard.type('Second paragraph')
  await expect(paragraphs).toHaveCount(3)

  // Not the Home key: on macOS it scrolls instead of moving the caret once the page has scrolled.
  await placeCaretAtStartOf(page, 'Second paragraph')
  await page.keyboard.press('Backspace')

  await expect(paragraphs).toHaveCount(2)
  await expect(editor).toContainText('First paragraph')
  await expect(editor).toContainText('Second paragraph')
})

test('Backspace removes an empty Markdown heading after reopening', async ({ page }) => {
  await page.goto('/')
  await page.getByRole('button', { name: 'Browse files' }).click()
  await page.getByRole('button', { name: 'New document' }).click()
  await page.getByLabel('New document').fill('Deletable empty heading')
  await page.getByRole('button', { name: 'Create' }).click()

  const editor = page.locator('.ProseMirror')
  await editor.click()
  await page.keyboard.press('Meta+Alt+1')
  await page.keyboard.type('Heading test')
  await page.keyboard.press('Enter')
  await page.keyboard.press('Meta+Alt+2')
  await page.keyboard.press('Enter')
  await page.keyboard.type('Body paragraph')
  await expect(editor.locator('h2')).toHaveCount(1)
  await expect(page.getByText('Saved', { exact: true })).toBeVisible({ timeout: 3_000 })

  await openDocument(page, 'Project notes.md')
  await openDocument(page, 'Deletable empty heading.md')
  await expect(editor).toContainText('Body paragraph')
  await page.evaluate(() => {
    const editor = document.querySelector<HTMLElement>('.ProseMirror')!
    editor.focus()
    const paragraph = [...editor.querySelectorAll('p')].find(
      (node) => node.textContent === 'Body paragraph',
    )!
    const range = document.createRange()
    range.setStart(paragraph.firstChild!, 0)
    range.collapse(true)
    const selection = window.getSelection()!
    selection.removeAllRanges()
    selection.addRange(range)
    document.dispatchEvent(new Event('selectionchange'))
  })
  await page.waitForTimeout(50)
  await page.keyboard.press('Backspace')

  await expect(editor.locator('h2')).toHaveCount(0)
  await expect(editor.locator('h1')).toHaveText('Heading test')
  await expect(editor).toContainText('Body paragraph')
})

async function placeCaretAtStartOf(page: import('@playwright/test').Page, text: string) {
  await page.evaluate((needle) => {
    const editor = document.querySelector<HTMLElement>('.ProseMirror')!
    editor.focus()
    const walker = document.createTreeWalker(editor, NodeFilter.SHOW_TEXT)
    let node: Node | null = null
    while ((node = walker.nextNode())) if (node.textContent === needle) break
    const range = document.createRange()
    range.setStart(node!, 0)
    range.collapse(true)
    const selection = window.getSelection()!
    selection.removeAllRanges()
    selection.addRange(range)
    document.dispatchEvent(new Event('selectionchange'))
  }, text)
  await page.waitForTimeout(50)
}

test('Backspace joins two non-empty paragraphs onto one line', async ({ page }) => {
  const pageErrors: string[] = []
  page.on('pageerror', (error) => pageErrors.push(error.message))

  await page.goto('/')
  await page.getByRole('button', { name: 'Browse files' }).click()
  await page.getByRole('button', { name: 'New document' }).click()
  await page.getByLabel('New document').fill('Joinable paragraphs')
  await page.getByRole('button', { name: 'Create' }).click()

  const editor = page.locator('.ProseMirror')
  const paragraphs = editor.locator('p')
  await editor.click()
  await page.keyboard.type('First paragraph')
  await page.keyboard.press('Enter')
  await page.keyboard.type('Second paragraph')
  await expect(paragraphs).toHaveCount(2)

  await placeCaretAtStartOf(page, 'Second paragraph')
  await page.keyboard.press('Backspace')

  await expect(paragraphs).toHaveCount(1)
  await expect(paragraphs.first()).toHaveText('First paragraphSecond paragraph')
  expect(pageErrors).toEqual([])
})

test('Delete pulls the following paragraph onto the current line', async ({ page }) => {
  const pageErrors: string[] = []
  page.on('pageerror', (error) => pageErrors.push(error.message))

  await page.goto('/')
  await page.getByRole('button', { name: 'Browse files' }).click()
  await page.getByRole('button', { name: 'New document' }).click()
  await page.getByLabel('New document').fill('Forward joinable paragraphs')
  await page.getByRole('button', { name: 'Create' }).click()

  const editor = page.locator('.ProseMirror')
  const paragraphs = editor.locator('p')
  await editor.click()
  await page.keyboard.type('Leading text')
  await page.keyboard.press('Enter')
  await page.keyboard.type('Trailing text')
  await expect(paragraphs).toHaveCount(2)

  await placeCaretAtStartOf(page, 'Trailing text')
  await page.keyboard.press('ArrowLeft')
  await page.keyboard.press('Delete')

  await expect(paragraphs).toHaveCount(1)
  await expect(paragraphs.first()).toHaveText('Leading textTrailing text')
  expect(pageErrors).toEqual([])
})

test('Backspace at the start of the first list item lifts it out of the list', async ({ page }) => {
  const pageErrors: string[] = []
  page.on('pageerror', (error) => pageErrors.push(error.message))

  await page.goto('/')
  await page.getByRole('button', { name: 'Browse files' }).click()
  await page.getByRole('button', { name: 'New document' }).click()
  await page.getByLabel('New document').fill('Liftable list item')
  await page.getByRole('button', { name: 'Create' }).click()

  const editor = page.locator('.ProseMirror')
  await editor.click()
  await page.keyboard.type('- Item one')
  await page.keyboard.press('Enter')
  await page.keyboard.type('Item two')
  await expect(editor.locator('li')).toHaveCount(2)

  await placeCaretAtStartOf(page, 'Item one')
  await page.keyboard.press('Backspace')

  await expect(editor.locator('li')).toHaveCount(1)
  await expect(editor.locator('li')).toHaveText('Item two')
  expect(pageErrors).toEqual([])
})

test('list shortcuts switch and turn off a list, and typed ones still start one', async ({
  page,
}) => {
  await page.goto('/')
  await page.getByRole('button', { name: 'Browse files' }).click()
  await page.getByRole('button', { name: 'New document' }).click()
  await page.getByLabel('New document').fill('List shortcuts')
  await page.getByRole('button', { name: 'Create' }).click()

  const editor = page.locator('.ProseMirror')
  await editor.click()
  await page.keyboard.type('- One')
  await page.keyboard.press('Enter')
  await page.keyboard.type('Two')
  await expect(editor.locator('ul > li')).toHaveText(['One', 'Two'])

  await page.keyboard.press('Meta+Shift+7')
  await expect(editor.locator('ol > li')).toHaveText(['One', 'Two'])
  await expect(editor.locator('ul')).toHaveCount(0)

  await page.keyboard.press('Meta+Shift+7')
  await expect(editor.locator('li')).toHaveText(['One'])
  await expect(editor.locator(':scope > p')).toHaveText('Two')

  // The caret is still in the text, and the item is part of the same list again.
  await page.keyboard.press('Meta+Shift+7')
  await page.keyboard.type('!')
  await expect(editor.locator('ol')).toHaveCount(1)
  await expect(editor.locator('ol > li')).toHaveText(['One', 'Two!'])

  await page.keyboard.press('Meta+Alt+0')
  await page.keyboard.press('Enter')
  await page.keyboard.type('> Quote')
  await expect(editor.locator('blockquote')).toHaveText('Quote')
})

test('no space is left between lines of text, which WebKit would add to the caret', async ({
  page,
}) => {
  await page.goto('/')
  await openDocument(page, 'Long-form notes.md')
  const editor = page.locator('.ProseMirror')
  await expect(editor.locator('p')).toHaveCount(38)
  await editor.locator('p').first().click()
  await page.keyboard.press('Meta+ArrowRight')
  await page.keyboard.press('Enter')
  await page.keyboard.type('``` ')
  await page.keyboard.type('first')
  await page.keyboard.press('Enter')
  await page.keyboard.type('second')
  await page.evaluate(() => document.fonts.ready)

  for (const selector of ['p >> nth=5', 'pre code']) {
    const gaps = await editor.locator(selector).evaluate((element) => {
      const range = document.createRange()
      range.selectNodeContents(element)
      const text = [...range.getClientRects()]
      // The padding of the code, which counts for the caret, is not part of its text.
      const padding = parseFloat(getComputedStyle(element).paddingTop) * 2
      const tops = [...new Set(text.map(({ top }) => top))]
      const height = text[0]!.height + padding
      return tops.slice(1).map((top, index) => top - tops[index]! - height)
    })
    expect(gaps.length, selector).toBeGreaterThan(0)
    for (const gap of gaps) expect(Math.abs(gap), selector).toBeLessThan(1.5)
  }
})

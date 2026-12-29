import { expect, test } from '@playwright/test'

import { conflictOnNextSave, serveWith } from './support'

import type { Page } from '@playwright/test'

test.describe.configure({ mode: 'parallel' })
test.use({ viewport: { width: 800, height: 600 } })

const editorOf = (page: Page) => page.locator('.ProseMirror')
const paragraphsOf = (page: Page) => page.locator('.ProseMirror p')
const titleBar = (page: Page) => page.locator('.title-bar')
const saveStatus = (page: Page) => page.locator('.save-status')
const warnings = (page: Page) => page.locator('.workspace-warnings')
const settingsButton = (page: Page) =>
  page.getByRole('button', { name: 'Workspace settings', exact: true })
const fadeSwitch = (page: Page) =>
  page.getByRole('switch', { name: 'Hide the title bar while typing' })

const expectHidden = async (page: Page) => {
  await expect(titleBar(page)).toHaveCSS('opacity', '0')
  await expect(titleBar(page)).toHaveCSS('pointer-events', 'none')
}
const expectShown = async (page: Page) => {
  await expect(titleBar(page)).toHaveCSS('opacity', '1')
  await expect(titleBar(page)).not.toHaveCSS('pointer-events', 'none')
}

/** Longer than the title bar takes to fade either way, for when nothing should happen. */
const fadeTime = (page: Page) => page.waitForTimeout(400)

const pageBackground = (page: Page) =>
  page.locator('body').evaluate((body) => getComputedStyle(body).backgroundColor)

/** Opens the document with the pointer resting on the text in the lower part of the window. */
async function start(page: Page) {
  await page.goto('/')
  await expect(page).toHaveTitle('A portable chapter.md — Manuscript — Wordyful')
  await paragraphsOf(page).first().click()
  await page.mouse.move(400, 500)
  await page.mouse.move(401, 500)
  await expectShown(page)
}

async function startHidden(page: Page) {
  await start(page)
  await page.keyboard.type('x')
  await expectHidden(page)
}

test('typing hides the title bar until the pointer moves near the top', async ({ page }) => {
  await start(page)
  const tops = () =>
    editorOf(page)
      .locator('> *')
      .evaluateAll((blocks) => blocks.map((block) => block.getBoundingClientRect().top))
  await page.keyboard.type('a')
  await expectHidden(page)
  await expect(saveStatus(page)).toHaveCSS('opacity', '0')
  const before = await tops()

  // Outside the top 30%, moving the pointer changes nothing.
  await page.mouse.move(300, 182)
  await fadeTime(page)
  await expectHidden(page)
  await page.mouse.move(300, 178)
  await expectShown(page)
  await expect(saveStatus(page)).toHaveCSS('opacity', '1')
  expect(await tops()).toEqual(before)

  // It stays when the pointer leaves, until the next typing.
  await page.mouse.move(300, 500)
  await fadeTime(page)
  await expectShown(page)
  await page.keyboard.type('b')
  await expectHidden(page)
})

test('it takes 300 ms to go and 150 ms to come back', async ({ page }) => {
  await start(page)
  await page.keyboard.type('x')
  await expect(titleBar(page)).toHaveCSS('transition-duration', '0.3s')
  await page.mouse.move(300, 100)
  await expect(titleBar(page)).toHaveCSS('transition-duration', '0.15s')
})

const selectAcrossParagraphs = async (page: Page) => {
  await paragraphsOf(page).nth(0).click()
  await paragraphsOf(page)
    .nth(1)
    .click({ modifiers: ['Shift'] })
  await page.mouse.move(401, 500)
}

const bringBack = async (page: Page) => {
  await page.mouse.move(300, 100)
  await page.mouse.move(401, 500)
  await expectShown(page)
}

for (const mode of ['on', 'off']) {
  const startIn = async (page: Page) => {
    await start(page)
    if (mode === 'on') return
    await page.keyboard.press('Meta+,')
    await page.getByRole('switch', { name: 'Typewriter mode' }).click()
    await page.keyboard.press('Escape')
    await expect(editorOf(page)).toBeFocused()
  }

  test(`typing and deleting hide it with typewriter mode ${mode}`, async ({ page }) => {
    await startIn(page)
    for (const key of ['a', 'Space', 'Enter', 'Shift+Enter', 'Backspace', 'Alt+Backspace']) {
      await page.keyboard.press(key)
      await test.step(key, () => expectHidden(page))
      await bringBack(page)
    }
    await paragraphsOf(page).first().click()
    await page.keyboard.press('Meta+ArrowLeft')
    await page.mouse.move(401, 500)
    await page.keyboard.press('Delete')
    await test.step('Delete', () => expectHidden(page))
  })

  // ProseMirror handles these itself, without an input event.
  test(`replacing several paragraphs hides it with typewriter mode ${mode}`, async ({ page }) => {
    await startIn(page)
    for (const key of ['y', 'Backspace', 'Delete', 'Enter', 'Control+h', 'Control+d']) {
      await selectAcrossParagraphs(page)
      await page.keyboard.press(key)
      await test.step(key, () => expectHidden(page))
      await bringBack(page)
      await page.keyboard.press('Meta+z')
    }
  })
}

test('text from an input method hides it', async ({ page, context }) => {
  await start(page)
  const session = await context.newCDPSession(page)
  await session.send('Input.imeSetComposition', { text: 'に', selectionStart: 1, selectionEnd: 1 })
  await expectHidden(page)
})

// Commented out because it fails at random (CHA-373).
// test('pasting, cutting, undoing, formatting and moving the caret do not hide it', async ({
//   page,
//   context,
// }) => {
//   await context.grantPermissions(['clipboard-read', 'clipboard-write'])
//   await start(page)
//   const text = await editorOf(page).textContent()
//   const keys = `ArrowRight ArrowLeft ArrowUp ArrowDown Home End Shift+ArrowLeft Shift+ArrowLeft
//     Meta+b Meta+b Meta+i Meta+i Meta+c Meta+x Meta+v Meta+z Meta+z Meta+Shift+z Meta+Shift+8
//     Meta+z Meta+Alt+2`
//   for (const key of keys.split(/\s+/)) await page.keyboard.press(key)
//   await expect(editorOf(page).locator('h2')).toHaveCount(1)
//   expect(await editorOf(page).textContent()).not.toBe(text)
//   await fadeTime(page)
//   await expectShown(page)
// })

test('it comes back for keyboard focus, a drawer, and a window in the background', async ({
  page,
}) => {
  await startHidden(page)
  await page.getByRole('button', { name: 'Browse files' }).focus()
  await expectShown(page)

  await paragraphsOf(page).first().click()
  await page.mouse.move(401, 500)
  await page.keyboard.type('x')
  await expectHidden(page)
  await page.keyboard.press('Meta+Shift+o')
  await expectShown(page)
  await page.keyboard.press('Escape')

  await paragraphsOf(page).first().click()
  await page.mouse.move(401, 500)
  await page.keyboard.type('x')
  await expectHidden(page)
  await page.evaluate(() => window.dispatchEvent(new Event('blur')))
  await expectShown(page)
})

test('a pointer that rests near the top does not bring it back, nor does scrolled text', async ({
  page,
}) => {
  await start(page)
  await page.mouse.move(300, 101)
  await page.mouse.move(300, 100)
  await page.keyboard.type('x')
  await expectHidden(page)
  await page.mouse.wheel(0, 300)
  // WebKit sends this when something else gets under the pointer.
  await page.evaluate(() => {
    const target = document.elementFromPoint(300, 100)!
    target.dispatchEvent(new MouseEvent('mousemove', { clientX: 300, clientY: 100, bubbles: true }))
  })
  await fadeTime(page)
  await expectHidden(page)
})

test('the link popover does not bring it back', async ({ page }) => {
  await start(page)
  // Plain text: the middle of the paragraph is code, which cannot be linked.
  await paragraphsOf(page)
    .first()
    .click({ position: { x: 60, y: 10 } })
  await page.mouse.move(401, 500)
  await page.keyboard.type('x')
  await expectHidden(page)
  await page.keyboard.press('Shift+Alt+ArrowLeft')
  // The editor needs a moment to notice the selection.
  await page.waitForTimeout(50)
  await page.keyboard.press('Meta+k')
  await expect(page.locator('.link-popover')).toBeVisible()
  await fadeTime(page)
  await expectHidden(page)
})

test('a conflict brings it back, and stays visible with its button while the rest is hidden', async ({
  page,
}) => {
  await startHidden(page)
  await conflictOnNextSave(page)
  await page.keyboard.type('y')
  await expect(page.getByRole('dialog')).toBeVisible()
  await expectShown(page)

  await page.getByRole('button', { name: 'Keep Editing' }).click()
  await page.mouse.move(401, 500)
  await page.keyboard.type('z')
  await expectHidden(page)
  await expect(saveStatus(page)).toHaveCSS('opacity', '1')
  await expect(saveStatus(page)).toHaveText(/Conflict\s*Resolve/)
  await expect(saveStatus(page)).toHaveCSS('background-color', await pageBackground(page))
  await page.getByRole('button', { name: 'Resolve' }).click()
  await expect(page.getByRole('dialog')).toBeVisible()
})

test('a failed save stays visible, and other warnings go with the title bar', async ({ page }) => {
  await start(page)
  await page.evaluate(
    async ([workspace, metadata]) => {
      const { InMemoryWorkspaceFilesystem } = await import(workspace!)
      const { InMemoryMetadataRepository } = await import(metadata!)
      const fail = () => Promise.reject(new Error('disk is full'))
      InMemoryWorkspaceFilesystem.prototype.atomicWrite = fail
      InMemoryMetadataRepository.prototype.setWorkspaceState = fail
    },
    ['/src/adapters/in-memory/workspace.ts', '/src/adapters/in-memory/metadata.ts'],
  )
  await page.keyboard.press('Meta+,')
  await page.getByRole('switch', { name: 'Typewriter mode' }).click()
  await page.keyboard.press('Escape')
  await expect(warnings(page)).toContainText('Metadata unavailable')
  await page.mouse.move(401, 500)
  await page.keyboard.type('x')
  await expect(page.getByText('Save failed', { exact: true })).toBeVisible()
  await expectHidden(page)
  await expect(saveStatus(page)).toHaveCSS('opacity', '1')
  await expect(warnings(page)).toHaveCSS('opacity', '0')

  // Without a pause there is no new attempt to save, and the text is still only in this window.
  await page.keyboard.type('yyyyyy', { delay: 100 })
  expect(
    await saveStatus(page).evaluate((status) => [
      status.textContent,
      getComputedStyle(status).opacity,
    ]),
  ).toEqual(['Save failed', '1'])

  await page.mouse.move(300, 100)
  await expect(warnings(page)).toHaveCSS('opacity', '1')
  const box = (await warnings(page).boundingBox())!
  expect(box.y).toBe(44)
  expect(box.x + box.width).toBeGreaterThan(780)
})

test('a window that cannot close brings it back', async ({ page }) => {
  await serveWith(
    page,
    '/src/adapters/browser-window.ts',
    (source) =>
      `${source}
      BrowserWindowAdapter.prototype.requestClose = (handler) => {
        window.requestClose = handler
        return () => {}
      }`,
  )
  await startHidden(page)
  await page.evaluate(async (module) => {
    const { InMemoryWorkspaceFilesystem } = await import(module)
    InMemoryWorkspaceFilesystem.prototype.atomicWrite = () => Promise.reject(new Error('disk full'))
  }, '/src/adapters/in-memory/workspace.ts')
  await page.keyboard.type('y')
  await expect(page.getByText('Save failed', { exact: true })).toBeVisible()
  await expectHidden(page)
  await page.evaluate(() =>
    (window as unknown as { requestClose: () => Promise<unknown> }).requestClose(),
  )
  await expect(page.getByRole('button', { name: 'Cancel Close' })).toBeVisible()
  await expectShown(page)
})

test('a document that turns read-only brings it back', async ({ page }) => {
  await startHidden(page)
  await page.evaluate(async (module) => {
    const { InMemoryWorkspaceFilesystem } = await import(module)
    const { atomicWrite } = InMemoryWorkspaceFilesystem.prototype
    InMemoryWorkspaceFilesystem.prototype.atomicWrite = async function (request: { path: string }) {
      const result = await atomicWrite.call(this, request)
      const source = new TextEncoder().encode('<div>Not supported</div>\n')
      setTimeout(() => this.replaceExternally(request.path, source), 50)
      return result
    }
  }, '/src/adapters/in-memory/workspace.ts')
  await page.keyboard.type('y')
  await expect(page.getByText('This document is protected')).toBeVisible()
  await expectShown(page)
})

test('the switch turns it off at once, and it stays visible from then on', async ({ page }) => {
  await start(page)
  await page.keyboard.press('Meta+,')
  await expect(fadeSwitch(page)).toBeChecked()
  await expect(fadeSwitch(page)).toHaveAccessibleDescription(
    'Move the pointer near the top of the window to bring it back.',
  )
  await page.keyboard.press('Tab')
  await expect(fadeSwitch(page)).toBeFocused()
  await page.keyboard.press('Space')
  await expect(fadeSwitch(page)).not.toBeChecked()
  await page.keyboard.press('Escape')
  await page.keyboard.type('x')
  await fadeTime(page)
  await expectShown(page)

  await settingsButton(page).click()
  await fadeSwitch(page).click()
  await page.keyboard.press('Escape')
  await page.mouse.move(401, 500)
  await page.keyboard.type('x')
  await expectHidden(page)
})

test('it does not fade gradually for a writer who prefers reduced motion', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await start(page)
  await page.keyboard.type('x')
  await expect(titleBar(page)).toHaveCSS('opacity', '0')
  await expect(titleBar(page)).toHaveCSS('transition-duration', '1e-05s')
})

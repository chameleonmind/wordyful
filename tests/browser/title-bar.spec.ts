import { expect, test } from '@playwright/test'

import { conflictOnNextSave, openDocumentsScreen, serveWith } from './support'

import type { Page } from '@playwright/test'

test.describe.configure({ mode: 'parallel' })
test.use({ viewport: { width: 800, height: 600 } })

const editorOf = (page: Page) => page.locator('.ProseMirror')
const titleBar = (page: Page) => page.locator('.title-bar')
const nameOf = (page: Page) => page.locator('.title-bar-name')
const saveStatus = (page: Page) => page.locator('.save-status')
const sidebarButton = (page: Page) => page.getByRole('button', { name: 'Sidebar', exact: true })
const documentsButton = (page: Page) => page.getByRole('button', { name: 'Documents', exact: true })
const settingsButton = (page: Page) =>
  page.getByRole('button', { name: 'Workspace settings', exact: true })

async function start(page: Page) {
  await page.goto('/')
  await expect(page).toHaveTitle('A portable chapter — Manuscript — Wordyful')
}

/** Changes the open document on disk while it has unsaved text, and leaves the conflict open. */
async function causeConflict(page: Page) {
  await conflictOnNextSave(page)
  await editorOf(page).click()
  await page.keyboard.type('x')
  await page.getByRole('button', { name: 'Keep Editing' }).click({ timeout: 5_000 })
  await expect(page.getByText('Conflict', { exact: true })).toBeVisible()
}

test('the title bar holds the buttons, the document name and the save status', async ({ page }) => {
  await start(page)
  expect(await titleBar(page).boundingBox()).toEqual({ x: 0, y: 0, width: 800, height: 44 })
  await expect(nameOf(page)).toHaveText('A portable chapter')
  await expect(nameOf(page)).toHaveAttribute('title', 'Manuscript')
  await expect(saveStatus(page)).toHaveText('Saved')
  for (const button of [sidebarButton(page), documentsButton(page), settingsButton(page)])
    await expect(button).toHaveText('')

  const middle = async (locator: ReturnType<typeof titleBar>) => {
    const { x, y, width, height } = (await locator.boundingBox())!
    return { x: x + width / 2, y: y + height / 2 }
  }
  const [sidebar, documents, settings, name, status] = [
    await middle(sidebarButton(page)),
    await middle(documentsButton(page)),
    await middle(settingsButton(page)),
    await middle(nameOf(page)),
    await middle(saveStatus(page)),
  ]
  for (const { y } of [sidebar, documents, settings, name, status]) expect(y).toBeCloseTo(22, 0)
  expect(sidebar.x).toBeLessThan(documents.x)
  expect(documents.x).toBeLessThan(settings.x)
  expect(settings.x).toBeLessThan(120)
  expect(name.x).toBeCloseTo(400, 0)
  expect(status.x).toBeGreaterThan(720)
  // Showing it does not wait for the pointer any more.
  await expect(settingsButton(page)).toHaveCSS('opacity', '1')
})

test('without an open document the title bar shows the workspace name', async ({ page }) => {
  await start(page)
  await openDocumentsScreen(page)
  await page.getByRole('button', { name: 'Actions for “A portable chapter”' }).click()
  await page.getByRole('menuitem', { name: 'Move to Trash' }).click()
  await page.getByRole('button', { name: 'Move to Trash' }).click()
  await expect(page).toHaveTitle('Manuscript — Wordyful')
  await expect(nameOf(page)).toHaveText('Manuscript')
  await expect(saveStatus(page)).toBeHidden()
})

test('the title bar is empty on the welcome screen', async ({ page }) => {
  await serveWith(page, '/src/application/runtime.ts', (source) =>
    source.replace('autoOpen: true', 'autoOpen: false'),
  )
  await page.goto('/')
  await expect(page.getByRole('button', { name: 'Open Workspace', exact: true })).toBeVisible()
  await expect(titleBar(page)).toHaveText('')
  expect((await titleBar(page).boundingBox())!.height).toBe(44)
  const logo = page.locator('.welcome-mark')
  await page.setViewportSize({ width: 640, height: 300 })
  expect((await logo.boundingBox())!.y).toBeGreaterThan(44)
  await expect(titleBar(page).getByRole('button')).toHaveCount(0)
  await expect(page.getByText('Saved', { exact: true })).toHaveCount(0)
})

test('a long name is cut off and stays in the middle, also beside a conflict', async ({ page }) => {
  const name = 'A chapter with a name that goes on '.repeat(4).trim()
  await serveWith(page, '/src/application/runtime.ts', (source) =>
    source.replace(/A portable chapter\.md/g, `${name}.md`),
  )
  await page.setViewportSize({ width: 640, height: 480 })
  await page.goto('/')
  await expect(nameOf(page)).toHaveText(name)
  await expect(page).toHaveTitle(/Wordyful$/)
  await causeConflict(page)

  const box = (await nameOf(page).boundingBox())!
  const settings = (await settingsButton(page).boundingBox())!
  const status = (await saveStatus(page).boundingBox())!
  expect(box.x + box.width / 2).toBeCloseTo(320, 0)
  expect(box.x).toBeGreaterThan(settings.x + settings.width)
  expect(box.x + box.width).toBeLessThan(status.x)
  expect(box.width).toBeGreaterThan(230)
  await expect(nameOf(page)).toHaveCSS('text-overflow', 'ellipsis')
  await expect(page.getByRole('button', { name: 'Resolve' })).toBeInViewport({ ratio: 1 })
})

/** Stands in for the macOS window: it draws its buttons over the page, and notes every request. */
async function startInMacWindow(page: Page) {
  const macWindow = `
    const note = (request) => (window.requests ??= []).push(request)
    Object.assign(BrowserWindowAdapter.prototype, {
      onControlsInTitleBar(handler) {
        window.setControlsInTitleBar = handler
        handler(true)
        return () => {}
      },
      setControlsVisible: async (visible, ms) => note(visible + ' ' + ms),
      startDragging: async () => note('drag'),
    })`
  await serveWith(page, '/src/adapters/browser-window.ts', (source) => source + macWindow)
  await start(page)
}

type MacWindow = Window & {
  requests: string[]
  setControlsInTitleBar: (inTitleBar: boolean) => void
}
const requests = (page: Page) =>
  page.evaluate(() => (window as unknown as MacWindow).requests.splice(0))
const setControlsInTitleBar = (page: Page, inTitleBar: boolean) =>
  page.evaluate(
    (value) => (window as unknown as MacWindow).setControlsInTitleBar(value),
    inTitleBar,
  )
const left = async (locator: ReturnType<typeof titleBar>) => (await locator.boundingBox())!.x

test('the macOS buttons fade with the title bar and have room beside its own', async ({ page }) => {
  await startInMacWindow(page)
  expect(await left(sidebarButton(page))).toBeGreaterThan(76)
  await requests(page)

  await editorOf(page).click()
  await page.keyboard.type('x')
  await expect.poll(() => requests(page)).toEqual(['false 300'])
  await page.mouse.move(300, 90, { steps: 2 })
  await expect.poll(() => requests(page)).toEqual(['true 150'])

  await sidebarButton(page).click()
  expect(await left(page.locator('#workspace-sidebar .workspace-identity'))).toBeGreaterThan(76)
  await page.keyboard.press('Meta+,')
  expect(await left(page.locator('#workspace-settings h2'))).toBeGreaterThan(76)
})

test('in full screen the macOS buttons are left alone, and their room is not kept', async ({
  page,
}) => {
  await startInMacWindow(page)
  await editorOf(page).click()
  await page.keyboard.type('x')
  await expect.poll(async () => (await requests(page)).at(-1)).toBe('false 300')

  // They were hidden when the window entered full screen, so macOS could not show them there.
  await setControlsInTitleBar(page, false)
  await expect.poll(async () => (await requests(page)).at(-1)).toMatch(/^true/)
  await page.mouse.move(300, 90, { steps: 2 })
  await expect(titleBar(page)).toHaveCSS('opacity', '1')
  expect(await left(sidebarButton(page))).toBeLessThan(20)
  await requests(page)
  await page.keyboard.type('x')
  await expect(titleBar(page)).toHaveCSS('opacity', '0')
  expect(await requests(page)).toEqual([])

  await setControlsInTitleBar(page, true)
  await expect.poll(async () => (await requests(page)).at(-1)).toMatch(/^false/)
})

test('the macOS buttons do not fade gradually with reduced motion', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await startInMacWindow(page)
  await requests(page)
  await editorOf(page).click()
  await page.keyboard.type('x')
  await expect.poll(() => requests(page)).toEqual(['false 0'])
})

test('Tauri moves the window by the title bar and by the top of a drawer', async ({ page }) => {
  await start(page)
  for (const region of [titleBar(page), saveStatus(page)])
    await expect(region).toHaveAttribute('data-tauri-drag-region', 'deep')
  await sidebarButton(page).click()
  await expect(page.locator('#workspace-sidebar .drawer-heading')).toHaveAttribute(
    'data-tauri-drag-region',
    'deep',
  )
  await page.keyboard.press('Meta+,')
  await expect(page.locator('#workspace-settings .drawer-heading')).toHaveAttribute(
    'data-tauri-drag-region',
    'deep',
  )
})

test('beside an open drawer, dragging moves the window and a click closes the drawer', async ({
  page,
}) => {
  await startInMacWindow(page)
  await sidebarButton(page).click()
  const drawer = page.locator('#workspace-sidebar')
  await expect(drawer).toBeVisible()
  await requests(page)

  await page.mouse.move(600, 20)
  await page.mouse.down()
  expect(await requests(page)).toEqual([])
  await page.mouse.move(610, 25, { steps: 5 })
  expect(await requests(page)).toEqual(['drag'])
  await page.mouse.up()
  await expect(drawer).toBeVisible()

  // Below the title bar it does not move the window.
  await page.mouse.move(600, 200)
  await page.mouse.down()
  await page.mouse.move(610, 205, { steps: 5 })
  expect(await requests(page)).toEqual([])
  await page.mouse.up()
  await expect(drawer).toHaveCount(0)

  await sidebarButton(page).click()
  await expect(drawer).toBeVisible()
  await page.mouse.click(600, 20)
  await expect(drawer).toHaveCount(0)
})

test('behind an open dialog, dragging the title bar moves the window', async ({ page }) => {
  await startInMacWindow(page)
  await causeConflict(page)
  await page.getByRole('button', { name: 'Resolve' }).click()
  const dialog = page.getByRole('dialog')
  await expect(dialog).toBeVisible()
  await requests(page)

  await page.mouse.move(600, 20)
  await page.mouse.down()
  await page.mouse.move(610, 25, { steps: 5 })
  expect(await requests(page)).toEqual(['drag'])
  await page.mouse.up()
  const box = (await dialog.boundingBox())!
  await page.mouse.move(box.x + 10, box.y + 10)
  await page.mouse.down()
  await page.mouse.move(box.x + 30, 20, { steps: 5 })
  await page.mouse.up()
  expect(await requests(page)).toEqual([])
  await expect(dialog).toBeVisible()
})

test('a click on the title bar leaves the caret in the text', async ({ page }) => {
  await start(page)
  await editorOf(page).click()
  await nameOf(page).click()
  await expect(editorOf(page)).toBeFocused()
  await nameOf(page).dblclick()
  await expect(editorOf(page)).toBeFocused()
})

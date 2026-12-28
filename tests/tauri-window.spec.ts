import { clearMocks, mockIPC, mockWindows } from '@tauri-apps/api/mocks'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { TauriWindowAdapter } from '../src/adapters/tauri/window'

beforeEach(() => mockWindows('main'))
afterEach(() => clearMocks())

// Only the IPC call is faked, so these run against the events Tauri's own API emits.
describe('TauriWindowAdapter openWorkspaceWindow', () => {
  it('resolves only once the window has been created', async () => {
    let finish = () => {}
    const create = vi.fn(() => new Promise<void>((resolve) => (finish = resolve)))
    mockIPC((command) => {
      if (command === 'plugin:webview|create_webview_window') return create()
      throw new Error(`Unexpected command ${command}`)
    })
    const opened = vi.fn()
    const opening = new TauriWindowAdapter().openWorkspaceWindow().then(opened)

    await vi.waitFor(() => expect(create).toHaveBeenCalledOnce())
    await new Promise((resolve) => setTimeout(resolve))
    expect(opened).not.toHaveBeenCalled()

    finish()
    await opening
    expect(opened).toHaveBeenCalledOnce()
  })

  it('rejects with an AppError when the window cannot be created', async () => {
    const reason = 'webview.create_webview_window not allowed'
    // Tauri rejects a refused command with a plain string.
    mockIPC(() => Promise.reject(reason))

    await expect(new TauriWindowAdapter().openWorkspaceWindow()).rejects.toEqual({
      code: 'PLATFORM_UNAVAILABLE',
      message: 'A new window could not be opened.',
      detail: reason,
    })
  })
})

describe('TauriWindowAdapter openedAtLaunch', () => {
  it('is true only for the window the app starts with', async () => {
    expect(new TauriWindowAdapter().openedAtLaunch).toBe(true)

    let label = ''
    mockIPC((_, args) => {
      label = (args as { options: { label: string } }).options.label
    })
    await new TauriWindowAdapter().openWorkspaceWindow()
    mockWindows(label)
    expect(new TauriWindowAdapter().openedAtLaunch).toBe(false)
  })
})

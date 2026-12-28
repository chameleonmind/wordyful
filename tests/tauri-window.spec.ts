import { clearMocks, mockIPC, mockWindows } from '@tauri-apps/api/mocks'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { TauriWindowAdapter } from '../src/adapters/tauri/window'

import type { Channel } from '@tauri-apps/api/core'
import type { CloseDecision } from '../src/domain/contracts'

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

describe('TauriWindowAdapter requestClose', () => {
  /** Fakes Rust's side of quitting. `quit` asks the page, `answer` gets what it answers. */
  function mockQuit() {
    const answer = vi.fn()
    let onQuit: Channel<null> | undefined
    mockIPC((command, args) => {
      if (command === 'register_quit_handler') onQuit = (args as { onQuit: Channel<null> }).onQuit
      if (command === 'answer_quit') answer(args)
    })
    let index = 0
    const quit = () => {
      const { __TAURI_INTERNALS__: internals } = window as unknown as {
        __TAURI_INTERNALS__: { runCallback: (id: number, message: object) => void }
      }
      internals.runCallback(onQuit!.id, { index: index++, message: null })
    }
    return { quit, answer }
  }

  it('lets the app quit only once the handler has allowed it', async () => {
    const { quit, answer } = mockQuit()
    let decide: (decision: CloseDecision) => void = () => {}
    const handler = vi.fn(() => new Promise<CloseDecision>((resolve) => (decide = resolve)))
    new TauriWindowAdapter().requestClose(handler)

    quit()
    await vi.waitFor(() => expect(handler).toHaveBeenCalledOnce())
    await new Promise((resolve) => setTimeout(resolve))
    expect(answer).not.toHaveBeenCalled()

    decide('close')
    await vi.waitFor(() => expect(answer).toHaveBeenCalledExactlyOnceWith({ saved: true }))
  })

  it.each([
    { outcome: 'cancels', handler: () => Promise.resolve<CloseDecision>('cancel') },
    { outcome: 'fails', handler: () => Promise.reject(new Error('The save broke.')) },
  ])('keeps the app open when the handler $outcome', async ({ handler }) => {
    const { quit, answer } = mockQuit()
    new TauriWindowAdapter().requestClose(handler)

    quit()
    await vi.waitFor(() => expect(answer).toHaveBeenCalledExactlyOnceWith({ saved: false }))
  })

  it('does not keep the app open once nothing handles closing', async () => {
    const { quit, answer } = mockQuit()
    const handler = vi.fn(() => Promise.resolve<CloseDecision>('cancel'))
    new TauriWindowAdapter().requestClose(handler)()

    quit()
    await vi.waitFor(() => expect(answer).toHaveBeenCalledExactlyOnceWith({ saved: true }))
    expect(handler).not.toHaveBeenCalled()
  })
})

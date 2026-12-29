import { emit } from '@tauri-apps/api/event'
import { clearMocks, mockIPC, mockWindows } from '@tauri-apps/api/mocks'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import config from '../src-tauri/tauri.conf.json'
import { TauriWindowAdapter } from '../src/adapters/tauri/window'

import type { Channel } from '@tauri-apps/api/core'
import type { CloseDecision } from '../src/domain/contracts'

beforeEach(() => mockWindows('main'))
afterEach(() => {
  clearMocks()
  vi.restoreAllMocks()
})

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

  it('gives the window the same title bar as the first one', async () => {
    let options: Record<string, unknown> = {}
    mockIPC((_, args) => {
      options = (args as { options: Record<string, unknown> }).options
    })
    await new TauriWindowAdapter().openWorkspaceWindow()

    // The size, the title bar and the place of the macOS buttons. The title changes at once.
    const { title, titleBarStyle, ...first } = config.app.windows[0]!
    expect(options).toMatchObject(first)
    expect(options.titleBarStyle).toBe(titleBarStyle.toLowerCase())
    expect(titleBarStyle).toBe('Overlay')
    expect(title).toBeTruthy()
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

describe('TauriWindowAdapter window controls', () => {
  function mockSystem(name: string, fullScreen = false) {
    vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(`Mozilla/5.0 (${name}) AppleWebKit`)
    const system = { fullScreen }
    mockIPC(
      (command) => {
        if (command === 'plugin:window|is_fullscreen') return system.fullScreen
      },
      { shouldMockEvents: true },
    )
    return system
  }
  const resize = () => emit('tauri://resize', { width: 800, height: 600 })

  it('says that macOS draws them over the page, except in full screen', async () => {
    const system = mockSystem('Macintosh; Intel Mac OS X 10_15_7')
    const handler = vi.fn()
    const stop = new TauriWindowAdapter().onControlsInTitleBar(handler)
    await vi.waitFor(() => expect(handler.mock.calls).toEqual([[true]]))

    system.fullScreen = true
    await resize()
    await vi.waitFor(() => expect(handler.mock.calls).toEqual([[true], [false]]))
    // Another size in full screen is no news.
    await resize()
    system.fullScreen = false
    await resize()
    await vi.waitFor(() => expect(handler.mock.calls).toEqual([[true], [false], [true]]))

    stop()
    system.fullScreen = true
    await resize()
    await new Promise((resolve) => setTimeout(resolve))
    expect(handler).toHaveBeenCalledTimes(3)
  })

  it('knows a window that starts in full screen', async () => {
    mockSystem('Macintosh; Intel Mac OS X 10_15_7', true)
    const handler = vi.fn()
    new TauriWindowAdapter().onControlsInTitleBar(handler)
    await vi.waitFor(() => expect(handler.mock.calls).toEqual([[false]]))
  })

  it('leaves them to the native title bar on other systems', async () => {
    mockSystem('Windows NT 10.0; Win64; x64')
    const handler = vi.fn()
    new TauriWindowAdapter().onControlsInTitleBar(handler)
    await resize()
    await new Promise((resolve) => setTimeout(resolve))
    expect(handler.mock.calls).toEqual([[false]])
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

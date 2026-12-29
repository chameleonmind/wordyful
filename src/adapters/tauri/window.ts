import { Channel, invoke } from '@tauri-apps/api/core'
import { LogicalPosition } from '@tauri-apps/api/dpi'
import { getCurrentWindow } from '@tauri-apps/api/window'
import { WebviewWindow } from '@tauri-apps/api/webviewWindow'

import type { UnlistenFn } from '@tauri-apps/api/event'
import type { AppError, CloseDecision, WindowAdapter } from '../../domain/contracts'

/** Also stops a listener that is still being registered. */
const stop = (listening: Promise<UnlistenFn>) => void listening.then((unlisten) => unlisten())

export class TauriWindowAdapter implements WindowAdapter {
  private readonly window = getCurrentWindow()
  /** False in a window that `openWorkspaceWindow` made. "main" is the one Tauri starts with. */
  readonly openedAtLaunch = this.window.label === 'main'
  private allowClose = false

  async openWorkspaceWindow(): Promise<void> {
    const label = `workspace-${crypto.randomUUID()}`
    // The same as in `tauri.conf.json`, which has the first window.
    const created = new WebviewWindow(label, {
      url: '/',
      title: 'Wordyful',
      width: 800,
      height: 600,
      minWidth: 640,
      minHeight: 480,
      titleBarStyle: 'overlay',
      hiddenTitle: true,
      trafficLightPosition: new LogicalPosition(16, 24),
    })
    // The constructor returns before the window exists; only these events tell how it went.
    await new Promise<void>((resolve, reject) => {
      void created.once('tauri://created', () => resolve())
      void created.once('tauri://error', ({ payload }) => {
        const error: AppError = {
          code: 'PLATFORM_UNAVAILABLE',
          message: 'A new window could not be opened.',
          detail: String(payload),
        }
        reject(error)
      })
    })
  }

  async setTitle(title: string): Promise<void> {
    await this.window.setTitle(title)
  }

  async close(): Promise<void> {
    this.allowClose = true
    await this.window.close()
  }

  async startDragging(): Promise<void> {
    await this.window.startDragging()
  }

  onControlsInTitleBar(handler: (inTitleBar: boolean) => void): () => void {
    if (!navigator.userAgent.includes('Macintosh')) {
      handler(false)
      return () => {}
    }
    let disposed = false
    let last: boolean | undefined
    // The window gets another size on entering and leaving full screen. There is no other event.
    const update = async () => {
      const inTitleBar = !(await this.window.isFullscreen())
      if (disposed || inTitleBar === last) return
      last = inTitleBar
      handler(inTitleBar)
    }
    void update()
    const listening = this.window.onResized(() => void update())
    return () => {
      disposed = true
      stop(listening)
    }
  }

  async setControlsVisible(visible: boolean, durationMs: number): Promise<void> {
    await invoke('set_window_controls_visible', { visible, durationMs })
  }

  onBlur(handler: () => void): () => void {
    let disposed = false
    const listening = this.window.onFocusChanged(({ payload }) => {
      if (!payload && !disposed) handler()
    })
    return () => {
      disposed = true
      stop(listening)
    }
  }

  requestClose(handler: () => Promise<CloseDecision>): () => void {
    let disposed = false
    const listening = this.window.onCloseRequested(async (event) => {
      if (this.allowClose || disposed) return
      event.preventDefault()
      if ((await handler()) === 'close') {
        this.allowClose = true
        await this.window.close()
      }
    })
    // Quitting the app closes no window, so Rust asks each page and waits for its answer.
    const onQuit = new Channel<null>(async () => {
      // It has to answer whatever happens, or the app could never quit.
      const decision =
        this.allowClose || disposed ? 'close' : await handler().catch((): CloseDecision => 'cancel')
      await invoke('answer_quit', { saved: decision === 'close' })
    })
    void invoke('register_quit_handler', { onQuit })
    return () => {
      disposed = true
      stop(listening)
    }
  }
}

import { Channel, invoke } from '@tauri-apps/api/core'
import { getCurrentWindow } from '@tauri-apps/api/window'
import { WebviewWindow } from '@tauri-apps/api/webviewWindow'

import type { AppError, CloseDecision, WindowAdapter } from '../../domain/contracts'

export class TauriWindowAdapter implements WindowAdapter {
  private readonly window = getCurrentWindow()
  /** False in a window that `openWorkspaceWindow` made. "main" is the one Tauri starts with. */
  readonly openedAtLaunch = this.window.label === 'main'
  private allowClose = false

  async openWorkspaceWindow(): Promise<void> {
    const label = `workspace-${crypto.randomUUID()}`
    const created = new WebviewWindow(label, {
      url: '/',
      title: 'Wordyful',
      width: 800,
      height: 600,
      minWidth: 640,
      minHeight: 480,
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

  onBlur(handler: () => void): () => void {
    let disposed = false
    let stop = () => {}
    void this.window
      .onFocusChanged(({ payload }) => {
        if (!payload && !disposed) handler()
      })
      .then((unlisten) => {
        if (disposed) unlisten()
        else stop = unlisten
      })
    return () => {
      disposed = true
      stop()
    }
  }

  requestClose(handler: () => Promise<CloseDecision>): () => void {
    let disposed = false
    let stop = () => {}
    void this.window
      .onCloseRequested(async (event) => {
        if (this.allowClose || disposed) return
        event.preventDefault()
        if ((await handler()) === 'close') {
          this.allowClose = true
          await this.window.close()
        }
      })
      .then((unlisten) => {
        if (disposed) unlisten()
        else stop = unlisten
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
      stop()
    }
  }
}

import { getCurrentWindow } from '@tauri-apps/api/window'
import { WebviewWindow } from '@tauri-apps/api/webviewWindow'

import type { CloseDecision, WindowAdapter } from '../../domain/contracts'

export class TauriWindowAdapter implements WindowAdapter {
  private readonly window = getCurrentWindow()
  private allowClose = false

  async openWorkspaceWindow(): Promise<void> {
    const label = `workspace-${crypto.randomUUID()}`
    new WebviewWindow(label, {
      url: '/',
      title: 'Wordyful',
      width: 800,
      height: 600,
      minWidth: 640,
      minHeight: 480,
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
    return () => {
      disposed = true
      stop()
    }
  }
}

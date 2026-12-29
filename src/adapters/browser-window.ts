import type { CloseDecision, WindowAdapter } from '../domain/contracts'

export class BrowserWindowAdapter implements WindowAdapter {
  async openWorkspaceWindow(): Promise<void> {}

  async setTitle(title: string): Promise<void> {
    document.title = title
  }

  async close(): Promise<void> {}

  async startDragging(): Promise<void> {}

  onControlsInTitleBar(handler: (inTitleBar: boolean) => void): () => void {
    handler(false)
    return () => {}
  }

  async setControlsVisible(): Promise<void> {}

  onBlur(handler: () => void): () => void {
    window.addEventListener('blur', handler)
    return () => window.removeEventListener('blur', handler)
  }

  requestClose(handler: () => Promise<CloseDecision>): () => void {
    void handler
    return () => {}
  }
}

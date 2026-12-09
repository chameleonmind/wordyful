import type { CloseDecision, WindowAdapter } from '../domain/contracts'

export class BrowserWindowAdapter implements WindowAdapter {
  async openWorkspaceWindow(): Promise<void> {}

  async setTitle(title: string): Promise<void> {
    document.title = title
  }

  async close(): Promise<void> {}

  onBlur(handler: () => void): () => void {
    window.addEventListener('blur', handler)
    return () => window.removeEventListener('blur', handler)
  }

  requestClose(handler: () => Promise<CloseDecision>): () => void {
    void handler
    return () => {}
  }
}

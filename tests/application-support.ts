import type { EditorPort, TextSelection, WindowAdapter } from '../src/domain/contracts'

export const selection: TextSelection = { anchor: 1, head: 1 }

export function stubEditor(): EditorPort {
  return {
    mount: async () => {},
    load: async () => {},
    serialize: () => ({ ok: true, markdown: '# Draft\n' }),
    endsInEmptyBlock: () => false,
    focus: () => {},
    getScrollTop: () => 0,
    restoreScrollTop: () => {},
    setTypewriterMode: () => {},
    getSelection: () => selection,
    getSelectionLines: () => undefined,
    acceptsCommands: () => true,
    setControlsFocused: () => {},
    runShortcut: () => false,
    commandState: () => 'inactive',
    unavailableReason: () => undefined,
    execute: () => ({ applied: false }),
    onChange: () => () => {},
    onTyping: () => () => {},
    onPointerSelection: () => () => {},
    onSelectionDone: () => () => {},
    onCommandStateChange: () => () => {},
    requestFormattingBar: () => false,
    onFormattingBarRequest: () => () => {},
    requestLink: () => false,
    onLinkRequest: () => () => {},
    cancelLinkRequest: () => {},
    getLinkCoordinates: () => undefined,
    destroy: async () => {},
  }
}

export function stubWindow(): WindowAdapter {
  return {
    openWorkspaceWindow: async () => {},
    setTitle: async () => {},
    close: async () => {},
    startDragging: async () => {},
    onControlsInTitleBar: () => () => {},
    setControlsVisible: async () => {},
    onBlur: () => () => {},
    requestClose: () => () => {},
  }
}

export const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

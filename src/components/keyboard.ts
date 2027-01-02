import { shortcutLabel } from '../domain/formatting'

export const onMac = /Mac/.test(navigator.platform)

export const documentsShortcut = shortcutLabel('Mod-Shift-o', onMac)
export const settingsShortcut = shortcutLabel('Mod-,', onMac)
/** Only on a Mac, where other apps have it too. */
export const sidebarShortcut = '⌃⌘S'

export function isSidebarShortcut(event: KeyboardEvent): boolean {
  const { metaKey, ctrlKey, shiftKey, altKey, keyCode } = event
  // The code is that of S on every keyboard layout.
  return onMac && metaKey && ctrlKey && !shiftKey && !altKey && keyCode === 83
}

/** Whether these are the keys for a new document, wherever the focus is. */
export function isNewDocumentShortcut(event: KeyboardEvent): boolean {
  const { metaKey, ctrlKey, shiftKey, altKey, keyCode } = event
  // On a Mac, Ctrl+N moves the caret down a line.
  const modifier = onMac ? metaKey && !ctrlKey : ctrlKey && !metaKey
  // The code is that of N on every keyboard layout.
  return modifier && !shiftKey && !altKey && keyCode === 78
}

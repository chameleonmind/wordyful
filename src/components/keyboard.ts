export const onMac = /Mac/.test(navigator.platform)

/** Whether these are the keys for a new document, wherever the focus is. */
export function isNewDocumentShortcut(event: KeyboardEvent): boolean {
  const { metaKey, ctrlKey, shiftKey, altKey, keyCode } = event
  // On a Mac, Ctrl+N moves the caret down a line.
  const modifier = onMac ? metaKey && !ctrlKey : ctrlKey && !metaKey
  // The code is that of N on every keyboard layout.
  return modifier && !shiftKey && !altKey && keyCode === 78
}

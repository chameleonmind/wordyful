const focusableSelector =
  'button:not(:disabled), [href], input:not(:disabled), select:not(:disabled)'

/** Keeps Tab and Shift+Tab cycling inside the dialog that received the keydown. */
export function trapDialogFocus(event: KeyboardEvent): void {
  if (event.key !== 'Tab') return
  const dialog = event.currentTarget as HTMLElement
  const controls = [...dialog.querySelectorAll<HTMLElement>(focusableSelector)]
  if (!controls.length) return
  const first = controls[0]!
  const last = controls[controls.length - 1]!
  if (event.shiftKey && document.activeElement === first) {
    event.preventDefault()
    last.focus()
  } else if (!event.shiftKey && document.activeElement === last) {
    event.preventDefault()
    first.focus()
  }
}

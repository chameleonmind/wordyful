/**
 * Moves the focus to the next or previous of these controls, and around at the ends. With the focus
 * on none of them, it goes to the first or the last one.
 */
export function moveFocus(controls: HTMLElement[], by: 1 | -1): void {
  const current = controls.indexOf(document.activeElement as HTMLElement)
  focusVisibly(controls[current + by] ?? controls[by === 1 ? 0 : controls.length - 1])
}

/** WebKit would leave out the focus ring after `Option+Tab`. */
export function focusVisibly(control: HTMLElement | null | undefined): void {
  control?.focus({ focusVisible: true })
}

import { describe, expect, it } from 'vitest'

import { isAtLineEnd, moveByKey } from '../src/adapters/milkdown/caret'

describe('the place of the caret at the end of a wrapped line', () => {
  // Three lines of 30 pixels. The position is between the second and the third one.
  const line = { top: 30, bottom: 60 }
  const nextLine = { top: 60 }

  it('is the end of the line after a key that goes there', () => {
    for (const key of [
      { key: 'ArrowRight', metaKey: true, ctrlKey: false },
      { key: 'e', metaKey: false, ctrlKey: true },
      { key: 'End', metaKey: false, ctrlKey: false },
    ])
      expect(isAtLineEnd(moveByKey(key, 30)!, line, nextLine)).toBe(true)
  })

  it('is the start of the next line after typing or moving by letters', () => {
    for (const key of ['a', 'e', 'ArrowRight', 'ArrowLeft', 'Backspace', 'Enter'])
      expect(
        isAtLineEnd(moveByKey({ key, metaKey: false, ctrlKey: false }, 30)!, line, nextLine),
      ).toBe(false)
  })

  it('is on the line that was clicked', () => {
    expect(isAtLineEnd({ by: 'pointer', y: 59 }, line, nextLine)).toBe(true)
    expect(isAtLineEnd({ by: 'pointer', y: 61 }, line, nextLine)).toBe(false)
  })

  it('is on the line next to the one an up or down arrow started from', () => {
    const arrow = (key: string, from: number) =>
      isAtLineEnd(moveByKey({ key, metaKey: false, ctrlKey: false }, from)!, line, nextLine)
    expect(arrow('ArrowDown', 0)).toBe(true)
    expect(arrow('ArrowDown', 30)).toBe(false)
    expect(arrow('ArrowUp', 60)).toBe(true)
    expect(arrow('ArrowUp', 90)).toBe(false)
  })

  it('does not change when only a modifier is pressed', () => {
    for (const key of ['Meta', 'Control', 'Shift', 'Alt'])
      expect(moveByKey({ key, metaKey: false, ctrlKey: false }, 0)).toBeUndefined()
  })
})

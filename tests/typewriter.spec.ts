import { describe, expect, it } from 'vitest'

import {
  calculateBoundaryPadding,
  calculateTypewriterTarget,
  clampTypewriterScroll,
  isTypewriterInsertion,
  isWithinTypewriterTolerance,
} from '../src/adapters/milkdown/typewriter'

describe('typewriter positioning math', () => {
  it('places the target at 42 percent of the scroll viewport', () => {
    expect(calculateTypewriterTarget(68, 800)).toBe(404)
  })

  it('treats two CSS pixels as aligned', () => {
    expect(isWithinTypewriterTolerance(2)).toBe(true)
    expect(isWithinTypewriterTolerance(-2)).toBe(true)
    expect(isWithinTypewriterTolerance(2.01)).toBe(false)
  })

  it('centers only for typed text and line insertion', () => {
    for (const inputType of [
      'insertText',
      'insertCompositionText',
      'insertReplacementText',
      'insertParagraph',
      'insertLineBreak',
    ]) {
      expect(isTypewriterInsertion(inputType)).toBe(true)
    }

    for (const inputType of [
      'deleteContentBackward',
      'deleteContentForward',
      'insertFromPaste',
      'insertFromDrop',
      'historyUndo',
      'historyRedo',
      'formatBold',
    ]) {
      expect(isTypewriterInsertion(inputType)).toBe(false)
    }
  })

  it('clamps adjustments to the real scroll range', () => {
    expect(clampTypewriterScroll(100, -150, 500)).toBe(0)
    expect(clampTypewriterScroll(100, 600, 500)).toBe(500)
    expect(clampTypewriterScroll(100, 25, 500)).toBe(125)
    expect(clampTypewriterScroll(100, 25, -10)).toBe(0)
  })

  it('adds only the boundary padding needed to reach the target', () => {
    expect(
      calculateBoundaryPadding({
        viewportHeight: 800,
        firstNaturalTop: 96,
        trailingAfterLast: 120,
      }),
    ).toEqual({ top: 240, bottom: 344 })

    expect(
      calculateBoundaryPadding({
        viewportHeight: 800,
        firstNaturalTop: 400,
        trailingAfterLast: 500,
      }),
    ).toEqual({ top: 0, bottom: 0 })
  })
})

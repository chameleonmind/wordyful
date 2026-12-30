import { describe, expect, it } from 'vitest'

import { Glide, glideDuration } from '../src/adapters/milkdown/glide'
import {
  calculateBoundaryPadding,
  calculateTypewriterTarget,
  clampTypewriterScroll,
  isTypewriterInsertion,
  isWithinTypewriterTolerance,
  restoredScrollTop,
  storedScrollTop,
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
      'insertFromComposition',
      'insertReplacementText',
      'insertParagraph',
      'insertLineBreak',
    ]) {
      expect(isTypewriterInsertion(inputType)).toBe(true)
    }

    for (const inputType of [
      'deleteContentBackward',
      'deleteContentForward',
      'deleteCompositionText',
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

  it('scrolls to the nearest whole pixel, because WebKit drops the fraction', () => {
    expect(clampTypewriterScroll(100, 25.6, 500)).toBe(126)
    expect(clampTypewriterScroll(100, -25.6, 500)).toBe(74)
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

describe('stored scroll positions', () => {
  /** Stores a position with one padding above the text and restores it with another. */
  const reopen = (scrollTop: number, stored: number, restored: number) =>
    restoredScrollTop(storedScrollTop(scrollTop, stored), restored)

  it('show the same text in either mode and at any window height', () => {
    // Without padding, as with the mode off.
    expect(reopen(0, 0, 0)).toBe(0)
    expect(reopen(1000, 0, 0)).toBe(1000)
    expect(reopen(0, 0, 218)).toBe(218)
    expect(reopen(1000, 0, 218)).toBe(1218)
    expect(reopen(1218, 218, 0)).toBe(1000)
    // Another padding also comes with another window height.
    expect(reopen(1218, 218, 168)).toBe(1168)
  })

  it('keep the place of text that is below the top of the window', () => {
    expect(reopen(0, 200, 200)).toBe(0)
    expect(reopen(50, 200, 200)).toBe(50)
    // In a shorter window, the first line is as far on its way to the target as before.
    expect(reopen(0, 200, 100)).toBe(0)
    expect(reopen(50, 200, 100)).toBe(25)
    // Without the padding there is nothing above the text to show.
    expect(reopen(50, 200, 0)).toBe(0)
    expect(storedScrollTop(0, 200)).toBe(0)
  })

  it('are those of the top while WebKit shows the space above it', () => {
    expect(storedScrollTop(-12, 0)).toBe(storedScrollTop(0, 0))
    expect(storedScrollTop(-12, 200)).toBe(0)
  })

  it('still fit when they were stored as plain positions in a window of the default size', () => {
    expect(restoredScrollTop(900, 154)).toBe(900)
    expect(restoredScrollTop(60, 154)).toBe(60)
  })
})

describe('the glide', () => {
  it('takes longer over a longer distance, up to a limit', () => {
    // A wrapped line and a new paragraph of body text both count as one line.
    expect(glideDuration(45)).toBe(150)
    expect(glideDuration(-74)).toBe(150)
    expect(glideDuration(237)).toBeGreaterThan(200)
    expect(glideDuration(237)).toBeLessThan(250)
    expect(glideDuration(400)).toBe(300)
    expect(glideDuration(5000)).toBe(300)
  })

  it('starts in its first frame, slows down, and ends exactly in its place', () => {
    const glide = new Glide(100, 145, -45, 1000)
    const frames = [1000, 1050, 1100, 1150].map((now) => glide.at(now))
    const positions = frames.map(({ scrollTop }) => scrollTop)
    expect(positions[0]).toBeGreaterThan(100)
    const steps = positions.slice(1).map((position, index) => position - positions[index]!)
    expect(steps[0]!).toBeGreaterThan(steps[1]!)
    expect(steps[1]!).toBeGreaterThan(steps[2]!)
    expect(frames.map(({ done }) => done)).toEqual([false, false, false, true])
    expect(frames[3]).toMatchObject({ scrollTop: 145 })
    expect(frames[3]!.caretBelowLine).toBeCloseTo(0)
  })

  it('leaves the caret at its height while the text moves up by one line', () => {
    const glide = new Glide(100, 145, -45, 1000)
    for (const now of [1000, 1040, 1080, 1120, 1160]) {
      const { scrollTop, caretBelowLine } = glide.at(now)
      // The new line is 45 px further down in the text than the caret was.
      expect(145 - scrollTop + caretBelowLine).toBeCloseTo(0)
    }
  })
})

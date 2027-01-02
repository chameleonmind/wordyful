// @vitest-environment node
import { describe, expect, it } from 'vitest'

import { lastChanged } from '../src/domain/last-changed'

/** As the file system says it. */
const nanoseconds = (date: Date) => `${date.getTime()}000000`

describe('when a document was last changed', () => {
  const now = new Date(2027, 0, 2, 16, 30)

  it.each([
    ['earlier today', new Date(2027, 0, 2, 14, 5), 'Today 14:05'],
    ['just after midnight', new Date(2027, 0, 2, 0, 0), 'Today 00:00'],
    ['just before midnight', new Date(2027, 0, 1, 23, 59), 'Yesterday'],
    ['yesterday, more than 24 hours ago', new Date(2027, 0, 1, 9, 0), 'Yesterday'],
    ['the day before', new Date(2026, 11, 31, 23, 59), '31 Dec'],
    ['in the last months, in another year', new Date(2026, 11, 12, 8, 0), '12 Dec'],
    ['more than about 11 months ago', new Date(2026, 0, 20, 8, 0), '20 Jan 2026'],
    ['by a clock that is ahead', new Date(2027, 0, 5, 8, 0), '5 Jan'],
  ])('%s', (_when, changed, label) => {
    expect(lastChanged(nanoseconds(changed), now)).toBe(label)
  })

  it('knows yesterday when the clocks change in between', () => {
    // 23 hours long in Europe and 24 elsewhere.
    const sunday = new Date(2027, 2, 28, 1, 0)
    expect(lastChanged(nanoseconds(sunday), new Date(2027, 2, 29, 0, 30))).toBe('Yesterday')
  })
})

const DAY_MS = 24 * 60 * 60 * 1000
/** About 11 months. From then on, a date without the year could be taken for one to come. */
const DAYS_WITHOUT_YEAR = 330

const time = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit' })
const date = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short' })
const dateWithYear = new Intl.DateTimeFormat('en-GB', {
  day: 'numeric',
  month: 'short',
  year: 'numeric',
})

/** When a document was last changed, in nanoseconds since 1970, for the writer to read. */
export function lastChanged(modifiedNs: string, now: Date): string {
  const changed = new Date(Number(modifiedNs) / 1_000_000)
  const midnight = (day: Date) => new Date(day.getFullYear(), day.getMonth(), day.getDate())
  // A day on which the clocks change is an hour longer or shorter.
  const days = Math.round((midnight(now).getTime() - midnight(changed).getTime()) / DAY_MS)
  if (days === 0) return `Today ${time.format(changed)}`
  if (days === 1) return 'Yesterday'
  return (Math.abs(days) > DAYS_WITHOUT_YEAR ? dateWithYear : date).format(changed)
}

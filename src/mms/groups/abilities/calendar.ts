/** UTC milliseconds. Intervals include their start and exclude their end. */
export type Interval = { start: number; end: number }
export type Slot = Interval & { state: 'free' | 'busy' }

function interval({ start, end }: Interval): Interval {
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start >= end ||
      !Number.isFinite(new Date(start).valueOf()) || !Number.isFinite(new Date(end).valueOf()))
    throw new Error('Invalid calendar interval')
  return { start, end }
}

export function range(input: Interval): Interval {
  const window = interval(input)
  if (window.end - window.start > 14 * 86_400_000) throw new Error('Calendar range exceeds 14 days')
  return window
}

/**
 * The provider supplies complete, recurrence-expanded busy intervals. Never serialize
 * provider rows. Clipping and merging also hide the number and boundaries of meetings.
 */
export function freeBusy(input: Interval, events: readonly Interval[]): Slot[] {
  const { start, end } = range(input)
  const slots: Slot[] = []
  let cursor = start
  for (const event of events.map(interval).sort((a, b) => a.start - b.start)) {
    if (event.end <= cursor || event.start >= end) continue
    if (event.start > cursor) slots.push({ start: cursor, end: event.start, state: 'free' })
    const last = slots.at(-1)
    const until = Math.min(event.end, end)
    if (last?.state === 'busy') last.end = until
    else slots.push({ start: Math.max(cursor, event.start), end: until, state: 'busy' })
    cursor = until
  }
  if (cursor < end) slots.push({ start: cursor, end, state: 'free' })
  return slots
}

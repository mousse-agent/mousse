/**
 * What a reminder row says (reminderRows.ts): its words, never twice, and its time the way an alarm list says it.
 * Locale en-US, so the clock reads "9:00 PM".
 */
import { describe, expect, it } from 'vitest'
import { automationWords, countdownText, reminderAtText, scheduleWhenText } from '../../src/renderer/components/bots/reminderRows'

const NOW = new Date('2026-12-18T00:30:00') // a Friday

describe('a row\'s time', () => {
  it.each([
    ['every day at 9', { kind: 'cron', expr: '0 9 * * *' }, undefined, 'Daily 9:00 AM'],
    ['every Thursday at 21', { kind: 'cron', expr: '0 21 * * 4' }, undefined, 'Thu 9:00 PM'],
    ['weekdays', { kind: 'cron', expr: '30 8 * * 1-5' }, undefined, 'Weekdays 8:30 AM'],
    ['weekends', { kind: 'cron', expr: '0 10 * * 0,6' }, undefined, 'Weekends 10:00 AM'],
    ['some days', { kind: 'cron', expr: '0 7 * * 1,3' }, undefined, 'Mon, Wed 7:00 AM'],
    ['every 30 minutes', { kind: 'interval', minutes: 30 }, undefined, 'Every 30 min'],
    ['every hour', { kind: 'cron', expr: '0 * * * *' }, undefined, 'Hourly'],
    ['every day by minutes, next at 9', { kind: 'interval', minutes: 1440 }, '2026-12-18T09:00:00', 'Daily 9:00 AM'],
    ['a custom cron, by its next time', { kind: 'cron', expr: '0 9 1 * *' }, '2026-12-20T09:00:00', 'Sun 9:00 AM'],
    ['a custom cron, paused', { kind: 'cron', expr: '0 9 1 * *' }, undefined, 'Custom'],
    ['no time known (an older service), by its next time', undefined, '2026-12-19T09:00:00', 'Tomorrow 9:00 AM']
  ] as const)('%s', (_name, when, nextAt, expected) => {
    expect(scheduleWhenText(when, nextAt && new Date(nextAt).toISOString(), NOW, 'en-US')).toBe(expected)
  })

  it.each([
    ['today', '2026-12-18T00:49:00', 'Today 12:49 AM'],
    ['tomorrow', '2026-12-19T09:00:00', 'Tomorrow 9:00 AM'],
    ['this week', '2026-12-22T21:00:00', 'Tue 9:00 PM'],
    ['later', '2027-01-14T09:00:00', 'Jan 14, 2027 9:00 AM']
  ])('a one-off reminder %s', (_name, at, expected) => {
    expect(reminderAtText(new Date(at).getTime(), NOW, 'en-US')).toBe(expected)
  })

  it.each([
    [95_000, 'in 1:35'], [3_600_000, 'in 60:00'], [60_000, 'in 1:00'], [59_001, 'in 1:00'], [59_000, 'in 59s'], [42_000, 'in 42s'], [400, 'in 1s'], [0, 'now']
  ])('a countdown of %i ms says %s', (ms, expected) => {
    expect(countdownText(ms)).toBe(expected)
  })
})

describe('a row\'s words', () => {
  const SAYS = 'Derma stamp time 🪡 Clean scalp, stamp, then no minoxidil tonight.'
  it.each([
    ['a name cut from what it says: those words in full', `${SAYS.slice(0, 59).trimEnd()}…`, SAYS, undefined, { title: SAYS }],
    ['a name that is what it says: once', 'Minoxidil time 💧', 'Minoxidil time 💧', undefined, { title: 'Minoxidil time 💧' }],
    ['its own name: then what it says', 'Derma stamp 🪡', SAYS, undefined, { title: 'Derma stamp 🪡', detail: SAYS }],
    ['a prompt: what each run does', 'Inbox digest', undefined, 'Go through my inbox and tell me what matters.', { title: 'Inbox digest', detail: 'Go through my inbox and tell me what matters.' }],
    ['a prompt the name was cut from', 'Go through my inbox and tell me what matters, then file the…', undefined, 'Go through my inbox and tell me what matters, then file the receipts.', { title: 'Go through my inbox and tell me what matters, then file the receipts.' }],
    ['nothing more', 'Stretch', undefined, undefined, { title: 'Stretch' }]
  ])('%s', (_name, name, says, does, expected) => {
    expect(automationWords(name, says, does)).toEqual(expected)
  })
})

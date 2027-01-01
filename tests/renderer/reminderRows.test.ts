// @vitest-environment jsdom
/**
 * What a reply's reminders say (reminderRows.ts): all of them in a few words, what was done to each, a name and its words,
 * never twice, and its time the way an alarm list says it.
 * And where a bubble's time goes when its words end with a quote (bubbleTime.ts). Locale en-US, so the clock reads "9:00 PM".
 */
import { describe, expect, it } from 'vitest'
import { automationRow, automationWords, countdownText, reminderAtText, reminderEntries, reminderSummary, rowTimeSizes, scheduleWhenText } from '../../src/renderer/components/bots/reminderRows'
import { placeBubbleTime } from '../../src/renderer/components/bots/bubbleTime'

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
    ['every two hours, not on the hour', { kind: 'cron', expr: '35 */2 * * *' }, undefined, 'Every 2 hours at :35'],
    ['every 15 minutes', { kind: 'cron', expr: '*/15 * * * *' }, undefined, 'Every 15 min'],
    ['every day by minutes, next at 9', { kind: 'interval', minutes: 1440 }, '2026-12-18T09:00:00', 'Daily 9:00 AM'],
    ['a custom cron, by its next time', { kind: 'cron', expr: '0 9 1 * *' }, '2026-12-20T09:00:00', 'Sun 9:00 AM'],
    ['a custom cron, paused', { kind: 'cron', expr: '0 9 1 * *' }, undefined, 'Custom'],
    ['no repeating time, by its next time', undefined, '2026-12-19T09:00:00', 'Tomorrow 9:00 AM']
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
    ['a name cut from what it says: the start, then all of it', `${SAYS.slice(0, 59).trimEnd()}…`, SAYS, undefined, { title: 'Derma stamp time 🪡 Clean scalp, stamp, then no minoxidil…', detail: SAYS }],
    ['instructions that start with a name: it, then the rest as written', 'Plant check. Read garden.md, then name the driest one and…', undefined, 'Plant check. Read garden.md, then name the driest one\nand stop.', { title: 'Plant check', detail: 'Read garden.md, then name the driest one\nand stop.' }],
    ['a name that is what it says: once', 'Minoxidil time 💧', 'Minoxidil time 💧', undefined, { title: 'Minoxidil time 💧' }],
    ['its own name: then what it says', 'Derma stamp 🪡', SAYS, undefined, { title: 'Derma stamp 🪡', detail: SAYS }],
    ['a prompt: what each run does', 'Inbox digest', undefined, 'Go through my inbox and tell me what matters.', { title: 'Inbox digest', detail: 'Go through my inbox and tell me what matters.' }],
    ['a short word before a full stop ends no name', 'Call Dr. Shah about the results…', undefined, 'Call Dr. Shah about the results. Ask for a copy.', { title: 'Call Dr. Shah about the results', detail: 'Ask for a copy.' }],
    ['nothing more', 'Stretch', undefined, undefined, { title: 'Stretch' }]
  ])('%s', (_name, name, says, does, expected) => {
    expect(automationWords(name, says, does)).toEqual(expected)
  })
})

describe('all of a reply\'s reminders in a few words', () => {
  const one = (text: string, did?: 'set' | 'removed', dueAt = '2026-12-19T09:00:00') => ({ type: 'reminder' as const, reminderId: `rem_${text}_${did}_${dueAt}`, text, dueAt, ...(did ? { did } : {}) })
  it.each([
    ['all set', [one('A', 'set'), one('B', 'set'), one('C', 'set')], '3 reminders set', ['set', 'set', 'set']],
    ['one removed', [one('A', 'removed')], '1 reminder removed', ['removed']],
    ['only listed', [one('A'), one('B')], '2 reminders', [undefined, undefined]],
    ['removed and set again under its name: changed, once', [one('Tea', 'removed'), one('tea', 'set', '2026-12-19T10:00:00')], '1 reminder changed', ['changed']],
    ['two of one name removed, one set: one changed, one removed', [one('Tea', 'removed'), one('Tea', 'removed', '2026-12-19T11:00:00'), one('Tea', 'set', '2026-12-19T10:00:00')], '2 reminder changes', ['changed', 'removed']],
    ['a mix, with one it only listed, which is no change', [one('Kept'), one('Old', 'removed'), one('New', 'set')], '2 reminder changes', ['set', 'removed', undefined]]
  ])('%s', (_name, cards, summary, changes) => {
    const entries = reminderEntries(cards)
    expect(reminderSummary(entries)).toBe(summary)
    expect(entries.map((entry) => entry.change)).toEqual(changes)
  })
})

it('the time column keeps one width whether the automation is on or paused', () => {
  const card = { type: 'automation' as const, jobId: 'job-1', name: 'Stretch', label: 'every day · 09:00', time: 'every day · 09:00' }
  const run = { id: 's1', jobId: 'job-1', label: card.label, kind: 'schedule' as const, name: 'Stretch', when: { kind: 'cron' as const, expr: '0 9 * * *' } }
  const on = automationRow(card, [{ ...run, nextAt: '2026-12-18T00:49:00Z' }], NOW, 'en-US')
  const paused = automationRow(card, [{ ...run, paused: true }], NOW, 'en-US')
  expect([on.state, paused.state]).toEqual(['on', 'paused'])
  expect(rowTimeSizes(paused, 'en-US')).toEqual(rowTimeSizes(on, 'en-US'))
})

describe('the time of a message with quotes in it', () => {
  const words = (text: string) => `<div class="bot-markdown"><p>${text}</p></div>`
  const bubble = (inner: string) => {
    const element = document.createElement('div')
    element.innerHTML = `<div class="bot-message-fold-body"><div class="bot-message-fold-inner"><div class="bot-find-text">${inner}</div></div></div><span class="bot-bubble-time">9:00</span>`
    placeBubbleTime(element)
    return element
  }

  it('sits on the last words, not on those before the quote', () => {
    const element = bubble(`${words('Intro.')}<button>quoted</button>${words('Final words')}`)
    expect([...element.querySelectorAll('[data-time-room]')].map((block) => block.textContent)).toEqual(['Final words'])
    expect(element.hasAttribute('data-time-inline')).toBe(true)
  })

  it('takes a line of its own under a quote that ends the message', () => {
    const element = bubble(`${words('Intro.')}<button>quoted</button>`)
    expect(element.querySelector('[data-time-room]')).toBeNull()
    expect(element.hasAttribute('data-time-inline')).toBe(false)
  })
})

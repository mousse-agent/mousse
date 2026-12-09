// @vitest-environment jsdom
/**
 * The island above a thread's composer while it waits on background work (issue #1605): what it shows, what its list
 * holds and what each Stop stops. The data is what the daemon pushes (`thread.backgroundWork`) plus the thread's running subagents.
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BackgroundWorkRow, backgroundLines, firstLineKey, jobNote, runningCount } from '../../src/renderer/components/BackgroundWorkRow'
import { ISLAND_TURN_MS, lineRing, lineTime } from '../../src/renderer/components/BackgroundWorkIsland'
import { PROVIDER_BACKGROUND_ID, backgroundCounts, backgroundHeadline, type BackgroundScheduledJob, type BackgroundWorkItem, type ThreadBackgroundWork } from '../../src/shared/backgroundWork'
import type { SubagentSummary } from '../../src/shared/subagents'
import { useAppStore } from '../../src/renderer/stores/appStore'
import { openSubagentThread } from '../../src/renderer/lib/sideThreadActions'
import { PausedRunNotice } from '../../src/renderer/chat/components/PausedRunNotice'
import { ComposerNoticeProvider, ComposerNoticeSlot, ComposerNoticeSource, type ComposerNoticeProps } from '../../src/renderer/components/ComposerNotice'
import type { TurnState } from '../../src/shared/types'

vi.mock('../../src/renderer/lib/sideThreadActions', () => ({ openSubagentThread: vi.fn(async () => undefined) }))

// The command's colours are a matter of looks (checked in the app); here it shows as plain text.
vi.mock('../../src/renderer/chat/components/agent-elements/code-highlighter', () => ({
  codeHighlighter: { highlight: () => null, getThemes: () => ['github-light', 'github-dark'] }
}))
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
// jsdom may have no PointerEvent; React reads only the event's type.
const pointer = (type: string) => new (window.PointerEvent ?? MouseEvent)(type, { bubbles: true })

const item = (id: string, kind: BackgroundWorkItem['kind'], description = id): BackgroundWorkItem => ({
  id, kind, description, startedAt: '2026-11-20T10:00:00.000Z', until: '2026-11-20T10:30:00.000Z'
})
const work = (items: BackgroundWorkItem[], providerWork = false): ThreadBackgroundWork => ({ threadId: 't1', items, providerWork })
const job = (id: string, fields: Partial<BackgroundScheduledJob> = {}): BackgroundScheduledJob => ({
  id, name: `Job ${id}`, schedule: { kind: 'interval', minutes: 120 }, nextRunAt: null, ...fields
})
const subagent = (childThreadId: string, state: string) => ({ childThreadId, title: `Sub ${childThreadId}`, state }) as unknown as SubagentSummary

describe('the background work line', () => {
  it.each([
    [{ subagents: 2, commands: 1, monitors: 3, wakes: 0, jobs: 0 }, 'Waiting on 2 subagents, 1 command and 3 monitors'],
    [{ subagents: 0, commands: 2, monitors: 1, wakes: 0, jobs: 0 }, 'Waiting on 2 commands and 1 monitor'],
    [{ subagents: 1, commands: 0, monitors: 0, wakes: 0, jobs: 0 }, 'Waiting on 1 subagent'],
    [{ subagents: 0, commands: 0, monitors: 0, wakes: 0, jobs: 0 }, ''],
    // A wake-up runs nothing: it is named after what runs, or alone.
    [{ subagents: 0, commands: 0, monitors: 1, wakes: 1, jobs: 0 }, 'Waiting on 1 monitor · 1 wake-up set'],
    [{ subagents: 0, commands: 0, monitors: 0, wakes: 2, jobs: 0 }, '2 wake-ups set'],
    // A scheduled job runs nothing either, and outlives the thread: counted on its own, after the wake-ups.
    [{ subagents: 0, commands: 0, monitors: 0, wakes: 0, jobs: 1 }, '1 scheduled job'],
    [{ subagents: 0, commands: 0, monitors: 1, wakes: 1, jobs: 2 }, 'Waiting on 1 monitor · 1 wake-up set · 2 scheduled jobs']
  ])('%j → %s', (counts, text) => {
    expect(backgroundHeadline(counts)).toBe(text)
  })

  it('counts holds with monitors, the provider\'s own work with commands and wake-ups on their own', () => {
    const counts = backgroundCounts(work([item('mon-1', 'command'), item('mon-2', 'url'), item('kw-1', 'keep_working'), item('bg-1', 'background'), item('wake-1', 'wake')], true), 2)
    expect(counts).toEqual({ subagents: 2, commands: 2, monitors: 3, wakes: 1, jobs: 0 })
    expect(backgroundCounts(undefined, 0)).toEqual({ subagents: 0, commands: 0, monitors: 0, wakes: 0, jobs: 0 })
    expect(backgroundCounts({ ...work([]), jobs: [job('j1'), job('j2', { paused: true })] }, 0).jobs).toBe(2)
  })

  it('leaves out an item of a kind a newer version added, rather than counting it as a monitor', () => {
    const newer = work([item('mon-1', 'command'), { ...item('x-1', 'command'), kind: 'later_kind' as BackgroundWorkItem['kind'] }])
    expect(backgroundCounts(newer, 0)).toMatchObject({ monitors: 1 })
    expect(backgroundLines([], newer, { stopSubagent: vi.fn(), stopItem: vi.fn() }).map((line) => line.key)).toEqual(['mon-1'])
  })
})

describe('Details', () => {
  it('lists running subagents, then the thread\'s own work, then the provider\'s; each Stop stops only its own', () => {
    const stopSubagent = vi.fn()
    const stopItem = vi.fn()
    const lines = backgroundLines(
      [subagent('c1', 'working'), subagent('c2', 'completed')],
      work([item('mon-1', 'command', 'CI for PR 12'), item('kw-1', 'keep_working', 'review')], true),
      { stopSubagent, stopItem }
    )
    expect(lines.map((line) => [line.title, line.kind])).toEqual([
      ['Sub c1', 'Subagent'], ['CI for PR 12', 'Monitor'], ['review', 'Waiting'], ['Agent background work', 'Command']
    ])
    lines[0]!.stop()
    lines[1]!.stop()
    lines[3]!.stop()
    expect(stopSubagent).toHaveBeenCalledWith('c1')
    expect(stopItem.mock.calls).toEqual([['mon-1'], [PROVIDER_BACKGROUND_ID]])
  })

  it('a wake-up says when it wakes: what it waits for and when it gives up, or its time', () => {
    const at = new Date()
    at.setHours(15, 30, 0, 0)
    const time = at.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
    const lines = backgroundLines([], work([
      { ...item('wake-1', 'wake', 'Read the review on PR 12'), until: at.toISOString(), waitsFor: 'when acme/app#12 is reviewed' },
      { ...item('wake-2', 'wake', 'Check the nightly'), until: at.toISOString() }
    ]), { stopSubagent: vi.fn(), stopItem: vi.fn() })
    expect(lines.map((line) => [line.kind, line.tooltip])).toEqual([
      ['Wake-up', `Wakes when acme/app#12 is reviewed, or at ${time} at the latest`],
      ['Wake-up', `Wakes at ${time}`]
    ])
  })
})

describe('the island\'s first line', () => {
  const line = (key: string) => ({ key, title: key, kind: 'Command', tooltip: '', mark: { kind: 'command' as const } })
  const reported = (items: BackgroundWorkItem[], id: string): ThreadBackgroundWork => ({ ...work(items), latest: { id, line: 'Permission denied', at: '2026-11-20T10:05:00.000Z' } })
  it.each([
    // [what runs, the lines, the line shown first]
    ['the work that reported last', reported([item('bg-1', 'background'), item('bg-2', 'background')], 'bg-2'), ['bg-1', 'bg-2'], 'bg-2'],
    ['the first line when nothing reported', work([item('bg-1', 'background')]), ['sub', 'bg-1'], 'sub'],
    ['the first line when what reported has ended', reported([], 'bg-gone'), ['sub'], 'sub'],
    ['nothing when nothing runs', work([]), [], undefined]
  ])('%s', (_case, threadWork, keys, first) => {
    expect(firstLineKey(keys.map(line), threadWork)).toBe(first)
  })

  it.each([
    [{ subagents: 2, commands: 1, monitors: 0, wakes: 1, jobs: 0 }, '3 running, 1 wake-up'],
    [{ subagents: 0, commands: 0, monitors: 1, wakes: 0, jobs: 0 }, '1 running'],
    [{ subagents: 0, commands: 0, monitors: 0, wakes: 2, jobs: 0 }, '2 wake-ups set'],
    [{ subagents: 1, commands: 0, monitors: 0, wakes: 1, jobs: 1 }, '1 running, 1 wake-up, 1 scheduled job'],
    [{ subagents: 0, commands: 0, monitors: 0, wakes: 0, jobs: 2 }, '2 scheduled jobs']
  ])('the open list counts %j as "%s"', (counts, text) => {
    expect(runningCount(counts)).toBe(text)
  })
})

describe('a wake-up\'s countdown', () => {
  it('counts down to a wake-up due at a time; one that waits for an event has none', () => {
    const now = Date.parse('2026-11-20T10:22:00.000Z')
    const [timed, onEvent] = backgroundLines([], work([
      { ...item('wake-1', 'wake', 'Check the deploy'), startedAt: '2026-11-20T10:00:00.000Z', until: '2026-11-20T11:00:00.000Z' },
      { ...item('wake-2', 'wake', 'Read the review'), waitsFor: 'when acme/app#12 is reviewed' }
    ]), { stopSubagent: vi.fn(), stopItem: vi.fn() })
    expect(lineTime(timed!, now)).toBe('in 38m')
    expect(lineRing(timed!, now).left).toBeCloseTo(38 / 60)
    expect(lineTime(onEvent!, now)).toBeNull()
    expect(lineRing(onEvent!, now).left).toBeUndefined()
  })
})

describe('the island', () => {
  let host: HTMLDivElement
  let root: Root
  const writeText = vi.fn(async () => undefined)
  const stopBackground = vi.fn()
  const threadWork: ThreadBackgroundWork = {
    ...work([
      { ...item('bg-1', 'background', 'Measure folder sizes'), command: 'du -sh * | sort -h' },
      { ...item('mon-1', 'command', 'CI for PR 12'), command: 'gh pr checks 12 --watch' },
      item('kw-1', 'keep_working', 'review')
    ]),
    latest: { id: 'mon-1', line: 'du: cannot read directory: Permission denied', at: '2026-11-20T10:05:00.000Z' }
  }

  beforeEach(() => {
    stopBackground.mockClear()
    ;(window as unknown as { mousse: unknown }).mousse = {
      orchestrator: { abort: vi.fn() },
      threads: { stopBackground },
      // The lists below the thread's subagents, read to find questions asked deeper down: as the store holds them.
      subagents: { list: async (id: string) => useAppStore.getState().subagentsByParent[id] ?? [], onUpdated: () => () => undefined }
    }
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
    host = document.createElement('div')
    document.body.appendChild(host)
    root = createRoot(host)
  })

  afterEach(() => {
    act(() => root.unmount())
    host.remove()
    vi.useRealTimers()
  })

  const island = () => host.querySelector<HTMLButtonElement>('button[aria-expanded="false"]')
  const shown = () => island()!.textContent
  const lineOf = (title: string) => [...host.querySelectorAll('li')].find((li) => li.querySelector('.bgi-line-title')?.textContent === title)!
  const render = async (onStopAll: () => void = () => undefined, subagents: SubagentSummary[] = []) => {
    await act(async () => root.render(createElement(BackgroundWorkRow, { threadId: 't1', subagents, work: threadWork, onStopAll })))
  }

  it('shows the work that reported last, by name and never what it printed, then the next line every few seconds', async () => {
    vi.useFakeTimers()
    await render()
    expect(island()!.getAttribute('aria-label')).toContain('Waiting on 1 command and 2 monitors')
    expect(shown()).toContain('CI for PR 12')
    expect(host.textContent).not.toContain('Permission denied')
    expect(host.textContent).not.toContain('gh pr checks')

    act(() => { vi.advanceTimersByTime(ISLAND_TURN_MS) })
    expect(shown()).toContain('review')
    act(() => { vi.advanceTimersByTime(ISLAND_TURN_MS) })
    expect(shown()).toContain('Measure folder sizes')
  })

  it('holds its line while pointed at', async () => {
    vi.useFakeTimers()
    await render()
    act(() => { island()!.dispatchEvent(pointer('pointerover')) })
    act(() => { vi.advanceTimersByTime(ISLAND_TURN_MS * 3) })
    expect(shown()).toContain('CI for PR 12')
    act(() => { island()!.dispatchEvent(pointer('pointerout')) })
    act(() => { vi.advanceTimersByTime(ISLAND_TURN_MS) })
    expect(shown()).toContain('review')
  })

  it('opens into the list: each command in full with Copy, each line with its own Stop, and Stop all', async () => {
    const onStopAll = vi.fn()
    await render(onStopAll)
    act(() => { island()!.click() })
    expect(lineOf('Measure folder sizes').textContent).toContain('du -sh * | sort -h')
    expect(lineOf('CI for PR 12').textContent).toContain('gh pr checks 12 --watch')
    // A hold runs no command: nothing to show or copy.
    expect(lineOf('review').querySelector('button[aria-label="Copy command"]')).toBeNull()
    expect(host.textContent).not.toContain('Permission denied')

    await act(async () => { lineOf('Measure folder sizes').querySelector<HTMLElement>('button[aria-label="Copy command"]')!.click() })
    expect(writeText).toHaveBeenCalledWith('du -sh * | sort -h')

    act(() => { lineOf('CI for PR 12').querySelector<HTMLElement>('button[aria-label="Stop CI for PR 12"]')!.click() })
    expect(stopBackground).toHaveBeenCalledWith('t1', 'mon-1')
    act(() => { [...host.querySelectorAll('button')].find((button) => button.textContent === 'Stop all')!.click() })
    expect(onStopAll).toHaveBeenCalledTimes(1)
  })

  it('says what each line is doing and for how long: a command runs, a monitor watches, a hold waits', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] })
    vi.setSystemTime(new Date('2026-11-20T10:05:12.000Z'))
    await render()
    act(() => { island()!.click() })
    const state = (title: string) => lineOf(title).querySelector('.bgi-state')?.textContent
    expect(state('Measure folder sizes')).toBe('Running5m 12s')
    expect(state('CI for PR 12')).toBe('Watching5m 12s')
    expect(state('review')).toBe('Waiting5m 12s')
  })

  it('opens a command\'s line in place to its whole command, one line at a time, and folds it on close', async () => {
    await render()
    act(() => { island()!.click() })
    const toggle = (title: string) => lineOf(title).querySelector<HTMLButtonElement>('button.bgi-line-main')!
    // Folded, the command stays in place (hidden) so it can grow open and fold shut.
    const full = (title: string) => lineOf(title).querySelector('.bgi-line-full[data-open]')
    expect(full('Measure folder sizes')).toBeNull()
    // Nothing is built for a command until it is first opened.
    expect(lineOf('Measure folder sizes').querySelector('.bgi-line-full')!.textContent).toBe('')
    // A hold runs no command: nothing to open.
    expect(lineOf('review').querySelector('button.bgi-line-main')).toBeNull()

    act(() => { toggle('Measure folder sizes').click() })
    expect(toggle('Measure folder sizes').getAttribute('aria-expanded')).toBe('true')
    expect(full('Measure folder sizes')!.textContent).toContain('du -sh * | sort -h')
    expect(toggle('Measure folder sizes').getAttribute('aria-controls')).toBe(full('Measure folder sizes')!.id)

    // Opening another folds the first.
    act(() => { toggle('CI for PR 12').click() })
    expect(full('Measure folder sizes')).toBeNull()
    expect(full('CI for PR 12')!.textContent).toContain('gh pr checks 12 --watch')
    act(() => { toggle('CI for PR 12').click() })
    expect(full('CI for PR 12')).toBeNull()

    // Closed and opened again, nothing stays open.
    act(() => { toggle('CI for PR 12').click() })
    act(() => { host.querySelector<HTMLElement>('button[aria-label="Hide details"]')!.click() })
    act(() => { island()!.click() })
    expect(full('CI for PR 12')).toBeNull()
  })

  it('the provider\'s own shell task opens to its command and copies it, and says how long it has run until it finishes', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] })
    vi.setSystemTime(new Date('2026-11-20T10:05:12.000Z'))
    const providerWork: ThreadBackgroundWork = {
      threadId: 't1', items: [], providerWork: true,
      providerTasks: [
        { id: 'b1', kind: 'shell', description: 'Wait until all model slots are idle', command: 'until curl -s localhost:8080/slots | jq -e "all(.idle)"; do sleep 2; done', startedAt: '2026-11-20T10:00:00.000Z', stoppable: true },
        { id: 'b2', kind: 'shell', description: 'Old build', command: 'npm run build', startedAt: '2026-11-20T09:00:00.000Z', ended: true },
        // From an older version, or a provider that does not say them: nothing to open, no time.
        { id: 'b3', kind: 'shell', description: 'Run the tests', stoppable: true }
      ]
    }
    await act(async () => root.render(createElement(BackgroundWorkRow, { threadId: 't1', subagents: [], work: providerWork, onStopAll: () => undefined })))
    act(() => { island()!.click() })
    const line = lineOf('Wait until all model slots are idle')
    expect(line.querySelector('.bgi-state')?.textContent).toBe('Running5m 12s')
    act(() => { line.querySelector<HTMLButtonElement>('button.bgi-line-main')!.click() })
    expect(line.querySelector('.bgi-line-full[data-open]')!.textContent).toContain('until curl -s localhost:8080/slots')
    await act(async () => { line.querySelector<HTMLElement>('button[aria-label="Copy command"]')!.click() })
    expect(writeText).toHaveBeenCalledWith('until curl -s localhost:8080/slots | jq -e "all(.idle)"; do sleep 2; done')

    // Finished, its result not read yet: its command still opens, and its time no longer counts.
    expect(lineOf('Old build').querySelector('button[aria-label="Copy command"]')).not.toBeNull()
    expect(lineOf('Old build').querySelector('.bgi-time')).toBeNull()
    expect(lineOf('Run the tests').querySelector('button.bgi-line-main')).toBeNull()
    expect(lineOf('Run the tests').querySelector('.bgi-time')).toBeNull()
  })

  it('lists the thread\'s scheduled jobs after what runs: one opens it in Automations, and none has a Stop', async () => {
    const openJob = vi.fn()
    const withJob = { ...threadWork, jobs: [job('job-1', { name: 'Check the nightly' })] }
    await act(async () => root.render(createElement(BackgroundWorkRow, { threadId: 't1', subagents: [], work: withJob, onStopAll: () => undefined, openJob })))
    expect(island()!.getAttribute('aria-label')).toContain('Waiting on 1 command and 2 monitors · 1 scheduled job')
    act(() => { island()!.click() })
    const line = lineOf('Check the nightly')
    expect(line.textContent).toContain('Every 2 hours')
    expect(line.querySelector('button[aria-label^="Stop"]')).toBeNull()
    act(() => { line.querySelector<HTMLElement>('button[aria-label="Open Check the nightly in Automations"]')!.click() })
    expect(openJob).toHaveBeenCalledWith('job-1')
    expect(stopBackground).not.toHaveBeenCalled()
  })

  it('moves the next run of a job said as "tomorrow" on to today at midnight', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] })
    vi.setSystemTime(new Date(2026, 11, 4, 23, 59, 30))
    const onlyJob = { ...work([]), jobs: [job('job-1', { name: 'Check the nightly', schedule: { kind: 'interval', minutes: 1440 }, nextRunAt: new Date(2026, 11, 5, 9, 0).toISOString() })] }
    await act(async () => root.render(createElement(BackgroundWorkRow, { threadId: 't1', subagents: [], work: onlyJob, onStopAll: () => undefined })))
    expect(shown()).toContain('next tomorrow')
    act(() => { vi.advanceTimersByTime(60_000) })
    expect(shown()).not.toContain('tomorrow')
  })

  it('with only scheduled jobs, shows them without Stop all: the thread\'s Stop would not end them', async () => {
    const onlyJobs = { ...work([]), jobs: [job('job-1', { name: 'Check the nightly', paused: true })] }
    await act(async () => root.render(createElement(BackgroundWorkRow, { threadId: 't1', subagents: [], work: onlyJobs, onStopAll: () => undefined })))
    expect(island()!.getAttribute('aria-label')).toContain('1 scheduled job')
    expect(shown()).toContain('Paused · Every 2 hours')
    act(() => { island()!.click() })
    expect([...host.querySelectorAll('button')].some((button) => button.textContent === 'Stop all')).toBe(false)
    // A thread on another computer keeps its jobs there: its line shows, and opens nothing here.
    expect(lineOf('Check the nightly').querySelector('button.bgi-line-main')).toBeNull()
  })

  it('turns again after it was opened and closed while pointed at', async () => {
    vi.useFakeTimers()
    await render()
    act(() => { island()!.dispatchEvent(pointer('pointerover')) })
    act(() => { island()!.click() })
    act(() => { host.querySelector<HTMLElement>('button[aria-label="Hide details"]')!.click() })
    act(() => { vi.advanceTimersByTime(ISLAND_TURN_MS) })
    expect(shown()).toContain('review')
  })

  const titles = () => [...host.querySelectorAll('.bgi-line-title')].map((title) => title.textContent)

  it('takes several subagents as one turn, and lists three with the rest behind "N more"', async () => {
    vi.useFakeTimers()
    await render(undefined, ['a', 'b', 'c', 'd', 'e'].map((id) => subagent(id, 'working')))
    const seen = new Set<string>()
    for (let turn = 0; turn < 6; turn++) {
      seen.add(shown()!)
      act(() => { vi.advanceTimersByTime(ISLAND_TURN_MS) })
    }
    // Four turns, not eight: the work's three lines and one for all five subagents.
    expect(seen.size).toBe(4)
    expect([...seen].find((text) => text.includes('5 subagents'))).toContain('Working')
    expect([...seen].some((text) => text.includes('Sub a'))).toBe(false)

    act(() => { island()!.click() })
    expect(titles()).toEqual(['Sub a', 'Sub b', 'Sub c', '2 more subagents', 'Measure folder sizes', 'CI for PR 12', 'review'])
    act(() => { [...host.querySelectorAll('button')].find((button) => button.textContent?.includes('2 more subagents'))!.click() })
    expect(titles()).toEqual(['Sub a', 'Sub b', 'Sub c', 'Sub d', 'Sub e', 'Measure folder sizes', 'CI for PR 12', 'review'])
  })

  it('holds on every question, its own or asked deeper down, and each opens the thread that asks', async () => {
    vi.useFakeTimers()
    vi.mocked(openSubagentThread).mockClear()
    const subs = ['a', 'b', 'c', 'd'].map((id) => subagent(id, id === 'd' ? 'needs_input' : 'working'))
    // Two of Sub a's own subagents ask too: both reach the island, each on a line of its own.
    useAppStore.setState({ subagentsByParent: { t1: subs, a: [subagent('a1', 'needs_input'), subagent('a2', 'needs_input')] } })
    await render(undefined, subs)
    expect(shown()).toContain('3 subagents')
    expect(shown()).toContain('Have questions')
    act(() => { vi.advanceTimersByTime(ISLAND_TURN_MS * 3) })
    expect(shown()).toContain('Have questions')

    act(() => { island()!.click() })
    expect(titles().slice(0, 3)).toEqual(['Sub a1', 'Sub a2', 'Sub d'])
    expect(lineOf('Sub a1').textContent).toContain('Has a question, via Sub a')
    expect(lineOf('Sub d').textContent).toContain('Has a question')
    act(() => { lineOf('Sub a1').querySelector<HTMLElement>('button[aria-label="Open Sub a1"]')!.click() })
    act(() => { lineOf('Sub a2').querySelector<HTMLElement>('button[aria-label="Open Sub a2"]')!.click() })
    expect(vi.mocked(openSubagentThread).mock.calls).toEqual([['a1'], ['a2']])
    useAppStore.setState({ subagentsByParent: {} })
  })

  it('says a new question to a screen reader once, not each turn of the closed island', async () => {
    vi.useFakeTimers()
    const status = () => host.querySelector('[role="status"]')!.textContent
    await render()
    expect(status()).toBe('')
    const subs = [subagent('a', 'working'), subagent('d', 'needs_input')]
    useAppStore.setState({ subagentsByParent: { t1: subs } })
    await render(undefined, subs)
    expect(status()).toBe('Sub d has a question')
    expect(host.querySelector('.bgi [role="status"]')).toBeNull()
    useAppStore.setState({ subagentsByParent: {} })
  })

  it('with one question, is about that alone: the pill opens it in one click, and its arrow opens the list', async () => {
    vi.mocked(openSubagentThread).mockClear()
    const subs = [subagent('a', 'working'), subagent('d', 'needs_input')]
    useAppStore.setState({ subagentsByParent: { t1: subs } })
    await render(undefined, subs)
    const pill = host.querySelector<HTMLElement>('button[aria-label^="Sub d: Has a question"]')!
    expect(pill.textContent).not.toContain('CI for PR 12')
    act(() => { pill.click() })
    expect(openSubagentThread).toHaveBeenCalledWith('d')
    expect(host.querySelector('ul[aria-label="What runs in the background"]')).toBeNull()

    act(() => { island()!.click() })
    expect(titles()[0]).toBe('Sub d')
    useAppStore.setState({ subagentsByParent: {} })
  })

  it('closes on a click outside it or on Escape', async () => {
    await render()
    act(() => { island()!.click() })
    expect(host.querySelector('ul[aria-label="What runs in the background"]')).not.toBeNull()
    act(() => { document.body.dispatchEvent(pointer('pointerdown')) })
    expect(host.querySelector('ul[aria-label="What runs in the background"]')).toBeNull()

    act(() => { island()!.click() })
    const inside = host.querySelector<HTMLElement>('button[aria-label="Hide details"]')!
    inside.focus()
    act(() => { inside.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
    expect(host.querySelector('ul[aria-label="What runs in the background"]')).toBeNull()
  })

  it('keeps keyboard focus with it: opening moves focus into the list, so Escape works, and closing moves it back', async () => {
    await render()
    island()!.focus()
    act(() => { island()!.click() })
    expect(document.activeElement).toBe(host.querySelector('button[aria-label="Hide details"]'))
    act(() => { document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
    expect(host.querySelector('ul[aria-label="What runs in the background"]')).toBeNull()
    expect(document.activeElement).toBe(island())

    act(() => { island()!.click() })
    act(() => { host.querySelector<HTMLElement>('button[aria-label="Hide details"]')!.click() })
    expect(document.activeElement).toBe(island())

    // A click outside closes it and leaves focus where that click put it.
    const elsewhere = document.createElement('button')
    document.body.appendChild(elsewhere)
    act(() => { island()!.click() })
    elsewhere.focus()
    act(() => { elsewhere.dispatchEvent(pointer('pointerdown')) })
    expect(document.activeElement).toBe(elsewhere)
    elsewhere.remove()
  })
})

describe('the island carries the notice of its paused subagents', () => {
  let host: HTMLDivElement
  let root: Root
  // t1 ── a (working), t1 ── b (paused), t1 ── c (working) ── g, h, i (paused); x is a thread of its own.
  const sub = (id: string, parentThreadId: string) => ({ id, lineage: { parentThreadId, rootThreadId: 't1', relationship: 'subagent' } })
  const threads = [{ id: 't1' }, sub('a', 't1'), sub('b', 't1'), sub('c', 't1'), sub('g', 'c'), sub('h', 'c'), sub('i', 'c'), { id: 'x' }]
  const reset = new Date(Date.now() + 2 * 3_600_000).toISOString()
  const pausedTurn = (threadId: string, estimated = false): TurnState => ({
    threadId, turnId: `run:${threadId}`, phase: 'paused', updatedAt: new Date().toISOString(),
    pause: { runId: `run:${threadId}`, until: reset, estimated, autoResume: true, provider: 'claude', limitKind: 'five_hour' }
  })
  const setPaused = (...ids: string[]) => act(() => { useAppStore.setState({ threads: threads as never, turnStates: Object.fromEntries(ids.map((id) => [id, pausedTurn(id)])) }) })
  const client = { resumeNow: vi.fn(async () => undefined), cancel: vi.fn(async () => undefined) }
  const subs = [subagent('a', 'working'), subagent('b', 'paused'), { ...subagent('c', 'waiting'), waitingOn: [] }]
  const show = async (withIsland: boolean, other?: ComposerNoticeProps) => {
    await act(async () => root.render(createElement(ComposerNoticeProvider, null,
      createElement(PausedRunNotice, { threadId: 't1', client }),
      other ? createElement(ComposerNoticeSource, { notice: other }) : null,
      withIsland ? createElement(BackgroundWorkRow, { threadId: 't1', subagents: subs, work: undefined, onStopAll: () => undefined }) : null,
      createElement(ComposerNoticeSlot)
    )))
  }
  const rows = () => [...host.querySelectorAll('.composer-notice')].map((row) => row.textContent)
  const bar = () => host.querySelector<HTMLButtonElement>('.bgi-bar')!
  const tryNow = () => host.querySelector<HTMLButtonElement>('.bgi-notice-btn')!

  beforeEach(() => {
    client.resumeNow.mockClear()
    ;(window as unknown as { mousse: unknown }).mousse = {
      orchestrator: { abort: vi.fn() },
      threads: { stopBackground: vi.fn() },
      subagents: { list: async () => [], onUpdated: () => () => undefined }
    }
    host = document.createElement('div')
    document.body.appendChild(host)
    root = createRoot(host)
  })

  afterEach(() => {
    act(() => root.unmount())
    host.remove()
    useAppStore.setState({ threads: [], turnStates: {} })
  })

  it('says it on the pill, in its colour, with Try now, and not on a row of its own', async () => {
    setPaused('b')
    await show(true)
    expect(rows()).toEqual([])
    expect(host.querySelector<HTMLElement>('.bgi')!.dataset.notice).toBe('warning')
    expect(bar().getAttribute('aria-label')).toMatch(/^Sub b: Hit a usage limit · resumes \S+.*Show details$/)
    expect(bar().textContent).toMatch(/^Sub bHit a usage limit · resumes /)
    expect(tryNow().textContent).toBe('Try now')

    act(() => { tryNow().click() })
    await act(async () => { await Promise.resolve() })
    expect(client.resumeNow).toHaveBeenCalledWith('run:b', 'b')
    expect(tryNow().textContent).toBe('Resuming…')
    expect(tryNow().getAttribute('aria-busy')).toBe('true')
    expect(bar().textContent).toContain('Hit a usage limit · resuming…')

    // The list says it on the paused subagent's line too.
    act(() => { bar().click() })
    const line = [...host.querySelectorAll('li')].find((li) => li.querySelector('.bgi-line-title')?.textContent === 'Sub b')!
    expect(line.querySelector('.bgi-line-note')!.textContent).toBe('Hit a usage limit · resuming…')

    // The subagent continues: the pill is as before.
    setPaused()
    expect(host.querySelector<HTMLElement>('.bgi')!.dataset.notice).toBeUndefined()
    expect(rows()).toEqual([])
  })

  it('names how many when several are paused, one of them deeper down, and Try now resumes each', async () => {
    setPaused('b', 'g', 'x')
    await show(true)
    expect(rows()).toEqual([])
    expect(bar().textContent).toMatch(/^2 subagentsHit a usage limit · resumes /)
    expect(tryNow().title).toBe('Resume the paused subagents now')
    act(() => { tryNow().click() })
    await act(async () => { await Promise.resolve() })
    expect(client.resumeNow.mock.calls.map((call) => call[1]).sort()).toEqual(['b', 'g'])
  })

  it('sits above the notice row in the chat, so it never covers one (the layout is checked in island-notice-electron)', () => {
    const chat = readFileSync(resolve('src/renderer/components/OrchestratorChat.tsx'), 'utf8')
    expect(chat.indexOf('<BackgroundWorkRow ')).toBeGreaterThan(0)
    expect(chat.indexOf('<BackgroundWorkRow ')).toBeLessThan(chat.indexOf('<ComposerNoticeSlot />'))
  })

  it('keeps the notice when one of several paused below the same subagent continues and the words stay the same', async () => {
    const setEstimated = (...ids: string[]) => act(() => { useAppStore.setState({ threads: threads as never, turnStates: Object.fromEntries(ids.map((id) => [id, pausedTurn(id, true)])) }) })
    setEstimated('g', 'h', 'i')
    await show(true)
    expect(bar().textContent).toBe('Sub cHit a usage limit · reset time unknown')
    setEstimated('h', 'i')
    expect(bar().textContent).toBe('Sub cHit a usage limit · reset time unknown')
    expect(tryNow()).not.toBeNull()
    expect(rows()).toEqual([])
  })

  it('shows why Try now failed in the tooltip, as the line may be cut', async () => {
    client.resumeNow.mockRejectedValueOnce(new Error('offline'))
    setPaused('b')
    await show(true)
    act(() => { tryNow().click() })
    await act(async () => { await Promise.resolve(); await Promise.resolve() })
    expect(host.querySelector<HTMLElement>('.bgi')!.dataset.notice).toBe('error')
    const text = host.querySelector('.bgi-notice-text')!.textContent!
    expect(bar().title.startsWith(`${text}. Hit a usage limit`)).toBe(true)
  })

  it('keeps every other notice on its row, and the row comes back when no island shows', async () => {
    setPaused('b')
    await show(true, { tone: 'error', title: 'Could not send the message' })
    expect(rows()).toEqual(['Could not send the message'])
    await show(false)
    expect(rows()).toHaveLength(1)
    expect(rows()[0]).toMatch(/^Subagent hit a usage limit · resumes .*Try now$/)
  })
})

describe('a scheduled job\'s line', () => {
  const now = new Date(2026, 11, 4, 10, 0)
  const at = (hour: number, day = 4) => new Date(2026, 11, day, hour, 0).toISOString()
  it.each([
    ['its cadence and its next run', job('j', { nextRunAt: at(12) }), /^Every 2 hours · next \d/],
    ['a next run on another day by its day', job('j', { nextRunAt: at(9, 5) }), /^Every 2 hours · next tomorrow /],
    ['only its cadence when paused', job('j', { paused: true }), /^Paused · Every 2 hours$/],
    ['a one-off once, with its time', job('j', { schedule: { kind: 'once', runAt: at(15) }, nextRunAt: at(15) }), /^Once, \d[^·]*$/],
    ['one run only when started as such', job('j', { schedule: { kind: 'manual' } }), /^Only when run$/]
  ])('says %s', (_case, entry, text) => {
    expect(jobNote(entry, now)).toMatch(text)
  })
})

describe('the row of a thread of another computer', () => {
  it('reads the picture again when its stream could only say that it changed (too large to send whole)', async () => {
    const { useBackgroundWork } = await import('../../src/renderer/hooks/useBackgroundWork')
    const { useAppStore } = await import('../../src/renderer/stores/appStore')
    const id = 'nod_0123456789abcdefghjkmnpqrs:t1'
    let push!: (work: ThreadBackgroundWork) => void
    const whole = { ...work([item('mon-1', 'command', 'Watch the build')]), threadId: id }
    const backgroundWork = vi.fn(async () => ({ ...work([]), threadId: id }))
    ;(window as unknown as { mousse: unknown }).mousse = {
      threads: { backgroundWork, onBackgroundWork: (listener: typeof push) => { push = listener; return () => undefined } }
    }
    const host = document.createElement('div')
    const root = createRoot(host)
    function Row() {
      const shown = useBackgroundWork(id)
      return createElement('span', null, shown ? shown.items.map((entry) => entry.description).join(',') : 'unread')
    }
    await act(async () => root.render(createElement(Row)))
    expect(host.textContent).toBe('unread')
    backgroundWork.mockResolvedValueOnce(whole)
    await act(async () => push({ threadId: id, omitted: true } as unknown as ThreadBackgroundWork))
    expect(backgroundWork).toHaveBeenLastCalledWith(id)
    expect(host.textContent).toBe('Watch the build')
    // A whole picture is taken as it comes: nothing runs any more.
    await act(async () => push({ ...work([]), threadId: id }))
    expect(host.textContent).toBe('unread')
    act(() => root.unmount())
    useAppStore.setState({ backgroundWorkByThread: {} })
  })
})

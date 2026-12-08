// @vitest-environment jsdom
/**
 * The Automations inbox: grouping runs as data, the page's keys (j/k, Enter, e, u, 1–4, /, ?), Manage (on/off, Edit,
 * Delete, Tuning), the run strip, the project dot, and the draft card in its states (a draft, on, discarded).
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AutomationIndex, AutomationItem } from '../../src/shared/automations'
import type { AutomationInbox, InboxRun } from '../../src/shared/automationInbox'
import {
  groupOf, inboxGroups, moveCursor, projectDotCount, resolvable, rowKey, runLine, automationsById, dotLabel
} from '../../src/renderer/components/automations/inbox/inboxModel'
import { onLine, whenChoices } from '../../src/renderer/components/automations/DraftCard'
import { draftIdOf } from '../../src/renderer/components/automations/inbox/ChatDraftCard'
import { setInboxClient, useInboxStore, openRun } from '../../src/renderer/components/automations/inbox/inboxStore'
import { useAppStore } from '../../src/renderer/stores/appStore'
import { CONNECTING_SHOWN_AFTER_MS, forgetServiceConnection } from '../../src/renderer/lib/serviceConnection'

vi.mock('../../src/renderer/components/bots/face/BotFace', () => ({ BotFace: () => null, BotFaceStill: () => null }))
vi.mock('../../src/renderer/lib/openThread', () => ({ openThread: vi.fn(async () => undefined) }))

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const ZONE = Intl.DateTimeFormat().resolvedOptions().timeZone
const computer = { name: 'Desk', timeZone: ZONE, local: true }
const NOW = new Date()
const ago = (minutes: number) => new Date(NOW.getTime() - minutes * 60_000).toISOString()

function automation(patch: Partial<AutomationItem> & { id: string }): AutomationItem {
  return {
    key: `job:${patch.id}`, kind: 'job', name: patch.id, trigger: 'time', whenText: '', schedule: { kind: 'cron', expr: '0 9 * * *' },
    who: { kind: 'agent', name: 'Default agent' }, paused: false, runs: [], link: { kind: 'job', jobId: patch.id }, computer,
    where: { projectId: 'p1', name: 'mousse' }, ...patch
  }
}

let n = 0
function run(patch: Partial<InboxRun> & { jobId: string }): InboxRun {
  n += 1
  return { id: `run_00000000-0000-0000-0000-${String(n).padStart(12, '0')}`, jobName: patch.jobId, number: n, startedAt: ago(n), state: 'done', usage: [], items: [], projectId: 'p1', ...patch }
}
const item = (kind: 'needs_you' | 'failed' | 'approval', patch: Partial<InboxRun['items'][number]> = {}) => ({ id: `item-${kind}-${n}`, runId: '', kind, assignee: { kind: 'person' as const }, createdAt: ago(1), ...patch })

const AUTOMATIONS = [
  automation({ id: 'nightly', name: 'Nightly review' }),
  automation({ id: 'deps', name: 'Deps bump', where: { projectId: 'p2', name: 'mousse-plus' } }),
  automation({ id: 'pip', name: 'Morning summary', who: { kind: 'bot', name: 'Pip', look: { colour: 'teal', accessory: 'none' } } })
]
const live = run({ jobId: 'nightly', state: 'running', threadId: 't-live' })
const needs = run({ jobId: 'nightly', level: 'needs_you', summary: 'One risky migration in #412', threadId: 't-needs', items: [item('needs_you')], pr: { number: 412, url: 'u' } })
const failed = run({ jobId: 'deps', state: 'failed', error: 'No access', items: [item('failed')], projectId: 'p2' })
const bot = run({ jobId: 'pip', level: 'needs_you', summary: 'Calendar clash', botId: 'bot_1', items: [item('needs_you', { assignee: { kind: 'bot', botId: 'bot_1' } })] })
const noReport = run({ jobId: 'nightly', threadId: 't-none' })
const fyi = run({ jobId: 'deps', level: 'fyi', summary: '3 patch updates merged', projectId: 'p2', usage: [{ model: 'claude-x', input: 1_000, output: 200, cacheRead: 0, cacheWrite: 0 }] })
const resolved = run({ jobId: 'nightly', level: 'needs_you', summary: 'Reply to the reviewer', items: [item('needs_you', { resolvedAt: ago(1), resolvedBy: 'person' })] })
const quiet1 = run({ jobId: 'nightly', level: 'quiet', summary: 'Nothing new' })
const quiet2 = run({ jobId: 'deps', level: 'quiet', projectId: 'p2' })
const RUNS = [live, needs, failed, bot, noReport, fyi, resolved, quiet1, quiet2]
const byId = automationsById(AUTOMATIONS)

describe('the Runs list as data', () => {
  it('groups live runs on top, Needs you with bots folded, No report under Worth a look, resolved runs in FYI, quiet folded', () => {
    expect(groupOf(live)).toBe('live')
    expect(groupOf(needs)).toBe('needs_you')
    expect(groupOf(failed)).toBe('needs_you')
    expect(groupOf(bot)).toBe('needs_you')
    // No report is never quiet.
    expect(groupOf(noReport)).toBe('look')
    expect(groupOf(resolved)).toBe('fyi')
    expect(groupOf(quiet1)).toBe('quiet')
    const groups = inboxGroups(RUNS, {}, byId, { bots: false, quiet: false })
    expect(groups.map((group) => [group.key, group.count, group.rows.map((row) => (row.kind === 'run' ? row.run.id : `fold:${row.fold}`))])).toEqual([
      ['live', 1, [live.id]],
      ['needs_you', 2, [needs.id, failed.id, 'fold:bots']],
      ['look', 1, [noReport.id]],
      ['fyi', 2, [fyi.id, resolved.id]],
      ['quiet', 2, ['fold:quiet']]
    ])
    const open = inboxGroups(RUNS, {}, byId, { bots: true, quiet: true })
    expect(open.find((group) => group.key === 'needs_you')!.rows.map(rowKey)).toEqual([needs.id, failed.id, 'fold:bots', bot.id])
    expect(open.find((group) => group.key === 'quiet')!.rows).toHaveLength(3)
    expect(open.find((group) => group.key === 'fyi')!.rows.find((row) => row.kind === 'run' && row.run.id === resolved.id)).toMatchObject({ resolved: true })
  })

  it('filters by automation, project group and words', () => {
    const only = (filter: Parameters<typeof inboxGroups>[1]) => inboxGroups(RUNS, filter, byId, { bots: true, quiet: true }).flatMap((group) => group.rows).filter((row) => row.kind === 'run').map((row) => (row.kind === 'run' ? row.run.id : ''))
    expect(only({ automationId: 'deps' })).toEqual([failed.id, fyi.id, quiet2.id])
    expect(only({ project: { name: 'mousse-plus', projectIds: ['p2'] } })).toEqual([failed.id, fyi.id, quiet2.id])
    expect(only({ text: 'migration' })).toEqual([needs.id])
  })

  it('moves the cursor within the rows, and resolves only an open item of the person\'s', () => {
    const rows = inboxGroups(RUNS, {}, byId, { bots: false, quiet: false }).flatMap((group) => group.rows)
    expect(rowKey(moveCursor(rows, null, 1)!)).toBe(live.id)
    expect(rowKey(moveCursor(rows, null, -1)!)).toBe('fold:quiet')
    expect(rowKey(moveCursor(rows, live.id, 1)!)).toBe(needs.id)
    expect(rowKey(moveCursor(rows, live.id, -1)!)).toBe(live.id)
    expect(resolvable(rows, needs.id, undefined)?.id).toBe(needs.id)
    expect(resolvable(rows, noReport.id, needs)).toBeUndefined()
    expect(resolvable(rows, 'fold:bots', needs)?.id).toBe(needs.id)
    expect(resolvable(rows, null, bot)).toBeUndefined()
  })

  it('says what a run does, and the project dot', () => {
    expect(runLine(live, NOW)).toBe('Running')
    expect(runLine(failed, NOW)).toBe('Failed: No access')
    expect(runLine(noReport, NOW)).toBe('No report')
    expect(runLine(run({ jobId: 'x', state: 'paused_usage' }), NOW)).toBe('Paused for usage')
    expect(projectDotCount({ byProject: { p1: 2, p2: 1 }, total: 3 }, ['p1', 'p2'])).toBe(3)
    expect(projectDotCount(null, ['p1'])).toBe(0)
    expect(dotLabel(1)).toBe('1 run needs you')
    expect(dotLabel(2)).toBe('2 runs need you')
  })
})

describe('the draft card as data', () => {
  it('offers the draft\'s own time first, then presets; a draft that is on says its current state', () => {
    const choices = whenChoices({ kind: 'cron', expr: '0 5 * * 4' }, NOW)
    expect(choices[0]!.value).toBe('cron:0 5 * * 4')
    expect(choices.map((choice) => choice.value)).toContain('cron:0 9 * * *')
    expect(whenChoices({ kind: 'cron', expr: '0 9 * * *' }, NOW).filter((choice) => choice.value === 'cron:0 9 * * *')).toHaveLength(1)
    const next = new Date(NOW.getTime() + 3_600_000).toISOString()
    expect(onLine(automation({ id: 'a', next: { at: next, timeZone: ZONE } }), NOW, ZONE)).toMatch(/^On · next /)
    expect(onLine(automation({ id: 'a', paused: true }), NOW, ZONE)).toBe('Paused')
    expect(onLine(automation({ id: 'a', trigger: 'on_demand' }), NOW, ZONE)).toBe('On · when you run it')
  })

  it('reads the draft id from the tool\'s result in any shape a runtime gives it', () => {
    expect(draftIdOf({}, { draftId: 'd1', problems: [] })).toBe('d1')
    expect(draftIdOf({}, '{"draftId":"d2","problems":[]}')).toBe('d2')
    expect(draftIdOf({}, [{ type: 'text', text: '{"draftId":"d3"}' }])).toBe('d3')
    expect(draftIdOf({ draftId: 'd4' }, 'Which project should it run in?')).toBe('d4')
    expect(draftIdOf({}, undefined)).toBeUndefined()
  })
})

// ── The page ──────────────────────────────────────────────────────────────────────────────────

let root: Root
let host: HTMLElement

function inboxOf(runs: InboxRun[], extra: Partial<AutomationInbox> = {}): AutomationInbox {
  return { runs, tuning: [], meta: [], month: { key: '2026-11', label: 'API keys · Nov', byJob: { deps: { tokens: 1200, costUsd: 0 }, nightly: { tokens: 9000, costUsd: 0.42 } } }, generatedAt: '', ...extra }
}

/** Main's service connection changes, as the window's bridge delivers them. */
let serviceChanged: ((state: string) => void) | null = null

function api(index: AutomationIndex, inbox: AutomationInbox) {
  const request = vi.fn(async (method: string, _params?: unknown) => {
    switch (method) {
      case 'automations.list': return index
      case 'automations.inbox.list': return inbox
      case 'automations.inbox.counts': return { byProject: { p1: 1 }, total: 1 }
      case 'automations.inbox.resolve': return { resolved: 1 }
      case 'automations.inbox.undo': return { runId: needs.id }
      case 'automations.inbox.calibrate': return {}
      case 'automations.tuning.remove': return { removed: true }
      case 'automations.drafts.turnOn': return { job: {} }
      case 'bots.personal.list': return { bots: [] }
      default: throw new Error(method)
    }
  })
  return {
    platformRequest: { request },
    scheduled: {
      list: vi.fn(async () => []), onUpdated: vi.fn(() => () => undefined), update: vi.fn(async () => ({})),
      pause: vi.fn(async () => null), resume: vi.fn(async () => null), delete: vi.fn(async () => true), run: vi.fn(async () => null)
    },
    personalBots: { onChanged: vi.fn(() => () => undefined) },
    threads: { select: vi.fn(async () => undefined), listAll: vi.fn(async () => []) },
    pullRequests: { detail: vi.fn(async () => ({ state: 'open', checks: 'passing', headSha: 'abc' })) },
    settings: { getOptions: async () => ({ llmProviders: [] }), get: async () => ({ permissions: { defaultMode: 'accept_edits' }, provider: {} }) },
    projects: { list: async () => [] },
    orchestrator: { sendToThread: vi.fn(async () => ({})), abort: vi.fn(async () => true), answerQuestionsDetailed: vi.fn(async () => ({ ok: true })) },
    app: {
      serviceConnection: vi.fn(async () => 'ready'),
      onServiceConnectionChanged: vi.fn((cb: (state: string) => void) => { serviceChanged = cb; return () => { serviceChanged = null } })
    }
  }
}

async function mount(runs: InboxRun[] = RUNS, items: AutomationItem[] = AUTOMATIONS, extra: Partial<AutomationInbox> = {}) {
  const mousse = api({ items, computer: { name: 'Desk', timeZone: ZONE }, unavailable: [], generatedAt: '' }, inboxOf(runs, extra))
  ;(window as unknown as { mousse: unknown }).mousse = mousse
  const { AutomationsInbox } = await import('../../src/renderer/components/automations/inbox/AutomationsInbox')
  await act(async () => root.render(createElement(AutomationsInbox, { active: true })))
  await act(async () => {})
  return mousse
}

const $ = <T extends Element = HTMLElement>(selector: string) => document.querySelector<T>(selector)
const $$ = (selector: string) => [...document.querySelectorAll<HTMLElement>(selector)]
const click = async (element: Element | null | undefined) => {
  if (!element) throw new Error('nothing to click')
  await act(async () => { element.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true })) })
}
const press = async (key: string) => {
  await act(async () => { document.body.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })) })
  await act(async () => {})
}
const calls = (mousse: ReturnType<typeof api>, method: string) => mousse.platformRequest.request.mock.calls.filter(([name]) => name === method)

beforeEach(() => {
  forgetServiceConnection()
  setInboxClient(null)
  useInboxStore.setState({ index: null, inbox: null, counts: null, loadedAt: 0, filter: {}, openRunId: null, pane: 'run', editJobId: null, manageExpanded: null, actionError: null, folds: { bots: false, quiet: false }, composing: null })
  useAppStore.setState({ activeThreadId: null, scheduledOpen: true, projects: [], threads: [] })
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  vi.restoreAllMocks()
})

describe('the inbox page', () => {
  it('lists the runs in their groups, opens the first that needs you as the ordinary thread, and never resolves on open', async () => {
    const mousse = await mount()
    expect($$('[data-testid="inbox-group"]').map((group) => group.dataset.group)).toEqual(['live', 'needs_you', 'look', 'fyi', 'quiet'])
    expect($('[data-group="needs_you"] .inbox-group-count')?.textContent).toBe('2')
    expect($('[data-testid="inbox-fold-bots"]')?.textContent).toContain('Assigned to bots · 1')
    expect($(`[data-run-id="${noReport.id}"] .inbox-row-summary`)?.textContent).toBe('No report')
    expect($(`[data-run-id="${needs.id}"] [data-testid="inbox-pr-chip"]`)?.textContent).toContain('412')
    // The first row with a thread opens: its thread becomes the workspace's.
    expect(useInboxStore.getState().openRunId).toBe(live.id)
    expect(useAppStore.getState().activeThreadId).toBe('t-live')
    await click($(`[data-run-id="${needs.id}"]`))
    expect(useAppStore.getState().activeThreadId).toBe('t-needs')
    expect(mousse.threads.select).toHaveBeenLastCalledWith('t-needs')
    expect(calls(mousse, 'automations.inbox.resolve')).toHaveLength(0)
  })

  it('moves with j/k, resolves with e, undoes with u, jumps with 1–4, unfolds with Enter, filters with / and shows the keys with ?', async () => {
    const mousse = await mount()
    await press('j')
    expect(useInboxStore.getState().openRunId).toBe(needs.id)
    await press('e')
    expect(calls(mousse, 'automations.inbox.resolve')).toEqual([['automations.inbox.resolve', { runId: needs.id }]])
    await press('u')
    expect(calls(mousse, 'automations.inbox.undo')).toHaveLength(1)
    await press('2')
    expect(useInboxStore.getState().openRunId).toBe(noReport.id)
    // e on a run with nothing open does nothing.
    await press('e')
    expect(calls(mousse, 'automations.inbox.resolve')).toHaveLength(1)
    await press('4')
    await press('Enter')
    expect(useInboxStore.getState().folds.quiet).toBe(true)
    expect($$(`[data-run-id="${quiet1.id}"]`)).toHaveLength(1)
    await press('?')
    expect($('[data-testid="inbox-keys"]')?.textContent).toContain('Resolve')
    await press('/')
    expect($('[data-testid="inbox-search"]')).not.toBeNull()
  })

  it('filters to an automation by its name, with one line of when and where, and no spend', async () => {
    await mount()
    await click($(`[data-run-id="${needs.id}"] .inbox-row-name`))
    expect($('[data-testid="inbox-filter-automation"]')?.textContent).toContain('Nightly review')
    expect($('[data-testid="inbox-filter-meta"]')?.textContent).toMatch(/^Daily at 9:00.*, in mousse$/)
    expect($('[data-testid="inbox-filter-automation"]')?.textContent).not.toMatch(/\$|tokens/)
    expect($$('[data-testid="inbox-run"]').every((row) => [live.id, needs.id, noReport.id, resolved.id, quiet1.id].includes(row.dataset.runId!))).toBe(true)
    await click($('[aria-label="Show all runs"]'))
    expect($('[data-testid="inbox-filter-automation"]')).toBeNull()
  })

  it('keeps the normal interval wording alongside a watched host in Manage',async()=>{
    await mount([], [automation({id:'watched',schedule:{kind:'interval',minutes:15},whenText:'when example.com changes',who:{kind:'bot',name:'Pip'}})])
    await click($('[data-testid="inbox-manage-btn"]'))
    const row=$('[data-automation="watched"]')!
    expect(row.querySelector('td:nth-child(2)')?.textContent).toBe('Every 15 min · when example.com changes')
  })

  it('shows Manage as a table with a switch per row: When, Who, Next run, Last run; no spend; the rest in the menu', async () => {
    const next = new Date(NOW.getTime() + 3_600_000).toISOString()
    const mousse = await mount(RUNS, [{ ...AUTOMATIONS[0]!, next: { at: next, timeZone: ZONE } }, AUTOMATIONS[1]!, automation({ id: 'off', name: 'Deploy preview', paused: true })], {
      tuning: [{ id: 'tune_00000000-0000-0000-0000-000000000001', jobId: 'nightly', kind: 'noisy', runNumber: 14, text: 'Too noisy: “Main is green” was reported as FYI', createdAt: ago(60) }]
    })
    await click($('[data-testid="inbox-manage-btn"]'))
    const rows = $$('[data-testid="inbox-manage-row"]')
    expect(rows.map((row) => row.dataset.automation)).toEqual(['nightly', 'deps', 'off'])
    expect($$('[data-testid="inbox-manage"] th').map((th) => th.textContent)).toEqual(['Name', 'When', 'Who', 'Next run', 'Last run', 'On', ''])
    expect(rows[1]!.querySelector('.inbox-table-project')?.textContent).toBe('mousse-plus')
    expect(rows.map((row) => row.querySelector('[data-testid="inbox-manage-last"]')?.textContent)).toEqual(['Running', 'Failed', '—'])
    expect(rows[0]!.querySelector('[data-testid="inbox-manage-next"]')?.textContent).not.toBe('—')
    expect(rows[2]!.querySelector('[data-testid="inbox-manage-next"]')?.textContent).toBe('Paused')
    expect(rows[2]!.hasAttribute('data-off')).toBe(true)
    // No spend, anywhere in Manage.
    expect($('[data-testid="inbox-manage"]')?.textContent).not.toMatch(/\$0|12k|1\.2k|9k/)
    // The switch pauses and resumes; the menu does not.
    await click(rows[0]!.querySelector('[role="switch"]'))
    expect(mousse.scheduled.pause).toHaveBeenCalledWith('nightly')
    await click(rows[2]!.querySelector('[role="switch"]'))
    expect(mousse.scheduled.resume).toHaveBeenCalledWith('off')
    const choose = async (name: string, testId: string) => {
      await click($(`[aria-label="More actions for ${name}"]`))
      await click($(`[data-testid="${testId}"]`))
    }
    await click($('[aria-label="More actions for Deps bump"]'))
    expect($('[data-testid="inbox-manage-toggle"]')).toBeNull()
    await click($('[data-testid="inbox-manage-run"]'))
    expect(mousse.scheduled.run).toHaveBeenCalledWith('deps')
    await choose('Nightly review', 'inbox-tuning-toggle')
    expect($('[data-testid="inbox-tuning-note"]')?.textContent).toContain('run 14')
    await click($('[data-testid="inbox-tuning-remove"]'))
    expect(calls(mousse, 'automations.tuning.remove')).toEqual([['automations.tuning.remove', { noteId: 'tune_00000000-0000-0000-0000-000000000001' }]])
    await choose('Deps bump', 'inbox-manage-delete')
    expect($('[role="dialog"]')?.textContent).toContain('Delete “Deps bump”?')
    await click($('[data-testid="automation-delete-confirm"]'))
    expect(mousse.scheduled.delete).toHaveBeenCalledWith('deps')
    await choose('Nightly review', 'inbox-manage-edit')
    expect(useInboxStore.getState()).toMatchObject({ pane: 'edit', editJobId: 'nightly' })
  })

  it('shows one automation with no runs: its next run, Run now and Edit', async () => {
    const next = new Date(NOW.getTime() + 3_600_000).toISOString()
    const mousse = await mount([], [automation({ id: 'nightly', name: 'Nightly review', next: { at: next, timeZone: ZONE } })])
    expect($('[data-testid="inbox-empty-card"]')?.textContent).toContain('Nightly review')
    expect($('[data-testid="inbox-empty-card"]')?.textContent).toContain('Next run ')
    await click($('[data-testid="inbox-run-now"]'))
    expect(mousse.scheduled.run).toHaveBeenCalledWith('nightly')
  })
})

describe('creating an automation', () => {
  const RUN_ID = 'run:thread:manager:ordinal:1'
  const typeIn = async (input: HTMLInputElement, text: string) => {
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, text)
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
  }
  const enter = async (input: HTMLInputElement) => {
    await act(async () => { input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })) })
    await act(async () => {})
  }
  const draft = automation({ id: 'd-new', name: 'Triage new issues', draft: { draftId: 'd-new', problems: [], prompt: 'Triage' } as AutomationItem['draft'] })

  /**
   * The manager: the send answers with its run at once (`await: 'ack'`); the turn's outcome comes as a turn event
   * (`emit`), or from `automations.manager.turn` (`turn`), which says working until a test changes it.
   */
  async function mountComposer() {
    const items: AutomationItem[] = []
    const mousse = await mount([], items)
    let listener: ((state: unknown) => void) | undefined
    const turn: { value: { status: string; error?: string } } = { value: { status: 'working' } }
    let runs = 0
    mousse.orchestrator.sendToThread.mockImplementation(async () => ({ message: '', actions: [], runId: runs++ ? `${RUN_ID}${runs}` : RUN_ID, accepted: true }))
    Object.assign(mousse.orchestrator, {
      onTurnState: vi.fn((cb: (state: unknown) => void) => { listener = cb; return () => { if (listener === cb) listener = undefined } }),
      isTurnActive: vi.fn(async () => true)
    })
    const request = mousse.platformRequest.request.getMockImplementation()!
    mousse.platformRequest.request.mockImplementation(async (method: string, params?: unknown) => {
      if (method === 'automations.manager.thread') return { threadId: 'manager' }
      if (method === 'automations.manager.turn') return { turn: turn.value }
      if (method === 'automations.drafts.nextWho') return {}
      if (method === 'automations.list') return { items, computer: { name: 'Desk', timeZone: ZONE }, unavailable: [], generatedAt: '' }
      return request(method, params)
    })
    const emit = async (state: Record<string, unknown>) => {
      await act(async () => { listener?.({ threadId: 'manager', updatedAt: '', ...state }) })
      await act(async () => {})
    }
    const create = async (text: string) => {
      const input = $<HTMLInputElement>('[data-testid="inbox-composer"]')!
      await typeIn(input, text)
      await enter(input)
      return input
    }
    return { mousse, items, turn, emit, create, listening: () => Boolean(listener) }
  }

  afterEach(() => { act(() => { useInboxStore.setState({ composing: null }) }); localStorage.clear() })

  it('sends for an ack only: the composer clears and the pane shows the manager working while its turn goes on', async () => {
    const { mousse, create, listening } = await mountComposer()
    expect($<HTMLButtonElement>('[data-testid="inbox-composer-send"]')!.disabled).toBe(true)
    const input = await create('Every weekday at 9, triage new issues')
    expect(mousse.orchestrator.sendToThread).toHaveBeenCalledWith('manager', { content: expect.stringContaining('triage new issues'), await: 'ack' })
    expect(input.value).toBe('')
    expect(useInboxStore.getState()).toMatchObject({ pane: 'drafts', composing: { status: 'working', threadId: 'manager', runId: RUN_ID } })
    expect($('[data-testid="inbox-request"]')?.dataset.state).toBe('working')
    expect($('[data-testid="inbox-drafts-row"]')?.dataset.state).toBe('working')
    expect(listening()).toBe(true)
    // The request is kept for a reload.
    expect(JSON.parse(localStorage.getItem('mousse.automations.request.default')!)).toMatchObject({ runId: RUN_ID, status: 'working' })
  })

  it('says Connecting… while the service is out of reach, keeps the words and sends nothing until it is back', async () => {
    const { mousse } = await mountComposer()
    const input = $<HTMLInputElement>('[data-testid="inbox-composer"]')!
    const createReachable = () => !$('[data-testid="inbox-composer-send"]')!.closest('[inert], [aria-hidden="true"]')
    expect(createReachable()).toBe(true)
    await act(async () => { serviceChanged!('reconnecting') })
    await act(async () => { await new Promise((done) => setTimeout(done, CONNECTING_SHOWN_AFTER_MS + 20)) })
    expect(input.placeholder).toBe('Connecting…')
    expect(createReachable()).toBe(false)
    await typeIn(input, 'Every weekday at 9, triage new issues')
    await enter(input)
    expect(mousse.orchestrator.sendToThread).not.toHaveBeenCalled()
    expect(input.value).toBe('Every weekday at 9, triage new issues')

    await act(async () => { serviceChanged!('ready') })
    expect(input.placeholder).toBe('Describe an automation…')
    expect(createReachable()).toBe(true)
    await enter(input)
    expect(mousse.orchestrator.sendToThread).toHaveBeenCalledTimes(1)
  })

  it('clears the composer and shows the request working before the service has answered the send', async () => {
    const { mousse, create } = await mountComposer()
    let answer: (value: unknown) => void = () => undefined
    mousse.orchestrator.sendToThread.mockImplementationOnce(() => new Promise((done) => { answer = done }))
    const input = await create('Every weekday at 9, triage new issues')
    // The send is still out: the words are on the card, not in the composer.
    expect(input.value).toBe('')
    expect(useInboxStore.getState().composing).toMatchObject({ status: 'working', text: 'Every weekday at 9, triage new issues', threadId: 'manager' })
    expect(useInboxStore.getState().composing?.runId).toBeUndefined()
    expect($('[data-testid="inbox-request"]')?.dataset.state).toBe('working')
    await act(async () => { answer({ message: '', actions: [], runId: RUN_ID, accepted: true }) })
    await act(async () => {})
    expect(useInboxStore.getState().composing?.runId).toBe(RUN_ID)
  })

  it('learns the outcome from the turn\'s events: another turn is not its; done lights the draft it wrote', async () => {
    const { items, emit, create } = await mountComposer()
    await create('Every weekday at 9, triage new issues')
    await emit({ turnId: 'run:thread:manager:ordinal:0', phase: 'completed' })
    expect(useInboxStore.getState().composing?.status).toBe('working')
    items.push(draft)
    await emit({ turnId: RUN_ID, phase: 'completed' })
    expect(useInboxStore.getState().composing?.status).toBe('done')
    expect($('[data-testid="inbox-request"]')).toBeNull()
    expect($('[data-testid="automation-draft-card"]')?.hasAttribute('data-fresh')).toBe(true)
    expect(localStorage.getItem('mousse.automations.request.default')).toBeNull()
  })

  it('says the manager replied without a draft when its turn ends with none', async () => {
    const { emit, create } = await mountComposer()
    await create('What can you automate?')
    await emit({ turnId: RUN_ID, phase: 'completed' })
    expect($('[data-testid="inbox-request"]')?.dataset.state).toBe('done')
  })

  it('shows the error a failed turn event carries, and Retry sends the same words again', async () => {
    const { mousse, emit, create } = await mountComposer()
    await create('Rotate the staging keys every Monday')
    // The engine's `[code]` in front of the message is not shown.
    await emit({ turnId: RUN_ID, phase: 'failed', error: '[no_model_selected] No model is set up.' })
    expect($('[data-testid="inbox-request"]')?.dataset.state).toBe('failed')
    expect($('[data-testid="inbox-request-error"]')?.textContent).toBe('No model is set up.')
    expect($('[data-testid="inbox-drafts-row"]')?.dataset.state).toBe('failed')
    await click($('[data-testid="inbox-request-retry"]'))
    await act(async () => {})
    expect(mousse.orchestrator.sendToThread).toHaveBeenCalledTimes(2)
    expect(mousse.orchestrator.sendToThread.mock.calls[1]![1]).toEqual(mousse.orchestrator.sendToThread.mock.calls[0]![1])
    expect($('[data-testid="inbox-request"]')?.dataset.state).toBe('working')
  })

  it('does not lose an outcome that came before it subscribed: it reads the run when the watch starts', async () => {
    const { turn, create } = await mountComposer()
    // The turn failed before it showed any phase: no event comes, the run says so.
    turn.value = { status: 'failed', error: 'The provider refused the request.' }
    await create('Nightly review')
    await act(async () => {})
    expect($('[data-testid="inbox-request"]')?.dataset.state).toBe('failed')
    expect($('[data-testid="inbox-request-error"]')?.textContent).toBe('The provider refused the request.')
  })

  it('picks a working request up again after a reload and settles it from its run', async () => {
    const { turn, items } = await mountComposer()
    localStorage.setItem('mousse.automations.request.default', JSON.stringify({ at: Date.now() - 5_000, threadId: 'manager', runId: RUN_ID, text: 'Nightly review', status: 'working', known: [] }))
    act(() => { useInboxStore.setState({ composing: null }) })
    items.push(draft)
    turn.value = { status: 'completed' }
    const { restoreRequest } = await import('../../src/renderer/components/automations/inbox/inboxStore')
    await act(async () => { restoreRequest('default') })
    await act(async () => {})
    expect(useInboxStore.getState().composing).toMatchObject({ status: 'done', runId: RUN_ID })
  })

  it('keeps a Stop a Stop, and only the newest of two sends counts', async () => {
    const { mousse, emit, create } = await mountComposer()
    await create('First')
    await create('Second')
    const second = useInboxStore.getState().composing!
    expect(second.text).toBe('Second')
    expect(second.runId).not.toBe(RUN_ID)
    // The first turn ending does not settle the second.
    await emit({ turnId: RUN_ID, phase: 'completed' })
    expect(useInboxStore.getState().composing?.status).toBe('working')
    await click($('[data-testid="inbox-request-stop"]'))
    expect(mousse.orchestrator.abort).toHaveBeenCalledWith('manager')
    await emit({ turnId: second.runId, phase: 'completed' })
    expect(useInboxStore.getState().composing?.status).toBe('stopped')
  })

  it('shows a refused send on the request card, with Retry and Edit; the composer is free', async () => {
    const { mousse, create } = await mountComposer()
    mousse.orchestrator.sendToThread.mockImplementationOnce(async () => ({ message: '', actions: [], requestAcknowledged: false, error: { code: 'thread_busy', message: 'The service is not running.' } }))
    const input = await create('Nightly review')
    expect(input.value).toBe('')
    expect($('[data-testid="inbox-composer-error"]')).toBeNull()
    expect($('[data-testid="inbox-request"]')?.dataset.state).toBe('failed')
    expect($('[data-testid="inbox-request-error"]')?.textContent).toBe('The service is not running.')
    await click($('[data-testid="inbox-request-edit"]'))
    await act(async () => {})
    expect(input.value).toBe('Nightly review')
    expect(useInboxStore.getState().composing).toBeNull()
  })

  it('waits with a turn a usage limit holds, offers no Retry, and still learns how it ends', async () => {
    const { items, emit, create, turn } = await mountComposer()
    await create('Nightly review')
    await emit({ turnId: RUN_ID, phase: 'paused' })
    expect(useInboxStore.getState().composing).toMatchObject({ status: 'working', waiting: true })
    expect($('[data-testid="inbox-request"]')?.dataset.state).toBe('waiting')
    expect($('[data-testid="inbox-request-retry"]')).toBeNull()
    // A read of the run that says paused keeps it waiting, too.
    turn.value = { status: 'paused' }
    const { checkRequest } = await import('../../src/renderer/components/automations/inbox/inboxStore')
    await act(async () => { await checkRequest(useInboxStore.getState().composing!.at) })
    expect(useInboxStore.getState().composing?.status).toBe('working')
    items.push(draft)
    await emit({ turnId: RUN_ID, phase: 'thinking' })
    expect(useInboxStore.getState().composing?.waiting).toBe(false)
    await emit({ turnId: RUN_ID, phase: 'completed' })
    expect(useInboxStore.getState().composing?.status).toBe('done')
  })

  it('stops a queued send by taking it out of the queue, and never aborts the turn before it', async () => {
    const { mousse, create } = await mountComposer()
    mousse.orchestrator.sendToThread.mockImplementationOnce(async () => ({ message: '', actions: [], runId: RUN_ID, queued: true, queueItem: { id: 'q-1' } }))
    const remove = vi.fn(async () => ({ id: 'q-1' }))
    Object.assign(mousse, { queue: { remove } })
    await create('Second thoughts')
    expect(useInboxStore.getState().composing?.queueItemId).toBe('q-1')
    await click($('[data-testid="inbox-request-stop"]'))
    await act(async () => {})
    expect(remove).toHaveBeenCalledWith('manager', 'q-1')
    expect(mousse.orchestrator.abort).not.toHaveBeenCalled()
    expect(useInboxStore.getState().composing?.status).toBe('stopped')
  })

  it('aborts only its own running turn, and claims no Stop it could not confirm', async () => {
    const { mousse, create } = await mountComposer()
    await create('Nightly review')
    const request = mousse.platformRequest.request.getMockImplementation()!
    mousse.platformRequest.request.mockImplementation(async (method: string, params?: unknown) => {
      if (method === 'automations.manager.turn') throw new Error('unknown method')
      return request(method, params)
    })
    await click($('[data-testid="inbox-request-stop"]'))
    await act(async () => {})
    expect(mousse.orchestrator.abort).not.toHaveBeenCalled()
    expect(useInboxStore.getState().composing?.status).toBe('working')
    mousse.platformRequest.request.mockImplementation(request)
    await click($('[data-testid="inbox-request-stop"]'))
    await act(async () => {})
    expect(mousse.orchestrator.abort).toHaveBeenCalledWith('manager')
    expect(useInboxStore.getState().composing?.status).toBe('stopped')
  })

  it('falls back to whether the thread works after failed reads, and gives up on a run that outlived its keep', async () => {
    const { mousse, create } = await mountComposer()
    const request = mousse.platformRequest.request.getMockImplementation()!
    mousse.platformRequest.request.mockImplementation(async (method: string, params?: unknown) => {
      if (method === 'automations.manager.turn') throw new Error('unknown method')
      return request(method, params)
    })
    await create('Nightly review')
    const { checkRequest, REQUEST_READ_FAILURES, REQUEST_KEEP_MS } = await import('../../src/renderer/components/automations/inbox/inboxStore')
    const at = useInboxStore.getState().composing!.at
    for (let i = 0; i < REQUEST_READ_FAILURES; i++) await act(async () => { await checkRequest(at) })
    expect(useInboxStore.getState().composing?.status).toBe('working')
    ;(mousse.orchestrator as unknown as { isTurnActive: ReturnType<typeof vi.fn> }).isTurnActive.mockResolvedValue(false)
    await act(async () => { await checkRequest(at) })
    expect(useInboxStore.getState().composing?.status).toBe('done')
    // A hung run: given up after the keep, with a way to look.
    act(() => { useInboxStore.setState({ composing: { at: Date.now() - REQUEST_KEEP_MS - 1, threadId: 'manager', runId: RUN_ID, text: 'Old', status: 'working', known: [] } }) })
    await act(async () => { await checkRequest(useInboxStore.getState().composing!.at) })
    expect(useInboxStore.getState().composing).toMatchObject({ status: 'failed', error: expect.stringContaining('No answer') })
  })

  it('keeps a request under the profile it was sent from, whatever profile is current when it ends', async () => {
    const { emit, create } = await mountComposer()
    await create('Nightly review')
    expect(useInboxStore.getState().composing?.profileId).toBe('default')
    act(() => { useAppStore.setState({ profileId: 'work' }) })
    await emit({ turnId: RUN_ID, phase: 'failed', error: 'No model is set up.' })
    expect(JSON.parse(localStorage.getItem('mousse.automations.request.default')!)).toMatchObject({ status: 'failed' })
    expect(localStorage.getItem('mousse.automations.request.work')).toBeNull()
    // Opening the page for the other profile leaves this one's request saved.
    const { restoreRequest } = await import('../../src/renderer/components/automations/inbox/inboxStore')
    act(() => { restoreRequest('work') })
    expect(useInboxStore.getState().composing).toBeNull()
    expect(localStorage.getItem('mousse.automations.request.default')).not.toBeNull()
    act(() => { useAppStore.setState({ profileId: 'default' }) })
  })

  it('shows the error of a turn that wrote a draft and then failed', async () => {
    const { items, emit, create } = await mountComposer()
    await create('Nightly review')
    items.push(draft)
    await emit({ turnId: RUN_ID, phase: 'failed', error: 'The provider dropped the connection.' })
    expect($('[data-testid="automation-draft-card"]')?.hasAttribute('data-fresh')).toBe(true)
    expect($('[data-testid="inbox-request-error"]')?.textContent).toBe('The provider dropped the connection.')
  })
})

describe('Manage switches', () => {
  it('show the asked state with Pausing…, locked until the change lands', async () => {
    const mousse = await mount(RUNS, AUTOMATIONS.slice(1, 2))
    let done: () => void = () => undefined
    mousse.scheduled.pause.mockImplementation(() => new Promise((resolve) => { done = () => resolve(null) }))
    await click($('[data-testid="inbox-manage-btn"]'))
    const row = () => $('[data-testid="inbox-manage-row"]')!
    const toggle = () => row().querySelector<HTMLButtonElement>('[role="switch"]')!
    await click(toggle())
    expect(row().querySelector('[data-testid="inbox-manage-next"]')?.textContent).toBe('Pausing…')
    expect(toggle().getAttribute('aria-checked')).toBe('false')
    expect(toggle().disabled).toBe(true)
    expect(row().hasAttribute('data-off')).toBe(true)
    await act(async () => { done() })
    await act(async () => {})
    expect(row().querySelector('[data-testid="inbox-manage-next"]')?.textContent).not.toBe('Pausing…')
    expect(mousse.scheduled.pause).toHaveBeenCalledTimes(1)
  })
})

describe('the run strip', () => {
  it('shows the level, the PR with Open PR and Merge, calibration and Resolve, and no usage', async () => {
    const mousse = await mount()
    const { RunStrip } = await import('../../src/renderer/components/automations/inbox/RunStrip')
    const stripHost = document.createElement('div')
    document.body.append(stripHost)
    const stripRoot = createRoot(stripHost)
    act(() => openRun(needs))
    await act(async () => stripRoot.render(createElement(RunStrip)))
    await act(async () => {})
    expect($('[data-testid="inbox-strip-level"]')?.textContent).toBe('Needs you')
    expect($('[data-testid="inbox-pr-chip"][title*="checks pass"]')).not.toBeNull()
    expect($<HTMLButtonElement>('[data-testid="inbox-merge-pr"]')!.disabled).toBe(false)
    await click($('[data-testid="inbox-too-noisy"]'))
    expect(calls(mousse, 'automations.inbox.calibrate')).toEqual([['automations.inbox.calibrate', { runId: needs.id, kind: 'noisy' }]])
    await click($('[data-testid="inbox-should-tell"]'))
    expect(calls(mousse, 'automations.inbox.calibrate')[1]).toEqual(['automations.inbox.calibrate', { runId: needs.id, kind: 'missed' }])
    await click($('[data-testid="inbox-strip"] [data-testid="inbox-resolve"]'))
    expect(calls(mousse, 'automations.inbox.resolve')).toHaveLength(1)
    await click($('[data-testid="inbox-open-pr"]'))
    expect(useAppStore.getState()).toMatchObject({ mainView: 'pullRequest', mainAreaOpen: true })
    act(() => openRun(fyi))
    await act(async () => {})
    expect($('[data-testid="inbox-strip"]')?.textContent).not.toContain('1.2k')
    act(() => stripRoot.unmount())
    stripHost.remove()
  })
})

describe('another computer’s runs', () => {
  const LAPTOP = 'nod_0123456789abcdefghjkmnpqrs'
  it('says which computer ran each, resolves and undoes there by its qualified id, and says to update Mousse on an older one', async () => {
    const remote = run({ id: `${LAPTOP}:run_00000000-0000-0000-0000-0000000000aa`, jobId: `${LAPTOP}:nightly`, threadId: `${LAPTOP}:t-r`, level: 'needs_you', summary: 'Check the release', items: [item('needs_you')], computer: { node: LAPTOP, name: 'Laptop' } })
    const mousse = await mount([remote, needs], AUTOMATIONS, {
      undo: { runId: remote.id, jobName: 'Nightly' },
      unavailable: [{ node: 'nod_vvvvvvvvvvvvvvvvvvvvvvvvvv', name: 'Old box', reason: 'update' }]
    })
    expect($(`[data-run-id="${remote.id}"] [data-testid="inbox-run-computer"]`)?.textContent).toBe('Laptop')
    // This computer's run names no computer.
    expect($(`[data-run-id="${needs.id}"] [data-testid="inbox-run-computer"]`)).toBeNull()
    expect($('[data-testid="inbox-unavailable"]')?.textContent).toBe('Update Mousse on Old box to see its runs here.')
    await click($(`[data-run-id="${remote.id}"]`))
    await press('e')
    expect(calls(mousse, 'automations.inbox.resolve')).toEqual([['automations.inbox.resolve', { runId: remote.id }]])
    await press('u')
    // Undo names the Resolve the page offered, by its qualified id: it is undone on Laptop.
    expect(calls(mousse, 'automations.inbox.undo')).toEqual([['automations.inbox.undo', { runId: remote.id }]])
  })
})

describe('the project dot', () => {
  it('counts the group\'s runs that need the person, and opens the inbox filtered to the group', async () => {
    await mount()
    useAppStore.setState({ scheduledOpen: false })
    const { ProjectRunsDot } = await import('../../src/renderer/components/automations/inbox/ProjectRunsDot')
    const dotHost = document.createElement('div')
    document.body.append(dotHost)
    const dotRoot = createRoot(dotHost)
    // The counts come from the daemon (automations.inbox.counts), per project of the group.
    await act(async () => dotRoot.render(createElement(ProjectRunsDot, { name: 'mousse', projectIds: ['p1', 'p-other'] })))
    await act(async () => {})
    const dot = $('[data-testid="inbox-project-dot"]')!
    expect(dot.getAttribute('aria-label')).toBe('mousse: 1 run needs you')
    await click(dot)
    expect(useAppStore.getState().scheduledOpen).toBe(true)
    expect(useInboxStore.getState().filter).toEqual({ project: { name: 'mousse', projectIds: ['p1', 'p-other'] } })
    await act(async () => dotRoot.render(createElement(ProjectRunsDot, { name: 'other', projectIds: ['p7'] })))
    expect($('[data-testid="inbox-project-dot"]')).toBeNull()
    act(() => dotRoot.unmount())
    dotHost.remove()
  })
})

describe('the draft card in a chat', () => {
  async function card(items: AutomationItem[], output: unknown, meta: AutomationInbox['meta'] = []) {
    const mousse = api({ items, computer: { name: 'Desk', timeZone: ZONE }, unavailable: [], generatedAt: '' }, inboxOf([], { meta }))
    ;(window as unknown as { mousse: unknown }).mousse = mousse
    setInboxClient(null)
    useInboxStore.setState({ index: null, inbox: null, loadedAt: 0 })
    useAppStore.setState({ activeThreadId: 'chat', projects: [{ id: 'p1', name: 'mousse', path: '/m', createdAt: '', order: 0 }] as never })
    const { ChatDraftCard } = await import('../../src/renderer/components/automations/inbox/ChatDraftCard')
    await act(async () => root.render(createElement(ChatDraftCard, { name: 'automation_draft_save', input: { name: 'Flaky checkout check', context: 'from the input' }, output, status: 'success' })))
    await act(async () => {})
    await act(async () => {})
    return mousse
  }
  const draft = automation({ id: 'd1', name: 'Flaky checkout check', draft: { draftId: 'd1', problems: [], originThreadId: 'chat' } as AutomationItem['draft'] })

  it('shows the draft with what "this" meant, When, Who and Project only, and turns it on', async () => {
    const mousse = await card([draft], { draftId: 'd1', problems: [] }, [{ jobId: 'd1', originThreadId: 'chat', context: 'Rerun checkout.spec 20× on main' }])
    expect($('[data-testid="chat-draft-card"]')).not.toBeNull()
    expect($('[data-testid="chat-draft-context"]')?.textContent).toBe('Rerun checkout.spec 20× on main')
    expect($$('[data-testid="chat-draft-card"] [aria-label]').map((entry) => entry.getAttribute('aria-label'))).toEqual(expect.arrayContaining(['When', 'Who', 'Project']))
    expect($('[data-testid="chat-draft-card"]')?.textContent).not.toMatch(/Result|Tell me/)
    await click($('[data-testid="chat-draft-turn-on"]'))
    expect(calls(mousse, 'automations.drafts.turnOn')).toEqual([['automations.drafts.turnOn', { draftId: 'd1' }]])
  })

  it('finds the chat\'s draft when the runtime kept neither the call\'s arguments nor its result (an ACP agent)', async () => {
    const mousse = api({ items: [automation({ id: 'other' }), draft], computer: { name: 'Desk', timeZone: ZONE }, unavailable: [], generatedAt: '' }, inboxOf([]))
    ;(window as unknown as { mousse: unknown }).mousse = mousse
    setInboxClient(null)
    useInboxStore.setState({ index: null, inbox: null, loadedAt: 0 })
    useAppStore.setState({ activeThreadId: 'chat', projects: [] })
    const { ChatDraftCard } = await import('../../src/renderer/components/automations/inbox/ChatDraftCard')
    await act(async () => root.render(createElement(ChatDraftCard, { name: 'automation_draft_save', input: { summary: 'automation_draft_save', details: [] }, output: undefined, status: 'success' })))
    await act(async () => {})
    expect($('[data-testid="chat-draft-card"]')?.getAttribute('data-key')).toBe('job:d1')
  })

  it('folds to the automation\'s current state once it is on, and says when it was discarded', async () => {
    const next = new Date(NOW.getTime() + 3_600_000).toISOString()
    await card([automation({ id: 'd1', name: 'Flaky checkout check', next: { at: next, timeZone: ZONE } })], { draftId: 'd1' })
    expect($('[data-testid="chat-draft-on"]')?.textContent).toMatch(/On · next .*Open$/)
    await click([...document.querySelectorAll('[data-testid="chat-draft-on"] button')].find((button) => button.textContent === 'Open'))
    expect(useInboxStore.getState().filter).toEqual({ automationId: 'd1' })
    act(() => root.unmount())
    root = createRoot(host)
    await card([automation({ id: 'd1', name: 'Flaky checkout check', paused: true })], { draftId: 'd1' })
    expect($('[data-testid="chat-draft-on"]')?.textContent).toContain('Paused')
    act(() => root.unmount())
    root = createRoot(host)
    await card([], { draftId: 'd1' })
    expect($('[data-testid="chat-draft-gone"]')?.textContent).toBe('“Flaky checkout check” was discarded.')
  })
})

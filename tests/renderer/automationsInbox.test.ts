// @vitest-environment jsdom
/**
 * The Automations mailbox: which run a row shows and in which group, what is new, the run beside it (its question, its
 * steps, what it said and made), reading again when a run moves on, and the draft card in a chat.
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AutomationIndex, AutomationItem } from '../../src/shared/automations'
import type { AutomationInbox, InboxRun, RunAnswer } from '../../src/shared/automationInbox'
import type { Thread } from '../../src/shared/types'
import { answersOf, mailRows, markOf, runLine, shownSteps } from '../../src/renderer/components/automations/inbox/inboxModel'
import { draftIdOf } from '../../src/renderer/components/automations/inbox/ChatDraftCard'
import { asMarkdown } from '../../src/renderer/components/automations/inbox/RunAnswer'
import { EMPTY_INBOX, openProjectRuns, refreshInbox, setInboxClient, useInboxStore } from '../../src/renderer/components/automations/inbox/inboxStore'
import { startAutomation } from '../../src/renderer/components/automations/inbox/runThread'
import { registerNavigationGuard } from '../../src/renderer/services/navigationGuards'
import { useAppStore } from '../../src/renderer/stores/appStore'

vi.mock('../../src/renderer/components/bots/face/BotFace', () => ({ BotFace: () => null, BotFaceStill: () => null }))
vi.mock('../../src/renderer/lib/openThread', () => ({ openThread: vi.fn(async () => undefined) }))

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver
window.matchMedia ??= ((query: string) => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {} })) as unknown as typeof window.matchMedia

const ZONE = Intl.DateTimeFormat().resolvedOptions().timeZone
const computer = { name: 'Desk', timeZone: ZONE, local: true }
const NOW = new Date()
const ago = (minutes: number) => new Date(NOW.getTime() - minutes * 60_000).toISOString()

function automation(patch: Partial<AutomationItem> & { id: string }): AutomationItem {
  return {
    key: `job:${patch.id}`, kind: 'job', name: patch.id, trigger: 'time', whenText: '', schedule: { kind: 'cron', expr: '0 9 * * *' },
    who: { kind: 'agent', name: 'Default agent' }, paused: false, runs: [], link: { kind: 'job', jobId: patch.id }, computer,
    where: { projectId: 'p1', name: 'shop' }, ...patch
  }
}

let n = 0
/** A run that ended; each one made is older than the one before. */
function run(patch: Partial<InboxRun> & { jobId: string }): InboxRun {
  n += 1
  return {
    id: `run_00000000-0000-0000-0000-${String(n).padStart(12, '0')}`, jobName: patch.jobId, number: 1000 - n, startedAt: ago(n), endedAt: ago(n), state: 'done',
    level: 'fyi', summary: 'Fine', threadId: `t-${n}`, usage: [], items: [], projectId: 'p1', ...patch
  }
}
const question = (): InboxRun['items'] => [{ id: `item-${n}`, runId: '', kind: 'needs_you', assignee: { kind: 'person' }, createdAt: ago(1) }]
const seenAt = ago(0)

describe('the rows', () => {
  const rowsOf = (runs: InboxRun[], items: AutomationItem[], kept = new Set<string>()) => mailRows(items, runs, {}, kept, NOW)

  it('has one row an automation: going on, new, then earlier; a quiet run after unread news does not hide it', () => {
    const quiet = run({ jobId: 'disk', level: 'quiet', summary: 'Nothing new' })
    const news = run({ jobId: 'disk', summary: '73 GB free' })
    const live = run({ jobId: 'tests', state: 'running', endedAt: undefined })
    const read = run({ jobId: 'mail', seenAt })
    const rows = rowsOf([quiet, news, live, read], [automation({ id: 'disk' }), automation({ id: 'tests' }), automation({ id: 'mail' }), automation({ id: 'never' })])
    expect(Object.fromEntries(rows.map((row) => [row.id, [row.group, row.run?.id, row.unread]]))).toEqual({
      disk: ['new', news.id, true], tests: ['running', live.id, false], mail: ['earlier', read.id, false], never: ['earlier', undefined, false]
    })
  })

  it('keeps a question under New until it is answered, and a read run while the page is open', () => {
    const asked = run({ jobId: 'disk', level: 'needs_you', summary: 'Delete it?', items: question(), seenAt })
    const read = run({ jobId: 'mail', seenAt })
    const items = [automation({ id: 'disk' }), automation({ id: 'mail' })]
    expect(rowsOf([asked, read], items).map((row) => row.group)).toEqual(['new', 'earlier'])
    expect(rowsOf([asked, read], items, new Set([read.id])).map((row) => row.group)).toEqual(['new', 'new'])
    // Also while a later run of it goes on.
    const live = run({ jobId: 'disk', state: 'running', endedAt: undefined })
    expect(rowsOf([live, asked], items)[0]).toMatchObject({ group: 'new', run: { id: asked.id } })
  })

  it('offers the answers of the last question in a thread only: words sent there answer that one', () => {
    const later = run({ jobId: 'mail', options: ['Delete it'], items: question(), threadId: 'same', number: 1 })
    const first = run({ jobId: 'disk', options: ['Clear it'], items: question(), threadId: 'same' })
    expect(answersOf(later, [later, first])).toEqual(['Delete it'])
    expect(answersOf(first, [later, first])).toEqual([])
    expect(answersOf(first, [{ ...later, threadId: 'own' }, first])).toEqual(['Clear it'])
  })

  it('drops a deleted automation a week after its last run, once that was read', () => {
    const week = 7 * 24 * 60
    const old = run({ jobId: 'gone', startedAt: ago(week + 60), seenAt })
    expect(rowsOf([old], [])).toEqual([])
    expect(rowsOf([{ ...old, startedAt: ago(60) }], [])).toHaveLength(1)
    expect(rowsOf([{ ...old, seenAt: undefined }], [])).toHaveLength(1)
  })

  it('says a run went wrong when one of its steps did, though the run itself ended', () => {
    const steps = [{ text: 'Read 397 orders', state: 'done' as const }, { text: 'Refunds did not load', state: 'failed' as const }]
    expect(markOf(run({ jobId: 'a', steps }))).toBe('bad')
    expect(runLine(run({ jobId: 'a', summary: undefined, steps }))).toBe('Refunds did not load')
    expect(markOf(run({ jobId: 'a', steps: steps.slice(0, 1) }))).toBe('ok')
  })

  it('puts where it waits for the person after what is done, before what is left', () => {
    const steps = [{ text: 'Found it', state: 'done' as const }, { text: 'Delete it', state: 'todo' as const }]
    expect(shownSteps(run({ jobId: 'a', steps, items: question() })).map((step) => step.state)).toEqual(['done', 'ask', 'todo'])
    // With no steps to stand among, the line above says it.
    expect(shownSteps(run({ jobId: 'a', items: question() }))).toEqual([])
    expect(runLine(run({ jobId: 'a', state: 'running', endedAt: undefined, summary: undefined, items: question() }))).toBe('Waiting for you')
  })
})

describe('data in the page', () => {
  it('reads the draft id from the tool\'s result in any shape a runtime gives it', () => {
    expect(draftIdOf({}, { draftId: 'd1', problems: [] })).toBe('d1')
    expect(draftIdOf({}, '{"draftId":"d2","problems":[]}')).toBe('d2')
    expect(draftIdOf({}, [{ type: 'text', text: '{"draftId":"d3"}' }])).toBe('d3')
    expect(draftIdOf({ draftId: 'd4' }, 'Which project should it run in?')).toBe('d4')
    expect(draftIdOf({}, undefined)).toBeUndefined()
  })

  it('shows a small table as a table, and one with quoted cells as it is written', () => {
    expect(asMarkdown('a.csv', 'Night,Got through\nWed,24 of 24\n')).toBe('| Night | Got through |\n| --- | --- |\n| Wed | 24 of 24 |')
    expect(asMarkdown('a.csv', 'Name,Note\nA,"one, two"\n')).toContain('```text')
  })
})

// ── The page ──────────────────────────────────────────────────────────────────────────────────

let root: Root
let host: HTMLElement
/** What the service has: a test changes it, and `changed` tells the page. */
let service: { index: AutomationIndex; inbox: AutomationInbox; answers: Record<string, RunAnswer> }
let changed: (() => void) | undefined

const inboxOf = (runs: InboxRun[], extra: Partial<AutomationInbox> = {}): AutomationInbox => ({ runs, tuning: [], meta: [], month: { key: '2026-11', label: 'API keys · Nov', byJob: {} }, generatedAt: '', ...extra })
const indexOf = (items: AutomationItem[]): AutomationIndex => ({ items, computer: { name: 'Desk', timeZone: ZONE }, unavailable: [], generatedAt: '' })

function api() {
  const request = vi.fn(async (method: string, params?: unknown): Promise<unknown> => {
    switch (method) {
      case 'automations.list': return service.index
      case 'automations.inbox.list': return service.inbox
      case 'automations.inbox.counts': return { byProject: {}, total: 0 }
      case 'automations.inbox.answer': return service.answers[(params as { runId: string }).runId] ?? {}
      case 'automations.inbox.seen': {
        const { runId } = params as { runId: string }
        service.inbox = { ...service.inbox, runs: service.inbox.runs.map((entry) => (entry.id === runId ? { ...entry, seenAt } : entry)) }
        return { seen: true }
      }
      case 'automations.inbox.resolve': return { resolved: 1 }
      case 'bots.personal.list': return { bots: [] }
      default: throw new Error(method)
    }
  })
  return {
    platformRequest: { request },
    scheduled: {
      list: vi.fn(async () => []), onUpdated: vi.fn((cb: () => void) => { changed = cb; return () => undefined }), update: vi.fn(async () => ({})),
      pause: vi.fn(async () => null), resume: vi.fn(async () => null), delete: vi.fn(async () => true), run: vi.fn(async () => null)
    },
    personalBots: { onChanged: vi.fn(() => () => undefined) },
    threads: { listAll: vi.fn(async () => []), handedFile: vi.fn(async () => ({ data: new TextEncoder().encode('# Left\n\n- Make a group.\n'), mimeType: 'text/markdown', size: 26 })) },
    pullRequests: { detail: vi.fn(async () => { throw new Error('no host') }) },
    settings: { getOptions: async () => ({ llmProviders: [] }), get: async () => ({ permissions: { defaultMode: 'accept_edits' }, provider: {} }) },
    projects: { list: async () => [] },
    orchestrator: { sendToThread: vi.fn(async (_threadId: string, _message: unknown) => ({})) }
  }
}

async function mount(runs: InboxRun[], items: AutomationItem[], extra: Partial<AutomationInbox> = {}, answers: Record<string, RunAnswer> = {}) {
  service = { index: indexOf(items), inbox: inboxOf(runs, extra), answers }
  const mousse = api()
  ;(window as unknown as { mousse: unknown }).mousse = mousse
  const { AutomationsInbox } = await import('../../src/renderer/components/automations/inbox/AutomationsInbox')
  await act(async () => root.render(createElement(AutomationsInbox, { active: true })))
  await act(async () => {})
  return mousse
}
/** The service has something new, and says so. */
const tell = async (runs: InboxRun[]) => {
  service.inbox = inboxOf(runs)
  await act(async () => { changed!() })
  await act(async () => {})
}

const $ = <T extends Element = HTMLElement>(selector: string) => document.querySelector<T>(selector)
const $$ = (selector: string) => [...document.querySelectorAll<HTMLElement>(selector)]
const text = (selector: string) => $(selector)?.textContent
const click = async (element: Element | null | undefined) => {
  if (!element) throw new Error('nothing to click')
  await act(async () => { element.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true })) })
  await act(async () => {})
}
const press = async (key: string, target: Element = document.body) => {
  await act(async () => { target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })) })
  await act(async () => {})
}
const calls = (mousse: ReturnType<typeof api>, method: string) => mousse.platformRequest.request.mock.calls.filter(([name]) => name === method).map(([, params]) => params)
const row = (id: string) => $(`[data-testid="mail-row"][data-id="${id}"]`)

beforeEach(() => {
  setInboxClient(null)
  useInboxStore.setState(EMPTY_INBOX)
  useAppStore.setState({ activeThreadId: null, scheduledOpen: true, projects: [], threads: [] })
  vi.spyOn(document, 'hasFocus').mockReturnValue(true)
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  vi.restoreAllMocks()
})

describe('the mailbox', () => {
  it('opens on the first row and marks it read there; one that ends while the window is away stays new', async () => {
    const first = run({ jobId: 'disk', summary: '92 GB free' })
    const second = run({ jobId: 'mail', summary: 'One new mail' })
    const mousse = await mount([first, second], [automation({ id: 'disk' }), automation({ id: 'mail' })])
    expect(text('[data-testid="mail-result"]')).toBe('92 GB free')
    expect(calls(mousse, 'automations.inbox.seen')).toEqual([{ runId: first.id }])
    // Read, and still in its place; the other one is bold.
    expect($$('[data-group="new"] [data-testid="mail-row"]').map((entry) => [entry.dataset.id, entry.dataset.new])).toEqual([['disk', undefined], ['mail', '']])

    vi.mocked(document.hasFocus).mockReturnValue(false)
    await click(row('mail'))
    expect(calls(mousse, 'automations.inbox.seen')).toHaveLength(1)
    vi.mocked(document.hasFocus).mockReturnValue(true)
    await act(async () => { window.dispatchEvent(new Event('focus')) })
    expect(calls(mousse, 'automations.inbox.seen')).toEqual([{ runId: first.id }, { runId: second.id }])
  })

  it('shows a live run step by step, then what it said, without being asked', async () => {
    const live = run({ jobId: 'tests', state: 'running', endedAt: undefined, level: undefined, summary: undefined, steps: [{ text: 'Build the app', state: 'doing' }, { text: 'Run the tests', state: 'todo' }] })
    await mount([live], [automation({ id: 'tests' })])
    const steps = () => $$('[data-testid="mail-steps"] > li').map((step) => [step.dataset.state, step.querySelector('.mail-step-text')!.textContent])
    expect(steps()).toEqual([['doing', 'Build the app'], ['todo', 'Run the tests']])
    await tell([{ ...live, steps: [{ text: 'Built the app', state: 'done' }, { text: 'Run the tests', state: 'doing' }] }])
    expect(steps()).toEqual([['done', 'Built the app'], ['doing', 'Run the tests']])
    expect(text('[data-testid="mail-result"]')).toBe('Working')
    expect(row('tests')?.textContent).toContain('Run the tests')
    service.answers[live.id] = { messageId: 'm1', text: 'It waits a fixed 200 ms.' }
    await tell([{ ...live, state: 'done', endedAt: ago(0), level: 'look', summary: '1 flaky test', steps: [{ text: 'Built the app', state: 'done' }, { text: '1 test failed', state: 'done' }] }])
    expect(text('[data-testid="mail-result"]')).toBe('1 flaky test')
    expect($$('[data-testid="mail-steps"] > li')[1]!.querySelector('[data-testid="mail-answer"]')?.textContent).toContain('It waits a fixed 200 ms.')
  })

  it('says a run without steps is working once beside its row, and lists only its other runs', async () => {
    const live = run({ jobId: 'retry', state: 'running', endedAt: undefined, summary: undefined })
    const before = run({ jobId: 'retry', summary: 'No Mac yet', seenAt })
    // Its automation is gone: it made itself end after this run.
    await mount([live, before], [])
    expect(text('.mail-about')).toBe('Won’t run again')
    expect($('[data-testid="mail-steps"]')).toBeNull()
    expect($$('[data-testid="mail-run-row"]').map((entry) => entry.querySelector('span:last-of-type')?.textContent)).toEqual(['No Mac yet'])
    await click($('[data-testid="mail-run-row"]'))
    expect($$('[data-testid="mail-run-row"]')).toHaveLength(2)
  })

  it('sends a suggested answer to the run\'s thread as the person\'s words', async () => {
    const asked = run({ jobId: 'disk', level: 'needs_you', summary: 'Delete the old build?', options: ['Delete it', 'Keep it'], items: question(), threadId: 't-ask' })
    const mousse = await mount([asked], [automation({ id: 'disk' })])
    expect($$('[data-testid="mail-option"]').map((button) => button.textContent)).toEqual(['Delete it', 'Keep it'])
    await click($('[data-testid="mail-option"]'))
    expect(mousse.orchestrator.sendToThread.mock.calls).toEqual([['t-ask', { content: 'Delete it', await: 'ack' }]])
  })

  it('shows the run started with Run now once it is listed, also while an earlier one still asks', async () => {
    const asked = run({ jobId: 'disk', level: 'needs_you', summary: 'Delete the old build?', items: question(), seenAt })
    const mousse = await mount([asked], [automation({ id: 'disk' })])
    await click($('[data-testid="mail-run-now"]'))
    expect(mousse.scheduled.run).toHaveBeenCalledWith('disk')
    expect(text('[data-testid="mail-result"]')).toBe('Delete the old build?')
    // The scheduler starts it after it answered the press.
    const started = run({ jobId: 'disk', state: 'running', endedAt: undefined, summary: undefined, number: 2000, steps: [{ text: 'Look at the disk', state: 'doing' }] })
    await tell([started, asked])
    expect(text('.mail-step-text')).toBe('Look at the disk')
    // Its row stays with what waits, and it can't be started twice.
    expect($('[data-group="new"] [data-id="disk"]')).not.toBeNull()
    expect($<HTMLButtonElement>('[data-testid="mail-run-now"]')?.disabled).toBe(true)
  })

  it('says why Run now was refused, and opens no later run for it', async () => {
    const read = run({ jobId: 'disk', summary: '92 GB free', seenAt })
    const mousse = await mount([read], [automation({ id: 'disk' })])
    mousse.scheduled.run.mockRejectedValueOnce(new Error('Laptop is offline'))
    await click($('[data-testid="mail-run-now"]'))
    expect($('[role="alert"]')?.textContent).toContain('Laptop is offline')
    expect(useInboxStore.getState().startedAfter).toBeNull()
  })

  it('shows what a run made under its last step, a short file whole, and opens it as a tab beside the run', async () => {
    const made = run({ jobId: 'triage', steps: [{ text: 'Wrote it up', state: 'done' }], files: 1, threadId: 't-made' })
    const file = { id: 'hf_1', name: 'Open issues.md', path: '/r/open-issues.md', size: 26, type: 'text' as const, caption: '1 left for you' }
    const mousse = await mount([made], [automation({ id: 'triage', name: 'Issue triage' })], {}, { [made.id]: { messageId: 'm1', text: 'Please try **making one**.', files: [file as never] } })
    expect(text('[data-testid="mail-file"] button')).toBe('Open issues.md1 left for you')
    expect(text('.mail-file-text')).toContain('Make a group.')
    expect(mousse.threads.handedFile).toHaveBeenCalledWith('t-made', 'm1', 'hf_1')
    await click($('[data-testid="mail-file"] button'))
    expect($$('[role="tab"]').map((tab) => [tab.textContent, tab.getAttribute('aria-selected')])).toEqual([['Run', 'false'], ['Open issues.md', 'true']])
    expect($('[data-testid="mail-file-view"]')).not.toBeNull()
    await press('Escape')
    expect($('[data-testid="mail-file-view"]')).toBeNull()
    expect($('[data-testid="mail-steps"]')).not.toBeNull()
  })

  it('goes through its runs, and keeps the one opened in front when another ends', async () => {
    const newer = run({ jobId: 'disk', summary: '92 GB free', seenAt })
    const older = run({ jobId: 'disk', summary: '73 GB free', seenAt })
    await mount([newer, older], [automation({ id: 'disk' })])
    await click($$('[data-testid="mail-run-row"]')[1])
    expect(text('[data-testid="mail-result"]')).toBe('73 GB free')
    await tell([run({ jobId: 'disk', summary: '95 GB free', startedAt: ago(0), number: 2000 }), newer, older])
    expect(text('[data-testid="mail-result"]')).toBe('73 GB free')
    expect(row('disk')?.textContent).toContain('95 GB free')
  })

  it('moves with the arrow keys, finds by name or result, and shows one project\'s from its dot', async () => {
    const runs = [run({ jobId: 'disk', summary: '92 GB free', seenAt }), run({ jobId: 'mail', summary: 'One new mail', projectId: 'p2', seenAt })]
    await mount(runs, [automation({ id: 'disk' }), automation({ id: 'mail', where: { projectId: 'p2', name: 'post' } })])
    await press('ArrowDown', $('.mail-list')!)
    expect(row('mail')?.getAttribute('aria-current')).toBe('true')
    await act(async () => { useInboxStore.setState({ filter: { text: '92 gb' } }) })
    expect($$('[data-testid="mail-row"]').map((entry) => entry.dataset.id)).toEqual(['disk'])
    await act(async () => { openProjectRuns({ name: 'post', projectIds: ['p2'] }) })
    expect($$('[data-testid="mail-row"]').map((entry) => entry.dataset.id)).toEqual(['mail'])
    await click($('[data-testid="mail-project"]'))
    expect($$('[data-testid="mail-row"]')).toHaveLength(2)
  })

  it('reads once more when a change comes while it reads', async () => {
    const live = run({ jobId: 'tests', state: 'running', endedAt: undefined, summary: undefined })
    const mousse = await mount([live], [automation({ id: 'tests' })])
    const list = mousse.platformRequest.request.getMockImplementation()!
    let release = () => {}
    const held = new Promise<void>((done) => { release = done })
    const before = service.inbox
    mousse.platformRequest.request.mockImplementationOnce(list).mockImplementationOnce(async () => { await held; return before })
    let reading: Promise<void> | undefined
    await act(async () => { reading = refreshInbox() })
    service.inbox = inboxOf([{ ...live, steps: [{ text: 'Build the app', state: 'doing' }] }])
    await act(async () => { changed!(); release(); await reading })
    expect(text('.mail-step-text')).toBe('Build the app')
  })

  it('says which computer another computer\'s run was on, answers it by its qualified id, and which one needs an update', async () => {
    const node = 'nod_0123456789abcdefghjkmnpqrs'
    const laptop = { name: 'Laptop', timeZone: ZONE, local: false, node }
    const remote = run({ id: `${node}:run_1`, jobId: `${node}:release`, threadId: `${node}:t-r`, level: 'needs_you', summary: 'Ship it?', options: ['Ship'], items: question(), computer: { node, name: 'Laptop' } })
    const mousse = await mount([remote], [automation({ id: `${node}:release`, name: 'Release', computer: laptop })], { unavailable: [{ node: 'nod_vvvvvvvvvvvvvvvvvvvvvvvvvv', name: 'Old box', reason: 'update' }] })
    expect(text('.mail-about')).toContain('on Laptop')
    expect(text('[data-testid="mail-unavailable"]')).toBe('Update Mousse on Old box to see its runs here.')
    await click($('[data-testid="mail-option"]'))
    expect(mousse.orchestrator.sendToThread.mock.calls[0]![0]).toBe(`${node}:t-r`)
  })
})

describe('the draft card in a chat', () => {
  const draft = automation({ id: 'd1', name: 'Flaky checkout check', draft: { draftId: 'd1', problems: [], originThreadId: 'chat' } as AutomationItem['draft'] })

  it('finds the chat\'s draft when the runtime kept neither the call\'s arguments nor its result (an ACP agent)', async () => {
    service = { index: indexOf([automation({ id: 'other' }), draft]), inbox: inboxOf([]), answers: {} }
    ;(window as unknown as { mousse: unknown }).mousse = api()
    useAppStore.setState({ activeThreadId: 'chat', projects: [] })
    const { ChatDraftCard } = await import('../../src/renderer/components/automations/inbox/ChatDraftCard')
    await act(async () => root.render(createElement(ChatDraftCard, { name: 'automation_draft_save', input: { summary: 'automation_draft_save', details: [] }, output: undefined, status: 'success' })))
    await act(async () => {})
    expect($('[data-testid="chat-draft-card"]')?.getAttribute('data-key')).toBe('job:d1')
  })
  it('reads the automations again before it says a draft is gone', async () => {
    service = { index: indexOf([]), inbox: inboxOf([]), answers: {} }
    ;(window as unknown as { mousse: unknown }).mousse = api()
    await act(async () => { await refreshInbox() })
    service.index = indexOf([draft])
    const { ChatDraftCard } = await import('../../src/renderer/components/automations/inbox/ChatDraftCard')
    const card = async (status: 'pending' | 'success') => {
      act(() => root.render(createElement(ChatDraftCard, { name: 'automation_draft_save', input: { name: 'Flaky checkout check' }, output: status === 'success' ? { draftId: 'd1' } : undefined, status })))
      const first = host.textContent
      await act(async () => {})
      return first
    }
    await card('pending')
    expect(await card('success')).toBe('Reading the draft…')
    expect($('[data-testid="chat-draft-card"]')?.getAttribute('data-key')).toBe('job:d1')
    service.index = indexOf([])
    await act(async () => { await refreshInbox() })
    expect(text('[data-testid="chat-draft-gone"]')).toBe('“Flaky checkout check” was discarded.')
  })
})

describe('a new automation', () => {
  const thread = (id: string) => ({ id, title: 'New thread', status: 'idle', messages: [], agentId: 'a', createdAt: ago(1), updatedAt: ago(1), turnCount: 0 }) as unknown as Thread

  it('writes only in the new chat it made, also when the person went to another one meanwhile, and nowhere when they stayed', async () => {
    const create = vi.fn(async () => {
      useAppStore.setState({ activeThreadId: 'mine' })
      return thread('new')
    })
    ;(window as unknown as { mousse: unknown }).mousse = { ...api(), threads: { listAll: vi.fn(async () => []), select: vi.fn(async () => undefined), create } }
    useAppStore.setState({ activeThreadId: 'mine', threads: [{ ...thread('mine'), startedAt: ago(5) }], composerDrafts: {} })
    const release = registerNavigationGuard(() => false)
    await startAutomation({ prompt: 'Check the disk' })
    release()
    expect(create).not.toHaveBeenCalled()
    expect(useAppStore.getState().composerDrafts).toEqual({})
    await startAutomation({ prompt: 'Check the disk' })
    expect(useAppStore.getState().composerDrafts).toEqual({ new: 'New automation: Check the disk' })
  })
})

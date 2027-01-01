// @vitest-environment jsdom
/**
 * Automations: time on the owning computer's clock, the labels, the job draft behind Edit details, and the Edit
 * details form itself (opened from the inbox): its rows, Tell me (the level filter), requests, keys, Keep and bots.
 * The inbox's list, keys and cards are in automationsInbox.test.ts.
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AutomationIndex, AutomationItem } from '../../src/shared/automations'
import type { AutomationInbox } from '../../src/shared/automationInbox'
import type { LlmProviderOption } from '../../src/shared/settings'
import type { Project, ScheduledJob } from '../../src/shared/types'
import type { Thread } from '../../src/shared/types'
import { EMPTY_INBOX as EMPTY_STORE, openEdit, setInboxClient, useInboxStore } from '../../src/renderer/components/automations/inbox/inboxStore'
import { draftFromJob, EACH_RUN, holdsMode, newDraft, patchOf, pickThread, threadModeOf, type ScheduledCatalog } from '../../src/renderer/components/scheduled/jobDraft'

const openThread = vi.hoisted(() => vi.fn(async (_threadId: string) => undefined))
vi.mock('../../src/renderer/lib/openThread', () => ({ openThread }))
vi.mock('../../src/renderer/components/bots/face/BotFace', () => ({ BotFace: () => null, BotFaceStill: () => null }))

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

 // Monday 9 Nov 2026, 08:00 local
const ZONE = Intl.DateTimeFormat().resolvedOptions().timeZone
const computer = { name: 'Desk', timeZone: ZONE, local: true }

function item(patch: Partial<AutomationItem> & { key: string }): AutomationItem {
  return {
    kind: 'job',
    id: patch.key.replace(/^job:/, ''),
    name: patch.key,
    trigger: 'time',
    whenText: '',
    who: { kind: 'agent', name: 'Default agent' },
    paused: false,
    runs: [],
    link: { kind: 'job', jobId: patch.key.replace(/^job:/, '') },
    computer,
    ...patch
  }
}

// ── The page ──────────────────────────────────────────────────────────────────────────────────

const providers = [{ id: 'anthropic', instanceId: 'claude:main', label: 'Claude', models: [{ id: 'sonnet', label: 'Sonnet', efforts: ['low', 'high'], defaultEffort: 'high', thinkingOff: false }] }] as unknown as LlmProviderOption[]
const projects = [{ id: 'p1', name: 'mousse', path: '/work/mousse', createdAt: '', order: 0 }] as Project[]
/** The threads the pickers list (a test that needs a thread with a pull request puts one here). */
let catalogThreads: Thread[] = []
const catalog: ScheduledCatalog = { providers, projects, threads: [], defaultPermissionMode: 'accept_edits' }

function job(patch: Partial<ScheduledJob> = {}): ScheduledJob {
  return { id: 'j1', name: 'Nightly', prompt: 'Check CI', schedule: { kind: 'interval', minutes: 30 }, enabled: true, state: 'scheduled', nextRunAt: new Date(Date.now() + 3_600_000).toISOString(), createdAt: '', updatedAt: '', ...patch }
}

describe('job draft', () => {
  it('holds a mode only for a job that makes its own threads, and names its thread\'s for the others', () => {
    const asking = { ...catalog, threads: [{ id: 't2', name: 'Strict', projectId: 'p1', permissionMode: 'ask' }] as unknown as ScheduledCatalog['threads'] }
    expect(holdsMode(newDraft())).toBe(true)
    const inThread = { ...newDraft(), projectId: 'p1', threadId: 't2' }
    expect([holdsMode(inThread), threadModeOf(inThread, asking)]).toEqual([false, 'ask'])
    const inWorktree = { ...newDraft(), projectId: 'p1', workspaceKind: 'worktree' as const, worktreePath: '/wt' }
    expect([holdsMode(inWorktree), threadModeOf(inWorktree, catalog)]).toEqual([false, undefined])
  })

  it('saves where the runs go: its own thread, a new one each run, or a thread', () => {
    const from = (extra: Partial<ScheduledJob>, value: string) => {
      const draft = draftFromJob({ name: 'n', prompt: 'p', schedule: { kind: 'manual' }, projectId: 'p1', ...extra } as ScheduledJob)
      return patchOf(draft, { ...draft, ...pickThread(draft, value) })
    }
    expect(from({}, EACH_RUN)).toEqual({ newThreadEachRun: true })
    expect(from({ newThreadEachRun: true }, '')).toEqual({ newThreadEachRun: false })
    expect(from({ threadId: 't1' }, EACH_RUN)).toEqual({ threadId: null, newThreadEachRun: true })
    expect(from({ threadId: 't1' }, '')).toEqual({ threadId: null })
    expect(from({ newThreadEachRun: true }, 't1')).toEqual({ threadId: 't1' })
    // A new worktree each run is a new thread each run: one goes with the other, and the thread choice stays when it goes.
    const worktrees = draftFromJob({ name: 'n', prompt: 'p', schedule: { kind: 'manual' }, projectId: 'p1', workspace: { kind: 'newWorktree' } } as ScheduledJob)
    expect(worktrees.eachRun).toBe(true)
    expect(patchOf(worktrees, { ...worktrees, ...pickThread(worktrees, '') })).toEqual({ workspace: null, newThreadEachRun: false })
    expect(patchOf(worktrees, { ...worktrees, workspaceKind: 'project' })).toEqual({ workspace: null, newThreadEachRun: true })
  })
})

let root: Root
let host: HTMLElement

/** What the Library holds for Who and Do: one published saved agent, one published workflow with two inputs, one bot. */
const LIBRARY: Record<string, unknown> = {
  'agentDefinitions.list': [
    { id: 'agent-1', name: 'PR reviewer', purpose: 'Reviews PRs', publishedRevision: 'r1', enabled: true, archived: false },
    { id: 'agent-draft', name: 'Draft only', enabled: true, archived: false }
  ],
  'workflows.list': [{ id: 'wf-1', slug: 'release-notes', name: 'Release notes', enabled: true, headRevisionId: 'h1', runnable: true, issues: [] }],
  'workflows.getRevision': {
    profileId: 'p', id: 'wf-1', slug: 'release-notes', name: 'Release notes', source: 'profile',
    bundle: { format: 'mousse-workflow', version: 1, manifest: {}, files: [] },
    compiled: { inputSchema: { type: 'object', properties: { tag: { type: 'string', title: 'Tag' }, draft: { type: 'boolean' } }, required: ['tag'] } }
  },
  'bots.personal.list': { bots: [{ id: 'bot_1', name: 'Pip', look: { colour: 'teal', accessory: 'headphones' } }] },
  'bots.schedules.add': { runs: [] },
  'automations.keep': { job: {} },
  'bots.asks.answer': { message: {} },
  'automations.drafts.turnOn': { job: {} },
  'automations.drafts.discard': { ok: true },
  'automations.drafts.answered': { ok: true },
  'automations.drafts.setWho': { job: {} },
  'bots.chat.send': { message: {} },
  'bots.chat.stop': {},
  'bots.chat.retry': {},
  'automations.inbox.counts': { byProject: {}, total: 0 }
}

const EMPTY_INBOX: AutomationInbox = { runs: [], tuning: [], meta: [], month: { key: '2026-11', label: 'API keys · Nov', byJob: {} }, generatedAt: '' }

function api(index: AutomationIndex, jobs: ScheduledJob[]) {
  return {
    platformRequest: { request: vi.fn(async (method: string, _params?: unknown) => { if (method === 'automations.list') return index; if (method === 'automations.inbox.list') return EMPTY_INBOX; if (method in LIBRARY) return LIBRARY[method]; throw new Error(method) }) },
    scheduled: {
      list: vi.fn(async () => jobs),
      status: vi.fn(async () => ({ running: true })),
      onUpdated: vi.fn(() => () => undefined),
      onStatus: vi.fn(() => () => undefined),
      create: vi.fn(async () => jobs[0]),
      update: vi.fn(async () => jobs[0]),
      delete: vi.fn(async () => true),
      pause: vi.fn(async () => null),
      resume: vi.fn(async () => null),
      run: vi.fn(async () => null),
      extend: vi.fn(async () => null),
      settings: { get: vi.fn(async () => ({ agentJobMinIntervalMinutes: 1 })) },
      webhook: { enable: vi.fn(), rotate: vi.fn(), disable: vi.fn(), deliveries: vi.fn(async () => ({ deliveries: [], url: '' })) }
    },
    personalBots: { onChanged: vi.fn(() => () => undefined) },
    pullRequests: { detail: vi.fn(async () => { throw new Error('no host') }) },
    settings: { getOptions: async () => ({ llmProviders: providers }), get: async () => ({ permissions: { defaultMode: 'accept_edits' }, provider: { llmProvider: 'anthropic', instanceId: 'claude:main', model: 'sonnet' } }) },
    projects: { list: async () => projects },
    threads: { listAll: async () => catalogThreads },
    orchestrator: { answerQuestionsDetailed: vi.fn(async () => ({ ok: true })), sendToThread: vi.fn(async () => ({})), abort: vi.fn(async () => true) },
    git: { status: vi.fn(async () => ({ isRepo: true })) }
  }
}

/** The inbox, with these automations and no runs yet. */
async function mount(items: AutomationItem[], jobs: ScheduledJob[] = [], extra: Partial<AutomationIndex> = {}) {
  const mousse = api({ items, computer: { name: 'Desk', timeZone: ZONE }, unavailable: [], generatedAt: '', ...extra }, jobs)
  ;(window as unknown as { mousse: unknown }).mousse = mousse
  const { AutomationsInbox } = await import('../../src/renderer/components/automations/inbox/AutomationsInbox')
  await act(async () => root.render(createElement(AutomationsInbox, { active: true })))
  await act(async () => {})
  return mousse
}

const $ = <T extends Element = HTMLElement>(selector: string) => document.querySelector<T>(selector)
const $$ = (selector: string) => [...document.querySelectorAll<HTMLElement>(selector)]
const click = async (element: Element | null | undefined, init: MouseEventInit = {}) => {
  if (!element) throw new Error('nothing to click')
  await act(async () => { element.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, ...init })) })
}
const type = async (input: HTMLInputElement, value: string) => {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
  await act(async () => { setter.call(input, value); input.dispatchEvent(new Event('input', { bubbles: true })) })
}
/** Edit details: the full form, in the inbox's pane (Edit in the menu). */
const openForm = async (key: string) => {
  await act(async () => { openEdit(key.replace(/^job:/, '')) })
  await act(async () => {})
}

beforeEach(() => {
  setInboxClient(null)
  useInboxStore.setState(EMPTY_STORE)
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  vi.restoreAllMocks()
})

describe('Edit details, from the inbox', () => {
  it('names the keys an automation needs in More, and adds one in a masked field', async () => {
    const stored = job({ id: 'j1', name: 'Bump deps', schedule: { kind: 'manual' }, nextRunAt: null, keys: ['GITHUB_TOKEN'] })
    const run = { at: new Date(Date.now() - 60_000).toISOString(), state: 'incomplete' as const, detail: 'Add key GITHUB_TOKEN', missingKey: 'GITHUB_TOKEN' }
    const row = item({ key: 'job:j1', name: 'Bump deps', trigger: 'on_demand', runs: [run], last: run, keys: [{ name: 'GITHUB_TOKEN', stored: false }], attention: { kind: 'incomplete', text: 'Add key GITHUB_TOKEN', addKey: 'GITHUB_TOKEN' } })
    const mousse = await mount([row], [stored])
    mousse.platformRequest.request.mockImplementation(async (method: string) => {
      if (method === 'automations.list') return { items: [row], computer: { name: 'Desk', timeZone: ZONE }, unavailable: [], generatedAt: '' }
      if (method === 'automations.inbox.list') return EMPTY_INBOX
      if (method === 'automations.keys.list') return { keys: [{ name: 'NPM_TOKEN' }] }
      if (method === 'automations.keys.set') return { name: 'GITHUB_TOKEN' }
      if (method in LIBRARY) return LIBRARY[method]
      throw new Error(method)
    })
    await openForm('job:j1')
    await click($('[data-testid="automation-more"]'))
    expect($$('[data-testid="automation-key"]').map((entry) => [entry.dataset.stored, entry.textContent])).toEqual([['false', expect.stringContaining('GITHUB_TOKEN · missing')]])
    await click($('[data-testid="automation-key-add"]'))
    await type($<HTMLInputElement>('[data-testid="key-name"]')!, 'npm token')
    expect($('[role="dialog"]')?.textContent).toContain('Replaces the stored NPM_TOKEN.')
    await type($<HTMLInputElement>('[data-testid="key-value"]')!, 'npm_x')
    await click($('[data-testid="key-save"]'))
    expect(mousse.platformRequest.request).toHaveBeenCalledWith('automations.keys.set', { name: 'NPM_TOKEN', value: 'npm_x' })
    expect(document.body.textContent).not.toContain('npm_x')
    expect(mousse.scheduled.update).toHaveBeenCalledWith('j1', { keys: ['GITHUB_TOKEN', 'NPM_TOKEN'] })
  })

  it('lists the thread an automation keeps for itself once, as its own', async () => {
    catalogThreads = [{ id: 't-own', name: 'Nightly' }, { id: 't-chat', name: 'Refunds' }] as Thread[]
    try {
      await mount([item({ key: 'job:j1' })], [job({ ownThreadId: 't-own' })])
      await openForm('job:j1')
      await click($('[data-testid="automation-more"]'))
      await click([...document.querySelectorAll('label')].find((label) => label.textContent === 'Thread')?.control)
      expect($$('[role="listbox"] [role="option"]').map((option) => option.textContent)).toEqual(['Its own thread', 'A new thread each run', 'Refunds'])
    } finally {
      catalogThreads = []
    }
  })

  it('a paused automation says why, in the list and in its details', async () => {
    const pausedReason = 'Sam no longer has Full here'
    await mount([item({ key: 'job:j1', paused: true, pausedReason }), item({ key: 'job:j2', paused: true })], [job({ enabled: false, state: 'paused', pausedReason })])
    expect($$('[data-testid="mail-row"] time').map((cell) => cell.textContent)).toEqual(['Paused', 'Paused'])
    expect($('.mail-about')?.textContent).toContain(`Paused: ${pausedReason}`)
    await openForm('job:j1')
    expect($('[data-testid="automation-next"]')?.textContent).toBe(`Paused: ${pausedReason}`)
  })

  const whoPicker = () => $<HTMLButtonElement>('[data-testid="automation-who"] .settings-model-btn')!
  const save = () => click([...document.querySelectorAll('button')].find((button) => button.textContent === 'Save'))

  it('Keep and Resend on another computer’s automation ask that computer by its qualified id, or say to update Mousse there', async () => {
    const laptop = { name: 'Laptop', timeZone: ZONE, local: false, node: 'n_lap' }
    const webhook = { scheme: 'mousse' as const, secretRef: 'scheduled-webhook-j9', createdAt: '2026-11-01T00:00:00.000Z' }
    const stored = job({ id: 'n_lap:j9', name: 'Laptop hook', schedule: { kind: 'manual' }, nextRunAt: null, trigger: { webhook }, createdBy: { threadId: 'n_lap:t1' }, expiresAt: new Date(Date.now() + 86_400_000).toISOString() })
    const at = new Date(Date.now() - 600_000).toISOString()
    const run = { at, state: 'done' as const, request: { occurrenceId: 'occ-1', resendable: true as const } }
    const request = { url: '', deliveries: [{ at, outcome: 'completed' as const, bytes: 14, occurrenceId: 'occ-1', resendable: true as const }] }
    const row = (owner: typeof laptop & { needsUpdateFor?: Array<'keep' | 'resend'> }) =>
      item({ key: 'job:n_lap:j9', name: 'Laptop hook', trigger: 'request', runs: [run], last: run, request, keepable: true, expiresAt: stored.expiresAt, computer: owner })
    const remote = (owner: typeof laptop & { needsUpdateFor?: Array<'keep' | 'resend'> }) => ({ remoteJobs: [stored], computers: [owner] })

    const mousse = await mount([row(laptop)], [], remote(laptop))
    mousse.platformRequest.request.mockImplementation(async (method: string) => {
      if (method === 'automations.list') return { items: [row(laptop)], computer: { name: 'Desk', timeZone: ZONE }, unavailable: [], generatedAt: '', ...remote(laptop) }
      if (method === 'automations.inbox.list') return EMPTY_INBOX
      if (method === 'automations.request.resend') return { occurrenceId: 'occ-2' }
      if (method in LIBRARY) return LIBRARY[method]
      throw new Error(method)
    })
    await openForm('job:n_lap:j9')
    await click($('[data-testid="automation-resend"]'))
    expect(mousse.platformRequest.request).toHaveBeenCalledWith('automations.request.resend', { jobId: 'n_lap:j9', occurrenceId: 'occ-1' })
    await click($('[data-testid="automation-more"]'))
    await click($('[data-testid="automation-keep"]'))
    expect(mousse.platformRequest.request).toHaveBeenCalledWith('automations.keep', { jobId: 'n_lap:j9' })

    // A Laptop whose Mousse is too old to take them from here: both are off and say why, and nothing is asked.
    act(() => root.unmount())
    setInboxClient(null)
    useInboxStore.setState(EMPTY_STORE)
    root = createRoot(host)
    const old = { ...laptop, needsUpdateFor: ['keep', 'resend'] as Array<'keep' | 'resend'> }
    const outdated = await mount([row(old)], [], remote(old))
    await openForm('job:n_lap:j9')
    await click($('[data-testid="automation-more"]'))
    const blocked = [$<HTMLButtonElement>('[data-testid="automation-keep"]')!, $<HTMLButtonElement>('[data-testid="automation-run-resend"]')!, $<HTMLButtonElement>('[data-testid="automation-resend"]')!]
    expect(blocked.map((button) => button.disabled)).toEqual([true, true, true])
    expect(blocked.map((button) => button.title)).toEqual(['Update Mousse on Laptop to use Keep from here', 'Update Mousse on Laptop to resend from here', 'Update Mousse on Laptop to resend from here'])
    for (const button of blocked) await click(button)
    expect(outdated.platformRequest.request.mock.calls.filter(([method]) => method === 'automations.keep' || method === 'automations.request.resend')).toEqual([])
  })
})

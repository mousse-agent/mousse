// @vitest-environment jsdom
/**
 * Switching to a thread that is slow to open (issue #1969, slice 2), as a person sees it in the sidebar, the title
 * bar and the chat:
 * - a switch that finishes within OPENING_CUE_MS shows no cue;
 * - a thread still opening after it shows the cue in the title, without renaming the thread still shown, and no ring on
 *   its row or card;
 * - a thread of another computer with nothing here is shown then, not held a second, with no ring over the transcript
 *   and no "Connecting…" in its composer (that means the app lost its own service);
 * - the thread before's Stop and approval never show under the new thread;
 * - a transcript that cannot be read says "Couldn't reach <computer>" with Retry, never the new-thread page, also for a
 *   thread that showed no messages before;
 * - a thread of another computer whose view has no messages is still that thread, never the new-thread page.
 */
import { act, createElement, Fragment } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PendingUserQuestions } from '../../src/shared/types'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

// The shell shows which thread's transcript it was given and the composer it was handed. Every render is kept with
// the approvals it was given to draw in the transcript: a render React draws before effects run is a frame on screen.
const shellRenders: Array<{ threadId: string | null; approvals: number; files: number }> = []
/** The files the composer element was handed (its ChatComposer's `attachedFiles`), found by walking the element tree. */
function stagedFiles(node: unknown): number {
  if (!node || typeof node !== 'object') return 0
  if (Array.isArray(node)) return node.reduce((sum: number, child) => sum + stagedFiles(child), 0)
  const props = (node as { props?: Record<string, unknown> }).props
  if (!props) return 0
  if (Array.isArray(props.attachedFiles)) return props.attachedFiles.length
  return stagedFiles(props.children)
}
vi.mock('../../src/renderer/chat/components/MousseAgentChatShell', async () => {
  const { createElement: create } = await import('react')
  const { ComposerNoticeProvider } = await import('../../src/renderer/components/ComposerNotice')
  return {
    MousseAgentChatShell: ({ composer, threadId, messages, permissionRequests }: { composer: never; threadId: string | null; messages: Array<{ id: string }>; permissionRequests?: Record<string, unknown> }) => {
      shellRenders.push({ threadId, approvals: Object.keys(permissionRequests ?? {}).length, files: stagedFiles(composer) })
      return create(ComposerNoticeProvider, null,
        create('div', { 'data-shown-thread': threadId ?? '', 'data-shown-messages': messages.map((entry) => entry.id).join(' ') }),
        composer)
    }
  }
})
vi.mock('../../src/renderer/dictation/microphone', () => ({}))

const NODE = 'nod_0123456789abcdefghjkmnpqrs'
const REMOTE = `${NODE}:thr_remote`
// The store keeps transcripts it has shown for the whole file: the failure case uses a thread no case has shown.
const UNREACHABLE = `${NODE}:thr_unreachable`
const BUSY = `${NODE}:thr_busy`
const REOPENED = `${NODE}:thr_reopened`
const FAILED_FIRST = `${NODE}:thr_failed_first`
const OPENED_AFTER = `${NODE}:thr_opened_after`
const WITH_MEDIA = `${NODE}:thr_media`
const FROM_REFERENCE = `${NODE}:thr_reference`
const AS_CARD = `${NODE}:thr_card`
const EMPTY_BEFORE = `${NODE}:thr_empty_before`
const EMPTY_VIEW = `${NODE}:thr_empty_view`
/** A thread of another computer opened only by the status cases, so no earlier case left a copy of it here. */
const BY_STATUS = `${NODE}:thr_by_status`
const now = new Date().toISOString()
const started = (id: string, extra: Record<string, unknown> = {}) => ({ id, name: `Thread ${id}`, createdAt: now, updatedAt: now, startedAt: now, order: 0, ...extra })
const message = (id: string, content: string) => ({ id, role: 'user', content, timestamp: now })
const PROMPT = 'Run npm test?'

let root: Root
let host: HTMLElement
let threads: Record<string, unknown>
let questionListeners: Array<(payload: PendingUserQuestions) => void>
let frames: Array<{ thread: string; text: string; stop: boolean; approve: boolean; empty: boolean }>
let observer: MutationObserver | undefined

/** `window.mousse`: `threads` overrides answer; any other call stays pending, like a slow service. */
function stubBridge(): void {
  const pending = () => new Promise(() => undefined)
  const section = (overrides: Record<string, unknown>): unknown =>
    new Proxy(overrides, {
      get: (target, key) => {
        if (typeof key !== 'string') return undefined
        if (key in target) return target[key]
        if (key.startsWith('on')) return () => () => undefined
        return () => pending()
      }
    })
  const sections: Record<string, unknown> = {
    threads: section(threads),
    skills: section({ list: () => Promise.resolve({ skills: [] }) }),
    orchestrator: section({
      onQuestionsPending: (listener: (payload: PendingUserQuestions) => void) => { questionListeners.push(listener); return () => undefined },
      approvalRequests: () => Promise.resolve([])
    })
  }
  ;(window as unknown as { mousse: unknown }).mousse = new Proxy(sections, {
    get: (target, key) => {
      if (typeof key !== 'string') return undefined
      if (!(key in target)) target[key] = section({})
      return target[key]
    }
  })
}

async function settle(rounds = 6): Promise<void> {
  for (let i = 0; i < rounds; i++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
}

async function wait(ms: number): Promise<void> {
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, ms)) })
}

async function store() {
  return (await import('../../src/renderer/stores/appStore')).useAppStore
}

function record(): void {
  const shown = host.querySelector<HTMLElement>('[data-shown-thread]')
  frames.push({
    thread: shown?.dataset.shownThread ?? '',
    text: host.querySelector('.chat')?.textContent ?? '',
    stop: Boolean(host.querySelector('.chat [aria-label="Stop run"]')),
    approve: [...host.querySelectorAll('.chat button')].some((button) => button.textContent?.trim() === 'Approve'),
    empty: Boolean(host.querySelector('.chat--empty'))
  })
}

async function mount(): Promise<void> {
  stubBridge()
  const { OrchestratorChat } = await import('../../src/renderer/components/OrchestratorChat')
  const { ThreadsSidebar } = await import('../../src/renderer/components/ThreadsSidebar')
  const { TitleBarNav } = await import('../../src/renderer/components/TitleBarNav')
  const { setThreadPathInTitleBar } = await import('../../src/renderer/lib/threadPathSetting')
  setThreadPathInTitleBar(true)
  await act(async () => root.render(createElement(Fragment, null,
    createElement('div', { 'data-area': 'title' }, createElement(TitleBarNav)),
    createElement('div', { 'data-area': 'sidebar' }, createElement(ThreadsSidebar)),
    createElement(OrchestratorChat))))
  await settle()
  frames = []
  observer = new MutationObserver(record)
  observer.observe(host, { subtree: true, childList: true, characterData: true, attributes: true })
}

const shownThread = () => host.querySelector<HTMLElement>('[data-shown-thread]')?.dataset.shownThread
const title = () => host.querySelector('[data-area="title"]')?.textContent ?? ''
const row = (threadId: string) => host.querySelector<HTMLElement>(`[data-area="sidebar"] [data-thread-id="${CSS.escape(threadId)}"]`)!
/** Whether the row of `threadId` shows a turning ring (it never does while it opens). */
const rowRing = (threadId: string) => row(threadId).querySelector('.ui-loader-ring') !== null
/** Whether the composer shows it is connecting: its dots and "Connecting…". Only the app's own service does; a thread loading never. */
const composerConnecting = () => {
  const dots = host.querySelector('.connecting-dots[data-shown]') !== null
  const placeholder = host.querySelector('textarea')?.getAttribute('placeholder') === 'Connecting…'
  expect(dots).toBe(placeholder)
  return dots
}
/** Whether a turning ring shows over the transcript (it never does while a thread loads). */
const chatRing = () => host.querySelector('.chat .ui-loader-ring') !== null
const chatText = () => host.querySelector('.chat')?.textContent ?? ''

async function click(threadId: string): Promise<void> {
  await act(async () => { row(threadId).click() })
}

async function deliverView(threadId: string, messages: unknown[]): Promise<void> {
  const useAppStore = await store()
  await act(async () => { useAppStore.getState().applyThreadView({ threadId, messages, agents: [], tasks: [] } as never) })
  await settle()
}

// The chat, sidebar and title bar take a while to load the first time; the first case should not pay for it.
beforeAll(async () => {
  await import('../../src/renderer/components/OrchestratorChat')
  await import('../../src/renderer/components/ThreadsSidebar')
  await import('../../src/renderer/components/TitleBarNav')
}, 120_000)

beforeEach(async () => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  threads = {}
  questionListeners = []
  frames = []
  const { useComputersStore } = await import('../../src/renderer/lib/computers')
  useComputersStore.setState({ loaded: true, routed: true, byNode: { [NODE]: { node: NODE, name: 'Mac mini', online: true } as never }, devices: [] })
  const useAppStore = await store()
  useAppStore.setState({
    profileId: 'prf_test', profileReady: true, workspaceReady: true, loading: false, sidebarMode: 'projects',
    threadsSidebarView: 'projects', activeThreadId: 'thread-a', openingThreadId: null, transcriptPending: false,
    transcriptFailed: null, openingCueThreadId: null, projects: [],
    threads: [started('thread-a'), started('thread-local'), started('thread-quick'), started(REMOTE, { node: NODE, name: 'Remote work' }), started(UNREACHABLE, { node: NODE, name: 'Far work' }), started(BUSY, { node: NODE, name: 'Busy work' }),
      started('thread-between'),
      ...[REOPENED, FAILED_FIRST, OPENED_AFTER, WITH_MEDIA, FROM_REFERENCE, AS_CARD, EMPTY_BEFORE, EMPTY_VIEW, BY_STATUS].map((id) => started(id, { node: NODE }))] as never,
    turnStates: {}, stopRequests: {}, threadActivity: {}, subagentsByParent: {}, backgroundWorkByThread: {},
    messages: [message('a-1', 'First thread')] as never
  })
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(() => {
  observer?.disconnect()
  act(() => root.unmount())
  host.remove()
  document.body.innerHTML = ''
  vi.unstubAllGlobals()
})

describe('stopping the open thread', () => {
  it('acknowledges Stop while activity lags and lets a new turn stop before the old reply arrives', async () => {
    const app = await store()
    const turn = { threadId: 'thread-a', turnId: 'run-a', phase: 'streaming' as const, updatedAt: now }
    app.getState().setTurnState(turn)
    app.getState().setThreadActivityEntry(turn.threadId, 'processing')
    await mount()
    let finish!: (ok: boolean) => void
    const abort = vi.fn(() => new Promise<boolean>((resolve) => { finish = resolve }))
    window.mousse.orchestrator.abort = abort
    const stop = () => host.querySelector<HTMLButtonElement>('.chat [aria-label="Stop run"]')
    const pending = () => host.querySelector<HTMLButtonElement>('.chat button[aria-label="Stopping run"]')
    await act(async () => stop()!.click())
    expect(pending()?.disabled).toBe(true)
    await act(async () => pending()!.click())
    expect(abort).toHaveBeenCalledTimes(1)
    const firstReply = finish
    await act(async () => app.getState().setTurnState({ ...turn, turnId: 'run-b' }))
    expect(stop()?.disabled).toBe(false)
    await act(async () => stop()!.click())
    expect(abort).toHaveBeenCalledTimes(2)
    await act(async () => firstReply(true))
    expect(pending()?.disabled).toBe(true)
    await act(async () => finish(false))
    expect(stop()?.disabled).toBe(false)
  })

  it('keeps an activity-only stop pending across a remount and restores Stop on refusal', async () => {
    const app = await store()
    app.getState().setThreadActivityEntry('thread-a', 'processing')
    await mount()
    let refuse!: () => void
    window.mousse.orchestrator.abort = () => new Promise<boolean>((resolve) => { refuse = () => resolve(false) })
    const stop = () => host.querySelector<HTMLButtonElement>('.chat [aria-label="Stop run"]')
    await act(async () => stop()!.click())
    expect(host.querySelector<HTMLButtonElement>('.chat [aria-label="Stopping run"]')?.disabled).toBe(true)
    observer?.disconnect()
    await act(async () => root.render(null))
    await mount()
    expect(host.querySelector<HTMLButtonElement>('.chat [aria-label="Stopping run"]')?.disabled).toBe(true)
    await act(async () => refuse())
    expect(stop()?.disabled).toBe(false)
  })

  it('still offers Stop for running subagents after the parent turn stops', async () => {
    const app = await store()
    app.getState().setTurnState({ threadId: 'thread-a', turnId: 'run-a', phase: 'stopped', updatedAt: now })
    app.getState().setSubagents('thread-a', [{
      childThreadId: 'child', title: 'Reviewer', activity: 'working', state: 'working', latestDelegationId: 'task',
      unread: false, provider: null, model: null, workspace: null, role: null, createdAt: now, updatedAt: now,
      waitingOn: [], tasks: []
    }])
    await mount()
    let finish!: () => void
    const stopAll = vi.fn(() => new Promise<boolean>((resolve) => { finish = () => resolve(true) }))
    window.mousse.subagents.stopAll = stopAll
    await act(async () => host.querySelector<HTMLButtonElement>('.chat [aria-label="Stop run"]')!.click())
    expect(stopAll).toHaveBeenCalledWith('thread-a')
    expect(host.querySelector<HTMLButtonElement>('.chat [aria-label="Stopping run"]')?.disabled).toBe(true)
    await act(async () => finish())
  })

  it('keeps Stop for provider work after the turn stops, until that work ends', async () => {
    const app = await store()
    const threadId = 'thread-a'
    app.getState().setTurnState({ threadId, turnId: 'run-a', phase: 'stopped', updatedAt: now })
    app.getState().setThreadActivityEntry(threadId, 'waiting')
    app.getState().setBackgroundWork({ threadId, items: [], providerWork: true })
    await mount()
    const stop = () => host.querySelector<HTMLButtonElement>('.chat [aria-label="Stop run"]')
    expect(stop()?.disabled).toBe(false)
    await act(async () => app.getState().setBackgroundWork({ threadId, items: [], providerWork: false }))
    expect(stop()).toBeNull()
  })

  it('drops stale working controls when the stop is confirmed before the activity update', async () => {
    const app = await store()
    const turn = { threadId: 'thread-a', turnId: 'run-a', phase: 'streaming' as const, updatedAt: now }
    app.getState().setTurnState(turn)
    app.getState().setThreadActivityEntry(turn.threadId, 'waiting')
    await mount()
    window.mousse.orchestrator.abort = vi.fn(async () => true)
    await act(async () => host.querySelector<HTMLButtonElement>('.chat [aria-label="Stop run"]')!.click())
    await act(async () => app.getState().setTurnState({ ...turn, phase: 'stopped' }))
    expect(host.querySelector('.chat [aria-label="Stop run"], .chat [aria-label="Stopping run"]')).toBeNull()
  })
})

describe('opening a thread that is slow to show', () => {
  it('shows no cue when the thread shows within the cue delay', async () => {
    await mount()
    await click('thread-quick')
    await wait(40)
    await deliverView('thread-quick', [message('quick-1', 'Quick')])
    const { OPENING_CUE_MS } = await import('../../src/renderer/lib/threadActions')
    await wait(OPENING_CUE_MS + 30)
    expect(shownThread()).toBe('thread-quick')
    expect(rowRing('thread-quick')).toBe(false)
    expect(composerConnecting()).toBe(false)
    expect(frames.some((frame) => /Opening|Loading/.test(frame.text))).toBe(false)
    expect(title()).not.toMatch(/Opening|Loading/)
  })

  it('marks a held thread of this computer as opening in the title, not its row, keeping the shown thread as it was', async () => {
    await mount()
    await click('thread-local')
    const { OPENING_CUE_MS } = await import('../../src/renderer/lib/threadActions')
    await wait(OPENING_CUE_MS + 30)
    expect(rowRing('thread-local')).toBe(false)
    expect(title()).toContain('Opening Thread thread-local…')
    // The chat still shows the thread before, and the title does not call it by the new thread's name.
    expect(shownThread()).toBe('thread-a')
    expect(title()).not.toMatch(/Thread thread-local(?!…)/)

    await deliverView('thread-local', [message('local-1', 'Local')])
    expect(shownThread()).toBe('thread-local')
    expect(rowRing('thread-local')).toBe(false)
    expect(title()).not.toContain('Opening')
  })

  it('shows a cold thread of another computer early, with no ring and its composer not connecting, then its messages', async () => {
    await mount()
    await click(REMOTE)
    const { OPENING_CUE_MS, OPEN_THREAD_HOLD_MS } = await import('../../src/renderer/lib/threadActions')
    await wait(OPENING_CUE_MS + 30)
    expect(OPENING_CUE_MS + 30).toBeLessThan(OPEN_THREAD_HOLD_MS)
    expect(shownThread()).toBe(REMOTE)
    expect(composerConnecting()).toBe(false)
    expect(chatRing()).toBe(false)
    expect(rowRing(REMOTE)).toBe(false)
    expect(title()).toContain('Remote work')
    expect(host.querySelector('.chat--empty')).toBeNull()

    await deliverView(REMOTE, [message('remote-1', 'Remote')])
    expect(host.querySelector<HTMLElement>('[data-shown-thread]')?.dataset.shownMessages).toBe('remote-1')
    expect(composerConnecting()).toBe(false)
    expect(rowRing(REMOTE)).toBe(false)
  })

  it.each([
    ['Stop', 'stop'],
    ['approval', 'approve']
  ] as const)('never shows the thread before\'s %s under the new thread', async (_name, control) => {
    const useAppStore = await store()
    if (control === 'stop') useAppStore.setState({ turnStates: { 'thread-a': { threadId: 'thread-a', turnId: 'run-a', phase: 'streaming', updatedAt: now } } as never })
    await mount()
    if (control === 'approve') {
      await act(async () => {
        for (const listener of questionListeners) listener({
          requestId: 'req-a', threadId: 'thread-a',
          questions: [{ id: 'permission', prompt: PROMPT, options: [{ id: 'allow', label: 'Allow once', decision: 'allow', scope: 'once' }, { id: 'reject', label: 'Reject', decision: 'reject' }] }],
          approval: { answerPath: 'live' }
        } as never)
      })
      await settle()
    }
    // The control: the thread before shows it.
    record()
    expect(frames.at(-1)?.[control]).toBe(true)
    frames = []
    shellRenders.length = 0

    await click(REMOTE)
    const { OPENING_CUE_MS } = await import('../../src/renderer/lib/threadActions')
    await wait(OPENING_CUE_MS + 30)
    expect(shownThread()).toBe(REMOTE)
    const underNew = frames.filter((frame) => frame.thread === REMOTE)
    expect(underNew.length).toBeGreaterThan(0)
    expect(underNew.filter((frame) => frame[control] || frame.text.includes(PROMPT))).toEqual([])
    expect(shellRenders.filter((render) => render.threadId === REMOTE && render.approvals > 0)).toEqual([])
  })

  it('says it could not reach the computer, with Retry that reads the thread again', async () => {
    let attempt = 0
    threads.select = vi.fn(() => (++attempt === 1 ? Promise.reject(new Error('peer offline')) : new Promise(() => undefined)))
    await mount()
    const { selectThread } = await import('../../src/renderer/lib/threadActions')
    await act(async () => { void selectThread(UNREACHABLE).catch(() => undefined) })
    await settle()
    expect(shownThread()).toBe(UNREACHABLE)
    const alert = host.querySelector('.chat [role="alert"]')
    expect(alert?.textContent).toContain("Couldn't reach Mac mini")
    expect(host.querySelector('.chat--empty')).toBeNull()
    expect(host.querySelector('.new-thread-row')).toBeNull()
    expect(frames.some((frame) => frame.thread === UNREACHABLE && frame.empty)).toBe(false)

    const retry = [...alert!.querySelectorAll('button')].find((button) => button.textContent?.includes('Retry'))!
    await act(async () => { retry.click() })
    await settle()
    expect(threads.select).toHaveBeenCalledTimes(2)
    expect(host.querySelector('.chat [role="alert"]')).toBeNull()
    expect(composerConnecting()).toBe(false)

    await deliverView(UNREACHABLE, [message('far-1', 'Far')])
    expect(host.querySelector<HTMLElement>('[data-shown-thread]')?.dataset.shownMessages).toBe('far-1')
    expect(chatText()).not.toContain("Couldn't reach")
    expect(composerConnecting()).toBe(false)
  })

  it('says the computer is busy, not that it could not be reached, when it answered busy', async () => {
    // As the window receives the router's refusal: its code says busy, whatever its words.
    threads.select = vi.fn(() => Promise.reject({ name: 'AppError', code: 'rate_limited', message: 'Mac mini is busy. Try again in a moment.', details: { node: 'nod_mac', name: 'Mac mini' } }))
    await mount()
    const { selectThread } = await import('../../src/renderer/lib/threadActions')
    await act(async () => { void selectThread(BUSY).catch(() => undefined) })
    await settle()
    const line = host.querySelector('.chat [role="alert"] .thread-opening-line')
    expect(line?.textContent).toBe('Mac mini is busy')
    expect(line?.getAttribute('title')).toBe('Mac mini is busy. Try again in a moment.')
  })

  it('never shows the new-thread page for a thread of an offline computer that showed no messages before', async () => {
    let offline = false
    // The first time, the thread opens with no messages yet; the next time, its computer is offline.
    threads.select = vi.fn((id: string) => (offline && id === EMPTY_BEFORE ? Promise.reject(new Error('computer_offline')) : new Promise(() => undefined)))
    await mount()
    const { OPENING_CUE_MS } = await import('../../src/renderer/lib/threadActions')
    await click(EMPTY_BEFORE)
    await deliverView(EMPTY_BEFORE, [])
    expect(shownThread()).toBe(EMPTY_BEFORE)
    await click('thread-local')
    await deliverView('thread-local', [message('local-2', 'Local')])
    expect(shownThread()).toBe('thread-local')
    frames = []

    offline = true
    const { selectThread } = await import('../../src/renderer/lib/threadActions')
    await act(async () => { void selectThread(EMPTY_BEFORE).catch(() => undefined) })
    await settle()
    await wait(OPENING_CUE_MS + 30)
    expect(shownThread()).toBe(EMPTY_BEFORE)
    expect(host.querySelector('.chat [role="alert"]')?.textContent).toContain("Couldn't reach Mac mini")
    expect(host.querySelector('.chat--empty')).toBeNull()
    expect(frames.some((frame) => frame.thread === EMPTY_BEFORE && frame.empty)).toBe(false)
  })

  // Its computer's status (#2287 stage 2) decides what the view says while the read is still out: one that can't be
  // reached says so with Retry; one connecting says nothing yet, and its composer does not say Connecting… either.
  const withStatus = async (kind: 'offline' | 'update' | 'denied' | 'connecting') => {
    const { useComputersStore } = await import('../../src/renderer/lib/computers')
    const status = { kind, since: 1, links: { out: 'down', in: kind === 'connecting' }, facts: { calls: true, accepted: kind !== 'denied' }, revision: 1, ...(kind === 'update' ? { side: 'there' } : {}) }
    useComputersStore.setState({ byNode: { [NODE]: { node: NODE, name: 'Mac mini', online: false, status } as never } })
  }
  it.each([
    ['offline', "Couldn't reach Mac mini"],
    ['update', 'Update needed'],
    ['denied', 'Access denied on Mac mini']
  ] as const)('says a computer whose status is %s cannot be reached, with Retry, while its read is still out', async (kind, line) => {
    await withStatus(kind)
    threads.select = vi.fn(() => new Promise(() => undefined))
    await mount()
    const { OPENING_CUE_MS } = await import('../../src/renderer/lib/threadActions')
    await click(BY_STATUS)
    await wait(OPENING_CUE_MS + 30)
    expect(shownThread()).toBe(BY_STATUS)
    const alert = host.querySelector('.chat [role="alert"]')
    expect(alert?.textContent).toContain(line)
    expect([...(alert?.querySelectorAll('button') ?? [])].map((button) => button.textContent?.trim())).toEqual(['Retry'])
    // One Retry only: the computer bar above leaves it to this view.
    expect([...host.querySelectorAll('.chat button')].filter((button) => button.textContent?.trim() === 'Retry')).toHaveLength(1)
    expect(composerConnecting()).toBe(false)
    expect(host.querySelector('.chat--empty')).toBeNull()
  })

  it('shows a thread of a computer that is connecting with no ring, no Retry and its composer not connecting', async () => {
    await withStatus('connecting')
    threads.select = vi.fn(() => new Promise(() => undefined))
    await mount()
    const { OPENING_CUE_MS } = await import('../../src/renderer/lib/threadActions')
    await click(BY_STATUS)
    await wait(OPENING_CUE_MS + 30)
    expect(shownThread()).toBe(BY_STATUS)
    expect(composerConnecting()).toBe(false)
    expect(chatRing()).toBe(false)
    expect(host.querySelector('.chat [role="alert"]')).toBeNull()
  })

  it('shows a thread of an offline computer whose view has no messages as that thread, not the new-thread page', async () => {
    const { useComputersStore } = await import('../../src/renderer/lib/computers')
    useComputersStore.setState({ byNode: { [NODE]: { node: NODE, name: 'Mac mini', online: false } as never } })
    await mount()
    await click(EMPTY_VIEW)
    // The copy of the thread kept here, read while its computer is offline, can hold no messages.
    await deliverView(EMPTY_VIEW, [])
    expect(shownThread()).toBe(EMPTY_VIEW)
    expect(host.querySelector('.chat--empty')).toBeNull()
    expect(frames.some((frame) => frame.thread === EMPTY_VIEW && frame.empty)).toBe(false)
    expect(chatText()).toContain('Mac mini')
  })

  it('shows a thread asked for again only on its own timers, not those of the earlier time it was asked for', async () => {
    await mount()
    const { OPENING_CUE_MS } = await import('../../src/renderer/lib/threadActions')
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const advance = async (ms: number) => { await act(async () => { vi.advanceTimersByTime(ms) }) }
      // B, then another thread, then B again 100 ms after the first: B's first timers fire 50 ms into the second opening.
      await click(REOPENED)
      await advance(50)
      await click('thread-between')
      await advance(50)
      await click(REOPENED)
      await advance(OPENING_CUE_MS - 100 + 10)
      expect(shownThread()).toBe('thread-a')
      expect(rowRing(REOPENED)).toBe(false)
      await advance(100)
      expect(shownThread()).toBe(REOPENED)
      expect(composerConnecting()).toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps a newer choice when Retry is pressed on the failed thread still on screen', async () => {
    const useAppStore = await store()
    const selected: string[] = []
    // As main does, a select is echoed to the window before it is answered; the first read fails.
    threads.select = vi.fn((id: string) => {
      selected.push(id)
      useAppStore.getState().switchToThread(id, { keepWorkspace: true })
      return id === FAILED_FIRST && selected.length === 1 ? Promise.reject(new Error('peer offline')) : new Promise(() => undefined)
    })
    await mount()
    const { selectThread, OPENING_CUE_MS } = await import('../../src/renderer/lib/threadActions')
    await act(async () => { void selectThread(FAILED_FIRST).catch(() => undefined) })
    await settle()
    const retry = () => [...host.querySelectorAll<HTMLButtonElement>('.chat [role="alert"] button')].find((button) => button.textContent?.includes('Retry'))!
    expect(retry()).toBeDefined()

    // A newer thread is asked for; while it is held, Retry on the failed thread does not select that one again.
    await click(OPENED_AFTER)
    await act(async () => { retry().click() })
    await settle()
    expect(selected).toEqual([FAILED_FIRST, OPENED_AFTER])
    await wait(OPENING_CUE_MS + 30)
    expect(shownThread()).toBe(OPENED_AFTER)
  })

  it('never shows the thread before\'s staged files under the new thread', async () => {
    await mount()
    const input = host.querySelector<HTMLInputElement>('.chat input[type="file"]')!
    Object.defineProperty(input, 'files', { configurable: true, value: [new File(['notes'], 'notes.txt', { type: 'text/plain' })] })
    await act(async () => { input.dispatchEvent(new Event('change', { bubbles: true })) })
    await settle()
    // The control: the thread before was handed its file.
    expect(shellRenders.at(-1)).toMatchObject({ threadId: 'thread-a', files: 1 })
    shellRenders.length = 0

    await click(WITH_MEDIA)
    const { OPENING_CUE_MS } = await import('../../src/renderer/lib/threadActions')
    await wait(OPENING_CUE_MS + 30)
    expect(shownThread()).toBe(WITH_MEDIA)
    expect(shellRenders.filter((render) => render.threadId === WITH_MEDIA).length).toBeGreaterThan(0)
    expect(shellRenders.filter((render) => render.threadId === WITH_MEDIA && render.files > 0)).toEqual([])
  })

  it('says it could not reach the computer for a thread opened from a reference, with Retry', async () => {
    threads.select = vi.fn(() => Promise.reject(new Error('peer offline')))
    await mount()
    const { openChatReference } = await import('../../src/renderer/components/ReferencePill')
    await act(async () => { openChatReference({ kind: 'thread', threadId: FROM_REFERENCE, title: 'Thread' } as never) })
    await settle()
    expect(shownThread()).toBe(FROM_REFERENCE)
    expect(host.querySelector('.chat [role="alert"]')?.textContent).toContain("Couldn't reach Mac mini")
  })

  it('shows no ring on the card of a thread slow to open in the Threads tab, and its composer does not say Connecting…', async () => {
    const useAppStore = await store()
    useAppStore.setState({ threadsSidebarView: 'threads' })
    await mount()
    const card = () => [...host.querySelectorAll<HTMLElement>(`[data-area="sidebar"] .threads-sidebar-card[data-thread-id="${CSS.escape(AS_CARD)}"]`)]
    expect(card().length).toBe(1)
    await act(async () => { card()[0]!.click() })
    const { OPENING_CUE_MS } = await import('../../src/renderer/lib/threadActions')
    await wait(OPENING_CUE_MS + 30)
    expect(card()[0]!.querySelector('.ui-loader-ring')).toBeNull()
    expect(shownThread()).toBe(AS_CARD)
    expect(composerConnecting()).toBe(false)
    await deliverView(AS_CARD, [message('card-1', 'Card')])
    expect(host.querySelector<HTMLElement>('[data-shown-thread]')?.dataset.shownMessages).toBe('card-1')
    expect(composerConnecting()).toBe(false)
  })
})

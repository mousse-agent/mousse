// @vitest-environment jsdom
/**
 * Switching to a thread that is slow to open (issue #1969, slice 2), as a person sees it in the sidebar, the title
 * bar and the chat:
 * - a switch that finishes within OPENING_CUE_MS shows no cue;
 * - a thread still opening after it shows the cue in the title, without renaming the thread still shown, and no ring on
 *   its row or card;
 * - a thread of another computer with nothing here is shown then, not held a second, with a quiet inline loading cue
 *   in the empty transcript (no "Connecting…" in its composer, and never competing with Syncing… or Working);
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
const row = (threadId: string) => host.querySelector<HTMLElement>(`[data-area="sidebar"] [data-thread-id="${CSS.escape(threadId)}"]`)!

async function click(threadId: string): Promise<void> {
  await act(async () => { row(threadId).click() })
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
})

describe('opening a thread that is slow to show', () => {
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

  // Its computer's status (#2287 stage 2) decides what the view says while the read is still out: one that can't be
  // reached says so with Retry; one connecting says nothing yet, and its composer does not say Connecting… either.
  const withStatus = async (kind: 'offline' | 'update' | 'denied' | 'connecting') => {
    const { useComputersStore } = await import('../../src/renderer/lib/computers')
    const status = { kind, since: 1, links: { out: 'down', in: kind === 'connecting' }, facts: { calls: true, accepted: kind !== 'denied' }, revision: 1, ...(kind === 'update' ? { side: 'there' } : {}) }
    useComputersStore.setState({ byNode: { [NODE]: { node: NODE, name: 'Mac mini', online: false, status } as never } })
  }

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

  it('shows a quiet loading cue while an empty thread waits for its messages, and hides it for failure, offline, or active turn', async () => {
    const useAppStore = await store()
    await mount()

    // Slow remote open: past OPENING_CUE_MS, switches to the empty thread and shows the inline loader (not composer Connecting…).
    await click(REMOTE)
    const { OPENING_CUE_MS } = await import('../../src/renderer/lib/threadActions')
    await wait(OPENING_CUE_MS + 30)
    expect(shownThread()).toBe(REMOTE)
    expect(host.querySelector('[data-thread-opening="loading"]')).not.toBeNull()
    expect(host.querySelector('.titlebar-path-opening')).toBeNull()
    expect(host.querySelector('.chat')?.textContent ?? '').not.toContain('Connecting')

    // Active turn suppresses the centered loader so Working is the only indicator.
    await act(async () => {
      useAppStore.getState().setTurnState({ threadId: REMOTE, turnId: 'run-r', phase: 'streaming', updatedAt: now })
    })
    await settle()
    expect(host.querySelector('[data-thread-opening="loading"]')).toBeNull()

    // Optimistically starting subagent (working before daemon turn phase arrives) also suppresses the loader.
    await act(async () => {
      useAppStore.setState({
        turnStates: {},
        subagentsByParent: {
          'thread-a': [{
            delegationId: 'del-r', childThreadId: REMOTE, parentThreadId: 'thread-a', title: 'Worker',
            role: 'Worker', state: 'working', createdAt: now, updatedAt: now
          }] as never
        }
      })
    })
    await settle()
    expect(host.querySelector('[data-thread-opening="loading"]')).toBeNull()

    // Clear active/starting state: loader returns while still pending.
    await act(async () => {
      useAppStore.setState({ turnStates: {}, subagentsByParent: {} })
    })
    await settle()
    expect(host.querySelector('[data-thread-opening="loading"]')).not.toBeNull()

    // Unreachable computer takes precedence over the loader (shows failure view with Retry).
    await withStatus('offline')
    await settle()
    expect(host.querySelector('[data-thread-opening="loading"]')).toBeNull()
    expect(host.querySelector('.thread-opening-retry')).not.toBeNull()

    // Back online, then messages arrive: loader clears immediately.
    const { useComputersStore } = await import('../../src/renderer/lib/computers')
    await act(async () => {
      useComputersStore.setState({ byNode: { [NODE]: { node: NODE, name: 'Mac mini', online: true } as never } })
    })
    await settle()
    expect(host.querySelector('[data-thread-opening="loading"]')).not.toBeNull()

    await act(async () => {
      useAppStore.getState().applyThreadView({ threadId: REMOTE, messages: [message('r-1', 'Loaded reply')] as never })
    })
    await settle()
    expect(host.querySelector('[data-thread-opening="loading"]')).toBeNull()
  })
})

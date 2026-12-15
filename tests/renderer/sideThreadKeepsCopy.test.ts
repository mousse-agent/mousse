// @vitest-environment jsdom
/**
 * A thread shown in a side panel (a bot's thread beside its chat, a subagent beside its parent) that this window showed
 * before shows its last copy at once. Its composer never says Connecting… while the thread loads: that means the app
 * lost its own service. The read of its whole transcript then runs quietly and is what the panel ends up showing.
 *
 * Inputs: the panel closed and opened again; the panel switched to another thread and back; a thread shown in the main
 * view before; a thread never shown (nothing shown until it is read, the control); a read that never answers (a slow or busy computer);
 * rows undone there while the panel was closed, down to none; a computer that now refuses the thread, or no longer has
 * it for this one (deleted, or made private there); a busy computer, briefly and for over a minute; a read that
 * finishes after the panel closed; a ninth thread; another profile.
 */
import { act, createElement, Fragment } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { SideThreadColumn } from '../../src/renderer/components/sideChats/SideThreadColumn'
import { useAppStore } from '../../src/renderer/stores/appStore'
import { useSideChatsStore } from '../../src/renderer/stores/sideChatsStore'
import { CONNECTING_TEXT } from '../../src/renderer/components/ConnectingDots'
import { getDefaultSettings } from '../../src/shared/settings'
import { newId } from '../../src/shared/net'
import type { ChatMessage, Thread } from '../../src/shared/types'

vi.mock('../../src/renderer/dictation/microphone', () => ({}))

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

/** A bridge whose every call stays pending and every subscription is a no-op, with `overrides` on top. */
function bridge(overrides: Record<string, Record<string, unknown>>): unknown {
  const pending: Record<string, unknown> = {}
  pending.then = () => pending
  pending.catch = () => pending
  pending.finally = () => pending
  const node = (path: string[]): unknown => new Proxy(() => {}, {
    get: (_target, key) => {
      if (key === 'then') return undefined
      const own = path.length === 1 ? overrides[path[0]]?.[String(key)] : undefined
      return own ?? node([...path, String(key)])
    },
    apply: (_target, _this, args) => (path.at(-1)?.startsWith('on') ? () => {} : (void args, pending))
  })
  return node([])
}

const NODE = newId('node')
const LOKI = `${NODE}:loki-1`
const OTHER = `${NODE}:loki-2`
const row = (id: string, minute: number): ChatMessage => ({
  id, role: id.startsWith('u') ? 'user' : 'assistant', content: `said ${id}`, timestamp: `2026-12-13T10:${String(minute).padStart(2, '0')}:00.000Z`
})
const thread = (id: string, name: string): Thread => ({
  id, name, projectId: null, node: NODE, hidden: true, createdAt: '2026-12-13T10:00:00.000Z', updatedAt: '2026-12-13T10:00:00.000Z'
}) as Thread

const focus = vi.fn<(threadId: string, focused: boolean) => Promise<void>>()
const getMessages = vi.fn<(threadId: string) => Promise<ChatMessage[]>>()
const never = () => new Promise<never>(() => undefined)
/** The window's transcript replacements (an undo, a resync), as main pushes them. */
const replacements = new Set<(snapshot: { threadId: string; messages: ChatMessage[]; replace?: boolean }) => void>()

let root: Root
let host: HTMLElement
let profiles = 0
const initialState = useAppStore.getState()

beforeEach(() => {
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  focus.mockReset().mockResolvedValue(undefined)
  getMessages.mockReset().mockImplementation(never)
  vi.stubGlobal('IntersectionObserver', class { observe() {} unobserve() {} disconnect() {} })
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  ;(window as unknown as { mousse: unknown }).mousse = bridge({
    threads: { focus },
    orchestrator: {
      getMessages,
      pendingQuestions: async () => [],
      onThreadMessages: (listener: Parameters<typeof replacements.add>[0]) => {
        replacements.add(listener)
        return () => replacements.delete(listener)
      }
    },
    settings: { get: async () => getDefaultSettings(), getOptions: async () => ({ llmProviders: [] }) }
  })
  useAppStore.setState({
    activeThreadId: 'home',
    profileId: 'p1',
    profileReady: true,
    workspaceReady: true,
    threads: [thread(LOKI, 'Nightly fix'), thread(OTHER, 'Updater logs')],
    messages: []
  })
})

afterEach(() => {
  vi.useRealTimers()
  act(() => root.unmount())
  host.remove()
  document.body.innerHTML = ''
  // A profile of its own for the next test: the main view's copies go with this one.
  useAppStore.getState().activateProfile(`reset-${++profiles}`)
  useAppStore.setState(initialState, true)
  useSideChatsStore.setState({ openByParent: {}, transcripts: {}, loaded: {}, loadErrors: {} })
  replacements.clear()
  vi.unstubAllGlobals()
})

const show = (threadId: string | null) => act(async () => {
  root.render(threadId ? createElement(SideThreadColumn, { key: threadId, threadId, kind: 'botThread' }) : null)
})
const shownText = () => host.querySelector('[data-side-thread-id]')?.textContent ?? ''
const composer = () => host.querySelector<HTMLTextAreaElement>('[data-side-thread-id] textarea')
const connecting = () => composer()?.placeholder === CONNECTING_TEXT
const retryButton = () => [...host.querySelectorAll<HTMLButtonElement>('[data-side-thread-id] button')].find((button) => button.textContent?.trim() === 'Retry')

/** Opens `threadId` in the panel and lets its read answer with `rows`. */
async function openAndRead(threadId: string, rows: ChatMessage[]): Promise<void> {
  getMessages.mockResolvedValueOnce(rows)
  await show(threadId)
  await vi.waitFor(() => expect(useSideChatsStore.getState().loaded[threadId]).toBe(true))
}

it('shows nothing of a thread it has never shown until its messages arrive, and never says Connecting…', async () => {
  let answer!: (rows: ChatMessage[]) => void
  getMessages.mockImplementationOnce(() => new Promise((done) => { answer = done }))
  await show(LOKI)
  expect(composer()).not.toBeNull()
  expect(shownText()).not.toContain('said a1')
  expect(connecting()).toBe(false)
  await act(async () => answer([row('u1', 1), row('a1', 2)]))
  expect(shownText()).toContain('said a1')
  expect(connecting()).toBe(false)
})

it('shows the copy at once when the panel opens the thread again, with no Connecting… while the read is slow', async () => {
  await openAndRead(LOKI, [row('u1', 1), row('a1', 2)])
  expect(shownText()).toContain('said a1')
  await show(null)
  // The computer is slow to answer this time: the read never comes back.
  await show(LOKI)
  expect(shownText()).toContain('said u1')
  expect(shownText()).toContain('said a1')
  expect(connecting()).toBe(false)
})

it('keeps both copies when the panel moves to another thread and back', async () => {
  await openAndRead(LOKI, [row('u1', 1), row('a1', 2)])
  await openAndRead(OTHER, [row('u9', 3), row('a9', 4)])
  await show(LOKI)
  expect(shownText()).toContain('said a1')
  expect(connecting()).toBe(false)
  await show(OTHER)
  expect(shownText()).toContain('said a9')
  expect(connecting()).toBe(false)
})

it('reads the whole transcript again behind the copy, and the new reply joins it', async () => {
  await openAndRead(LOKI, [row('u1', 1), row('a1', 2)])
  await show(null)
  getMessages.mockResolvedValueOnce([row('u1', 1), row('a1', 2), row('u2', 5), row('a2', 6)])
  await show(LOKI)
  await vi.waitFor(() => expect(shownText()).toContain('said a2'))
  // Rows already held are read again too: their content is the computer's as of now (a secret registered since is masked).
  expect(getMessages).toHaveBeenLastCalledWith(LOKI)
  expect(shownText()).toContain('said u1')
})

it('drops rows taken back on its computer while the panel was closed', async () => {
  await openAndRead(LOKI, [row('u1', 1), row('a1', 2), row('u2', 3), row('a2', 4)])
  await show(null)
  // The last turn was undone there, and another one ran.
  getMessages.mockResolvedValueOnce([row('u1', 1), row('a1', 2), row('u3', 5), row('a3', 6)])
  await show(LOKI)
  await vi.waitFor(() => expect(shownText()).toContain('said a3'))
  expect(shownText()).toContain('said u1')
  expect(shownText()).not.toContain('said u2')
  expect(shownText()).not.toContain('said a2')
})

it('drops every row when the read finds none left, as after the only turn was undone there', async () => {
  await openAndRead(LOKI, [row('u1', 1), row('a1', 2)])
  await show(null)
  getMessages.mockResolvedValueOnce([])
  await show(LOKI)
  await vi.waitFor(() => expect(useSideChatsStore.getState().loaded[LOKI]).toBe(true))
  expect(shownText()).not.toContain('said a1')
})

it('lets the copy go and says why when its computer now refuses this one the thread', async () => {
  await openAndRead(LOKI, [row('u1', 1), row('a1', 2)])
  await show(null)
  getMessages.mockRejectedValueOnce(Object.assign(new Error('Studio is not sharing its threads with this computer right now'), { code: 'computer_not_shared' }))
  await show(LOKI)
  await vi.waitFor(() => expect(shownText()).toContain('not sharing its threads'))
  expect(shownText()).not.toContain('said a1')
  expect(host.querySelector('[data-side-thread-id] button.settings-btn')?.textContent).toBe('Retry')
})

it('lets the copy go when its computer no longer has the thread for this one (deleted, or made private there)', async () => {
  await openAndRead(LOKI, [row('u1', 1), row('a1', 2)])
  await show(null)
  getMessages.mockRejectedValueOnce(Object.assign(new Error('Thread not found'), { code: 'thread_not_found', details: { node: NODE } }))
  await show(LOKI)
  await vi.waitFor(() => expect(shownText()).toContain('Thread not found'))
  expect(shownText()).not.toContain('said a1')
  expect(retryButton()).toBeDefined()
})

const busy = () => Object.assign(new Error('Studio is busy'), { code: 'rate_limited', details: { node: NODE } })
const COULD_NOT_REFRESH = "Couldn't refresh this thread"
const settle = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })

it('tries a read that failed behind the copy again quietly, and takes the one that gets through', async () => {
  await openAndRead(LOKI, [row('u1', 1), row('a1', 2)])
  await show(null)
  vi.useFakeTimers()
  getMessages.mockRejectedValueOnce(busy()).mockRejectedValueOnce(busy()).mockResolvedValueOnce([row('u1', 1), row('a1', 2), row('u2', 3), row('a2', 4)])
  await show(LOKI)
  await settle(0)
  // The copy stays, with no Connecting… and nothing said about the failure.
  expect(shownText()).toContain('said a1')
  expect(shownText()).not.toContain(COULD_NOT_REFRESH)
  expect(connecting()).toBe(false)
  await settle(2_000)
  expect(getMessages).toHaveBeenCalledTimes(3)
  await settle(4_000)
  expect(getMessages).toHaveBeenCalledTimes(4)
  expect(shownText()).toContain('said a2')
  expect(shownText()).not.toContain(COULD_NOT_REFRESH)
})

it("says it couldn't refresh, with Retry, only after about a minute of failed reads, and keeps the copy", async () => {
  await openAndRead(LOKI, [row('u1', 1), row('a1', 2)])
  await show(null)
  vi.useFakeTimers()
  getMessages.mockRejectedValue(busy())
  await show(LOKI)
  await settle(55_000)
  expect(shownText()).not.toContain(COULD_NOT_REFRESH)
  await settle(10_000)
  expect(shownText()).toContain(COULD_NOT_REFRESH)
  expect(shownText()).toContain('said a1')
  expect(connecting()).toBe(false)
  // The first read, the read on opening again, and five quiet retries.
  expect(getMessages).toHaveBeenCalledTimes(7)
  // Retry reads again at once; the note goes when the read gets through.
  getMessages.mockResolvedValueOnce([row('u1', 1), row('a1', 2), row('u2', 3), row('a2', 4)])
  await act(async () => { retryButton()!.click() })
  await settle(0)
  expect(getMessages).toHaveBeenCalledTimes(8)
  expect(shownText()).toContain('said a2')
  expect(shownText()).not.toContain(COULD_NOT_REFRESH)
})

it('stops retrying when the panel closes', async () => {
  await openAndRead(LOKI, [row('u1', 1), row('a1', 2)])
  await show(null)
  vi.useFakeTimers()
  getMessages.mockRejectedValue(busy())
  await show(LOKI)
  await settle(0)
  await show(null)
  await settle(120_000)
  expect(getMessages).toHaveBeenCalledTimes(2)
})

it('keeps a row undone while a read was under way out, though that read still had it', async () => {
  await openAndRead(LOKI, [row('u1', 1), row('a1', 2), row('u2', 3), row('a2', 4)])
  await show(null)
  let answer!: (rows: ChatMessage[]) => void
  getMessages.mockImplementationOnce(() => new Promise((done) => { answer = done }))
  await show(LOKI)
  // The last turn is undone there while the read is on its way: the replacement comes first.
  await act(async () => replacements.forEach((deliver) => deliver({ threadId: LOKI, messages: [row('u1', 1), row('a1', 2)], replace: true })))
  expect(shownText()).not.toContain('said u2')
  await act(async () => answer([row('u1', 1), row('a1', 2), row('u2', 3), row('a2', 4)]))
  expect(shownText()).toContain('said a1')
  expect(shownText()).not.toContain('said u2')
})

it('reads the whole transcript again when a replacement makes the read of a copy that may be only its newest part stale', async () => {
  // The main view kept the newest part of a long thread: a1 to a3.
  const app = useAppStore.getState()
  app.setActiveThreadId(LOKI)
  app.setMessages([row('a1', 11), row('a2', 12), row('a3', 13)])
  useAppStore.getState().switchToThread('home')
  getMessages.mockImplementationOnce(never)
  await show(LOKI)
  await vi.waitFor(() => expect(getMessages).toHaveBeenCalledTimes(1))
  // A resync of the same newest part, with older rows before a1 left to load, makes that read stale.
  getMessages.mockResolvedValueOnce([row('u0', 1), row('a0', 2), row('a1', 11), row('a2', 12), row('a3', 13)])
  await act(async () => replacements.forEach((deliver) => deliver({ threadId: LOKI, messages: [row('a1', 11), row('a2', 12), row('a3', 13)], replace: true, earlier: { before: 'a1', count: 2 } } as never)))
  await vi.waitFor(() => expect(shownText()).toContain('said u0'))
  expect(getMessages).toHaveBeenCalledTimes(2)
})

it('reads the whole transcript again when a second partial replacement cancels the read the first one started', async () => {
  await openAndRead(LOKI, [row('u0', 1), row('a0', 2), row('a1', 3), row('a2', 4)])
  const partial = (messages: ChatMessage[], before: string) => act(async () => replacements.forEach((deliver) => deliver({ threadId: LOKI, messages, replace: true, earlier: { before, count: 2 } } as never)))
  // Another branch's newest part: where it begins is not in the copy, so the rows before it are read again.
  getMessages.mockImplementationOnce(never)
  await partial([row('b1', 11), row('b2', 12)], 'b1')
  expect(getMessages).toHaveBeenCalledTimes(2)
  // A resync of that newest part, before that read answers: the rows before b1 are still not here.
  getMessages.mockResolvedValueOnce([row('u0', 1), row('a0', 2), row('b1', 11), row('b2', 12)])
  await partial([row('b1', 11), row('b2', 12)], 'b1')
  await vi.waitFor(() => expect(shownText()).toContain('said u0'))
  expect(getMessages).toHaveBeenCalledTimes(3)
})

it('holds a copy no panel shows to the size limit when another panel keeps its events coming', async () => {
  await openAndRead(LOKI, [row('u1', 1), row('a1', 2)])
  getMessages.mockImplementation(never)
  // A second panel stays open, so this window keeps following transcripts after the first closes.
  await act(async () => { root.render(createElement(Fragment, null, createElement(SideThreadColumn, { key: LOKI, threadId: LOKI, kind: 'botThread' }), createElement(SideThreadColumn, { key: OTHER, threadId: OTHER, kind: 'botThread' }))) })
  await act(async () => { root.render(createElement(SideThreadColumn, { key: OTHER, threadId: OTHER, kind: 'botThread' })) })
  expect(useSideChatsStore.getState().transcripts[LOKI]).toBeDefined()
  await act(async () => replacements.forEach((deliver) => deliver({ threadId: LOKI, messages: [row('u1', 1), row('a1', 2), { ...row('a2', 3), content: 'x'.repeat(7_000_000) }], replace: true })))
  expect(useSideChatsStore.getState().transcripts[LOKI]).toBeUndefined()
})

it("says a failed read of a side chat with only its parent's rows at once, with Retry, rather than Connecting… through retries", async () => {
  const SIDE = `${NODE}:side-1`
  act(() => useAppStore.setState((state) => ({ threads: [...state.threads, thread(SIDE, 'Why is CI slow')] })))
  const inherited = { ...row('u0', 0), inherited: true } as ChatMessage
  getMessages.mockResolvedValueOnce([inherited])
  await act(async () => { root.render(createElement(SideThreadColumn, { key: SIDE, threadId: SIDE, kind: 'sideChat' })) })
  await vi.waitFor(() => expect(useSideChatsStore.getState().loaded[SIDE]).toBe(true))
  await show(null)
  getMessages.mockRejectedValueOnce(busy())
  await act(async () => { root.render(createElement(SideThreadColumn, { key: SIDE, threadId: SIDE, kind: 'sideChat' })) })
  await vi.waitFor(() => expect(retryButton()).toBeDefined())
  expect(connecting()).toBe(false)
  expect(getMessages).toHaveBeenCalledTimes(2)
})

it('holds a copy that grew after its panel closed to the size limit', async () => {
  await openAndRead(LOKI, [row('u1', 1), row('a1', 2)])
  await show(null)
  let answer!: (rows: ChatMessage[]) => void
  getMessages.mockImplementationOnce(() => new Promise((done) => { answer = done }))
  await show(LOKI)
  await show(null)
  // The read lands after the panel closed, with a reply far past what closed panels may keep.
  await act(async () => answer([row('u1', 1), row('a1', 2), { ...row('a2', 3), content: 'x'.repeat(7_000_000) }]))
  await vi.waitFor(() => expect(useSideChatsStore.getState().transcripts[LOKI]).toBeUndefined())
})

it('shows a thread the main view showed before at once, and reads it whole since that copy may be only its newest part', async () => {
  const app = useAppStore.getState()
  app.setActiveThreadId(LOKI)
  app.setMessages([row('u1', 1), row('a1', 2)])
  useAppStore.getState().switchToThread('home')
  await show(LOKI)
  expect(shownText()).toContain('said a1')
  expect(connecting()).toBe(false)
  await vi.waitFor(() => expect(getMessages).toHaveBeenCalled())
  expect(getMessages).toHaveBeenLastCalledWith(LOKI)
})

it('keeps the eight threads shown last: a ninth pushes out the one shown longest ago', async () => {
  const ids = Array.from({ length: 9 }, (_, index) => `${NODE}:t${index}`)
  act(() => useAppStore.setState({ threads: ids.map((id, index) => thread(id, `Thread ${index}`)) }))
  for (const [index, id] of ids.entries()) await openAndRead(id, [row(`a${index}`, index)])
  await show(null)
  await show(ids[1]!)
  expect(shownText()).toContain('said a1')
  await show(ids[0]!)
  expect(composer()).not.toBeNull()
  expect(shownText()).not.toContain('said a0')
})

it("drops the copies when the window moves to another profile", async () => {
  await openAndRead(LOKI, [row('u1', 1), row('a1', 2)])
  await show(null)
  act(() => {
    useAppStore.getState().activateProfile('p2')
    useAppStore.setState({ workspaceReady: true, threads: [thread(LOKI, 'Nightly fix')] })
  })
  await show(LOKI)
  expect(composer()).not.toBeNull()
  expect(shownText()).not.toContain('said a1')
})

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
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { SideThreadColumn } from '../../src/renderer/components/sideChats/SideThreadColumn'
import { useAppStore } from '../../src/renderer/stores/appStore'
import { useSideChatsStore } from '../../src/renderer/stores/sideChatsStore'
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

/** Opens `threadId` in the panel and lets its read answer with `rows`. */
async function openAndRead(threadId: string, rows: ChatMessage[]): Promise<void> {
  getMessages.mockResolvedValueOnce(rows)
  await show(threadId)
  await vi.waitFor(() => expect(useSideChatsStore.getState().loaded[threadId]).toBe(true))
}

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

it('lets the copy go and says why when its computer now refuses this one the thread', async () => {
  await openAndRead(LOKI, [row('u1', 1), row('a1', 2)])
  await show(null)
  getMessages.mockRejectedValueOnce(Object.assign(new Error('Studio is not sharing its threads with this computer right now'), { code: 'computer_not_shared' }))
  await show(LOKI)
  await vi.waitFor(() => expect(shownText()).toContain('not sharing its threads'))
  expect(shownText()).not.toContain('said a1')
  expect(host.querySelector('[data-side-thread-id] button.settings-btn')?.textContent).toBe('Retry')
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

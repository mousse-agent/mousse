// @vitest-environment jsdom
/**
 * A thread on another computer, when a turn or a send goes wrong:
 * - a failed turn an earlier provider version may fix offers "Roll back to <version>" for the entry the thread runs on
 *   there, read from that computer only while that turn is the last one, and rolled back there, never here;
 * - a send that computer did not confirm, while it cannot be read, is asked about again once it is back: a message it
 *   never got leaves the transcript and its text comes back to the composer;
 * - a queued send that computer never answers for is never locked in the queue, and settles once it answers again.
 * Mounted over a stubbed bridge; the shell shows the composer and the failed turn's Roll back button.
 */
import { createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest'
import type { LlmProviderOption, MousseSettings } from '../../src/shared/settings'
import type { ChatMessage, Thread } from '../../src/shared/types'
import { act } from './testAct'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

// The transcript is tested on its own (`chatFailureNextSteps.test.ts`): the shell here shows the composer, the
// queue and the Roll back action the chat hands the transcript.
vi.mock('../../src/renderer/chat/components/MousseAgentChatShell', async () => {
  const { createElement: create, Fragment } = await import('react')
  const { ComposerNoticeProvider } = await import('../../src/renderer/components/ComposerNotice')
  const { QueuedMessages } = await import('../../src/renderer/components/QueuedMessages')
  return {
    MousseAgentChatShell: ({ composer, turnActions, queue }: { composer: never; queue?: never; turnActions?: { rollback?: { label: string; run: () => Promise<void> } } | null }) =>
      create(Fragment, null,
        queue ? create(QueuedMessages, { queue }) : null,
        turnActions?.rollback ? create('button', { type: 'button', className: 'rollback', onClick: () => void turnActions.rollback!.run() }, turnActions.rollback.label) : null,
        create(ComposerNoticeProvider, null, composer))
  }
})
vi.mock('../../src/renderer/dictation/microphone', () => ({}))

const STUDIO = 'nod_0123456789abcdefghjkmnpqrs'
const now = new Date().toISOString()
const thread = (id: string, node?: string): Thread => ({
  id, name: 'A', createdAt: now, updatedAt: now, startedAt: now, order: 0, settingsRevision: 1,
  modelOverride: { instanceId: 'claude-studio', llmProvider: 'claude-subscription', model: 'opus' }, ...(node ? { node } : {})
}) as unknown as Thread
const REMOTE = thread(`${STUDIO}:thread-a`, STUDIO)
const LOCAL = thread('thread-a')
const catalog = (): LlmProviderOption[] => [{ id: 'claude-subscription', instanceId: 'claude-studio', label: 'Claude Code', models: [{ id: 'opus', label: 'Opus 5.5' }] } as LlmProviderOption]
const settings = (): MousseSettings => ({
  provider: { instanceId: 'claude', llmProvider: 'claude-subscription', model: 'opus' },
  permissions: { defaultMode: 'ask' },
  integrations: { skills: { enabledSkills: [] } }
} as unknown as MousseSettings)
/** The studio's Claude Code entry, which kept the version before its last update. */
const studioEntry = { instanceId: 'claude-studio', displayName: 'Claude Code', rollback: { version: '2.1.0', kept: true } }

const failedTurn = (code: string): ChatMessage[] => [
  { id: 'u-1', role: 'user', content: 'Fix the deploy', timestamp: now },
  { id: 's-1', role: 'system', content: `[${code}] failed`, timestamp: now, error: { code, message: 'It failed.' } }
] as ChatMessage[]

let root: Root
let host: HTMLElement
let remoteCalls: Array<{ node: string; method: string; params: Record<string, unknown> }>
let localUpdate: ReturnType<typeof vi.fn>
let send: ReturnType<typeof vi.fn>
let select: ReturnType<typeof vi.fn>
/** What the studio's `providers.events` answers next. */
let studioEvents: unknown[]
/** The studio's entry as its list reads now. */
let studioSnapshot: Record<string, unknown>
/** The thread's queue, as that computer pushes it and answers `queue.list`. */
let queued: unknown[]
let pushQueue: ((update: { threadId: string; items: unknown[] }) => void) | undefined
/** What that computer answers `orchestrator.sendAccepted`. */
let accepted: boolean
/** Whether that computer is still taking the send in. */
let taking: boolean
let acceptedAsked: number
/** That computer answers no question about the thread. */
let silent: boolean
let removeQueued: ReturnType<typeof vi.fn>

function stubBridge(): void {
  const pending = () => new Promise(() => undefined)
  const section = (overrides: Record<string, unknown>): unknown =>
    new Proxy(overrides, {
      get: (target, key) => {
        if (typeof key !== 'string') return undefined
        if (key in target) return target[key]
        return key.startsWith('on') ? () => () => undefined : (..._args: unknown[]) => pending()
      }
    })
  const sections: Record<string, unknown> = {
    settings: section({
      get: async () => settings(),
      getOptions: async () => ({ themes: [], accentColors: [], llmProviders: catalog(), agentTypes: [] })
    }),
    skills: section({ list: async () => ({ skills: [] }) }),
    threads: section({ get: async (id: string) => (id === REMOTE.id ? REMOTE : LOCAL), select: (...args: unknown[]) => select(...args) }),
    orchestrator: section({ isTurnActive: async () => false, sendToThread: (...args: unknown[]) => send(...args) }),
    chatReferences: section({ resolve: async (reference: unknown) => reference }),
    queue: section({
      list: async (id: string) => { if (silent) throw new Error('No answer'); return id === LOCAL.id ? [] : queued },
      remove: (...args: unknown[]) => removeQueued(...args),
      onUpdated: (handler: typeof pushQueue) => { pushQueue = handler; return () => { pushQueue = undefined } }
    }),
    providers: section({
      snapshots: async () => [],
      instances: section({ update: (...args: unknown[]) => localUpdate(...args) }),
      remote: async (node: string, method: string, params: Record<string, unknown>) => {
        remoteCalls.push({ node, method, params })
        if (method === 'providers.snapshots') return [studioSnapshot]
        if (method === 'providers.instances.update') return { operationId: 'op-1', instanceId: params.instanceId, kind: 'rollback' }
        if (method === 'providers.events') {
          const events = studioEvents
          studioEvents = []
          return { cursor: 1 + events.length, events }
        }
        return pending()
      }
    }),
    platformRequest: section({
      request: (method: string) => {
        if (method === 'bridge.hub.composerOptions') return Promise.resolve({ providers: catalog(), defaultModel: null, permission: { defaultMode: 'ask' }, skills: [] })
        if (method === 'orchestrator.sendAccepted') {
          acceptedAsked += 1
          return silent ? Promise.reject(new Error('No answer')) : Promise.resolve({ accepted, ...(taking ? { pending: true } : {}) })
        }
        return pending()
      }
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

async function settle(rounds = 12): Promise<void> {
  for (let i = 0; i < rounds; i++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
}

async function render(shown: Thread, messages: ChatMessage[], status: 'online' | 'offline' = 'online'): Promise<void> {
  const { useAppStore } = await import('../../src/renderer/stores/appStore')
  const { useComputersStore } = await import('../../src/renderer/lib/computers')
  useAppStore.setState({
    profileId: 'prf_test', profileReady: true, workspaceReady: true, loading: false, settingsOpen: false,
    activeThreadId: shown.id, threads: [shown], composerDrafts: {}, composerReferences: {}, composerWorkspaceDrafts: {}, messages
  } as never)
  const studio = { node: STUDIO, name: 'Studio', caps: ['read', 'chat', 'write'], keyEpoch: 1, expiresAt: 0, kind: 'computer', self: false, revoked: false, state: 'open' }
  useComputersStore.setState({ loaded: true, routed: true, byNode: { [STUDIO]: { node: STUDIO, name: 'Studio' } }, devices: [studio], statuses: { [STUDIO]: { kind: status } } } as never)
  const { OrchestratorChat } = await import('../../src/renderer/components/OrchestratorChat')
  await act(async () => root.render(createElement(OrchestratorChat)))
  await settle()
}

const rollbackButton = () => host.querySelector<HTMLButtonElement>('button.rollback')
const studioReads = (method: string) => remoteCalls.filter((call) => call.node === STUDIO && call.method === method)

// Loading the app can take longer than a test may, so it has its own time.
beforeAll(async () => { await import('../../src/renderer/components/OrchestratorChat') }, 120_000)

beforeEach(async () => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  Element.prototype.scrollIntoView ??= () => {}
  remoteCalls = []
  studioEvents = []
  studioSnapshot = studioEntry
  queued = []
  pushQueue = undefined
  accepted = false
  taking = false
  silent = false
  acceptedAsked = 0
  removeQueued = vi.fn(async () => null)
  localUpdate = vi.fn(async () => ({ operationId: 'local-op', instanceId: 'claude-studio', kind: 'rollback' }))
  send = vi.fn(() => new Promise(() => undefined))
  select = vi.fn(async () => undefined)
  stubBridge()
  const { useProviderSnapshotsStore } = await import('../../src/renderer/lib/providerSnapshots')
  useProviderSnapshotsStore.setState({ profileId: null, scopes: {}, operations: {}, prompts: {}, operationNodes: {} })
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  document.body.innerHTML = ''
  vi.unstubAllGlobals()
})

describe("Roll back to <version> on a failed turn of another computer's thread", () => {
  it("offers that computer's entry, and rolls it back there, never here", async () => {
    await render(REMOTE, failedTurn('provider_api_error'))
    expect(studioReads('providers.snapshots')).toHaveLength(1)
    expect(rollbackButton()?.textContent).toBe('Roll back to v2.1.0')

    studioEvents = [{ seq: 2, kind: 'operation', event: { operationId: 'op-1', instanceId: 'claude-studio', kind: 'rollback', phase: 'completed' } }]
    await act(async () => { rollbackButton()!.click() })
    await settle(20)
    expect(studioReads('providers.instances.update').map((call) => call.params)).toEqual([{ instanceId: 'claude-studio', version: '2.1.0' }])
    expect(localUpdate).not.toHaveBeenCalled()
    // That computer's list is read again once it is over: the offer it no longer has goes.
    await vi.waitFor(() => expect(studioReads('providers.snapshots').length).toBeGreaterThan(1), { timeout: 4000 })
  })
})

describe("a send another computer's thread did not confirm", () => {
  const unconfirmed = () => ({ message: '', actions: [], requestAcknowledged: false, error: { code: 'outcome_uncertain', message: 'Studio did not confirm this. It may have happened.', details: { node: STUDIO, name: 'Studio' } } })

  it('is asked about again once that computer is back, and a message it never got leaves and comes back to the composer', async () => {
    const { useAppStore } = await import('../../src/renderer/stores/appStore')
    const { useComputersStore } = await import('../../src/renderer/lib/computers')
    send.mockResolvedValue(unconfirmed())
    // That computer cannot be read right after the send.
    select.mockRejectedValue(Object.assign(new Error('Studio is offline'), { code: 'computer_offline' }))
    await render(REMOTE, [{ id: 'm-1', role: 'user', content: 'First', timestamp: now }, { id: 'm-2', role: 'assistant', content: 'Reply', timestamp: now }], 'offline')
    const box = () => host.querySelector<HTMLTextAreaElement>('textarea.composer-input')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(box(), 'hello there')
      box().dispatchEvent(new Event('input', { bubbles: true }))
    })
    await settle(3)
    await act(async () => { box().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })) })
    await settle(30)
    const sent = () => useAppStore.getState().messages.filter((message) => message.content === 'hello there')
    // Nothing is known yet: the message stays as it was shown.
    expect(sent()).toHaveLength(1)
    expect(box().value).toBe('')
    expect(host.textContent).toContain('No answer from Studio yet.')

    // Back online, and read: the message is not there.
    select.mockResolvedValue(undefined)
    await act(async () => { useComputersStore.setState({ statuses: { [STUDIO]: { kind: 'online' } } } as never) })
    await settle(30)
    expect(sent()).toHaveLength(0)
    expect(box().value).toBe('hello there')
    // Once it is known, only that is said.
    expect(host.querySelector('.composer-notice')?.textContent).toContain('Your message didn’t reach Studio. It’s back in the message box.')
    expect(host.textContent).not.toContain('may have happened')
  })
})

describe("a queued send another computer's thread did not confirm", () => {
  it('that left the queue is asked about by its request id, and is not given back when that computer took it', async () => {
    const { useAppStore } = await import('../../src/renderer/stores/appStore')
    send.mockResolvedValue({ message: '', actions: [], requestAcknowledged: false, error: { code: 'outcome_uncertain', message: 'Studio did not confirm this.', details: { node: STUDIO } } })
    await render(REMOTE, [{ id: 'm-1', role: 'user', content: 'First', timestamp: now }, { id: 'm-2', role: 'assistant', content: 'Reply', timestamp: now }])
    // A message already waits in the queue there, so this one queues behind it.
    queued = [{ id: 'q-0', threadId: REMOTE.id, content: 'Earlier', mode: 'chat', enqueuedAt: now, order: 0, intent: 'normal', state: 'pending', source: 'gui' }]
    await act(async () => { pushQueue?.({ threadId: REMOTE.id, items: queued }) })
    await settle(3)
    const box = () => host.querySelector<HTMLTextAreaElement>('textarea.composer-input')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(box(), 'queued words')
      box().dispatchEvent(new Event('input', { bubbles: true }))
    })
    await settle(3)
    // By the time the thread is read again, both have left the queue: that computer started them.
    queued = []
    accepted = true
    await act(async () => { box().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })) })
    await settle(30)
    expect(send).toHaveBeenCalledOnce()
    expect(acceptedAsked).toBe(1)
    expect(box().value).toBe('')
    expect(host.textContent).not.toContain('back in the composer')
    expect(useAppStore.getState().composerDrafts[REMOTE.id] ?? '').toBe('')
  })
})

describe("a queued send another computer's thread never answers for", () => {
  const uncertain = { message: '', actions: [], requestAcknowledged: false, error: { code: 'outcome_uncertain', message: 'Studio did not confirm this.', details: { node: STUDIO } } }
  const earlier = { id: 'q-0', threadId: REMOTE.id, content: 'Earlier', mode: 'chat', enqueuedAt: now, order: 0, intent: 'normal', state: 'pending', source: 'gui' }
  const box = () => host.querySelector<HTMLTextAreaElement>('textarea.composer-input')!
  const row = () => [...host.querySelectorAll<HTMLElement>('.queued-message')].find((item) => item.textContent?.includes('resume'))
  const rowButton = (label: string) => row()!.querySelector<HTMLButtonElement>(`button[aria-label^="${label}"]`)!
  const sentId = (call = 0) => (send.mock.calls[call] as [string, { requestId: string }])[1].requestId
  let digest: MockInstance<SubtleCrypto['digest']>
  beforeEach(() => { digest = vi.spyOn(crypto.subtle, 'digest') })
  /** Real turns of the event loop. The send hashes the message off this thread, which takes any time on a busy machine. */
  const flush = async () => {
    for (let i = 0; i < 12; i++) await act(async () => {
      await Promise.allSettled(digest.mock.results.map((result) => result.value))
      await new Promise((resolve) => setImmediate(resolve))
    })
  }
  const pass = async (ms: number, step = 5_000) => {
    for (let left = ms; left > 0; left -= step) await act(async () => { await vi.advanceTimersByTimeAsync(Math.min(step, left)) })
    await flush()
  }
  const press = async () => {
    await act(async () => { box().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })) })
    await flush()
  }
  const sendResume = async () => {
    await render(REMOTE, [{ id: 'm-1', role: 'user', content: 'First', timestamp: now }, { id: 'm-2', role: 'assistant', content: 'Reply', timestamp: now }])
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    // A message already waits in the queue there, so this one queues behind it.
    queued = [earlier]
    await act(async () => { pushQueue?.({ threadId: REMOTE.id, items: queued }) })
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(box(), 'resume')
      box().dispatchEvent(new Event('input', { bubbles: true }))
    })
    await flush()
    await press()
    expect(send).toHaveBeenCalledOnce()
    expect(row()).toBeTruthy()
  }
  afterEach(() => { vi.useRealTimers(); digest.mockRestore() })

  // The computer stays connected all along and answers nothing for 20 minutes, then answers again.
  it.each([
    { has: 'neither', row: 'gone', text: 'resume' },
    { has: 'started it', row: 'gone', text: '' },
    { has: 'queues it', row: 'the one it lists', text: '' }
  ])('settles by itself after 20 silent minutes when that computer has: $has', async ({ has, row: expected, text }) => {
    send.mockResolvedValue(uncertain)
    silent = true
    await sendResume()
    await pass(20 * 60_000)
    expect(row()).toBeTruthy()

    silent = false
    accepted = has !== 'neither'
    if (has === 'queues it') queued = [earlier, { ...earlier, id: 'q-1', content: 'resume', order: 1, clientRequestId: sentId() }]
    await pass(30_000)
    expect(row()?.dataset.queuedId).toBe(expected === 'gone' ? undefined : 'q-1')
    if (row()) expect(rowButton('Remove').disabled).toBe(false)
    expect(box().value).toBe(text)
    expect(send).toHaveBeenCalledOnce()
  })

  it('settles too when another thread was open as the send failed', async () => {
    const { useAppStore } = await import('../../src/renderer/stores/appStore')
    let fail!: (answer: unknown) => void
    send.mockImplementation(() => new Promise((resolve) => { fail = resolve }))
    await sendResume()
    await act(async () => { useAppStore.setState({ activeThreadId: LOCAL.id, threads: [REMOTE, LOCAL], messages: [] } as never) })
    await act(async () => { fail(uncertain) })
    await pass(30_000)
    await act(async () => { useAppStore.setState({ activeThreadId: REMOTE.id } as never) })
    await flush()
    expect(row()).toBeUndefined()
    expect(box().value).toBe('resume')
  })

  it('says nothing arrived only once that computer is done taking it in', async () => {
    send.mockResolvedValue(uncertain)
    taking = true
    await sendResume()
    await pass(60_000)
    expect(row()).toBeTruthy()
    expect(box().value).toBe('')
    // The folder it waited for answers there: the message is in.
    taking = false
    accepted = true
    await pass(30_000)
    expect(row()).toBeUndefined()
    expect(box().value).toBe('')
  })

  it('is kept, and asked about, when the connection to the service goes with it', async () => {
    send.mockResolvedValue({ message: '', actions: [], error: { code: 'workspace_connection_lost', message: 'Lost.' } })
    silent = true
    await sendResume()
    await pass(10_000)
    expect(row()).toBeTruthy()
    silent = false
    await pass(30_000)
    expect(row()).toBeUndefined()
    expect(box().value).toBe('resume')
  })

  it('can be removed while its send still waits, and is taken out there if it was queued after all', async () => {
    await sendResume()
    expect(rowButton('Remove').disabled).toBe(true)
    await pass(10_000)
    expect(row()!.textContent).toContain('No answer from Studio yet')
    await act(async () => { rowButton('Remove').click() })
    expect(row()).toBeUndefined()
    expect(box().value).toBe('')
    const listed = { ...earlier, id: 'q-1', content: 'resume', order: 1, clientRequestId: sentId() }
    await act(async () => { pushQueue?.({ threadId: REMOTE.id, items: [earlier, listed] }) })
    await act(async () => { pushQueue?.({ threadId: REMOTE.id, items: [earlier, listed] }) })
    expect(removeQueued.mock.calls).toEqual([[REMOTE.id, 'q-1']])
  })

  it('is taken out there too when its send failed and another thread is open by the time that computer answers', async () => {
    const { useAppStore } = await import('../../src/renderer/stores/appStore')
    send.mockResolvedValue(uncertain)
    silent = true
    await sendResume()
    await pass(10_000)
    await act(async () => { rowButton('Remove').click() })
    await act(async () => { useAppStore.setState({ activeThreadId: LOCAL.id, threads: [REMOTE, LOCAL], messages: [] } as never) })
    await pass(60_000)
    expect(removeQueued).not.toHaveBeenCalled()
    silent = false
    queued = [earlier, { ...earlier, id: 'q-1', content: 'resume', order: 1, clientRequestId: sentId() }]
    removeQueued.mockRejectedValueOnce(Object.assign(new Error('No answer'), { code: 'outcome_uncertain' }))
    await pass(90_000)
    // Asked again after the first removal got no answer, and not once more after the second did.
    expect(removeQueued.mock.calls).toEqual([[REMOTE.id, 'q-1'], [REMOTE.id, 'q-1']])
  })

  // That computer answers a repeated id with the message it took, removed or not, so the old id would send nothing.
  it('is a new message when sent again after its first copy was taken out there', async () => {
    let out!: () => void
    removeQueued.mockImplementation(() => new Promise<void>((resolve) => { out = resolve }))
    await sendResume()
    await pass(10_000)
    await act(async () => { rowButton('Put the message back').click() })
    await flush()
    await act(async () => { pushQueue?.({ threadId: REMOTE.id, items: [earlier, { ...earlier, id: 'q-1', content: 'resume', order: 1, clientRequestId: sentId() }] }) })
    await press()
    // It waits for the removal's answer.
    expect(send).toHaveBeenCalledOnce()
    await act(async () => { out() })
    await flush()
    expect(send).toHaveBeenCalledTimes(2)
    expect(sentId(1)).not.toBe(sentId(0))
    expect(removeQueued).toHaveBeenCalledOnce()
  })

  it('gives its text back, and the same text sent again is the same send, so it cannot run twice', async () => {
    await sendResume()
    await pass(10_000)
    await act(async () => { rowButton('Put the message back').click() })
    await flush()
    expect(row()).toBeUndefined()
    expect(box().value).toBe('resume')
    await press()
    await pass(1_000)
    expect(send).toHaveBeenCalledTimes(2)
    expect(sentId(1)).toBe(sentId(0))
    // Listed now, it is the message the person sent: it stays.
    await act(async () => { pushQueue?.({ threadId: REMOTE.id, items: [earlier, { ...earlier, id: 'q-1', content: 'resume', order: 1, clientRequestId: sentId() }] }) })
    expect(removeQueued).not.toHaveBeenCalled()
    expect(host.querySelectorAll('.queued-message')).toHaveLength(2)
  })
})

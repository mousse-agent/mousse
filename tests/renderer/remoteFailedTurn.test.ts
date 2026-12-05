// @vitest-environment jsdom
/**
 * A thread on another computer, when a turn or a send goes wrong:
 * - a failed turn an earlier provider version may fix offers "Roll back to <version>" for the entry the thread runs on
 *   there, read from that computer only while that turn is the last one, and rolled back there, never here;
 * - a send that computer did not confirm, while it cannot be read, is asked about again once it is back: a message it
 *   never got leaves the transcript and its text comes back to the composer.
 * Mounted over a stubbed bridge; the shell shows the composer and the failed turn's Roll back button.
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { LlmProviderOption, MousseSettings } from '../../src/shared/settings'
import type { ChatMessage, Thread } from '../../src/shared/types'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

// The transcript is tested on its own (`chatFailureNextSteps.test.ts`): the shell here shows the composer and the
// Roll back action the chat hands the transcript.
vi.mock('../../src/renderer/chat/components/MousseAgentChatShell', async () => {
  const { createElement: create, Fragment } = await import('react')
  const { ComposerNoticeProvider } = await import('../../src/renderer/components/ComposerNotice')
  return {
    MousseAgentChatShell: ({ composer, turnActions }: { composer: never; turnActions?: { rollback?: { label: string; run: () => Promise<void> } } | null }) =>
      create(Fragment, null,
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
  provider: { llmProvider: 'claude-subscription', model: 'opus' },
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
let acceptedAsked: number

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
      list: async () => queued,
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
          return Promise.resolve({ accepted })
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

beforeEach(async () => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  Element.prototype.scrollIntoView ??= () => {}
  remoteCalls = []
  studioEvents = []
  studioSnapshot = studioEntry
  queued = []
  pushQueue = undefined
  accepted = false
  acceptedAsked = 0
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

  it.each([
    ['the last turn failed in a way a version cannot cause', failedTurn('provider_usage_limit')],
    ['the last turn did not fail', [{ id: 'u-1', role: 'user', content: 'Hi', timestamp: now }, { id: 'a-1', role: 'assistant', content: 'Done.', timestamp: now }] as ChatMessage[]],
    ['a turn failed before the last one', [...failedTurn('provider_api_error'), { id: 'u-2', role: 'user', content: 'Again', timestamp: now }, { id: 'a-2', role: 'assistant', content: 'Done.', timestamp: now }] as ChatMessage[]]
  ])('reads nothing from that computer when %s', async (_when, messages) => {
    await render(REMOTE, messages)
    expect(studioReads('providers.snapshots')).toEqual([])
    expect(rollbackButton()).toBeNull()
  })

  it("reads nothing from another computer for a thread of this one", async () => {
    await render(LOCAL, failedTurn('provider_api_error'))
    expect(remoteCalls).toEqual([])
  })
})

describe("a send another computer's thread did not confirm", () => {
  const unconfirmed = () => ({ message: '', actions: [], requestAcknowledged: false, error: { code: 'outcome_uncertain', message: 'Studio did not confirm this. It may have happened.', details: { node: STUDIO } } })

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

    // Back online, and read: the message is not there.
    select.mockResolvedValue(undefined)
    await act(async () => { useComputersStore.setState({ statuses: { [STUDIO]: { kind: 'online' } } } as never) })
    await settle(30)
    expect(sent()).toHaveLength(0)
    expect(box().value).toBe('hello there')
    expect(host.textContent).toContain('It did not arrive, so it is back in the composer.')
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

describe('a rollback on another computer', () => {
  const started = { operationId: 'op-1', instanceId: 'claude-studio', kind: 'rollback' as const }

  it('sends nothing when the window switched profiles while it waited to follow that computer', async () => {
    const { useAppStore } = await import('../../src/renderer/stores/appStore')
    const { remoteRollbackCalls } = await import('../../src/renderer/lib/remoteProviderRollback')
    useAppStore.setState({ profileId: 'prf_test' } as never)
    const calls = remoteRollbackCalls(STUDIO)
    const starting = calls.start('claude-studio', '2.1.0')
    useAppStore.setState({ profileId: 'prf_other' } as never)
    await expect(starting).rejects.toThrow(/switched profiles/)
    expect(studioReads('providers.instances.update')).toEqual([])
  })

  it.each([
    ['it no longer offers that version: it runs it now', undefined, 'completed'],
    ['it still offers that version', { version: '2.1.0', kept: true }, 'failed']
  ])('whose end never comes is read from that computer’s list after a while: done when %s', async (_when, rollback, phase) => {
    const { useAppStore } = await import('../../src/renderer/stores/appStore')
    const { remoteRollbackCalls } = await import('../../src/renderer/lib/remoteProviderRollback')
    useAppStore.setState({ profileId: 'prf_test' } as never)
    studioSnapshot = { ...studioEntry, install: { state: 'installed' }, rollback }
    const calls = remoteRollbackCalls(STUDIO, 50)
    await calls.start('claude-studio', '2.1.0')
    const ended = await calls.outcome(started)
    expect(ended.phase).toBe(phase)
    if (phase === 'failed') expect((ended as { error: { message: string } }).error.message).toBe('Couldn’t confirm the rollback on Studio. Check Settings → Providers there.')
  })
})
